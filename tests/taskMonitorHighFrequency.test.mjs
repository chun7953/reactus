import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const taskMonitorPath = new URL('../src/lib/taskMonitor.js', import.meta.url);

test('one-minute draw/start loop does not perform housekeeping REST validation', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const high = source.slice(source.indexOf('async function runHighFrequencyTasks'), source.indexOf('async function runGiveawayValidation'));
    assert.equal((high.match(/get\.allActiveGiveaways\(\)/g) || []).length, 1);
    assert.match(high, /await checkFinishedGiveaways\(client, activeGiveaways, now\);/);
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
