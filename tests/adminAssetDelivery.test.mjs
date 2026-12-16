import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeHttpServer } from '../src/lib/gracefulShutdown.js';
import { createWebServer } from '../src/web/server.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('production web server serves unbundled admin HTML and versioned ESM assets with revalidation headers', async (t) => {
  const server = createWebServer();
  t.after(() => closeHttpServer(server));
  const baseUrl = await listen(server);

  const page = await fetch(`${baseUrl}/admin`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

  const html = await page.text();
  const cssMatch = html.match(/href="(\/admin\.css\?v=[^"]+)"/);
  const entryMatch = html.match(/<script type="module" src="(\/admin-entry\.js\?v=[^"]+)"><\/script>/);
  const enhancementMatch = html.match(/window\.__reactusAdminEnhancementSrc="(\/admin-enhancements-entry\.js\?v=[^"]+)";window\.__reactusAdminEnhancementModule=true;/);

  assert.ok(cssMatch, 'expected versioned admin.css link');
  assert.ok(entryMatch, 'expected versioned module admin-entry.js script');
  assert.ok(enhancementMatch, 'expected versioned module enhancement entry boot config');
  assert.match(html, /<noscript>/);

  for (const [assetPath, expectedType] of [
    [cssMatch[1], 'text/css; charset=utf-8'],
    [entryMatch[1], 'application/javascript; charset=utf-8'],
    [enhancementMatch[1], 'application/javascript; charset=utf-8'],
    ['/common/admin-delete-dialog.js', 'application/javascript; charset=utf-8'],
  ]) {
    const asset = await fetch(`${baseUrl}${assetPath}`);
    assert.equal(asset.status, 200, assetPath);
    assert.equal(asset.headers.get('content-type'), expectedType, assetPath);
    assert.equal(asset.headers.get('cache-control'), 'no-cache', assetPath);
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff', assetPath);
    assert.ok(asset.headers.get('etag'), assetPath);
  }
});

test('production web server switches /admin to classic IIFE bundles when esbuild outputs exist', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'reactus-bundle-server-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  await copyFile(path.join(publicDir, 'admin.html'), path.join(tempRoot, 'admin.html'));
  await copyFile(path.join(publicDir, 'admin.css'), path.join(tempRoot, 'admin.css'));
  await writeFile(path.join(tempRoot, 'admin.bundle.js'), '(() => { window.__coreBundleLoaded = true; })();\n', 'utf8');
  await writeFile(path.join(tempRoot, 'admin-enhancements.bundle.js'), '(() => { window.__enhancementsBundleLoaded = true; })();\n', 'utf8');

  const server = createWebServer({ staticRoot: tempRoot });
  t.after(() => closeHttpServer(server));
  const baseUrl = await listen(server);

  const page = await fetch(`${baseUrl}/admin`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();

  const bundleMatch = html.match(/<script src="(\/admin\.bundle\.js\?v=[^"]+)"><\/script>/);
  const enhancementMatch = html.match(/window\.__reactusAdminEnhancementSrc="(\/admin-enhancements\.bundle\.js\?v=[^"]+)";window\.__reactusAdminEnhancementModule=false;/);

  assert.ok(bundleMatch, 'expected versioned classic admin.bundle.js script');
  assert.ok(enhancementMatch, 'expected versioned classic enhancement bundle boot config');
  assert.doesNotMatch(html, /admin-entry\.js/);

  for (const [bundlePath, expectedText] of [
    [bundleMatch[1], '__coreBundleLoaded'],
    [enhancementMatch[1], '__enhancementsBundleLoaded'],
  ]) {
    const response = await fetch(`${baseUrl}${bundlePath}`);
    assert.equal(response.status, 200, bundlePath);
    assert.equal(response.headers.get('content-type'), 'application/javascript; charset=utf-8', bundlePath);
    assert.equal(response.headers.get('cache-control'), 'no-cache', bundlePath);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', bundlePath);
    assert.ok(response.headers.get('etag'), bundlePath);
    assert.match(await response.text(), new RegExp(expectedText), bundlePath);
  }
});
