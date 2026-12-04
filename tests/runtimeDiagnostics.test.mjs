import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeDiagnostics } from '../src/lib/runtimeDiagnostics.js';

test('records process CPU, GC and event loop statistics in bounded windows', () => {
    let wall = 0;
    let monotonic = 0;
    let cpu = { user: 0, system: 0 };
    let gc;
    let tick;
    let disconnects = 0;
    let clears = 0;
    const logs = [];
    const histogram = {
        max: 100e6,
        percentile: () => 100e6,
        enable() {},
        disable() {},
        reset() { this.max = 0; },
    };
    const diagnostics = createRuntimeDiagnostics({
        now: () => wall,
        monotonicNow: () => monotonic,
        cpuUsage: () => cpu,
        memoryUsage: () => ({ rss: 123, heapUsed: 45 }),
        histogram,
        observeGc: callback => { gc = callback; return () => { disconnects++; }; },
        setIntervalFn: callback => { tick = callback; return 1; },
        clearIntervalFn: () => { clears++; },
        logger: { warn: (...args) => logs.push(args) },
        getMonitoringStatus: () => ({ tasks: [
            { name: 'calendar', running: false, lastStartedAt: new Date(10000).toISOString(), lastDurationMs: 3000, private: 'secret' },
        ] }),
    });
    assert.equal(diagnostics.snapshot().lastWindow, null);
    wall = monotonic = 60000;
    cpu = { user: 30000000, system: 6000000 };
    histogram.max = 4714e6;
    gc(30);
    gc(20);
    tick();
    const state = diagnostics.snapshot();
    assert.equal(state.lastWindow.cpuPercent, 60);
    assert.equal(state.lastWindow.gcCount, 2);
    assert.equal(state.lastWindow.gcTotalMs, 50);
    assert.equal(state.lastWindow.gcMaxMs, 30);
    assert.equal(state.eventLoopDelayMaxMs, 4714);
    assert.equal(state.abnormalWindows, 1);
    assert.equal(state.lastAbnormalWindow.tasks[0].name, 'calendar');
    assert.equal(JSON.stringify(state).includes('secret'), false);
    assert.equal(logs.length, 1);
    state.lastAbnormalWindow.tasks.length = 0;
    wall = monotonic = 120000;
    cpu = { user: 30060000, system: 6000000 };
    histogram.max = 120e6;
    tick();
    const next = diagnostics.snapshot();
    assert.equal(next.lastWindow.cpuPercent, 0.1);
    assert.equal(next.lastWindow.gcCount, 0);
    assert.equal(next.eventLoopDelayMaxMs, 4714);
    assert.equal(next.lastAbnormalWindow.tasks.length, 1);
    assert.equal(next.lastWindow.tasks.length, 0);
    assert.equal(next.abnormalWindows, 1);
    diagnostics.stop();
    diagnostics.stop();
    tick();
    assert.equal(disconnects, 1);
    assert.equal(clears, 1);
});
