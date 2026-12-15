import assert from 'node:assert/strict';
import test from 'node:test';

import {
    claimFinishedGiveaway,
    completeClaimedGiveaway,
    failClaimedGiveaway,
    pickRandomWinners,
    recoverStaleGiveawayClaims,
} from '../src/lib/giveawayLifecycle.js';

test('claimFinishedGiveaway atomically claims only a due running giveaway', async () => {
    const calls = [];
    const giveaway = { message_id: 'message-1', status: 'ENDING', participants: ['user-1'] };
    const pool = {
        async query(sql, params) {
            calls.push({ sql, params });
            return { rows: [giveaway] };
        },
    };

    const result = await claimFinishedGiveaway(pool, 'message-1');

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, ['message-1']);
    assert.match(calls[0].sql, /SET status = 'ENDING'/);
    assert.match(calls[0].sql, /status = 'RUNNING'/);
    assert.match(calls[0].sql, /end_time <= NOW\(\)/);
    assert.equal(result, giveaway);
});

test('claimFinishedGiveaway returns null when another worker already claimed it', async () => {
    const pool = { async query() { return { rows: [] }; } };

    assert.equal(await claimFinishedGiveaway(pool, 'message-1'), null);
});

test('completeClaimedGiveaway completes only an active claim', async () => {
    const calls = [];
    const pool = { async query(sql, params) { calls.push({ sql, params }); return { rowCount: 1 }; } };

    await completeClaimedGiveaway(pool, 'message-1', ['winner-1']);

    assert.deepEqual(calls[0].params, [['winner-1'], 'message-1']);
    assert.match(calls[0].sql, /SET status = 'ENDED'/);
    assert.match(calls[0].sql, /status = 'ENDING'/);
});

test('failClaimedGiveaway fails only an active claim', async () => {
    const calls = [];
    const pool = { async query(sql, params) { calls.push({ sql, params }); return { rowCount: 1 }; } };

    await failClaimedGiveaway(pool, 'message-1');

    assert.deepEqual(calls[0].params, ['message-1']);
    assert.match(calls[0].sql, /SET status = 'ERRORED'/);
    assert.match(calls[0].sql, /status = 'ENDING'/);
});

test('recoverStaleGiveawayClaims retries interrupted claims after a safety window', async () => {
    const calls = [];
    const pool = { async query(sql) { calls.push(sql); return { rowCount: 1 }; } };

    await recoverStaleGiveawayClaims(pool);

    assert.match(calls[0], /SET status = 'RUNNING'/);
    assert.match(calls[0], /status = 'ENDING'/);
    assert.match(calls[0], /INTERVAL '15 minutes'/);
});

test('pickRandomWinners selects unique winners via Fisher-Yates without mutating input', () => {
    const original = ['u1', 'u2', 'u3', 'u4', 'u5'];
    const winners = pickRandomWinners(original, 3);
    assert.deepEqual(original, ['u1', 'u2', 'u3', 'u4', 'u5']);
    assert.equal(winners.length, 3);
    assert.equal(new Set(winners).size, 3);
    assert.equal(winners.every(id => original.includes(id)), true);

    assert.deepEqual(pickRandomWinners(original, 0), []);
    assert.equal(pickRandomWinners(original, 10).length, 5);
    assert.deepEqual(pickRandomWinners([], 2), []);
});
