import assert from 'node:assert/strict';
import test from 'node:test';
import { EmbedBuilder } from 'discord.js';

import { handleGiveawayParticipation } from '../src/events/interactionCreate.js';
import {
    buildEndedGiveawayEmbed,
    runExclusiveGiveawayMessageOp,
} from '../src/lib/giveawayMessageSync.js';
import { createWebScheduleCacheController } from '../src/lib/webCalendarAdmin.js';
import {
    handleAutoReaction,
    isOwnCalendarDeliveryMessage,
} from '../src/events/messageCreate.js';
import {
    calendarDeliveryId,
    calendarDeliveryMarker,
    calendarPostPayload,
    deliverCalendarItem,
    hasCalendarDeliveryMarker,
} from '../src/lib/calendarDelivery.js';
import {
    checkFinishedGiveaways,
    cleanupExpiredJournals,
} from '../src/lib/taskMonitor.js';
import {
    giveawayResultNotificationKey,
    recoverStaleGiveawayClaims,
} from '../src/lib/giveawayLifecycle.js';

const silentLogger = { log() {}, warn() {}, error() {} };

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

// ============================================================================
// #1. Giveaway message update serialization & DB authority
// ============================================================================

test('#1 in-flight participant edit cannot overwrite giveaway end display and trailing sync is cancelled', async () => {
    const client = { user: { id: 'bot-1', username: 'Reactus' } };
    const firstEditGate = deferred();
    const firstEditStarted = deferred();
    const editHistory = [];

    let dbRow = {
        message_id: 'gw-race-1',
        guild_id: 'guild-1',
        channel_id: 'ch-1',
        prize: '景品A',
        winner_count: 1,
        participants: ['u1'],
        status: 'RUNNING',
        end_time: new Date(Date.now() + 60_000),
    };

    const sharedMessage = {
        id: 'gw-race-1',
        embeds: [new EmbedBuilder().setTitle('🎉 景品: 景品A').addFields(
            { name: '当選者数', value: '1名', inline: true },
            { name: '参加者', value: '0名', inline: true },
            { name: '主催者', value: '<@host>' },
        )],
        async edit(payload) {
            const desc = payload.embeds?.[0]?.toJSON?.().description || '';
            const countField = payload.embeds?.[0]?.toJSON?.().fields?.[1]?.value || null;
            if (editHistory.length === 0) {
                firstEditStarted.resolve();
                await firstEditGate.promise;
            }
            editHistory.push({ desc, countField, components: payload.components });
            sharedMessage.embeds = payload.embeds;
        },
    };

    const pool = {
        async query() {
            return { rows: dbRow ? [{ ...dbRow }] : [] };
        },
    };
    const deps = {
        getPool: async () => pool,
        toggleParticipant: async (_p, _id, userId) => {
            dbRow = { ...dbRow, participants: [...dbRow.participants, userId] };
            return { joined: true, winner_count: 1, participants: dbRow.participants };
        },
        logger: silentLogger,
        displayCooldownMs: 30,
    };

    // Click 1 starts an in-flight Discord edit.
    const click1 = handleGiveawayParticipation({
        createdTimestamp: Date.now(),
        user: { id: 'u2' },
        client,
        message: sharedMessage,
        deferReply: async () => {},
        editReply: async () => {},
    }, deps);
    await firstEditStarted.promise;

    // Click 2 queues a trailing sync while click 1 is still in-flight.
    const click2 = handleGiveawayParticipation({
        createdTimestamp: Date.now(),
        user: { id: 'u3' },
        client,
        message: sharedMessage,
        deferReply: async () => {},
        editReply: async () => {},
    }, deps);
    await click2;

    // Meanwhile giveaway ends in DB and invokes exclusive end message update.
    dbRow = { ...dbRow, status: 'ENDED', winners: ['u2'] };
    const endOp = runExclusiveGiveawayMessageOp(client, 'gw-race-1', async () => {
        const endedEmbed = buildEndedGiveawayEmbed(dbRow, dbRow.winners, sharedMessage.embeds?.[0]);
        await sharedMessage.edit({ embeds: [endedEmbed], components: [] });
    });

    // Release click 1's in-flight edit.
    firstEditGate.resolve();
    await Promise.all([click1, endOp]);

    // Wait beyond cooldown to verify no trailing sync overwrites the ended embed.
    await new Promise(resolve => setTimeout(resolve, 70));

    assert.equal(editHistory.length, 2);
    assert.equal(editHistory[0].countField, '2名');
    assert.match(editHistory[1].desc, /\*\*終了しました\*\*/);
    assert.deepEqual(editHistory[1].components, []);
});

test('#1 out-of-order concurrent participation responses render authoritative DB count without rollback', async () => {
    const client = { user: { id: 'bot-1', username: 'Reactus' } };
    const renderedCounts = [];
    const replyAGate = deferred();

    let dbRow = {
        message_id: 'gw-order-1',
        prize: '景品B',
        winner_count: 1,
        participants: [],
        status: 'RUNNING',
        end_time: new Date(Date.now() + 60_000),
    };

    const message = {
        id: 'gw-order-1',
        embeds: [new EmbedBuilder().setTitle('🎉 景品: 景品B').addFields(
            { name: '当選者数', value: '1名', inline: true },
            { name: '参加者', value: '0名', inline: true },
            { name: '主催者', value: '<@host>' },
        )],
        async edit(payload) {
            renderedCounts.push(payload.embeds[0].toJSON().fields[1].value);
            message.embeds = payload.embeds;
        },
    };

    const pool = {
        async query() {
            return { rows: [{ ...dbRow }] };
        },
    };
    const toggleParticipant = async (_p, _id, userId) => {
        dbRow = { ...dbRow, participants: [...dbRow.participants, userId] };
        return { joined: true, winner_count: 1, participants: [...dbRow.participants] };
    };

    // User A toggles first (count=1), but its editReply is delayed until after User B (count=2).
    const interactionA = handleGiveawayParticipation({
        createdTimestamp: Date.now(),
        user: { id: 'uA' },
        client,
        message,
        deferReply: async () => {},
        editReply: async () => { await replyAGate.promise; },
    }, { getPool: async () => pool, toggleParticipant, logger: silentLogger, displayCooldownMs: 25 });

    // Wait a tick for A's toggle to complete.
    while (dbRow.participants.length < 1) await new Promise(r => setImmediate(r));

    await handleGiveawayParticipation({
        createdTimestamp: Date.now(),
        user: { id: 'uB' },
        client,
        message,
        deferReply: async () => {},
        editReply: async () => {},
    }, { getPool: async () => pool, toggleParticipant, logger: silentLogger, displayCooldownMs: 25 });

    // Now release A, which returns stale toggle count=1, AFTER B already rendered count=2.
    replyAGate.resolve();
    await interactionA;
    await new Promise(resolve => setTimeout(resolve, 60));

    // Must never roll back from 2名 to 1名.
    assert.equal(renderedCounts.every(c => c === '2名'), true, `unexpected rollback: ${JSON.stringify(renderedCounts)}`);
});

// ============================================================================
// #2. Calendar cache generation & invalidation consistency
// ============================================================================

test('#2 invalidation during persisted snapshot load prevents stale cache resurrection and fetches fresh data', async () => {
    const persistedReadGate = deferred();
    const persistedReadStarted = deferred();
    let listCalls = 0;
    const nowMs = Date.UTC(2026, 8, 10, 0, 0, 0);
    const staleEvent = { id: 'stale-1', start: '2026-09-12T10:00:00Z', end: '2026-09-12T11:00:00Z' };
    const freshEvent = { id: 'fresh-1', start: '2026-09-12T10:00:00Z', end: '2026-09-12T11:00:00Z' };

    const cache = createWebScheduleCacheController({
        now: () => nowMs,
        logger: silentLogger,
        readSnapshot: async () => {
            persistedReadStarted.resolve();
            await persistedReadGate.promise;
            return { loadedAt: nowMs - 1000, events: [staleEvent] };
        },
        listCore: async () => {
            listCalls += 1;
            return [freshEvent];
        },
        writeSnapshot: async () => {},
        deleteSnapshots: async () => {},
    });

    const loadPromise = cache.listWebSchedules('guild-1', 30, 0);
    await persistedReadStarted.promise;

    // Invalidate while persisted snapshot read is still in flight.
    cache.invalidateWebScheduleCache('guild-1');
    persistedReadGate.resolve();

    const events = await loadPromise;
    assert.equal(listCalls, 1);
    assert.deepEqual(events.map(e => e.id), ['fresh-1']);
});

test('#2 invalidation during error fallback persisted read never resurrects stale events', async () => {
    const persistedReadGate = deferred();
    const persistedReadStarted = deferred();
    const nowMs = Date.UTC(2026, 8, 10, 0, 0, 0);
    const staleEvent = { id: 'stale-fallback', start: '2026-09-12T10:00:00Z', end: '2026-09-12T11:00:00Z' };

    const cache = createWebScheduleCacheController({
        now: () => nowMs,
        logger: silentLogger,
        listCore: async () => {
            throw new Error('Google Calendar 503');
        },
        readSnapshot: async () => {
            persistedReadStarted.resolve();
            await persistedReadGate.promise;
            return { loadedAt: nowMs - 5000, events: [staleEvent] };
        },
        writeSnapshot: async () => {},
        deleteSnapshots: async () => {},
    });

    const refreshPromise = cache.listWebSchedules('guild-2', 30, 0, { forceRefresh: true });
    await persistedReadStarted.promise;

    // Invalidate while error fallback is awaiting readPersistedSnapshot.
    cache.invalidateWebScheduleCache('guild-2');
    persistedReadGate.resolve();

    await assert.rejects(refreshPromise, /Google Calendar 503/);
    assert.equal(cache.hasCachedKey('guild-2'), false);
});

test('#2 global invalidation prevents refreshing one window from re-enabling stale persisted snapshots for another window', async () => {
    const nowMs = Date.UTC(2026, 8, 10, 0, 0, 0);
    const stale90 = { id: 'stale-90', start: '2026-09-12T10:00:00Z', end: '2026-09-12T11:00:00Z' };
    const stale180 = { id: 'stale-180', start: '2026-12-20T10:00:00Z', end: '2026-12-20T11:00:00Z' };
    const fresh90 = { id: 'fresh-90', start: '2026-09-12T10:00:00Z', end: '2026-09-12T11:00:00Z' };
    const fresh180 = { id: 'fresh-180', start: '2026-12-20T10:00:00Z', end: '2026-12-20T11:00:00Z' };

    const persistedStore = new Map([
        ['guild-3:90:45', { loadedAt: nowMs - 1000, events: [stale90] }],
        ['guild-3:180:0', { loadedAt: nowMs - 1000, events: [stale180] }],
    ]);
    const deleteGate = deferred();
    const deleteStarted = deferred();
    let readSnapshotCalls = 0;

    const cache = createWebScheduleCacheController({
        now: () => nowMs,
        logger: silentLogger,
        readSnapshot: async (guildId, days, pastDays) => {
            readSnapshotCalls += 1;
            return persistedStore.get(`${guildId}:${days}:${pastDays}`) || null;
        },
        writeSnapshot: async (guildId, days, pastDays, events) => {
            persistedStore.set(`${guildId}:${days}:${pastDays}`, { loadedAt: nowMs, events });
        },
        deleteSnapshots: async (guildId) => {
            deleteStarted.resolve();
            await deleteGate.promise;
            if (!guildId) {
                persistedStore.clear();
            } else {
                for (const key of persistedStore.keys()) {
                    if (key.startsWith(`${guildId}:`)) persistedStore.delete(key);
                }
            }
        },
        listCore: async (_guildId, days) => (days > 90 ? [fresh180] : [fresh90]),
    });

    cache.invalidateWebScheduleCache();
    await deleteStarted.promise;

    // Refresh window A (90/45) while global persisted delete is still running.
    const eventsA = await cache.listWebSchedules('guild-3', 30, 0);
    assert.deepEqual(eventsA.map(e => e.id), ['fresh-90']);

    // Request window B (180/0): must NOT read stale180 even though window A refreshed!
    const eventsB = await cache.listWebSchedules('guild-3', 180, 0);
    assert.deepEqual(eventsB.map(e => e.id), ['fresh-180']);
    assert.equal(readSnapshotCalls, 0);

    // Complete global delete and verify subsequent writes persisted only fresh windows.
    deleteGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(persistedStore.has('guild-3:180:0'), true);
    assert.deepEqual(persistedStore.get('guild-3:180:0').events.map(e => e.id), ['fresh-180']);
});

// ============================================================================
// #3. Auto-reaction single ownership & crash recovery before POSTED
// ============================================================================

test('#3 messageCreate skips self-authored calendar delivery messages while still reacting to normal and non-calendar messages', async () => {
    const reactedMessages = [];
    const applyAutoReactions = async msg => {
        reactedMessages.push(msg.id);
        return { matched: true, reacted: 1 };
    };

    const marker = calendarDeliveryMarker(calendarDeliveryId('cal:g:c:ev1', 'post'));
    const calendarPayload = calendarPostPayload(marker, '**お知らせ**\n本文', null);
    const ownCalendarMsg = {
        id: 'cal-msg-1',
        author: { id: 'bot-1', bot: true },
        client: { user: { id: 'bot-1' } },
        guild: { id: 'guild-1' },
        channel: { id: 'ch-1' },
        content: calendarPayload.content,
        embeds: calendarPayload.embeds,
    };

    const userMsg = {
        id: 'user-msg-1',
        author: { id: 'user-1', bot: false },
        client: { user: { id: 'bot-1' } },
        guild: { id: 'guild-1' },
        channel: { id: 'ch-1' },
        content: 'お知らせ',
        embeds: [],
    };

    const otherBotMsg = {
        id: 'other-bot-msg-1',
        author: { id: 'bot-2', bot: true },
        client: { user: { id: 'bot-1' } },
        guild: { id: 'guild-1' },
        channel: { id: 'ch-1' },
        content: 'お知らせ',
        embeds: calendarPayload.embeds,
    };

    assert.equal(hasCalendarDeliveryMarker(ownCalendarMsg), true);
    assert.equal(isOwnCalendarDeliveryMessage(ownCalendarMsg), true);
    assert.equal(isOwnCalendarDeliveryMessage(userMsg), false);
    assert.equal(isOwnCalendarDeliveryMessage(otherBotMsg), false);

    const calResult = await handleAutoReaction(ownCalendarMsg, { applyAutoReactions, logger: silentLogger });
    assert.equal(calResult.skipped, true);

    await handleAutoReaction(userMsg, { applyAutoReactions, logger: silentLogger });
    await handleAutoReaction(otherBotMsg, { applyAutoReactions, logger: silentLogger });

    assert.deepEqual(reactedMessages, ['user-msg-1', 'other-bot-msg-1']);
});

test('#3 calendar auto-reactions run via onReady before POSTED so crash before reactions recovers without reposting', async () => {
    const claims = new Map();
    let clockNow = Date.now();
    const sent = [];
    const reacted = [];

    const pool = {
        async query(sql, params) {
            if (sql.includes('INSERT INTO calendar_giveaway_posts')) {
                if (claims.has(params[0])) return { rows: [], rowCount: 0 };
                claims.set(params[0], { status: 'CLAIMED', claim_token: params[3], claimed_at: clockNow, message_id: null });
                return { rows: [{ claim_token: params[3] }], rowCount: 1 };
            }
            if (sql.includes('UPDATE calendar_giveaway_posts') && sql.includes('SET claimed_at')) {
                const claim = claims.get(params[0]);
                if (!claim || claim.status !== 'CLAIMED' || clockNow - claim.claimed_at < 300_000) {
                    return { rows: [], rowCount: 0 };
                }
                claim.claimed_at = clockNow;
                claim.claim_token = params[3];
                return { rows: [{ claim_token: params[3] }], rowCount: 1 };
            }
            if (sql.includes('SELECT status, message_id FROM calendar_giveaway_posts')) {
                const claim = claims.get(params[0]);
                return { rows: claim ? [claim] : [], rowCount: claim ? 1 : 0 };
            }
            if (sql.includes("SET status = 'POSTED'")) {
                const claim = claims.get(params[0]);
                if (!claim || claim.status !== 'CLAIMED' || claim.claim_token !== params[2]) {
                    return { rows: [], rowCount: 0 };
                }
                claim.status = 'POSTED';
                claim.message_id = params[1];
                return { rows: [{ message_id: params[1] }], rowCount: 1 };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };

    const channel = {
        id: 'ch-1',
        guildId: 'guild-1',
        client: { user: { id: 'bot-1' } },
        async send(payload) {
            const msg = {
                id: String(200000000000000000n + BigInt(sent.length + 1)),
                author: { id: 'bot-1' },
                guild: { id: 'guild-1', emojis: { cache: new Map() } },
                channel: { id: 'ch-1' },
                createdTimestamp: clockNow,
                content: payload.content,
                embeds: payload.embeds,
                reactions: { cache: { some: () => false } },
                async react(emoji) { reacted.push(emoji); },
                async edit(updated) { msg.embeds = updated.embeds; return msg; },
            };
            sent.push(msg);
            return msg;
        },
        messages: {
            async fetch() {
                return new Map(sent.map(m => [m.id, m]));
            },
        },
    };

    let failReactionStep = true;
    const deliveryArgs = {
        pool,
        channel,
        notificationKey: 'calendar:guild-1:ch-1:ev-react-recovery',
        slot: 'post',
        startTime: new Date(clockNow),
        buildPayload: marker => calendarPostPayload(marker, '**お知らせ** 本文', null),
        onReady: async message => {
            assert.equal([...claims.values()][0].status, 'CLAIMED');
            if (failReactionStep) {
                failReactionStep = false;
                throw new Error('process interrupted before auto-reactions');
            }
            await message.react('✅');
        },
        logger: silentLogger,
    };

    // Run 1: Message sent, interrupted before auto-reactions complete -> claim remains CLAIMED.
    await assert.rejects(deliverCalendarItem(deliveryArgs), /interrupted before auto-reactions/);
    assert.equal(sent.length, 1);
    assert.equal(reacted.length, 0);
    assert.equal([...claims.values()][0].status, 'CLAIMED');
    assert.equal(sent[0].embeds.length, 1, 'recovery marker must remain until POSTED');

    // Run 2 (recovery): Finds existing message, applies auto-reaction, commits POSTED, removes marker.
    clockNow += 301_000;
    const recovered = await deliverCalendarItem(deliveryArgs);
    assert.equal(recovered.recovered, true);
    assert.equal(sent.length, 1, 'must not send duplicate message on recovery');
    assert.deepEqual(reacted, ['✅']);
    assert.equal([...claims.values()][0].status, 'POSTED');
    assert.deepEqual(sent[0].embeds, []);
});

// ============================================================================
// #5. Idempotent giveaway result delivery, recovery, error classification & journal cleanup
// ============================================================================

function createGiveawayRuntimeFixture({
    initialGiveaway = {},
    channelBehavior = {},
    poolBehavior = {},
} = {}) {
    const giveaway = {
        message_id: 'gw-1',
        guild_id: 'guild-1',
        channel_id: 'ch-1',
        prize: 'Nintendo Switch',
        winner_count: 1,
        end_time: new Date(Date.now() - 20 * 60 * 1000),
        status: 'RUNNING',
        winners: null,
        participants: ['u1', 'u2', 'u3'],
        ...initialGiveaway,
    };
    const deliveryClaims = new Map();
    const events = [];
    let clockNow = Date.now();

    const pool = {
        state: { giveaway, deliveryClaims, events },
        advanceTime(ms) { clockNow += ms; },
        async query(sql, params) {
            if (sql.includes("SET status = 'ENDING'") && sql.includes("status = 'RUNNING'")) {
                if (giveaway.message_id === params[0] && giveaway.status === 'RUNNING') {
                    giveaway.status = 'ENDING';
                    events.push('db:claim');
                    return { rows: [{ ...giveaway }] };
                }
                return { rows: [] };
            }
            if (sql.includes('SET winners = COALESCE(winners, $1)')) {
                if (giveaway.message_id === params[1] && giveaway.status === 'ENDING') {
                    if (giveaway.winners == null) giveaway.winners = [...params[0]];
                    events.push(`db:persist-winners:${giveaway.winners.join(',')}`);
                    return { rows: [{ winners: [...giveaway.winners] }] };
                }
                return { rows: [] };
            }
            if (sql.includes("SET status = 'RUNNING'") && sql.includes("WHERE message_id = $1 AND status = 'ENDING'")) {
                if (giveaway.message_id === params[0] && giveaway.status === 'ENDING') {
                    giveaway.status = 'RUNNING';
                    events.push('db:release');
                    return { rowCount: 1 };
                }
                return { rowCount: 0 };
            }
            if (sql.includes("SET status = 'ENDED'")) {
                if (poolBehavior.failCompleteOnce) {
                    poolBehavior.failCompleteOnce = false;
                    events.push('db:complete-failed');
                    throw new Error('DB connection dropped before ENDED');
                }
                if (giveaway.message_id === params[1] && giveaway.status === 'ENDING') {
                    giveaway.status = 'ENDED';
                    giveaway.winners = [...params[0]];
                    events.push('db:complete-ended');
                    return { rowCount: 1 };
                }
                return { rowCount: 0 };
            }
            if (sql.includes("SET status = 'ERRORED'")) {
                if (giveaway.message_id === params[0] && giveaway.status === 'ENDING') {
                    giveaway.status = 'ERRORED';
                    events.push('db:errored');
                    return { rowCount: 1 };
                }
                return { rowCount: 0 };
            }
            if (sql.includes("SET status = 'RUNNING'") && sql.includes("INTERVAL '15 minutes'")) {
                if (giveaway.status === 'ENDING') {
                    giveaway.status = 'RUNNING';
                    events.push('db:recover-stale');
                    return { rowCount: 1 };
                }
                return { rowCount: 0 };
            }
            if (sql.includes('SELECT message_id FROM calendar_giveaway_posts') && sql.includes("status = 'POSTED'")) {
                const claim = deliveryClaims.get(params[0]);
                return { rows: claim?.status === 'POSTED' ? [{ message_id: claim.message_id }] : [] };
            }
            if (sql.includes('INSERT INTO calendar_giveaway_posts')) {
                if (deliveryClaims.has(params[0])) return { rows: [], rowCount: 0 };
                deliveryClaims.set(params[0], {
                    status: 'CLAIMED',
                    claim_token: params[3],
                    claimed_at: clockNow,
                    message_id: null,
                });
                events.push('journal:claimed');
                return { rows: [{ claim_token: params[3] }], rowCount: 1 };
            }
            if (sql.includes('UPDATE calendar_giveaway_posts') && sql.includes('SET claimed_at')) {
                const claim = deliveryClaims.get(params[0]);
                if (!claim || claim.status !== 'CLAIMED' || clockNow - claim.claimed_at < 300_000) {
                    return { rows: [], rowCount: 0 };
                }
                claim.claimed_at = clockNow;
                claim.claim_token = params[3];
                events.push('journal:recover-claim');
                return { rows: [{ claim_token: params[3] }], rowCount: 1 };
            }
            if (sql.includes('SELECT status, message_id FROM calendar_giveaway_posts')) {
                const claim = deliveryClaims.get(params[0]);
                return { rows: claim ? [claim] : [], rowCount: claim ? 1 : 0 };
            }
            if (sql.includes("UPDATE calendar_giveaway_posts") && sql.includes("SET status = 'POSTED'")) {
                const claim = deliveryClaims.get(params[0]);
                if (!claim || claim.status !== 'CLAIMED' || claim.claim_token !== params[2]) {
                    return { rows: [], rowCount: 0 };
                }
                claim.status = 'POSTED';
                claim.message_id = params[1];
                events.push('journal:posted');
                return { rows: [{ message_id: params[1] }], rowCount: 1 };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };

    const sentResults = [];
    const editedOriginal = [];
    const originalMessage = {
        id: giveaway.message_id,
        embeds: [new EmbedBuilder().setTitle(`🎉 景品: ${giveaway.prize}`)],
        async edit(payload) {
            if (channelBehavior.failOriginalEdit) {
                throw channelBehavior.failOriginalEdit;
            }
            editedOriginal.push(payload);
            events.push('discord:edit-original');
        },
    };
    const channel = {
        id: giveaway.channel_id,
        guildId: giveaway.guild_id,
        client: { user: { id: 'bot-1' } },
        async send(payload) {
            if (channelBehavior.failSendBeforeDiscord) {
                throw channelBehavior.failSendBeforeDiscord;
            }
            const msg = {
                id: String(100000000000000000n + BigInt(sentResults.length + 1)),
                author: { id: 'bot-1' },
                createdTimestamp: clockNow,
                content: payload.content,
                embeds: payload.embeds,
            };
            sentResults.push(msg);
            events.push(`discord:send-result:${payload.content || ''}`);
            if (channelBehavior.failSendAfterDiscordOnce) {
                channelBehavior.failSendAfterDiscordOnce = false;
                throw new Error('Discord gateway timeout after send');
            }
            return msg;
        },
        messages: {
            async fetch(arg) {
                if (typeof arg === 'string') {
                    if (channelBehavior.failOriginalFetch) throw channelBehavior.failOriginalFetch;
                    return originalMessage;
                }
                return new Map(sentResults.map(m => [m.id, m]));
            },
        },
    };
    const client = {
        user: { id: 'bot-1', username: 'Reactus' },
        channels: {
            async fetch() {
                if (channelBehavior.failChannelFetch) {
                    const err = channelBehavior.failChannelFetch;
                    if (channelBehavior.failChannelFetchOnce) {
                        channelBehavior.failChannelFetch = null;
                        channelBehavior.failChannelFetchOnce = false;
                    }
                    throw err;
                }
                return channel;
            },
        },
    };

    return { pool, client, channel, giveaway, sentResults, editedOriginal, events };
}

test('#5 persists winners before delivery, commits POSTED before ENDED, and recovers crash between POSTED and ENDED without duplicate post', async () => {
    let pickCalls = 0;
    const pickWinners = () => {
        pickCalls += 1;
        return pickCalls === 1 ? ['u2'] : ['u3'];
    };

    const fx = createGiveawayRuntimeFixture({
        poolBehavior: { failCompleteOnce: true },
    });

    // Run 1: delivery commits POSTED, then DB drops right before completeClaimedGiveaway (ENDED).
    await checkFinishedGiveaways(fx.client, [fx.giveaway], new Date(), {
        getPool: async () => fx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners,
        logger: silentLogger,
    });

    assert.equal(fx.sentResults.length, 1);
    assert.equal(fx.giveaway.status, 'ENDING');
    assert.deepEqual(fx.giveaway.winners, ['u2']);
    assert.equal(
        fx.events.indexOf('db:persist-winners:u2') < fx.events.indexOf('discord:send-result:<@u2>'),
        true,
        'winners must be persisted before sending to Discord',
    );
    assert.equal(
        fx.events.indexOf('journal:posted') < fx.events.indexOf('db:complete-failed'),
        true,
        'journal POSTED must commit before ENDED transition',
    );

    // Run 2 (recovery): recoverStaleGiveawayClaims -> checkFinishedGiveaways.
    // Even if channel is now deleted (10003), delivery is already POSTED so giveaway transitions to ENDED without re-sending!
    await recoverStaleGiveawayClaims(fx.pool);
    await checkFinishedGiveaways(fx.client, [fx.giveaway], new Date(), {
        getPool: async () => fx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners,
        logger: silentLogger,
    });

    assert.equal(fx.sentResults.length, 1, 'must never post a duplicate winner announcement');
    assert.equal(pickCalls, 1, 'must reuse persisted winners instead of re-picking');
    assert.equal(fx.giveaway.status, 'ENDED');
    assert.deepEqual(fx.giveaway.winners, ['u2']);
    assert.equal(fx.editedOriginal.length, 1);
});

test('#5 transient timeout after Discord send reconciles via history without duplicate post or winner re-roll', async () => {
    let pickCalls = 0;
    const pickWinners = () => {
        pickCalls += 1;
        return ['u1'];
    };
    const fx = createGiveawayRuntimeFixture({
        channelBehavior: { failSendAfterDiscordOnce: true },
    });

    // Run 1: Discord accepts message, then response times out.
    await checkFinishedGiveaways(fx.client, [fx.giveaway], new Date(), {
        getPool: async () => fx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners,
        logger: silentLogger,
    });
    assert.equal(fx.sentResults.length, 1);
    assert.equal(fx.giveaway.status, 'ENDING', 'transient delivery timeout must NOT mark ERRORED');

    // Recovery after claim timeout window: history scan finds the already-sent result message.
    fx.pool.advanceTime(301_000);
    await recoverStaleGiveawayClaims(fx.pool);
    await checkFinishedGiveaways(fx.client, [fx.giveaway], new Date(), {
        getPool: async () => fx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners,
        logger: silentLogger,
    });

    assert.equal(fx.sentResults.length, 1, 'history reconciliation must reuse sent message without reposting');
    assert.equal(pickCalls, 1);
    assert.equal(fx.giveaway.status, 'ENDED');
    assert.deepEqual(fx.giveaway.winners, ['u1']);
});

test('#5 original message edit failure never reverts ENDED or causes re-draw/re-post', async () => {
    const fx = createGiveawayRuntimeFixture({
        channelBehavior: {
            failOriginalEdit: Object.assign(new Error('Unknown Message'), { code: 10008 }),
        },
    });

    await checkFinishedGiveaways(fx.client, [fx.giveaway], new Date(), {
        getPool: async () => fx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners: () => ['u3'],
        logger: silentLogger,
    });

    assert.equal(fx.sentResults.length, 1);
    assert.equal(fx.giveaway.status, 'ENDED');
    assert.deepEqual(fx.giveaway.winners, ['u3']);
});

test('#5 distinguishes transient vs permanent Discord errors on channel fetch and delivery', async () => {
    // Transient channel fetch error -> releases ENDING back to RUNNING (not ERRORED) so next tick succeeds.
    const transientFx = createGiveawayRuntimeFixture({
        channelBehavior: {
            failChannelFetch: new Error('ECONNRESET'),
            failChannelFetchOnce: true,
        },
    });
    await checkFinishedGiveaways(transientFx.client, [transientFx.giveaway], new Date(), {
        getPool: async () => transientFx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners: () => ['u1'],
        logger: silentLogger,
    });
    assert.equal(transientFx.giveaway.status, 'RUNNING');
    assert.deepEqual(transientFx.giveaway.winners, ['u1']);

    // Next tick retries cleanly with the same persisted winners and ends.
    await checkFinishedGiveaways(transientFx.client, [transientFx.giveaway], new Date(), {
        getPool: async () => transientFx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners: () => { throw new Error('must not re-pick'); },
        logger: silentLogger,
    });
    assert.equal(transientFx.giveaway.status, 'ENDED');
    assert.equal(transientFx.sentResults.length, 1);

    // Permanent channel error (10003 Unknown Channel) -> ERRORED.
    const permChannelFx = createGiveawayRuntimeFixture({
        channelBehavior: {
            failChannelFetch: Object.assign(new Error('Unknown Channel'), { code: 10003 }),
        },
    });
    await checkFinishedGiveaways(permChannelFx.client, [permChannelFx.giveaway], new Date(), {
        getPool: async () => permChannelFx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners: () => ['u2'],
        logger: silentLogger,
    });
    assert.equal(permChannelFx.giveaway.status, 'ERRORED');

    // Permanent send error (50013 Missing Permissions) -> ERRORED.
    const permSendFx = createGiveawayRuntimeFixture({
        channelBehavior: {
            failSendBeforeDiscord: Object.assign(new Error('Missing Permissions'), { code: 50013 }),
        },
    });
    await checkFinishedGiveaways(permSendFx.client, [permSendFx.giveaway], new Date(), {
        getPool: async () => permSendFx.pool,
        deliverItem: deliverCalendarItem,
        pickWinners: () => ['u2'],
        logger: silentLogger,
    });
    assert.equal(permSendFx.giveaway.status, 'ERRORED');
});

test('#5 cleanupExpiredJournals only deletes resolved POSTED journals and protects unresolved CLAIMED/ENDING entries', async () => {
    const executedSql = [];
    const pool = {
        async query(sql) {
            executedSql.push(sql);
            return { rowCount: 0 };
        },
    };

    await cleanupExpiredJournals({ getPool: async () => pool, logger: silentLogger });

    const deliveryCleanup = executedSql.find(sql => sql.includes('DELETE FROM calendar_giveaway_posts'));
    assert.ok(deliveryCleanup, 'expected delivery journal cleanup SQL');
    assert.match(deliveryCleanup, /status\s*=\s*'POSTED'/);
    assert.match(deliveryCleanup, /INTERVAL '30 days'/);
    assert.match(deliveryCleanup, /NOT EXISTS[\s\S]*FROM giveaways[\s\S]*status\s*=\s*'ENDING'/);
    assert.equal(giveawayResultNotificationKey('msg-99'), 'giveaway-result:msg-99');
    assert.ok(executedSql.some(sql => sql === "DELETE FROM notified_events WHERE notified_at < NOW() - INTERVAL '14 days'"));
});
