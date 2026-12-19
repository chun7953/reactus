import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, createVerify } from 'node:crypto';

import {
    createCalendar,
    createServiceAccountAuth,
    createSheets,
    createSignedJwt,
} from '../src/lib/googleRestClient.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function jsonResponse(status, body, headers = {}) {
    return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=UTF-8', ...headers },
    });
}

function fakeGoogle(handler) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const call = { url: new URL(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body };
        calls.push(call);
        if (call.url.href === 'https://oauth2.googleapis.com/token') {
            return jsonResponse(200, { access_token: `token-${calls.filter(c => c.url.pathname === '/token').length}`, expires_in: 3600 });
        }
        return handler(call, calls);
    };
    return { calls, fetchImpl };
}

function makeAuth(fetchImpl, extra = {}) {
    return createServiceAccountAuth({
        clientEmail: 'bot@example.iam.gserviceaccount.com',
        privateKey,
        scopes: ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/spreadsheets'],
        fetchImpl,
        wait: async () => {},
        ...extra,
    });
}

test('service account JWT is RS256-signed with the requested scopes and token audience', () => {
    const jwt = createSignedJwt({
        clientEmail: 'bot@example.iam.gserviceaccount.com',
        privateKey,
        scopes: ['a', 'b'],
        nowSeconds: 1_800_000_000,
    });
    const [header, claims, signature] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
    assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), {
        iss: 'bot@example.iam.gserviceaccount.com',
        scope: 'a b',
        aud: 'https://oauth2.googleapis.com/token',
        iat: 1_800_000_000,
        exp: 1_800_003_600,
    });
    const ok = createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, 'base64url'));
    assert.equal(ok, true);
});

test('calendar list builds the SDK-equivalent request and reuses one cached token', async () => {
    const { calls, fetchImpl } = fakeGoogle(() => jsonResponse(200, { items: [{ id: 'e1' }] }));
    const auth = makeAuth(fetchImpl);
    const calendar = createCalendar({ version: 'v3', auth });

    const [first, second] = await Promise.all([
        calendar.events.list({
            calendarId: 'ci@example.test',
            timeMin: '2026-11-08T00:00:00Z',
            singleEvents: true,
            maxResults: 10,
            privateExtendedProperty: ['reactusType=post', 'reactusGuild=1'],
            pageToken: undefined,
        }),
        calendar.events.get({ calendarId: 'ci@example.test', eventId: 'abc_123', fields: 'id,summary' }),
    ]);

    assert.deepEqual(first.data.items, [{ id: 'e1' }]);
    assert.equal(first.status, 200);
    assert.ok(second.data);
    const tokenCalls = calls.filter(c => c.url.pathname === '/token');
    assert.equal(tokenCalls.length, 1, 'concurrent calls share one token request');
    const body = new URLSearchParams(tokenCalls[0].body);
    assert.equal(body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');

    const list = calls.find(c => c.url.pathname.endsWith('/events'));
    assert.equal(list.url.origin + list.url.pathname, 'https://www.googleapis.com/calendar/v3/calendars/ci%40example.test/events');
    assert.equal(list.method, 'GET');
    assert.equal(list.url.searchParams.get('singleEvents'), 'true');
    assert.equal(list.url.searchParams.get('maxResults'), '10');
    assert.deepEqual(list.url.searchParams.getAll('privateExtendedProperty'), ['reactusType=post', 'reactusGuild=1']);
    assert.equal(list.url.searchParams.has('pageToken'), false);
    assert.equal(list.headers.Authorization, 'Bearer token-1');
    assert.equal(list.body, undefined);
});

test('calendar write methods send JSON request bodies to the right paths', async () => {
    const { calls, fetchImpl } = fakeGoogle(call => (call.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : jsonResponse(200, { id: 'new' })));
    const calendar = createCalendar({ auth: makeAuth(fetchImpl) });

    await calendar.events.insert({ calendarId: 'cal', requestBody: { summary: 'S' } });
    await calendar.events.patch({ calendarId: 'cal', eventId: 'e/1', requestBody: { summary: 'T' } });
    await calendar.events.instances({ calendarId: 'cal', eventId: 'e1', maxResults: 5 });
    const deleted = await calendar.events.delete({ calendarId: 'cal', eventId: 'e1' });
    await calendar.calendars.get({ calendarId: 'cal' });

    const api = calls.filter(c => c.url.pathname !== '/token');
    assert.deepEqual(api.map(c => `${c.method} ${c.url.pathname}`), [
        'POST /calendar/v3/calendars/cal/events',
        'PATCH /calendar/v3/calendars/cal/events/e%2F1',
        'GET /calendar/v3/calendars/cal/events/e1/instances',
        'DELETE /calendar/v3/calendars/cal/events/e1',
        'GET /calendar/v3/calendars/cal',
    ]);
    assert.deepEqual(JSON.parse(api[0].body), { summary: 'S' });
    assert.equal(api[0].headers['Content-Type'], 'application/json');
    assert.equal(deleted.status, 204);
    assert.equal(deleted.data, '');
});

test('sheets endpoints map to Sheets v4 paths with repeated ranges', async () => {
    const { calls, fetchImpl } = fakeGoogle(() => jsonResponse(200, { ok: true }));
    const sheets = createSheets({ version: 'v4', auth: makeAuth(fetchImpl) });

    await sheets.spreadsheets.get({ spreadsheetId: 'S1', fields: 'sheets.properties' });
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: 'S1', requestBody: { requests: [] } });
    await sheets.spreadsheets.values.batchGet({ spreadsheetId: 'S1', ranges: ['A!A1:B', 'B!A:Z'] });

    const api = calls.filter(c => c.url.pathname !== '/token');
    assert.equal(api[0].url.origin, 'https://sheets.googleapis.com');
    assert.equal(api[0].url.pathname, '/v4/spreadsheets/S1');
    assert.equal(api[1].method, 'POST');
    assert.equal(api[1].url.pathname, '/v4/spreadsheets/S1:batchUpdate');
    assert.equal(api[2].url.pathname, '/v4/spreadsheets/S1/values:batchGet');
    assert.deepEqual(api[2].url.searchParams.getAll('ranges'), ['A!A1:B', 'B!A:Z']);
});

test('API errors keep the SDK shape Reactus checks (code, response.status, message)', async () => {
    const { fetchImpl } = fakeGoogle(() => jsonResponse(404, {
        error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] },
    }));
    const calendar = createCalendar({ auth: makeAuth(fetchImpl) });

    await assert.rejects(calendar.events.get({ calendarId: 'c', eventId: 'gone' }), (error) => {
        assert.equal(error.code, 404);
        assert.equal(error.status, 404);
        assert.equal(error.response.status, 404);
        assert.equal(error.message, 'Not Found');
        assert.deepEqual(error.errors, [{ reason: 'notFound' }]);
        return true;
    });
});

test('idempotent requests retry 5xx/429 three times; writes that are not idempotent do not', async () => {
    let attempts = 0;
    const { fetchImpl } = fakeGoogle(() => {
        attempts += 1;
        return attempts < 3 ? jsonResponse(503, { error: { code: 503, message: 'busy' } }) : jsonResponse(200, { id: 'ok' });
    });
    const calendar = createCalendar({ auth: makeAuth(fetchImpl) });
    const result = await calendar.events.get({ calendarId: 'c', eventId: 'e' });
    assert.equal(result.data.id, 'ok');
    assert.equal(attempts, 3);

    let postAttempts = 0;
    const { fetchImpl: postFetch } = fakeGoogle(() => {
        postAttempts += 1;
        return jsonResponse(503, { error: { code: 503, message: 'busy' } });
    });
    const postCalendar = createCalendar({ auth: makeAuth(postFetch) });
    await assert.rejects(postCalendar.events.insert({ calendarId: 'c', requestBody: {} }), { code: 503 });
    assert.equal(postAttempts, 1);

    let always = 0;
    const { fetchImpl: alwaysFetch } = fakeGoogle(() => {
        always += 1;
        return jsonResponse(429, { error: { code: 429, message: 'slow down' } });
    });
    await assert.rejects(createCalendar({ auth: makeAuth(alwaysFetch) }).events.list({ calendarId: 'c' }), { code: 429 });
    assert.equal(always, 4, 'one request plus three retries');
});

test('access token is refreshed before it expires', async () => {
    let clock = 1_000_000;
    const { calls, fetchImpl } = fakeGoogle(() => jsonResponse(200, {}));
    const auth = makeAuth(fetchImpl, { now: () => clock });
    const calendar = createCalendar({ auth });

    await calendar.events.list({ calendarId: 'c' });
    clock += 50 * 60 * 1000;
    await calendar.events.list({ calendarId: 'c' });
    clock += 6 * 60 * 1000;
    await calendar.events.list({ calendarId: 'c' });

    const api = calls.filter(c => c.url.pathname !== '/token');
    assert.deepEqual(api.map(c => c.headers.Authorization), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
});

test('token endpoint failures surface as errors without retrying the API call', async () => {
    let apiCalls = 0;
    const fetchImpl = async (url) => {
        if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
            return jsonResponse(400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' });
        }
        apiCalls += 1;
        return jsonResponse(200, {});
    };
    const calendar = createCalendar({ auth: makeAuth(fetchImpl) });
    await assert.rejects(calendar.events.list({ calendarId: 'c' }), (error) => {
        assert.equal(error.code, 400);
        assert.match(error.message, /invalid_grant/);
        return true;
    });
    assert.equal(apiCalls, 0);
});

test('Reactus runtime no longer depends on the googleapis SDK', async () => {
    const { readFile } = await import('node:fs/promises');
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.dependencies.googleapis, undefined);
});
