// Minimal Google REST client for the Calendar v3 and Sheets v4 calls Reactus
// makes. It replaces the googleapis SDK (and its auth/transport stack), which
// cost ~24MB of resident memory on a 256MB machine for about ten endpoints.
//
// Behaviour kept from the SDK:
// - service-account JWT bearer auth with a cached, de-duplicated access token
// - `{ data, status, headers }` responses and `error.code` = HTTP status
//   (or the API's numeric error code), `error.response.status`, `error.errors`
// - query arrays serialized as repeated keys (privateExtendedProperty, ranges)
// - retries for idempotent methods: 3 on 408/429/5xx and 2 on network errors,
//   with the SDK's 100ms / 500ms / 1500ms backoff
// - a per-call `{ timeout }` second argument. It bounds the whole call,
//   including retries and reading the body, so a stalled Google connection
//   cannot hold up the calendar monitor.
import { createSign } from 'node:crypto';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const TOKEN_LIFETIME_SECONDS = 3600;
const RETRY_METHODS = new Set(['GET', 'HEAD', 'PUT', 'OPTIONS', 'DELETE']);
const MAX_STATUS_RETRIES = 3;
const MAX_NETWORK_RETRIES = 2;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;

function base64Url(value) {
    return Buffer.from(value).toString('base64url');
}

export function createSignedJwt({ clientEmail, privateKey, scopes, nowSeconds = Math.floor(Date.now() / 1000) }) {
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64Url(JSON.stringify({
        iss: clientEmail,
        scope: scopes.join(' '),
        aud: TOKEN_URL,
        iat: nowSeconds,
        exp: nowSeconds + TOKEN_LIFETIME_SECONDS,
    }));
    const unsigned = `${header}.${claims}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url');
    return `${unsigned}.${signature}`;
}

function retryDelayMs(attempt) {
    // gaxios: retryDelay(100ms, first attempt only) + ((2^attempt - 1) / 2) * 1000
    return (attempt === 0 ? 100 : 0) + ((2 ** attempt - 1) / 2) * 1000;
}

function isRetryableStatus(status) {
    return (status >= 100 && status <= 199) || status === 408 || status === 429 || (status >= 500 && status <= 599);
}

async function parseBody(response) {
    const text = await response.text();
    if (!text) return '';
    const type = response.headers.get('content-type') || '';
    if (type.includes('json')) {
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }
    return text;
}

function headersToObject(headers) {
    const result = {};
    headers.forEach((value, key) => { result[key] = value; });
    return result;
}

export function createGoogleApiError(response, data, config = {}) {
    let message = typeof data === 'string' && data ? data : 'The request failed';
    let code = response.status;
    let errors;
    const apiError = data && typeof data === 'object' ? data.error : undefined;
    if (typeof apiError === 'string') {
        message = data.error_description ? `${apiError}: ${data.error_description}` : apiError;
    } else if (apiError && typeof apiError === 'object') {
        if (typeof apiError.message === 'string') message = apiError.message;
        if (typeof apiError.code === 'number') code = apiError.code;
        if (Array.isArray(apiError.errors)) errors = apiError.errors;
    }
    const error = new Error(message);
    error.name = 'GoogleApiError';
    error.code = code;
    error.status = response.status;
    error.errors = errors;
    error.config = { method: config.method, url: config.url };
    error.response = {
        status: response.status,
        statusText: response.statusText,
        headers: headersToObject(response.headers),
        data,
    };
    return error;
}

function createTimeoutError(timeoutMs, config) {
    // A timed-out write may still have been applied by Google.
    const advice = config.method === 'GET' || config.url === TOKEN_URL
        ? '少し待ってもう一度お試しください。'
        : '変更が反映されていないか確認してから、もう一度お試しください。';
    const error = new Error(`Googleからの応答が${Math.ceil(timeoutMs / 1000)}秒以内に返りませんでした。${advice}`);
    error.name = 'GoogleApiTimeoutError';
    error.code = 'ETIMEDOUT';
    error.config = config;
    return error;
}

// Runs one logical request under a single deadline shared by all attempts.
async function withDeadline(timeoutMs, config, run) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        return await run(signal);
    } catch (error) {
        if (signal.aborted && error?.name !== 'GoogleApiError') throw createTimeoutError(timeoutMs, config);
        throw error;
    }
}

function buildUrl(url, params) {
    const target = new URL(url);
    for (const [key, value] of Object.entries(params || {})) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
            for (const item of value) target.searchParams.append(key, String(item));
        } else {
            target.searchParams.append(key, String(value));
        }
    }
    return target.toString();
}

async function sendWithRetry(send, method, { wait, signal }) {
    let attempt = 0;
    let networkRetries = 0;
    for (;;) {
        let response;
        try {
            response = await send();
        } catch (error) {
            if (!signal.aborted && RETRY_METHODS.has(method) && networkRetries < MAX_NETWORK_RETRIES && error?.name !== 'AbortError'
                && error?.name !== 'GoogleApiError' && error?.name !== 'GoogleApiTimeoutError') {
                await wait(retryDelayMs(attempt));
                attempt += 1;
                networkRetries += 1;
                continue;
            }
            throw error;
        }
        if (!response.ok && RETRY_METHODS.has(method) && isRetryableStatus(response.status) && attempt < MAX_STATUS_RETRIES) {
            await response.body?.cancel().catch(() => {});
            await wait(retryDelayMs(attempt));
            attempt += 1;
            continue;
        }
        return response;
    }
}

export function createServiceAccountAuth({
    clientEmail,
    privateKey,
    scopes,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
    if (!clientEmail || !privateKey) {
        throw new Error('Google service account credentials require client_email and private_key.');
    }
    let cachedToken = null;
    let expiresAt = 0;
    let pendingToken = null;

    async function fetchAccessToken() {
        const assertion = createSignedJwt({
            clientEmail,
            privateKey,
            scopes,
            nowSeconds: Math.floor(now() / 1000),
        });
        const body = new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion,
        });
        const config = { method: 'POST', url: TOKEN_URL };
        const data = await withDeadline(TOKEN_REQUEST_TIMEOUT_MS, config, async signal => {
            const response = await sendWithRetry(() => fetchImpl(TOKEN_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body,
                signal,
            }), 'POST', { wait, signal });
            const payload = await parseBody(response);
            if (!response.ok || !payload?.access_token) {
                throw createGoogleApiError(response, payload, config);
            }
            return payload;
        });
        cachedToken = data.access_token;
        expiresAt = now() + (Number(data.expires_in) || TOKEN_LIFETIME_SECONDS) * 1000;
        return cachedToken;
    }

    async function getAccessToken() {
        if (cachedToken && now() < expiresAt - TOKEN_REFRESH_MARGIN_MS) return cachedToken;
        if (!pendingToken) {
            pendingToken = fetchAccessToken().finally(() => {
                pendingToken = null;
            });
        }
        return pendingToken;
    }

    async function request({ method = 'GET', url, params, data, timeout = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
        const upperMethod = method.toUpperCase();
        const target = buildUrl(url, params);
        const hasBody = data !== undefined;
        const config = { method: upperMethod, url: target };
        return withDeadline(timeout, config, async signal => {
            const response = await sendWithRetry(async () => {
                const token = await getAccessToken();
                const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
                if (hasBody) headers['Content-Type'] = 'application/json';
                return fetchImpl(target, {
                    method: upperMethod,
                    headers,
                    body: hasBody ? JSON.stringify(data) : undefined,
                    signal,
                });
            }, upperMethod, { wait, signal });
            const body = await parseBody(response);
            if (!response.ok) throw createGoogleApiError(response, body, config);
            return { data: body, status: response.status, headers: headersToObject(response.headers) };
        });
    }

    return { email: clientEmail, getAccessToken, request };
}

function splitParams(params = {}, pathKeys) {
    const { requestBody, ...rest } = params || {};
    const pathValues = {};
    for (const key of pathKeys) {
        if (rest[key] === undefined || rest[key] === null || rest[key] === '') {
            throw new Error(`Missing required parameter: ${key}`);
        }
        pathValues[key] = encodeURIComponent(String(rest[key]));
        delete rest[key];
    }
    return { pathValues, query: rest, requestBody };
}

function endpoint(auth, method, base, pathKeys, buildPath) {
    return (params = {}, { timeout } = {}) => {
        const { pathValues, query, requestBody } = splitParams(params, pathKeys);
        return auth.request({
            method,
            url: `${base}${buildPath(pathValues)}`,
            params: query,
            data: requestBody,
            timeout,
        });
    };
}

export function createCalendar({ auth } = {}) {
    if (!auth?.request) throw new Error('Google Calendar client requires an authenticated client.');
    const event = ['calendarId', 'eventId'];
    return {
        calendars: {
            get: endpoint(auth, 'GET', CALENDAR_BASE, ['calendarId'], p => `/calendars/${p.calendarId}`),
        },
        events: {
            list: endpoint(auth, 'GET', CALENDAR_BASE, ['calendarId'], p => `/calendars/${p.calendarId}/events`),
            insert: endpoint(auth, 'POST', CALENDAR_BASE, ['calendarId'], p => `/calendars/${p.calendarId}/events`),
            get: endpoint(auth, 'GET', CALENDAR_BASE, event, p => `/calendars/${p.calendarId}/events/${p.eventId}`),
            patch: endpoint(auth, 'PATCH', CALENDAR_BASE, event, p => `/calendars/${p.calendarId}/events/${p.eventId}`),
            update: endpoint(auth, 'PUT', CALENDAR_BASE, event, p => `/calendars/${p.calendarId}/events/${p.eventId}`),
            delete: endpoint(auth, 'DELETE', CALENDAR_BASE, event, p => `/calendars/${p.calendarId}/events/${p.eventId}`),
            instances: endpoint(auth, 'GET', CALENDAR_BASE, event, p => `/calendars/${p.calendarId}/events/${p.eventId}/instances`),
        },
    };
}

export function createSheets({ auth } = {}) {
    if (!auth?.request) throw new Error('Google Sheets client requires an authenticated client.');
    const id = ['spreadsheetId'];
    const range = ['spreadsheetId', 'range'];
    return {
        spreadsheets: {
            get: endpoint(auth, 'GET', SHEETS_BASE, id, p => `/spreadsheets/${p.spreadsheetId}`),
            batchUpdate: endpoint(auth, 'POST', SHEETS_BASE, id, p => `/spreadsheets/${p.spreadsheetId}:batchUpdate`),
            values: {
                get: endpoint(auth, 'GET', SHEETS_BASE, range, p => `/spreadsheets/${p.spreadsheetId}/values/${p.range}`),
                update: endpoint(auth, 'PUT', SHEETS_BASE, range, p => `/spreadsheets/${p.spreadsheetId}/values/${p.range}`),
                append: endpoint(auth, 'POST', SHEETS_BASE, range, p => `/spreadsheets/${p.spreadsheetId}/values/${p.range}:append`),
                batchGet: endpoint(auth, 'GET', SHEETS_BASE, id, p => `/spreadsheets/${p.spreadsheetId}/values:batchGet`),
            },
        },
    };
}
