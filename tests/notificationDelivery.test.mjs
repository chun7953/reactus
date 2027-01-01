import assert from 'node:assert/strict';
import test from 'node:test';

import { recordNotification, loadRecordedNotifications } from '../src/lib/notificationDelivery.js';

test('recorded notification keys are fetched once, preserving legacy and scoped keys', async () => {
    let queries = 0;
    const at = new Date('2026-12-31T00:00:00Z');
    const pool = { async query(sql, values) {
        queries += 1;
        assert.match(sql, /SELECT event_id, notified_at FROM notified_events WHERE event_id = ANY/);
        assert.deepEqual(values, [['raw', 'guild:scoped', 'new']]);
        return { rows: [{ event_id: 'raw', notified_at: at }, { event_id: 'guild:scoped', notified_at: at.toISOString() }] };
    } };
    assert.deepEqual(await loadRecordedNotifications(pool, ['raw', 'guild:scoped', 'raw', 'new']), new Map([['raw', at], ['guild:scoped', at]]));
    assert.deepEqual(await loadRecordedNotifications(pool, []), new Map());
    assert.equal(queries, 1);
});


test('event completion recording keeps the latest time', async () => {
    const calls = [];
    const pool = { async query(sql, values) { calls.push({ sql, values }); } };
    await recordNotification(pool, 'event-1');
    assert.match(calls[0].sql, /INSERT INTO notified_events .*ON CONFLICT .*DO UPDATE SET notified_at/);
    assert.deepEqual(calls[0].values, ['event-1']);
});
