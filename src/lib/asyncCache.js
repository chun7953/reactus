export function createAsyncCache({ ttlMs = 60_000, maxEntries = 1000, now = () => Date.now() } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new Error('ttlMs must be a non-negative number');
    if (!Number.isFinite(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive number');

    const entries = new Map();

    function enforceLimit(currentTime) {
        if (entries.size <= maxEntries) return;
        for (const [k, entry] of entries.entries()) {
            if (!entry.promise && (!entry.hasValue || entry.expiresAt <= currentTime)) {
                entries.delete(k);
            }
        }
        for (const [k, entry] of entries.entries()) {
            if (entries.size <= maxEntries) break;
            if (!entry.promise) entries.delete(k);
        }
    }

    async function get(key, loader) {
        const currentTime = now();
        const existing = entries.get(key);
        if (existing?.hasValue && existing.expiresAt > currentTime) {
            return existing.value;
        }
        if (existing?.promise) return existing.promise;

        const loadToken = Symbol(String(key));
        const promise = Promise.resolve()
            .then(loader)
            .then((value) => {
                if (entries.get(key)?.loadToken === loadToken) {
                    const completedAt = now();
                    entries.delete(key);
                    entries.set(key, {
                        hasValue: true,
                        value,
                        expiresAt: completedAt + ttlMs,
                        promise: null,
                        loadToken: null,
                    });
                    enforceLimit(completedAt);
                }
                return value;
            })
            .catch((error) => {
                if (entries.get(key)?.loadToken === loadToken) entries.delete(key);
                throw error;
            });

        entries.set(key, {
            hasValue: Boolean(existing?.hasValue),
            value: existing?.value,
            expiresAt: existing?.expiresAt || 0,
            promise,
            loadToken,
        });
        enforceLimit(currentTime);
        return promise;
    }

    function invalidate(key) {
        return entries.delete(key);
    }

    function invalidateWhere(predicate) {
        let count = 0;
        for (const key of entries.keys()) {
            if (predicate(key)) {
                entries.delete(key);
                count += 1;
            }
        }
        return count;
    }

    function clear() {
        entries.clear();
    }

    return {
        get,
        invalidate,
        invalidateWhere,
        clear,
        size: () => entries.size,
    };
}
