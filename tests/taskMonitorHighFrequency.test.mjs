import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const taskMonitorPath = new URL('../src/lib/taskMonitor.js', import.meta.url);

test('one-minute draw/start loop does not perform housekeeping REST validation', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const high = source.slice(source.indexOf('async function runHighFrequencyTasks'), source.indexOf('async function runRecentGiveawayCheck'));
    assert.equal((high.match(/get\.dueGiveaways\(now\)/g) || []).length, 1);
    assert.match(high, /await checkFinishedGiveaways\(client, dueGiveaways, now\);/);
    assert.match(high, /await checkScheduledGiveaways\(client\);/);
    assert.doesNotMatch(high, /checkRecentGiveawayButtons/);
    assert.match(source, /intervalMs: 5 \* 60 \* 1000, offsetMs: 35_000, run: runRecentGiveawayCheck/);
});

test('five-minute check only fetches recently posted giveaways, not every running one', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const check = source.slice(source.indexOf('async function runRecentGiveawayCheck'), source.indexOf('const MONITOR_TASKS') > 0 ? source.indexOf('const MONITOR_TASKS') : undefined);
    assert.match(check, /get\.giveawaysPostedBetween\(start, end\)/);
    assert.doesNotMatch(source, /giveawaysForValidation|validateActiveGiveaways|validation_fails \+ 1/);
});

test('periodic giveaway reads select only the rows and columns needed by each task', async () => {
    const source = await readFile(taskMonitorPath, 'utf8');
    const settings = await readFile(new URL('../src/lib/settingsCache.js', import.meta.url), 'utf8');
    assert.match(settings, /SELECT message_id, end_time FROM giveaways WHERE status = 'RUNNING' AND end_time <= \$1/);
    assert.match(settings, /SELECT message_id, channel_id FROM giveaways\s+WHERE status = 'RUNNING' AND end_time > NOW\(\)/);
    assert.match(settings, /FROM scheduled_giveaways WHERE start_time <= \$1 OR start_time IS NULL/);
    assert.match(source, /getDue = get\.dueScheduledGiveaways/);
    assert.match(source, /get\.giveawaysPostedBetween\(start, end\)/);
});
