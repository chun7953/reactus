import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { closeHttpServer } from '../src/lib/gracefulShutdown.js';
import { createWebServer } from '../src/web/server.js';
import { createAdminFixtureServer } from './e2e/admin-fixture-server.mjs';

async function listen(server) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
}

test('health endpoints distinguish liveness from readiness', async (t) => {
    let ready = false;
    const server = createWebServer({
        getStatus: () => ({ status: ready ? 'ok' : 'starting', ready }),
    });
    t.after(() => closeHttpServer(server));
    const baseUrl = await listen(server);

    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'starting', ready: false });

    const unavailable = await fetch(`${baseUrl}/readyz`);
    assert.equal(unavailable.status, 503);

    ready = true;
    const available = await fetch(`${baseUrl}/readyz`);
    assert.equal(available.status, 200);
    assert.equal((await available.json()).ready, true);
});

test('production web server serves public search discovery routes with correct content types', async (t) => {
    const server = createWebServer();
    t.after(() => closeHttpServer(server));
    const baseUrl = await listen(server);

    const cases = [
        ['/privacy.html', 'text/html; charset=utf-8', 'プライバシーポリシー'],
        ['/terms.html', 'text/html; charset=utf-8', 'Reactus 利用規約'],
        ['/reference.html', 'text/html; charset=utf-8', 'Reactus 公式リファレンス'],
        ['/discord-scheduled-posts.html', 'text/html; charset=utf-8', 'Discordの予約投稿'],
        ['/discord-google-calendar.html', 'text/html; charset=utf-8', 'Google Calendar'],
        ['/discord-giveaway-bot.html', 'text/html; charset=utf-8', '複数景品'],
        ['/robots.txt', 'text/plain; charset=utf-8', 'Sitemap: https://reactus.fly.dev/sitemap.xml'],
        ['/sitemap.xml', 'application/xml; charset=utf-8', '<urlset'],
        ['/llms.txt', 'text/plain; charset=utf-8', '# Reactus'],
        ['/llms-full.txt', 'text/plain; charset=utf-8', '# Reactus official machine-readable reference'],
        ['/5d09339110e16b9e2adf4cdb54aad9c1.txt', 'text/plain; charset=utf-8', '5d09339110e16b9e2adf4cdb54aad9c1'],
    ];

    for (const [pathname, contentType, expectedText] of cases) {
        const response = await fetch(`${baseUrl}${pathname}`);
        assert.equal(response.status, 200, pathname);
        assert.equal(response.headers.get('content-type'), contentType, pathname);
        assert.match(await response.text(), new RegExp(expectedText), pathname);
    }
});

test('web server rejects unsupported methods and traversal paths', async (t) => {
    const server = createWebServer();
    t.after(() => closeHttpServer(server));
    const baseUrl = await listen(server);

    assert.equal((await fetch(`${baseUrl}/healthz`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${baseUrl}/common/%2e%2e/package.json`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/package.json`)).status, 404);
});

test('E2E fixture server reuses production createWebServer routes and serves admin fixture APIs', async (t) => {
    const server = createAdminFixtureServer();
    t.after(() => closeHttpServer(server));
    const baseUrl = await listen(server);

    const health = await fetch(`${baseUrl}/__e2e/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Reactus \| Discord予約・定期投稿 × Google Calendar/);

    const admin = await fetch(`${baseUrl}/admin`);
    assert.equal(admin.status, 200);
    assert.equal(admin.headers.get('cache-control'), 'no-store');
    const adminHtml = await admin.text();
    assert.match(adminHtml, /window\.__reactusAdminEnhancementSrc=/);
    assert.match(adminHtml, /window\.__reactusAdminEnhancementModule=/);

    const bootstrap = await fetch(`${baseUrl}/api/admin/bootstrap`);
    assert.equal(bootstrap.status, 200);
    const bootstrapBody = await bootstrap.json();
    assert.equal(bootstrapBody.guild.name, 'Reactus E2E');

    const del = await fetch(`${baseUrl}/api/admin/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ calendarId: 'calendar-e2e@example.test', eventId: 'day24-5', scope: 'future' }),
    });
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { ok: true });
});

test('static admin assets revalidate without caching HTML or readiness responses', async (t) => {
    const staticRoot = await mkdtemp(path.join(tmpdir(), 'reactus-static-'));
    await writeFile(path.join(staticRoot, 'admin.css'), 'body { color: red; }');
    await writeFile(path.join(staticRoot, 'admin.html'), '<head></head><body></body>');
    const server = createWebServer({ staticRoot, adminHandler: async () => false });
    t.after(async () => {
        await closeHttpServer(server);
        await rm(staticRoot, { recursive: true, force: true });
    });
    const baseUrl = await listen(server);
    const url = baseUrl + '/admin.css';
    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    const etag = first.headers.get('etag');
    assert.ok(etag);
    assert.equal(await first.text(), 'body { color: red; }');
    const unchanged = await fetch(url, { headers: { 'If-None-Match': etag } });
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), '');
    const strongValidator = await fetch(url, { headers: { 'If-None-Match': etag.slice(2) } });
    assert.equal(strongValidator.status, 304);
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('etag'), etag);
    assert.equal(await head.text(), '');
    await writeFile(path.join(staticRoot, 'admin.css'), 'body { color: green; }');
    const changed = await fetch(url, { headers: { 'If-None-Match': etag } });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get('etag'), etag);
    assert.equal(await changed.text(), 'body { color: green; }');
    const html = await fetch(baseUrl + '/admin', { headers: { 'If-None-Match': '*' } });
    assert.equal(html.status, 200);
    assert.equal(html.headers.get('cache-control'), 'no-store');
    assert.equal(html.headers.get('etag'), null);
    await html.text();
    const ready = await fetch(baseUrl + '/readyz');
    assert.equal(ready.headers.get('cache-control'), 'no-store');
    assert.equal(ready.headers.get('etag'), null);
    await ready.text();
});

test('static text assets are gzip-compressed when the client accepts it', async (t) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'reactus-gzip-'));
    t.after(() => rm(tempRoot, { recursive: true, force: true }));
    const body = `/* reactus */\n${'console.log("reactus admin");\n'.repeat(200)}`;
    await writeFile(path.join(tempRoot, 'admin.css'), body, 'utf8');
    await writeFile(path.join(tempRoot, 'robots.txt'), 'User-agent: *\n', 'utf8');

    const server = createWebServer({ staticRoot: tempRoot, adminHandler: async () => false });
    t.after(() => closeHttpServer(server));
    const baseUrl = await listen(server);
    const { request } = await import('node:http');
    const { gunzipSync } = await import('node:zlib');

    const get = (pathname, headers = {}) => new Promise((resolve, reject) => {
        const req = request(`${baseUrl}${pathname}`, { headers }, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
    });

    const gz = await get('/admin.css', { 'Accept-Encoding': 'gzip, br' });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(gz.headers.vary, 'Accept-Encoding');
    assert.ok(gz.body.length < Buffer.byteLength(body) / 4);
    assert.equal(gunzipSync(gz.body).toString('utf8'), body);

    const again = await get('/admin.css', { 'Accept-Encoding': 'gzip', 'If-None-Match': gz.headers.etag });
    assert.equal(again.status, 304);

    const plain = await get('/admin.css', { 'Accept-Encoding': 'identity' });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.notEqual(plain.headers.etag, gz.headers.etag);
    assert.equal(plain.body.toString('utf8'), body);

    const refused = await get('/admin.css', { 'Accept-Encoding': 'gzip;q=0' });
    assert.equal(refused.headers['content-encoding'], undefined);

    const tiny = await get('/robots.txt', { 'Accept-Encoding': 'gzip' });
    assert.equal(tiny.headers['content-encoding'], undefined);
    assert.equal(tiny.body.toString('utf8'), 'User-agent: *\n');
});
