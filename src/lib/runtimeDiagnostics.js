import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';

// One process-wide sampler; CPU and GC are not attributed to individual
// asynchronous tasks. Keep only the last window and the last abnormal window.
export function createRuntimeDiagnostics({
    getMonitoringStatus,
    logger = console,
    intervalMs = 60_000,
    now = Date.now,
    monotonicNow = () => performance.now(),
    cpuUsage = () => process.cpuUsage(),
    memoryUsage = () => process.memoryUsage(),
    histogram = monitorEventLoopDelay({ resolution: 100 }),
    observeGc = callback => {
        const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) callback(entry.duration);
        });
        observer.observe({ entryTypes: ['gc'] });
        return () => observer.disconnect();
    },
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
} = {}) {
    let previousTime = monotonicNow();
    let previousCpu = cpuUsage();
    let windowStartedAt = now();
    let gcCount = 0;
    let gcMs = 0;
    let gcMaxMs = 0;
    let lifetimeDelayMaxMs = 0;
    let lastWindow = null;
    let lastAbnormalWindow = null;
    let abnormalWindows = 0;
    let stopped = false;

    histogram.enable();
    const disconnectGc = observeGc(duration => {
        if (stopped || !Number.isFinite(duration) || duration < 0) return;
        gcCount += 1;
        gcMs += duration;
        gcMaxMs = Math.max(gcMaxMs, duration);
    });

    const round = value => Math.round(value);
    const histogramMax = () => round(histogram.max / 1e6);
    const histogramP99 = () => round(histogram.percentile(99) / 1e6);

    function sample() {
        if (stopped) return;
        const endedAt = now();
        const endTime = monotonicNow();
        const cpu = cpuUsage();
        const elapsedMs = endTime - previousTime;
        if (elapsedMs <= 0) return;
        const userMs = (cpu.user - previousCpu.user) / 1000;
        const systemMs = (cpu.system - previousCpu.system) / 1000;
        const maxDelayMs = histogramMax();
        lifetimeDelayMaxMs = Math.max(lifetimeDelayMaxMs, maxDelayMs);
        const memory = memoryUsage();
        const tasks = (getMonitoringStatus?.().tasks ?? [])
            .filter(task => task.running || (
                task.lastStartedAt && Date.parse(task.lastStartedAt) <= endedAt
                && Date.parse(task.lastStartedAt) + (task.lastDurationMs ?? 0) >= windowStartedAt
            ))
            .map(({ name, running, lastStartedAt, lastDurationMs }) => ({
                name, running, lastStartedAt, lastDurationMs,
            }));
        lastWindow = {
            from: new Date(windowStartedAt).toISOString(),
            to: new Date(endedAt).toISOString(),
            elapsedMs: round(elapsedMs),
            cpuPercent: Math.round((userMs + systemMs) / elapsedMs * 1000) / 10,
            cpuUserMs: round(userMs),
            cpuSystemMs: round(systemMs),
            gcCount,
            gcTotalMs: round(gcMs),
            gcMaxMs: round(gcMaxMs),
            eventLoopDelayMaxMs: maxDelayMs,
            eventLoopDelayP99Ms: histogramP99(),
            rssBytes: memory.rss,
            heapUsedBytes: memory.heapUsed,
            tasks,
        };
        // Do not print every sample or include tenant/request identifiers.
        if (lastWindow.cpuPercent >= 50 || maxDelayMs >= 1000 || gcMs >= 1000) {
            abnormalWindows += 1;
            lastAbnormalWindow = lastWindow;
            logger.warn('[RuntimeDiagnostics] abnormal window', JSON.stringify(lastWindow));
        }
        previousTime = endTime;
        previousCpu = cpu;
        windowStartedAt = endedAt;
        gcCount = 0;
        gcMs = 0;
        gcMaxMs = 0;
        histogram.reset();
    }

    const handle = setIntervalFn(sample, intervalMs);
    handle?.unref?.();

    function snapshot() {
        return {
            eventLoopDelayMaxMs: Math.max(lifetimeDelayMaxMs, histogramMax()),
            // P99 is now a bounded window, not the lifetime distribution.
            eventLoopDelayP99Ms: lastWindow?.eventLoopDelayP99Ms ?? histogramP99(),
            rssBytes: memoryUsage().rss,
            sampleIntervalMs: intervalMs,
            abnormalWindows,
            lastWindow: lastWindow ? structuredClone(lastWindow) : null,
            lastAbnormalWindow: lastAbnormalWindow ? structuredClone(lastAbnormalWindow) : null,
        };
    }

    function stop() {
        if (stopped) return;
        stopped = true;
        clearIntervalFn(handle);
        disconnectGc();
        histogram.disable();
    }

    return { snapshot, stop };
}
