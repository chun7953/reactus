import assert from 'node:assert/strict';
import test from 'node:test';
import { EmbedBuilder } from 'discord.js';
import { createDatabaseManager } from '../src/db/database.js';
import { ensureCalendarClaim } from '../src/lib/calendarClaimService.js';
import { createAsyncCache } from '../src/lib/asyncCache.js';
import { ReactionExporter } from '../src/lib/reactionExporter.js';
import { handleGiveawayParticipation } from '../src/events/interactionCreate.js';

const silentLogger = { log() {}, warn() {}, error() {} };

test('database manager defaults to max=3 pool, supports poolMax override, and caps migration source at 2', async () => {
    const poolCalls = [];
    const fakePool = () => ({ query: async () => ({ rows: [] }), end: async () => {} });

    const standard = createDatabaseManager({
        connectionString: 'postgres://primary',
        createPoolFn: (url, max) => {
            poolCalls.push({ url, max });
            return fakePool();
        },
        createTablesFn: async () => {},
        migrateLegacyCalendarClaimsFn: async () => {},
        logger: silentLogger,
    });
    await standard.initializeDatabase();
    await standard.closeDatabase();

    const tuned = createDatabaseManager({
        connectionString: 'postgres://tuned',
        poolMax: 5,
        createPoolFn: (url, max) => {
            poolCalls.push({ url, max });
            return fakePool();
        },
        createTablesFn: async () => {},
        migrateLegacyCalendarClaimsFn: async () => {},
        logger: silentLogger,
    });
    await tuned.initializeDatabase();
    await tuned.closeDatabase();

    const migrating = createDatabaseManager({
        connectionString: 'postgres://old',
        migrationTargetConnectionString: 'postgres://new',
        createPoolFn: (url, max) => {
            poolCalls.push({ url, max });
            return fakePool();
        },
        createTablesFn: async () => {},
        migrateDatabaseFn: async () => ({ migrated: true, counts: {}, copiedCalendarClaims: true }),
        migrateLegacyCalendarClaimsFn: async () => {},
        logger: silentLogger,
    });
    await migrating.initializeDatabase();
    await migrating.closeDatabase();

    assert.deepEqual(poolCalls, [
        { url: 'postgres://primary', max: 3 },
        { url: 'postgres://tuned', max: 5 },
        { url: 'postgres://old', max: 2 },
        { url: 'postgres://new', max: 3 },
    ]);
});

test('ensureCalendarClaim does not overwrite a concurrently verified claim', async () => {
    const queries = [];
    let selectCount = 0;
    const db = {
        query: async (sql, params) => {
            queries.push({ sql, params });
            if (sql.includes('SELECT')) {
                selectCount += 1;
                if (selectCount === 1) return { rows: [] };
                return {
                    rows: [{
                        verified_at: new Date(),
                        verification_method: 'calendar_description',
                        challenge_token: null,
                    }],
                };
            }
            if (sql.includes('INSERT INTO calendar_claims')) {
                assert.match(sql, /WHERE calendar_claims\.verified_at IS NULL/);
                assert.doesNotMatch(sql, /verified_at = NULL,\s*verification_method = NULL/);
                return { rowCount: 0, rows: [] };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };
    const calendar = {
        calendars: {
            get: async () => ({ data: { description: 'no token here' } }),
        },
    };

    const result = await ensureCalendarClaim('guild-1', 'cal@example.com', {
        allowChallenge: true,
        db,
        calendar,
        tokenFactory: () => 'tok-1',
    });

    assert.equal(result.verified, true);
    assert.equal(result.newlyVerified, false);
});

test('createAsyncCache enforces maxEntries by pruning expired and oldest entries', async () => {
    let clock = 1000;
    const cache = createAsyncCache({ ttlMs: 100, maxEntries: 3, now: () => clock });

    await cache.get('k1', async () => 1);
    await cache.get('k2', async () => 2);
    await cache.get('k3', async () => 3);
    assert.equal(cache.size(), 3);

    await cache.get('k4', async () => 4);
    assert.equal(cache.size(), 3);

    // Advance past TTL and insert another entry; expired entries are purged first.
    clock += 200;
    await cache.get('k5', async () => 5);
    assert.equal(cache.size(), 1);
});

test('ReactionExporter paginates >100 reaction users and batch-fetches guild members instead of N+1', async () => {
    const totalUsers = 125;
    const allUsers = Array.from({ length: totalUsers }, (_, idx) => ({
        id: String(100000000000000000n + BigInt(idx + 1)),
        username: `user_${idx + 1}`,
        bot: false,
    }));
    allUsers.push({ id: '999999999999999999', username: 'some_bot', bot: true });

    const reactionFetchCalls = [];
    const memberFetchCalls = [];

    const reaction = {
        emoji: { name: '👍' },
        users: {
            fetch: async ({ limit = 100, after } = {}) => {
                reactionFetchCalls.push({ limit, after });
                const startIndex = after ? allUsers.findIndex(u => u.id === after) + 1 : 0;
                const slice = allUsers.slice(startIndex, startIndex + limit);
                return new Map(slice.map(u => [u.id, u]));
            },
        },
    };

    const cachedMember = { id: allUsers[0].id, displayName: 'Cached Nick 1' };
    const message = {
        createdTimestamp: Date.UTC(2026, 11, 14, 15, 30), // 2026-12-15 00:30 JST
        channel: { name: 'polls' },
        embeds: [{ title: 'テスト投票' }],
        content: '',
        reactions: { cache: new Map([['👍', reaction]]) },
        guild: {
            members: {
                cache: new Map([[cachedMember.id, cachedMember]]),
                fetch: async opts => {
                    memberFetchCalls.push(opts);
                    assert.equal(Array.isArray(opts.user), true);
                    return new Map(opts.user.map(id => [id, { id, displayName: `Nick_${id.slice(-3)}` }]));
                },
            },
        },
    };

    const exporter = new ReactionExporter({}, message);
    const csv = await exporter.generateCSV();

    // 126 total users (125 human + 1 bot) -> 2 paginated calls (100 + 26)
    assert.equal(reactionFetchCalls.length, 2);
    assert.equal(reactionFetchCalls[0].limit, 100);
    assert.equal(reactionFetchCalls[0].after, undefined);
    assert.equal(reactionFetchCalls[1].after, allUsers[99].id);

    // 124 uncached humans -> 2 batch member fetches (100 + 24), NOT 124 N+1 fetches!
    assert.equal(memberFetchCalls.length, 2);
    assert.equal(memberFetchCalls[0].user.length, 100);
    assert.equal(memberFetchCalls[1].user.length, 24);

    assert.match(csv, /総リアクションユーザー数:,125/);
    assert.match(csv, /"Cached Nick 1","👍"/);
    assert.match(csv, /"Nick_125","👍"/);
    assert.doesNotMatch(csv, /some_bot/);
});

test('handleGiveawayParticipation coalesces burst display edits into leading + single trailing edit', async () => {
    const sharedClient = { user: { username: 'Reactus' } };
    const editCounts = [];
    let participants = [];

    const makeInteraction = userId => ({
        createdTimestamp: Date.now(),
        user: { id: userId },
        client: sharedClient,
        message: {
            id: 'burst-msg-1',
            embeds: [new EmbedBuilder().setTitle('景品').addFields({ name: '当選者数', value: '1名' })],
            edit: async payload => {
                const participantField = payload.embeds[0].toJSON().fields[1].value;
                editCounts.push(participantField);
            },
        },
        deferReply: async () => {},
        editReply: async () => {},
    });

    const deps = {
        getPool: async () => ({
            query: async () => ({
                rows: [{
                    message_id: 'burst-msg-1',
                    prize: '景品',
                    winner_count: 1,
                    participants,
                    status: 'RUNNING',
                    end_time: new Date(Date.now() + 60_000),
                }],
            }),
        }),
        toggleParticipant: async (_pool, _msgId, userId) => {
            participants = [...participants, userId];
            return { prize: '景品', joined: true, winner_count: 1, participants };
        },
        logger: silentLogger,
        displayCooldownMs: 40,
    };

    // Fire 6 clicks rapidly on the same giveaway message.
    for (let i = 1; i <= 6; i += 1) {
        await handleGiveawayParticipation(makeInteraction(`u${i}`), deps);
    }

    // Immediately after burst, only leading edge (1名) should have edited Discord.
    assert.deepEqual(editCounts, ['1名']);

    // Wait for trailing cooldown flush.
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(editCounts, ['1名', '6名']);
});
