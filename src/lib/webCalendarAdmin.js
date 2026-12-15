import {
    createWebSchedule as createWebScheduleCore,
    deleteWebSchedule as deleteWebScheduleCore,
    listWebSchedules as listWebSchedulesCore,
} from './webCalendarAdminCore.js';
import {
    deleteCalendarAdminSnapshots,
    readCalendarAdminSnapshot,
    writeCalendarAdminSnapshot,
} from './calendarAdminSnapshotStore.js';

export * from './webCalendarAdminCore.js';

const CALENDAR_LIST_CACHE_TTL_MS = 60_000;
const CALENDAR_LOAD_TIMEOUT_MS = 28_000;
const SHARED_FORWARD_DAYS = 90;
const SHARED_PAST_DAYS = 45;
const MAX_CALENDAR_CACHE_ENTRIES = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

function safeDays(value, fallback, min = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(min, Math.min(365, Math.trunc(number)));
}

function canonicalWindow(days, pastDays) {
    if (days <= SHARED_FORWARD_DAYS && pastDays <= SHARED_PAST_DAYS) {
        return { days: SHARED_FORWARD_DAYS, pastDays: SHARED_PAST_DAYS };
    }
    return { days, pastDays };
}

function cacheKey(guildId, window) {
    return `${guildId}:${window.days}:${window.pastDays}`;
}

function eventBounds(event) {
    const start = new Date(event?.start || 0).getTime();
    const end = new Date(event?.end || event?.start || 0).getTime();
    return {
        start: Number.isFinite(start) ? start : 0,
        end: Number.isFinite(end) ? end : start,
    };
}

function filterWindow(events, days, pastDays, now = Date.now()) {
    const min = now - pastDays * DAY_MS;
    const max = now + days * DAY_MS;
    return (events || []).filter(event => {
        const bounds = eventBounds(event);
        return bounds.start < max && Math.max(bounds.end, bounds.start) >= min;
    });
}

function calendarLoadTimeout() {
    const error = new Error('Googleカレンダーの応答に時間がかかっています。少し待って更新してください。');
    error.code = 'REACTUS_CALENDAR_TIMEOUT';
    return error;
}

export function createWebScheduleCacheController({
    listCore = listWebSchedulesCore,
    readSnapshot = readCalendarAdminSnapshot,
    writeSnapshot = writeCalendarAdminSnapshot,
    deleteSnapshots = deleteCalendarAdminSnapshots,
    loadTimeoutMs = CALENDAR_LOAD_TIMEOUT_MS,
    ttlMs = CALENDAR_LIST_CACHE_TTL_MS,
    now = Date.now,
    logger = console,
} = {}) {
    const calendarListCache = new Map();
    const calendarListInflight = new Map();
    const calendarListGeneration = new Map();
    const calendarPersistBypassGuilds = new Set();
    const snapshotPersistChains = new Map();
    let globalGeneration = 0;
    let globalPersistBypass = false;
    let globalDeleteTail = Promise.resolve();

    function setBoundedCacheEntry(key, value) {
        if (calendarListCache.has(key)) calendarListCache.delete(key);
        calendarListCache.set(key, value);
        while (calendarListCache.size > MAX_CALENDAR_CACHE_ENTRIES) {
            const oldestKey = calendarListCache.keys().next().value;
            if (oldestKey === undefined) break;
            calendarListCache.delete(oldestKey);
        }
    }

    function enqueueSnapshotPersist(guildId, task) {
        const id = String(guildId);
        const previous = snapshotPersistChains.get(id) || Promise.resolve();
        const run = Promise.all([globalDeleteTail, previous]).catch(() => {}).then(task);
        const tail = run.catch(() => {});
        snapshotPersistChains.set(id, tail);
        return run.finally(() => {
            if (snapshotPersistChains.get(id) === tail) {
                snapshotPersistChains.delete(id);
            }
        });
    }

    function generationFor(guildId) {
        return calendarListGeneration.get(String(guildId)) || 0;
    }

    function isGenerationCurrent(guildId, observedGlobalGeneration, generation) {
        return observedGlobalGeneration === globalGeneration && generationFor(guildId) === generation;
    }

    function isPersistedSnapshotBypassed(guildId) {
        return globalPersistBypass || calendarPersistBypassGuilds.has(String(guildId));
    }

    function withCalendarTimeout(promise) {
        let timer;
        return Promise.race([
            Promise.resolve(promise),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(calendarLoadTimeout()), loadTimeoutMs);
                timer.unref?.();
            }),
        ]).finally(() => {
            if (timer) clearTimeout(timer);
        });
    }

    async function readPersistedSnapshot(guildId, window) {
        if (isPersistedSnapshotBypassed(guildId)) return null;
        try {
            return await readSnapshot(guildId, window.days, window.pastDays);
        } catch (error) {
            logger.warn('[WebAdminCalendar] persisted snapshot read failed:', error?.message || error);
            return null;
        }
    }

    async function refreshSnapshot(guildId, window) {
        const key = cacheKey(guildId, window);
        if (calendarListInflight.has(key)) return calendarListInflight.get(key);

        const observedGlobalGeneration = globalGeneration;
        const generation = generationFor(guildId);
        const startedAt = now();
        const loading = withCalendarTimeout(listCore(guildId, window.days, window.pastDays))
            .then(events => {
                if (isGenerationCurrent(guildId, observedGlobalGeneration, generation)) {
                    setBoundedCacheEntry(key, { loadedAt: now(), events });
                    void enqueueSnapshotPersist(guildId, async () => {
                        if (!isGenerationCurrent(guildId, observedGlobalGeneration, generation)) return;
                        await writeSnapshot(guildId, window.days, window.pastDays, events);
                    }).catch(error => logger.warn('[WebAdminCalendar] persisted snapshot write failed:', error?.message || error));
                }
                logger.log(
                    `[WebAdminCalendar] loaded guild=${guildId} days=${window.days} pastDays=${window.pastDays} events=${events.length} ms=${now() - startedAt}`,
                );
                return events;
            })
            .catch(async error => {
                if (!isGenerationCurrent(guildId, observedGlobalGeneration, generation)) {
                    logger.error(
                        `[WebAdminCalendar] load failed after invalidation guild=${guildId} days=${window.days} pastDays=${window.pastDays} ms=${now() - startedAt}:`,
                        error?.message || error,
                    );
                    throw error;
                }
                const stale = calendarListCache.get(key);
                if (stale?.events) {
                    logger.warn(
                        `[WebAdminCalendar] refresh failed; using stale memory cache guild=${guildId} ms=${now() - startedAt}:`,
                        error?.message || error,
                    );
                    return stale.events;
                }
                const persisted = await readPersistedSnapshot(guildId, window);
                if (
                    persisted?.events
                    && isGenerationCurrent(guildId, observedGlobalGeneration, generation)
                    && !isPersistedSnapshotBypassed(guildId)
                ) {
                    setBoundedCacheEntry(key, persisted);
                    logger.warn(
                        `[WebAdminCalendar] refresh failed; using persisted cache guild=${guildId} ms=${now() - startedAt}:`,
                        error?.message || error,
                    );
                    return persisted.events;
                }
                logger.error(
                    `[WebAdminCalendar] load failed guild=${guildId} days=${window.days} pastDays=${window.pastDays} ms=${now() - startedAt}:`,
                    error?.message || error,
                );
                throw error;
            });

        calendarListInflight.set(key, loading);
        try {
            return await loading;
        } finally {
            if (calendarListInflight.get(key) === loading) calendarListInflight.delete(key);
        }
    }

    async function loadSnapshot(guildId, window, forceRefresh = false) {
        const key = cacheKey(guildId, window);
        if (forceRefresh) return refreshSnapshot(guildId, window);

        const cached = calendarListCache.get(key);
        if (cached) {
            if (now() - cached.loadedAt >= ttlMs) {
                void refreshSnapshot(guildId, window).catch(() => {});
            }
            return cached.events;
        }

        const observedGlobalGeneration = globalGeneration;
        const generation = generationFor(guildId);
        const persisted = await readPersistedSnapshot(guildId, window);
        if (
            persisted
            && isGenerationCurrent(guildId, observedGlobalGeneration, generation)
            && !isPersistedSnapshotBypassed(guildId)
        ) {
            setBoundedCacheEntry(key, persisted);
            if (now() - persisted.loadedAt >= ttlMs) {
                void refreshSnapshot(guildId, window).catch(() => {});
            }
            return persisted.events;
        }

        return refreshSnapshot(guildId, window);
    }

    function invalidateWebScheduleCache(guildId = null) {
        if (!guildId) {
            globalGeneration += 1;
            const observedGlobal = globalGeneration;
            globalPersistBypass = true;
            calendarListCache.clear();
            calendarListInflight.clear();
            calendarListGeneration.clear();
            calendarPersistBypassGuilds.clear();
            const activeChains = [...snapshotPersistChains.values()];
            const runDelete = Promise.all([globalDeleteTail, ...activeChains])
                .catch(() => {})
                .then(() => deleteSnapshots(null))
                .then(() => {
                    if (observedGlobal === globalGeneration) {
                        globalPersistBypass = false;
                    }
                })
                .catch(error => logger.warn('[WebAdminCalendar] persisted snapshot invalidation failed:', error?.message || error));
            globalDeleteTail = runDelete;
            return;
        }
        const id = String(guildId);
        calendarListGeneration.set(id, generationFor(id) + 1);
        const observedGlobal = globalGeneration;
        const observedGuild = generationFor(id);
        calendarPersistBypassGuilds.add(id);
        const prefix = `${id}:`;
        for (const key of calendarListCache.keys()) {
            if (key.startsWith(prefix)) calendarListCache.delete(key);
        }
        for (const key of calendarListInflight.keys()) {
            if (key.startsWith(prefix)) calendarListInflight.delete(key);
        }
        void enqueueSnapshotPersist(id, async () => {
            await deleteSnapshots(id);
            if (isGenerationCurrent(id, observedGlobal, observedGuild)) {
                calendarPersistBypassGuilds.delete(id);
            }
        }).catch(error => logger.warn('[WebAdminCalendar] persisted snapshot invalidation failed:', error?.message || error));
    }

    async function listWebSchedules(guildId, days = 90, pastDays = 0, { forceRefresh = false } = {}) {
        const requestedDays = safeDays(days, 90, 1);
        const requestedPastDays = safeDays(pastDays, 0, 0);
        const window = canonicalWindow(requestedDays, requestedPastDays);
        const events = await loadSnapshot(guildId, window, forceRefresh);
        return filterWindow(events, requestedDays, requestedPastDays, now());
    }

    return {
        invalidateWebScheduleCache,
        listWebSchedules,
        getCacheSize: () => calendarListCache.size,
        hasCachedKey: (guildId, days = SHARED_FORWARD_DAYS, pastDays = SHARED_PAST_DAYS) =>
            calendarListCache.has(cacheKey(guildId, { days, pastDays })),
    };
}

const defaultCacheController = createWebScheduleCacheController();

export const invalidateWebScheduleCache = defaultCacheController.invalidateWebScheduleCache;
export const listWebSchedules = defaultCacheController.listWebSchedules;

export async function createWebSchedule(guildId, payload, deps) {
    const event = await createWebScheduleCore(guildId, payload, deps);
    invalidateWebScheduleCache(guildId);
    return event;
}

export async function deleteWebSchedule(guildId, payload) {
    const result = await deleteWebScheduleCore(guildId, payload);
    invalidateWebScheduleCache(guildId);
    return result;
}

export const webCalendarListCacheConfig = Object.freeze({
    ttlMs: CALENDAR_LIST_CACHE_TTL_MS,
    loadTimeoutMs: CALENDAR_LOAD_TIMEOUT_MS,
    sharedForwardDays: SHARED_FORWARD_DAYS,
    sharedPastDays: SHARED_PAST_DAYS,
    persistent: true,
    staleWhileRevalidate: true,
});
