function normalizeHttpStatus(error) {
    const value = error?.response?.status ?? error?.status ?? error?.code;
    const status = Number(value);
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function normalizeMilliseconds(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

// Only contain the specific REST timeout seen at the Discord client boundary.
// Unexpected process exceptions remain fatal; do not suppress them globally.
export function isDiscordRestTimeout(error) {
    return error?.name === 'AbortError'
        && /[@]discordjs[\\/]rest[\\/]/.test(String(error.stack || ''));
}

export function createProviderTelemetry({ now = Date.now } = {}) {
    const googleCalendarMonitor = {
        listRequests: 0,
        listFailures: 0,
        lastFailureAt: null,
        lastFailureStatus: null,
    };
    const discordRest = {
        rateLimitEvents: 0,
        globalRateLimitEvents: 0,
        lastRateLimitAt: null,
        lastRetryAfterMs: null,
        maxRetryAfterMs: 0,
    };

    const discordClient = { restTimeoutEvents: 0, lastRestTimeoutAt: null };
    const giveawayAck = { attempts: 0, failures: 0, lastMs: null, maxMs: 0, maxArrivalAgeMs: 0 };

    function timestamp() {
        return new Date(now()).toISOString();
    }

    function recordGoogleCalendarMonitorListRequest() {
        googleCalendarMonitor.listRequests += 1;
    }

    function recordGoogleCalendarMonitorListFailure(error) {
        googleCalendarMonitor.listFailures += 1;
        googleCalendarMonitor.lastFailureAt = timestamp();
        googleCalendarMonitor.lastFailureStatus = normalizeHttpStatus(error);
    }

    function recordDiscordRestRateLimit(data = {}) {
        const retryAfterMs = normalizeMilliseconds(data.retryAfter);
        discordRest.rateLimitEvents += 1;
        if (data.global) discordRest.globalRateLimitEvents += 1;
        discordRest.lastRateLimitAt = timestamp();
        discordRest.lastRetryAfterMs = retryAfterMs;
        if (retryAfterMs !== null) {
            discordRest.maxRetryAfterMs = Math.max(discordRest.maxRetryAfterMs, retryAfterMs);
        }
    }

    function recordDiscordClientRestTimeout() {
        discordClient.restTimeoutEvents += 1;
        discordClient.lastRestTimeoutAt = timestamp();
    }

    function recordGiveawayAck({ elapsedMs, arrivalAgeMs, failed = false }) {
        giveawayAck.attempts += 1;
        if (failed) giveawayAck.failures += 1;
        giveawayAck.lastMs = normalizeMilliseconds(elapsedMs);
        if (giveawayAck.lastMs !== null) giveawayAck.maxMs = Math.max(giveawayAck.maxMs, giveawayAck.lastMs);
        const age = normalizeMilliseconds(arrivalAgeMs);
        if (age !== null) giveawayAck.maxArrivalAgeMs = Math.max(giveawayAck.maxArrivalAgeMs, age);
    }

    function snapshot() {
        return {
            googleCalendarMonitor: { ...googleCalendarMonitor },
            discordRest: { ...discordRest },
            discordClient: { ...discordClient },
            giveawayAck: { ...giveawayAck },
        };
    }

    return {
        recordGoogleCalendarMonitorListRequest,
        recordGoogleCalendarMonitorListFailure,
        recordDiscordRestRateLimit,
        recordDiscordClientRestTimeout,
        recordGiveawayAck,
        snapshot,
    };
}

export const providerTelemetry = createProviderTelemetry();

export function getProviderTelemetry() {
    return providerTelemetry.snapshot();
}
