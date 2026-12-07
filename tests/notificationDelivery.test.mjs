import assert from 'node:assert/strict';
import test from 'node:test';

import { recordNotification, loadRecordedNotifications } from '../src/lib/notificationDelivery.js';

test('recorded notification keys are fetched once, preserving legacy and scoped keys', async () => {
    let queries = 0;
    const pool = { async query(sql, values) {
        queries += 1;
        assert.match(sql, /SELECT event_id FROM notified_events WHERE event_id = ANY/);
        assert.deepEqual(values, [['raw', 'guild:scoped', 'new']]);
        return { rows: [{ event_id: 'raw' }, { event_id: 'guild:scoped' }] };
    } };
    assert.deepEqual(await loadRecordedNotifications(pool, ['raw', 'guild:scoped', 'raw', 'new']), new Set(['raw', 'guild:scoped']));
    assert.deepEqual(await loadRecordedNotifications(pool, []), new Set());
    assert.equal(queries, 1);
});


test('event completion recording is idempotent', async () => {
    const calls = [];
    const pool = { async query(sql, values) { calls.push({ sql, values }); } };
    await recordNotification(pool, 'event-1');
    assert.match(calls[0].sql, /INSERT INTO notified_events .*ON CONFLICT .*DO NOTHING/);
    assert.deepEqual(calls[0].values, ['event-1']);
});
