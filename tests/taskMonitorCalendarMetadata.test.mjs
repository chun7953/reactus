import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { reportCalendarDeliveryFailure } from '../src/lib/taskMonitor.js';

const monitorPath = new URL('../src/lib/taskMonitor.js', import.meta.url);

test('calendar monitor resolves recurring metadata before mentions and guild-scoped images', async () => {
    const source = await readFile(monitorPath, 'utf8');
    assert.match(source, /resolveCalendarEventPrivateProperties/);
    assert.match(source, /masterMetadataCache = new Map\(\)/);
    assert.match(source, /eventMentionTokens\(privateProperties, monitor\.mention_role\)/);
    assert.match(source, /eventImageFile\(privateProperties, monitor\.guild_id\)/);
});

test('a post Discord permanently rejects is reported once, and a transient failure is not', () => {
    const notices = [];
    const target = { title: 'お知らせ', monitor: { guild_id: '1', channel_id: '2' } };
    const report = (code, deliveryKey) => reportCalendarDeliveryFailure(
        Object.assign(new Error('rejected'), { code }), { ...target, deliveryKey }, notice => notices.push(notice),
    );
    report('ECONNRESET', 'a');
    assert.equal(notices.length, 0);
    report(50035, 'a');
    report(50035, 'a');
    report(50013, 'b');
    assert.equal(notices.length, 2);
    assert.equal(notices[0].fields[0].value, 'お知らせ');
});

test('calendar monitor does not record expired events before confirming their route', async () => {
    const source = await readFile(monitorPath, 'utf8');
    const monitor = source.slice(source.indexOf('async function checkCalendarEvents'), source.indexOf('export async function checkFinishedGiveaways'));
    assert.match(monitor, /const route = resolveMonitorRoute\(event, monitor, monitors, privateProperties\);\s*if \(!route\) continue;[\s\S]{0,300}if \(route\.type === 'giveaway' && eventEndTime <= now\) \{\s*await recordNotification\(pool, notificationKey\);/);
    assert.ok(monitor.indexOf('if (!route) continue;') < monitor.indexOf('await recordNotification(pool, notificationKey)'));
    assert.doesNotMatch(monitor, /DELETE FROM notified_events/);
});
