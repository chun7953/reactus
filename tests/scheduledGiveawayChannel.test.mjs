import assert from 'node:assert/strict';
import test from 'node:test';

import { checkScheduledGiveaways } from '../src/lib/taskMonitor.js';

async function run(fetchChannel, startMinutesAgo = 1) {
    const deleted = [];
    const notices = [];
    const delivered = [];
    const scheduled = {
        id: 7, guild_id: '1', giveaway_channel_id: '2', prize: '景品', winner_count: 1,
        duration_hours: 1, start_time: new Date(Date.now() - startMinutesAgo * 60_000),
    };
    const originalError = console.error;
    console.error = () => {};
    try {
        await checkScheduledGiveaways({ channels: { fetch: fetchChannel } }, {
            getDue: async () => [scheduled],
            getPool: async () => ({ query: async (sql, [id]) => { deleted.push(id); } }),
            deliverItem: async item => delivered.push(item.slot),
            notify: notice => notices.push(notice),
        });
    } finally {
        console.error = originalError;
    }
    return { deleted, notices, delivered };
}

const failWith = error => async () => { throw Object.assign(new Error('fetch failed'), error); };

test('a temporary channel lookup failure keeps the scheduled giveaway for the next run', async () => {
    for (const error of [{ status: 503 }, { code: 'ETIMEDOUT' }, { code: 50001 }]) {
        assert.deepEqual(await run(failWith(error)), { deleted: [], notices: [], delivered: [] });
    }
});

test('a deleted channel or a missed start cancels the reservation with a notice', async () => {
    for (const result of [await run(failWith({ code: 10003 })), await run(async () => ({ id: '2' }), 61)]) {
        assert.deepEqual(result.deleted, [7]);
        assert.equal(result.notices.length, 1);
        assert.deepEqual(result.delivered, []);
    }
});

test('an available channel starts the giveaway and clears the reservation', async () => {
    assert.deepEqual(await run(async () => ({ id: '2' })), { deleted: [7], notices: [], delivered: ['prize:0'] });
});
