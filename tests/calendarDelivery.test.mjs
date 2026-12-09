import assert from 'node:assert/strict';
import test from 'node:test';

import {
    calendarDeliveryId,
    calendarDeliveryMarker,
    calendarPostPayload,
    isCalendarDeliveryMarkerEmbed,
    deliverCalendarItem,
    findExistingCalendarMessage,
    reconcileCalendarDeliveryMarkers,
} from '../src/lib/calendarDelivery.js';

const EPOCH = 1420070400000;
const startTime = new Date('2026-11-06T12:00:00Z');
let snowflakeSequence = 0n;

function newSnowflake(timestamp = Date.now()) {
    snowflakeSequence += 1n;
    return (((BigInt(timestamp) - BigInt(EPOCH)) << 22n) + snowflakeSequence).toString();
}

function fakePool() {
    const claims = new Map();
    const state = { now: Date.now(), claims, recordedGiveaways: new Set(), failGiveawayInsert: false };
    return {
        state,
        async query(sql, params) {
            const key = params?.[0];
            if (sql.includes('INSERT INTO calendar_giveaway_posts')) {
                if (claims.has(key)) return { rows: [], rowCount: 0 };
                const claimed_at = new Date(state.now);
                const claim_token = params[3];
                claims.set(key, { status: 'CLAIMED', message_id: null, claimed_at, claim_token });
                return { rows: [{ claim_token }], rowCount: 1 };
            }
            if (sql.includes('UPDATE calendar_giveaway_posts') && sql.includes('SET claimed_at')) {
                const claim = claims.get(key);
                if (!claim || claim.status !== 'CLAIMED' || state.now - claim.claimed_at.getTime() < 300_000) {
                    return { rows: [], rowCount: 0 };
                }
                claim.claimed_at = new Date(state.now);
                claim.claim_token = params[3];
                return { rows: [{ claim_token: claim.claim_token }], rowCount: 1 };
            }
            if (sql.includes('SELECT status, message_id FROM calendar_giveaway_posts')) {
                const claim = claims.get(key);
                return { rows: claim ? [claim] : [], rowCount: claim ? 1 : 0 };
            }
            if (sql.includes("SET status = 'POSTED'")) {
                const claim = claims.get(key);
                if (!claim || claim.status !== 'CLAIMED' || claim.claim_token !== params[2]) {
                    return { rows: [], rowCount: 0 };
                }
                if (state.failFinalize) throw new Error('finalize interrupted');
                claim.status = 'POSTED';
                claim.message_id = params[1];
                claim.markerPending = Boolean(params[3]);
                return { rows: [{ message_id: params[1] }], rowCount: 1 };
            }
            if (sql.includes('SET marker_cleanup_due_at = NULL')) {
                const claim = claims.get(key);
                assert.equal(claim.status, 'POSTED');
                assert.equal(claim.message_id, params[1]);
                claim.markerPending = false;
                return { rows: [], rowCount: 1 };
            }
            if (sql.includes('SELECT delivery_id, guild_id, channel_id, message_id')) {
                assert.deepEqual(params, [['guild-1']]);
                return { rows: [...claims].filter(([, c]) => c.status === 'POSTED' && c.markerPending)
                    .map(([delivery_id, c]) => ({ delivery_id, guild_id: 'guild-1', channel_id: 'channel-1', message_id: c.message_id })) };
            }
            if (sql.includes("SET marker_cleanup_due_at = NOW() + INTERVAL '10 minutes'")) {
                state.deferred = key;
                return { rows: [], rowCount: 1 };
            }
            if (sql.includes('INSERT INTO giveaways')) {
                if (state.failGiveawayInsert) throw new Error('database interrupted after Discord send');
                state.recordedGiveaways.add(params[0]);
                return { rowCount: 1, rows: [] };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };
}

function fakeChannel() {
    const sent = [];
    const state = { sendGate: null, failFetch: false };
    const channel = {
        guildId: 'guild-1',
        id: 'channel-1',
        client: { user: { id: 'bot-1' } },
        state, sent,
        async send(payload) {
            if (state.sendGate) await state.sendGate;
            const message = {
                id: newSnowflake(),
                author: { id: 'bot-1' },
                createdTimestamp: Date.now(),
                embeds: payload.embeds,
                content: payload.content,
                nonce: payload.nonce,
                enforceNonce: payload.enforceNonce,
                async edit(updated) {
                    if (state.failEdit) throw new Error('edit unavailable');
                    if (!state.ignoreEdit) message.embeds = updated.embeds;
                    return message;
                },
            };
            sent.push(message);
            if (state.failAfterSend) throw new Error('Discord response timed out after acceptance');
            return message;
        },
        messages: {
            async fetch({ limit, before, message } = {}) {
                if (state.failFetch) throw new Error('Discord history unavailable');
                if (message) return sent.find(m => m.id === message);
                const filtered = sent.filter(m => !before || BigInt(m.id) < BigInt(before));
                filtered.sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
                return new Map(filtered.slice(0, limit || 100).map(m => [m.id, m]));
            },
        },
    };
    return channel;
}

function options(pool, channel, slot = 'prize:0', overrides = {}) {
    return {
        pool,
        channel,
        notificationKey: 'calendar:guild-1:channel-1:event-20261106',
        slot,
        startTime,
        buildPayload: marker => ({ embeds: [{ footer: { text: marker }, description: '抽選テスト' }] }),
        onMessage: message => pool.query('INSERT INTO giveaways', [message.id]),
        onPosted: async (message, marker) => message.edit({
            embeds: [{ footer: { text: `メッセージID: ${message.id} | ${marker}` } }],
        }),
        ...overrides,
    };
}

test('one logical prize posts only once across monitor runs', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const args = options(pool, channel);

    const first = await deliverCalendarItem(args);
    const second = await deliverCalendarItem(args);
    assert.equal(first.skipped, false);
    assert.equal(second.skipped, true);
    assert.equal(second.messageId, first.messageId);
    assert.equal(channel.sent.length, 1);
    assert.equal(pool.state.recordedGiveaways.size, 1);
    assert.equal(channel.sent[0].enforceNonce, true);
    assert.equal(channel.sent[0].nonce.length, 24);
    assert.match(channel.sent[0].embeds[0].footer.text, /Reactus投稿:/);
});

test('concurrent monitor attempts cannot both send a claimed prize', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    let unblock;
    channel.state.sendGate = new Promise(resolve => { unblock = resolve; });

    const pending = deliverCalendarItem(options(pool, channel));
    // Wait for the first claim and pending send.
    while (!pool.state.claims.size) await new Promise(resolve => setImmediate(resolve));

    await assert.rejects(
        deliverCalendarItem(options(pool, channel)),
        /owned by another active attempt/,
    );
    unblock();
    await pending;
    assert.equal(channel.sent.length, 1);
});

test('recovery after a crash following Discord send reuses the posted message', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    pool.state.failGiveawayInsert = true;

    await assert.rejects(deliverCalendarItem(options(pool, channel)), /database interrupted/);
    assert.equal(channel.sent.length, 1);
    assert.equal(pool.state.claims.size, 1);

    pool.state.failGiveawayInsert = false;
    pool.state.now += 301_000;
    const recovered = await deliverCalendarItem(options(pool, channel));
    assert.equal(recovered.recovered, true);
    assert.equal(channel.sent.length, 1);
    assert.equal(pool.state.recordedGiveaways.size, 1);
    assert.equal([...pool.state.claims.values()][0].status, 'POSTED');
});

test('partial batch preserves its first posted prize on restart', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    await deliverCalendarItem(options(pool, channel, 'prize:0'));
    pool.state.failGiveawayInsert = true;
    await assert.rejects(deliverCalendarItem(options(pool, channel, 'prize:1')));
    pool.state.failGiveawayInsert = false;
    pool.state.now += 301_000;

    const first = await deliverCalendarItem(options(pool, channel, 'prize:0'));
    const second = await deliverCalendarItem(options(pool, channel, 'prize:1'));
    assert.equal(first.skipped, true);
    assert.equal(second.recovered, true);
    assert.equal(channel.sent.length, 2);
});

test('recovery fails closed when Discord history is inaccessible', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    pool.state.failGiveawayInsert = true;
    await assert.rejects(deliverCalendarItem(options(pool, channel)));
    pool.state.now += 301_000;
    channel.state.failFetch = true;

    await assert.rejects(deliverCalendarItem(options(pool, channel)), /history unavailable/);
    assert.equal(channel.sent.length, 1);
    assert.equal([...pool.state.claims.values()][0].status, 'CLAIMED');
});

test('a completed claim is not replayed after presentation update fails', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const logger = { warn() {} };
    const args = options(pool, channel, 'prize:0', {
        logger,
        onPosted() { throw new Error('Discord edit failed'); },
    });
    const first = await deliverCalendarItem(args);
    const second = await deliverCalendarItem(args);
    assert.equal(first.skipped, false);
    assert.equal(second.skipped, true);
    assert.equal(channel.sent.length, 1);
});

test('recovery marker is stable per item but differs between prizes', async () => {
    const id1 = calendarDeliveryId('calendar-event', 'prize:0');
    const id2 = calendarDeliveryId('calendar-event', 'prize:1');
    assert.notEqual(id1, id2);
    assert.equal(id1, calendarDeliveryId('calendar-event', 'prize:0'));
    assert.match(calendarDeliveryMarker(id1), new RegExp(id1));
});

test('history lookup does not mistake another prize for the claimed one', async () => {
    const channel = fakeChannel();
    await channel.send({ embeds: [{ footer: { text: calendarDeliveryMarker('other-delivery') } }] });
    assert.equal(await findExistingCalendarMessage(channel, 'wanted-delivery', startTime), null);
});

test('stale claim token cannot finalize a delivery after another worker takes ownership', async () => {
    const pool = fakePool();
    const id = 'delivery-fence-test';
    const firstToken = '11111111-1111-4111-8111-111111111111';
    const secondToken = '22222222-2222-4222-8222-222222222222';

    const first = await pool.query(
        'INSERT INTO calendar_giveaway_posts', [id, 'guild-1', 'channel-1', firstToken],
    );
    assert.equal(first.rows[0].claim_token, firstToken);

    pool.state.now += 301_000;
    const second = await pool.query(
        'UPDATE calendar_giveaway_posts SET claimed_at', [id, 'guild-1', 'channel-1', secondToken],
    );
    assert.equal(second.rows[0].claim_token, secondToken);

    const stale = await pool.query(
        "UPDATE calendar_giveaway_posts SET status = 'POSTED'",
        [id, 'old-message', firstToken],
    );
    assert.equal(stale.rowCount, 0);

    const fresh = await pool.query(
        "UPDATE calendar_giveaway_posts SET status = 'POSTED'",
        [id, 'new-message', secondToken],
    );
    assert.equal(fresh.rowCount, 1);
});


test('required activation runs after persistence and before delivery is finalized', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const args = options(pool, channel, 'prize:0', {
        onReady: async message => {
            assert.equal(pool.state.recordedGiveaways.has(message.id), true);
            assert.equal([...pool.state.claims.values()][0].status, 'CLAIMED');
        },
    });
    await deliverCalendarItem(args);
    assert.equal([...pool.state.claims.values()][0].status, 'POSTED');
});

test('activation failure remains recoverable without reposting or losing registration', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    let fail = true;
    let activations = 0;
    const args = options(pool, channel, 'prize:0', {
        onReady: async message => {
            assert.equal(pool.state.recordedGiveaways.has(message.id), true);
            activations++;
            if (fail) throw new Error('activation edit failed');
        },
    });
    await assert.rejects(deliverCalendarItem(args), /activation edit failed/);
    assert.equal([...pool.state.claims.values()][0].status, 'CLAIMED');
    assert.equal(channel.sent.length, 1);
    fail = false;
    pool.state.now += 301_000;
    assert.equal((await deliverCalendarItem(args)).recovered, true);
    assert.equal((await deliverCalendarItem(args)).skipped, true);
    assert.equal(channel.sent.length, 1);
    assert.equal(pool.state.recordedGiveaways.size, 1);
    assert.equal(activations, 2);
});


test('ordinary calendar post survives ambiguous Discord acceptance across monitor cycles', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const image = { attachment: Buffer.from('image'), name: 'image.png' };
    const args = options(pool, channel, 'post', {
        buildPayload: marker => calendarPostPayload(marker, 'same text', image),
        onMessage: undefined,
        onPosted: undefined,
    });
    channel.state.failAfterSend = true;
    await assert.rejects(deliverCalendarItem(args), /timed out after acceptance/);
    assert.equal(channel.sent.length, 1);
    assert.equal(channel.sent[0].enforceNonce, true);
    assert.equal(channel.sent[0].content, 'same text');
    assert.equal(isCalendarDeliveryMarkerEmbed(channel.sent[0].embeds[0]), true);
    channel.state.failAfterSend = false;
    pool.state.now += 600_000;
    assert.equal((await deliverCalendarItem(args)).recovered, true);
    assert.equal((await deliverCalendarItem(args)).skipped, true);
    assert.equal(channel.sent.length, 1);
    assert.deepEqual(channel.sent[0].embeds, []);
    assert.equal(channel.sent[0].content, 'same text');
    assert.equal([...pool.state.claims.values()][0].markerPending, false);
    await deliverCalendarItem({ ...args, notificationKey: 'different-event' });
    assert.equal(channel.sent.length, 2);
    assert.notEqual(channel.sent[0].nonce, channel.sent[1].nonce);
});

test('ordinary post finalizes before optional reactions and never repeats on reaction failure', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    let calls = 0;
    const args = options(pool, channel, 'post', {
        buildPayload: marker => calendarPostPayload(marker, 'body'),
        onMessage: undefined,
        logger: { warn() {} },
        onPosted() {
            calls++;
            assert.equal([...pool.state.claims.values()][0].status, 'POSTED');
            throw new Error('reaction unavailable');
        },
    });
    await deliverCalendarItem(args);
    assert.equal((await deliverCalendarItem(args)).skipped, true);
    assert.equal(calls, 1);
    assert.equal(channel.sent.length, 1);
});

test('plain post payload retains the attachment and recognizes only a footer-only delivery marker', () => {
    const image = { attachment: Buffer.from('image'), name: 'image.png' };
    const marker = calendarDeliveryMarker(calendarDeliveryId('event', 'post'));
    const payload = calendarPostPayload(marker, 'body', image);
    assert.deepEqual(payload.files, [image]);
    assert.equal(isCalendarDeliveryMarkerEmbed({ data: { type: 'rich', ...payload.embeds[0] } }), true);
    assert.equal(isCalendarDeliveryMarkerEmbed({ data: { type: 'rich', description: 'giveaway', ...payload.embeds[0] } }), false);
});

function cleanupClient(channel) {
    return {
        user: channel.client.user,
        guilds: { cache: new Map([['guild-1', {}]]) },
        channels: { async fetch(id) { assert.equal(id, channel.id); return channel; } },
    };
}

test('normal marker remains during failed durable finalization and is removed only after recovery', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const args = options(pool, channel, 'post', {
        buildPayload: marker => calendarPostPayload(marker, 'notice'),
        onMessage: undefined, onPosted: undefined,
    });
    pool.state.failFinalize = true;
    await assert.rejects(deliverCalendarItem(args), /finalize interrupted/);
    assert.equal(isCalendarDeliveryMarkerEmbed(channel.sent[0].embeds[0]), true);
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel));
    assert.equal(channel.sent[0].embeds.length, 1);
    pool.state.failFinalize = false;
    pool.state.now += 301_000;
    assert.equal((await deliverCalendarItem(args)).recovered, true);
    assert.deepEqual(channel.sent[0].embeds, []);
    assert.equal(channel.sent.length, 1);
});

test('cleanup edit failure preserves POSTED and housekeeping retries only the marker', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const logger = { warn() {} };
    const args = options(pool, channel, 'supplement', {
        buildPayload: marker => calendarPostPayload(marker, 'supplement'),
        onMessage: undefined, onPosted: undefined, logger,
    });
    channel.state.failEdit = true;
    await deliverCalendarItem(args);
    assert.equal([...pool.state.claims.values()][0].markerPending, true);
    assert.equal((await deliverCalendarItem(args)).skipped, true);
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel), logger);
    assert.ok(pool.state.deferred);
    channel.state.failEdit = false;
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel));
    assert.deepEqual(channel.sent[0].embeds, []);
    assert.equal(channel.sent[0].content, 'supplement');
    assert.equal([...pool.state.claims.values()][0].markerPending, false);
    assert.equal(channel.sent.length, 1);
});

test('backfill does not touch a giveaway, a foreign bot or a mismatched marker', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const args = options(pool, channel, 'prize:0', { onPosted: undefined });
    await deliverCalendarItem(args);
    const claim = [...pool.state.claims.values()][0];
    claim.markerPending = true; // legacy POSTED row
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel));
    assert.equal(channel.sent[0].embeds[0].description, '抽選テスト');
    assert.equal(claim.markerPending, false);
    claim.markerPending = true;
    channel.sent[0].author.id = 'foreign-bot';
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel), { warn() {} });
    assert.equal(claim.markerPending, true);
    channel.sent[0].author.id = 'bot-1';
    channel.sent[0].content = 'other';
    channel.sent[0].embeds = [{ footer: { text: calendarDeliveryMarker('a'.repeat(24)) } }];
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel));
    assert.equal(channel.sent[0].embeds.length, 1);
    assert.equal(claim.markerPending, false);
});

test('existing normal marker is removed without changing message content, attachments or reactions', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const args = options(pool, channel, 'post', {
        buildPayload: marker => calendarPostPayload(marker, 'body'),
        onMessage: undefined, onPosted: undefined,
    });
    const { messageId } = await deliverCalendarItem(args);
    const message = channel.sent[0];
    const id = calendarDeliveryId(args.notificationKey, args.slot);
    message.embeds = [{ footer: { text: calendarDeliveryMarker(id) } }];
    message.attachments = new Map([['image', {}]]);
    message.reactions = new Map([['reaction', {}]]);
    pool.state.claims.get(id).markerPending = true; // legacy POSTED row
    const attachments = message.attachments;
    const reactions = message.reactions;
    await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel));
    assert.equal(message.id, messageId);
    assert.equal(message.content, 'body');
    assert.equal(message.attachments, attachments);
    assert.equal(message.reactions, reactions);
    assert.deepEqual(message.embeds, []);
    assert.equal(pool.state.claims.get(id).markerPending, false);
});


test('Discord rich embed with zero provider flags is recognized and removed', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const args = options(pool, channel, 'post', {
        buildPayload: marker => ({ content: 'notice', embeds: [{ type: 'rich', flags: 0, footer: { text: marker } }] }),
        onMessage: undefined, onPosted: undefined,
    });
    await deliverCalendarItem(args);
    assert.deepEqual(channel.sent[0].embeds, []);
    assert.equal([...pool.state.claims.values()][0].markerPending, false);
});

test('unconfirmed Discord edit does not complete visual cleanup or resend the post', async () => {
    const pool = fakePool();
    const channel = fakeChannel();
    const logger = { warn() {} };
    const args = options(pool, channel, 'post', {
        buildPayload: marker => calendarPostPayload(marker, 'notice'),
        onMessage: undefined, onPosted: undefined, logger,
    });
    channel.state.ignoreEdit = true;
    await deliverCalendarItem(args);
    assert.equal([...pool.state.claims.values()][0].status, 'POSTED');
    assert.equal([...pool.state.claims.values()][0].markerPending, true);
    assert.equal((await deliverCalendarItem(args)).skipped, true);
    assert.equal((await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel), logger)).deferred, 1);
    channel.state.ignoreEdit = false;
    assert.equal((await reconcileCalendarDeliveryMarkers(pool, cleanupClient(channel), logger)).removed, 1);
    assert.deepEqual(channel.sent[0].embeds, []);
    assert.equal(channel.sent.length, 1);
});
