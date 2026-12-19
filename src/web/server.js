import http from 'http';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import config from '../config.js';
import { createAdminHandler } from './adminHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicPath = path.resolve(__dirname, '..', '..', 'public');
const publicRootFiles = new Set([
    '/privacy.html',
    '/terms.html',
    '/reference.html',
    '/discord-scheduled-posts.html',
    '/discord-google-calendar.html',
    '/discord-giveaway-bot.html',
    '/robots.txt',
    '/sitemap.xml',
    '/llms.txt',
    '/llms-full.txt',
    '/5d09339110e16b9e2adf4cdb54aad9c1.txt',
]);
const adminAssetVersion = encodeURIComponent(
    process.env.FLY_IMAGE_REF || process.env.GITHUB_SHA || `boot-${Date.now()}`,
);

function sendJson(req, res, statusCode, body) {
    const content = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
}

function safeStaticPath(root, requestPath) {
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(requestPath);
    } catch {
        return null;
    }

    const candidate = path.resolve(root, decodedPath.replace(/^\/+/, ''));
    return candidate.startsWith(`${root}${path.sep}`) ? candidate : null;
}

const gzip = promisify(zlib.gzip);
const COMPRESSIBLE_EXTENSIONS = new Set(['.css', '.js', '.html', '.txt', '.xml']);
const MIN_COMPRESS_BYTES = 1024;
// Static files only change between deployments, so each revalidated asset is
// compressed once per (path, validator) instead of on every request.
const gzipCache = new Map();
const GZIP_CACHE_MAX_ENTRIES = 64;

export function acceptsGzip(acceptEncoding) {
    return String(acceptEncoding || '')
        .split(',')
        .map(part => part.trim().split(';'))
        .some(([coding, ...params]) => {
            const name = coding.trim().toLowerCase();
            if (name !== 'gzip' && name !== '*') return false;
            const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
            return !q || Number(q.slice(2)) > 0;
        });
}

async function gzipPayload(payload, cacheKey) {
    if (cacheKey && gzipCache.has(cacheKey)) return gzipCache.get(cacheKey);
    const compressed = await gzip(payload);
    if (cacheKey) {
        if (gzipCache.size >= GZIP_CACHE_MAX_ENTRIES) {
            gzipCache.delete(gzipCache.keys().next().value);
        }
        gzipCache.set(cacheKey, compressed);
    }
    return compressed;
}

function staticCacheControl(filePath) {
    const base = path.basename(filePath || '');
    if (filePath?.endsWith('.html')) return 'no-store';
    if (base.startsWith('admin')) return 'no-cache';
    return 'public, max-age=300';
}

async function versionAdminHtml(content, filePath) {
    if (path.basename(filePath || '') !== 'admin.html') return content;

    const assetQuery = `?v=${adminAssetVersion}`;
    const adminRoot = path.dirname(filePath);
    const hasBundle = await fs.promises.access(path.join(adminRoot, 'admin.bundle.js'))
        .then(() => true, () => false);
    const noScript = '<noscript><style>#startupShell{display:none!important}#loginRequired{display:block!important}</style><section class="panel"><h2>JavaScriptを有効にしてください</h2><p>Reactus管理画面の利用にはJavaScriptが必要です。</p></section></noscript>';
    const enhancementSrc = hasBundle
        ? `/admin-enhancements.bundle.js${assetQuery}`
        : `/admin-enhancements-entry.js${assetQuery}`;
    const enhancementBoot = `<script>window.__reactusAdminEnhancementSrc=${JSON.stringify(enhancementSrc)};window.__reactusAdminEnhancementModule=${hasBundle ? 'false' : 'true'};</script>`;

    let html = content.toString('utf8')
        .replace('</head>', `${noScript}${enhancementBoot}</head>`)
        .replace(/href="\/admin\.css"/g, `href="/admin.css${assetQuery}"`);

    if (hasBundle) {
        html = html
            .replace(/\s*<script type="module" src="\/admin-entry\.js"><\/script>/g, '')
            .replace('</body>', `  <script src="/admin.bundle.js${assetQuery}"></script>\n</body>`);
    } else {
        html = html.replace(
            /src="\/admin-entry\.js"/g,
            `src="/admin-entry.js${assetQuery}"`,
        );
    }

    return Buffer.from(html, 'utf8');
}

async function serveFile(req, res, filePath, contentType) {
    if (!filePath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
    }

    const file = await fs.promises.open(filePath, 'r').catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    });
    if (!file) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
    }

    try {
        const stat = await file.stat();
        if (!stat.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
        }
        const cacheControl = staticCacheControl(filePath);
        const headers = {
            'Content-Type': contentType,
            'Cache-Control': cacheControl,
            'X-Content-Type-Options': 'nosniff',
        };
        const compressible = COMPRESSIBLE_EXTENSIONS.has(path.extname(filePath));
        const useGzip = compressible && acceptsGzip(req.headers['accept-encoding']);
        if (compressible) headers.Vary = 'Accept-Encoding';
        let cacheKey = null;
        // The image/boot version keeps validators from crossing deployments.
        // Weak validators are sufficient for GET/HEAD revalidation.
        if (cacheControl !== 'no-store') {
            const etag = `W/"${adminAssetVersion}-${stat.size}-${stat.mtimeMs}-${stat.ino}${useGzip ? '-gz' : ''}"`;
            headers.ETag = etag;
            cacheKey = `${filePath}\0${etag}`;
            const validators = String(req.headers['if-none-match'] || '').split(',').map(value => value.trim());
            if (validators.some(value => value === '*' || value === etag || value === etag.slice(2))) {
                res.writeHead(304, headers);
                res.end();
                return;
            }
        }
        // HEAD and matching conditional requests must not load file contents.
        if (req.method === 'HEAD') {
            if (useGzip && stat.size >= MIN_COMPRESS_BYTES) headers['Content-Encoding'] = 'gzip';
            res.writeHead(200, headers);
            res.end();
            return;
        }
        let payload = await versionAdminHtml(await file.readFile(), filePath);
        if (useGzip && Buffer.byteLength(payload) >= MIN_COMPRESS_BYTES) {
            payload = await gzipPayload(payload, cacheKey);
            headers['Content-Encoding'] = 'gzip';
        }
        res.writeHead(200, headers);
        res.end(payload);
    } finally {
        await file.close();
    }
}

function getContentType(filePath) {
    switch (path.extname(filePath)) {
        case '.css': return 'text/css; charset=utf-8';
        case '.js': return 'application/javascript; charset=utf-8';
        case '.png': return 'image/png';
        case '.ico': return 'image/x-icon';
        case '.html': return 'text/html; charset=utf-8';
        case '.txt': return 'text/plain; charset=utf-8';
        case '.xml': return 'application/xml; charset=utf-8';
        default: return 'application/octet-stream';
    }
}

export function createWebServer({
    getStatus = () => ({ status: 'ok', ready: true }),
    staticRoot = publicPath,
    client = null,
    adminHandler = null,
} = {}) {
    const handleAdmin = adminHandler || createAdminHandler({ client });

    return http.createServer((req, res) => {
        void (async () => {
            const requestUrl = new URL(req.url, 'http://localhost');
            const pathname = requestUrl.pathname;

            if (await handleAdmin(req, res, requestUrl)) return;

            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405, {
                    'Content-Type': 'text/plain; charset=utf-8',
                    Allow: 'GET, HEAD',
                });
                res.end('Method Not Allowed');
                return;
            }

            if (pathname === '/healthz' || pathname === '/readyz') {
                const status = getStatus();
                const statusCode = pathname === '/readyz' && !status.ready ? 503 : 200;
                sendJson(req, res, statusCode, status);
                return;
            }

            if (pathname === '/') {
                await serveFile(req, res, path.join(staticRoot, 'index.html'), 'text/html; charset=utf-8');
            } else if (pathname === '/admin' || pathname === '/admin/') {
                await serveFile(req, res, path.join(staticRoot, 'admin.html'), 'text/html; charset=utf-8');
            } else if (['/admin.css', '/admin.js', '/admin-entry.js', '/admin-enhancements-entry.js', '/admin-polyfills.js', '/admin.bundle.js', '/admin-enhancements.bundle.js'].includes(pathname)) {
                const filePath = safeStaticPath(staticRoot, pathname);
                await serveFile(req, res, filePath, getContentType(filePath || ''));
            } else if (pathname.startsWith('/common/') || pathname.startsWith('/images/')) {
                const filePath = safeStaticPath(staticRoot, pathname);
                await serveFile(req, res, filePath, getContentType(filePath || ''));
            } else if (publicRootFiles.has(pathname)) {
                const filePath = safeStaticPath(staticRoot, pathname);
                await serveFile(req, res, filePath, getContentType(filePath || ''));
            } else if (pathname === '/interactions') {
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(req.method === 'HEAD' ? undefined : 'Reactus bot is running. This window can be closed.');
            } else {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Not Found');
            }
        })().catch((error) => {
            console.error('[WebServer] request failed:', error);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            }
            res.end('Server Error');
        });
    });
}

export function startServer({
    getStatus,
    port = config.web.port,
    host = '0.0.0.0',
    logger = console,
    client = null,
} = {}) {
    const server = createWebServer({ getStatus, client });
    server.listen(port, host, () => {
        logger.log(`Server is running on http://${host}:${port}`);
    });
    return server;
}
