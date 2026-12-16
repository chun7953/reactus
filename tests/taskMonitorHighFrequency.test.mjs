import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const taskMonitorPath = new URL('../src/lib/taskMonitor.js', import.meta.url);

test('one-minute draw/start loop does not perform housekeeping REST validation', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const high = source.slice(source.indexOf('async function runHighFrequencyTasks'), source.indexOf('async function runGiveawayValidation'));
    assert.equal((high.match(/get\.dueGiveaways\(now\)/g) || []).length, 1);
    assert.match(high, /await checkFinishedGiveaways\(client, dueGiveaways, now\);/);
    assert.match(high, /await checkScheduledGiveaways\(client\);/);
    assert.doesNotMatch(high, /validateActiveGiveaways/);
    assert.match(source, /intervalMs: 5 \* 60 \* 1000, offsetMs: 35_000, run: runGiveawayValidation/);
});

test('validation only counts confirmed Discord not-found and cannot overwrite an ending giveaway', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const validation = source.slice(source.indexOf('async function validateActiveGiveaways'), source.indexOf('async function cleanupOldGiveaways'));
    assert.doesNotMatch(validation, /\.catch\(\(\) => null\)/);
    assert.match(validation, /error\.code === 10003 \|\| error\.code === 10008/);
    assert.match(validation, /status = CASE WHEN validation_fails \+ 1 >= 3 THEN 'ERRORED' ELSE status END/);
    assert.match(validation, /status = 'RUNNING' AND end_time > NOW\(\)/);
});

test('periodic giveaway reads select only the rows and columns needed by each task', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const settings = await readFile(new URL('../src/lib/settingsCache.js', import.meta.url), 'utf8');
    assert.match(settings, /SELECT message_id, end_time FROM giveaways WHERE status = 'RUNNING' AND end_time <= \$1/);
    assert.match(settings, /SELECT message_id, channel_id, validation_fails FROM giveaways WHERE status = 'RUNNING' AND end_time > \$1/);
    assert.match(settings, /FROM scheduled_giveaways WHERE start_time <= \$1 OR start_time IS NULL/);
    assert.match(source, /get\.dueScheduledGiveaways\(now\)/);
    assert.match(source, /get\.giveawaysForValidation\(now\)/);
});
