import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('production container runs Node directly so Fly signals reach the bot', async () => {
    const dockerfile = await readFile('Dockerfile', 'utf8');

    assert.match(dockerfile, /^CMD \["node", "src\/index\.js"\]$/m);
    assert.doesNotMatch(dockerfile, /^CMD \["npm", "start"\]$/m);
});

test('Fly checks application readiness instead of only accepting a TCP connection', async () => {
    const config = await readFile('fly.toml', 'utf8');

    assert.match(config, /^\[\[http_service\.checks\]\]$/m);
    assert.match(config, /^\s*path = "\/readyz"$/m);
    assert.doesNotMatch(config, /^\[\[tcp_checks\]\]$/m);
});

test('a deploy requires the browser tests and a verified database connection', async () => {
    const [config, deploy, e2e] = await Promise.all([
        readFile('fly.toml', 'utf8'),
        readFile('.github/workflows/fly-deploy.yml', 'utf8'),
        readFile('.github/workflows/admin-e2e.yml', 'utf8'),
    ]);

    assert.match(config, /^\[deploy\]\n\s*release_command = "node scripts\/check-database\.mjs"$/m);
    assert.match(deploy, /admin-browser:\n[^\n]*\n\s*uses: \.\/\.github\/workflows\/admin-e2e\.yml/);
    assert.match(deploy, /deploy:\n[^\n]*\n\s*needs: admin-browser/);
    assert.match(e2e, /^\s*workflow_call:$/m);
});
