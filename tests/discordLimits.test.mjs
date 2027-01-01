import assert from 'node:assert/strict';
import test from 'node:test';
import { embedLength, EmbedBuilder } from 'discord.js';

import calendarpost, { buildCalendarListMessages } from '../src/commands/calendar/calendarpost.js';
import calendaredit from '../src/commands/calendar/calendaredit.js';
import giveaway from '../src/commands/giveaway/giveaway.js';
import { giveawayTitle, joinIntoMessages, MAX_PRIZE_LENGTH, truncateText } from '../src/lib/discordText.js';
import { buildRunningGiveawayEmbed } from '../src/lib/giveawayMessageSync.js';
import { checkFinishedGiveaways } from '../src/lib/taskMonitor.js';
import { normalizeWebPrizes } from '../src/lib/webCalendarShared.js';

const LONG_PRIZE = '景'.repeat(1000);
const snowflake = index => String(1236536185577410000n + BigInt(index));
const silent = { warn() {}, error() {}, log() {} };

test('long titles are cut to what Discord accepts without splitting an emoji', () => {
    assert.equal(truncateText('短い', 10), '短い');
    assert.equal(truncateText('🎁🎁🎁', 4), '🎁…');
    for (const options of [{}, { prefix: '🎉 抽選終了: ' }, { suffix: ' の再抽選結果！' }]) {
        const title = giveawayTitle(LONG_PRIZE, options);
        assert.equal(title.length, 256);
        assert.ok(title.endsWith(options.suffix || '…'));
        assert.ok(!giveawayTitle('景'.repeat(MAX_PRIZE_LENGTH), options).includes('…'));
    }
    assert.doesNotThrow(() => buildRunningGiveawayEmbed(
        { prize: LONG_PRIZE, winner_count: 1, participants: [], end_time: new Date() }, null, 'host',
    ));
});

test('the calendar list splits long rows into several messages and keeps every ID', () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({
        event: { id: `${'e'.repeat(26)}_20270103T0245${index}Z`, recurringEventId: 'x', summary: `${index}${'長'.repeat(index === 3 ? 1500 : 120)}` },
        start: new Date('2027-01-03T02:45:00Z'),
        route: { type: 'post', monitor: {} },
        privateProperties: {},
    }));
    const messages = buildCalendarListMessages(rows);
    assert.ok(messages.length > 1);
    assert.ok(messages.every(message => message.length <= 2000));
    const all = messages.join('\n\n');
    rows.slice(0, 20).forEach(({ event }) => assert.ok(all.includes(`ID: \`${event.id}\``)));
    assert.ok(all.endsWith('…ほか 5 件'));
    assert.equal(buildCalendarListMessages(rows.slice(0, 1)).length, 1);
});

test('every prize input is limited to the same length', () => {
    for (const [command, subcommands] of [
        [giveaway, ['start', 'schedule', 'edit']], [calendarpost, ['giveaway']], [calendaredit, ['giveaway']],
    ]) {
        for (const name of subcommands) {
            const { options } = command.data.toJSON().options.find(option => option.name === name);
            const prizes = options.filter(option => option.name.startsWith('prize'));
            assert.ok(prizes.length > 0);
            prizes.forEach(option => assert.equal(option.max_length, MAX_PRIZE_LENGTH));
        }
    }
    assert.throws(() => normalizeWebPrizes([{ name: '景'.repeat(201), winners: 1 }]), /景品1の名前が201文字/);
    assert.equal(normalizeWebPrizes([{ name: '景'.repeat(200), winners: 1 }]).length, 1);
});

async function finish({ winnerCount, posted = new Set(), failSlot, failure, failChannel }) {
    const row = {
        message_id: '1', guild_id: '2', channel_id: '3', prize: LONG_PRIZE, winner_count: winnerCount,
        end_time: new Date(Date.now() - 1000), status: 'RUNNING', winners: null,
        participants: Array.from({ length: winnerCount }, (_, index) => snowflake(index)),
    };
    const pool = {
        async query(sql, params) {
            if (sql.includes("SET status = 'ENDING'")) row.status = 'ENDING';
            else if (sql.includes("SET status = 'ENDED'")) row.status = 'ENDED';
            else if (sql.includes("SET status = 'ERRORED'")) row.status = 'ERRORED';
            else if (sql.includes("SET status = 'RUNNING'")) row.status = 'RUNNING';
            else if (sql.includes('SET winners')) row.winners = params.find(Array.isArray);
            return { rows: [{ ...row }], rowCount: 1 };
        },
    };
    const sent = [];
    const client = { channels: { fetch: async () => {
        if (failChannel) throw failChannel;
        return { id: '3' };
    } } };
    const run = () => checkFinishedGiveaways(client, [row], new Date(), {
        getPool: async () => pool,
        checkPosted: async (_pool, _key, slot) => posted.has(slot),
        deliverItem: async ({ slot, buildPayload }) => {
            if (slot === failSlot) throw failure;
            const payload = buildPayload('marker');
            sent.push({ slot, content: payload.content, embed: payload.embeds[0].toJSON() });
            posted.add(slot);
        },
        pickWinners: participants => participants,
        logger: silent,
    });
    await run();
    return { row, sent, posted, run };
}

test('100 winners are all announced and mentioned within the message limit', async () => {
    const { row, sent } = await finish({ winnerCount: 100 });
    assert.equal(row.status, 'ENDED');
    assert.deepEqual(sent.map(item => item.slot), ['result', 'result:1']);
    assert.ok(sent.every(item => item.content.length <= 2000 && item.embed.title.length <= 256));
    assert.ok(sent[0].embed.description.length <= 4096);
    const mentioned = sent.map(item => item.content).join(' ').split(' ');
    assert.deepEqual(mentioned, row.participants.map(id => `<@${id}>`));
    row.participants.forEach(id => assert.ok(sent[0].embed.description.includes(id)));
});

test('few or no winners still produce a single result message', async () => {
    for (const winnerCount of [0, 1, 50]) {
        const { row, sent } = await finish({ winnerCount });
        assert.equal(row.status, 'ENDED');
        assert.deepEqual(sent.map(item => item.slot), ['result']);
        assert.equal(Boolean(sent[0].content), winnerCount > 0);
    }
});

test('a failure after the result post never marks the giveaway as an error or reposts it', async () => {
    const permanent = Object.assign(new Error('Missing Permissions'), { code: 50013 });
    assert.equal((await finish({ winnerCount: 100, failSlot: 'result:1', failure: permanent })).row.status, 'ENDED');
    assert.equal((await finish({ winnerCount: 100, failSlot: 'result', failure: permanent })).row.status, 'ERRORED');
    const deleted = Object.assign(new Error('Unknown Channel'), { code: 10003 });
    assert.equal((await finish({ winnerCount: 100, posted: new Set(['result']), failChannel: deleted })).row.status, 'ENDED');

    const transient = await finish({ winnerCount: 100, failSlot: 'result:1', failure: new Error('ECONNRESET') });
    assert.equal(transient.row.status, 'ENDING');
    const resumed = await finish({ winnerCount: 100, posted: transient.posted });
    assert.deepEqual(resumed.sent.map(item => item.slot), ['result:1']);
    assert.equal(resumed.row.status, 'ENDED');
});

function giveawayInteraction({ subcommand, strings = {}, integers = {}, channel }) {
    const replies = [];
    return {
        guildId: '2', channel, user: { toString: () => '<@1>' },
        guild: { channels: { fetch: async () => channel } },
        options: {
            getSubcommand: () => subcommand,
            getString: name => strings[name] ?? null,
            getInteger: name => integers[name] ?? null,
        },
        deferReply: async () => {},
        editReply: async payload => { replies.push(payload); },
        replies,
    };
}

test('/giveaway reroll mentions 100 winners and reports a partly failed mention honestly', async () => {
    const participants = Array.from({ length: 100 }, (_, index) => snowflake(index));
    for (const failFollowUp of [false, true]) {
        const sent = [];
        const updates = [];
        const channel = { send: async payload => {
            if (sent.length === 1 && failFollowUp) throw new Error('ECONNRESET');
            sent.push(payload);
        } };
        const interaction = giveawayInteraction({ subcommand: 'reroll', strings: { message_id: '1' }, channel });
        const originalError = console.error;
        console.error = () => {};
        try {
            await giveaway.execute(interaction, {
                checkPermission: async () => true,
                getPool: async () => ({ query: async (sql, params) => {
                    if (sql.startsWith('UPDATE')) updates.push(params[0]);
                    return { rows: [{ channel_id: '3', prize: LONG_PRIZE, winner_count: 100, participants }] };
                } }),
            });
        } finally {
            console.error = originalError;
        }
        assert.equal(sent.length, failFollowUp ? 1 : 2);
        assert.ok(sent.every(payload => payload.content.length <= 2000));
        assert.equal(updates.length, 1);
        assert.match(interaction.replies.at(-1), failFollowUp ? /メンションを送れませんでした/ : /^✅ 新しい当選者を再抽選しました。$/);
        if (!failFollowUp) assert.equal(new Set(sent.flatMap(payload => payload.content.split(' '))).size, 100);
    }
});

test('/giveaway start, schedule and edit reject a prize over the limit before doing anything', async () => {
    for (const subcommand of ['start', 'schedule', 'edit']) {
        const interaction = giveawayInteraction({
            subcommand, strings: { prize: '景'.repeat(201), duration: '1h', message_id: '1' }, integers: { winners: 1 },
            channel: { send: async () => assert.fail('must not post') },
        });
        await giveaway.execute(interaction, {
            checkPermission: async () => true,
            getPool: async () => ({ query: async sql => {
                assert.ok(sql.startsWith('SELECT'));
                return { rows: [{ message_id: '1' }] };
            } }),
        });
        assert.match(interaction.replies.at(-1), /200文字以内/);
    }
});

test('/giveaway list stays within one embed and counts what it leaves out', async () => {
    const list = async (activeCount, scheduledCount, prize) => {
        const interaction = giveawayInteraction({ subcommand: 'list' });
        await giveaway.execute(interaction, {
            getPool: async () => ({}),
            getActiveGiveaways: async () => Array.from({ length: activeCount }, (_, index) => ({
                prize, guild_id: snowflake(0), channel_id: snowflake(1), message_id: snowflake(index), end_time: new Date(),
            })),
            getScheduledGiveaways: async () => Array.from({ length: scheduledCount }, (_, index) => ({
                id: index, prize, winner_count: 100, start_time: new Date(), giveaway_channel_id: snowflake(1),
            })),
        });
        return interaction.replies.at(-1).embeds[0].toJSON();
    };
    const crowded = await list(100, 10, LONG_PRIZE);
    assert.ok(embedLength(crowded) <= 6000);
    assert.ok(crowded.fields.length <= 25);
    const text = crowded.fields.map(field => field.value).join('');
    const shown = text.match(/メッセージに飛ぶ/g).length;
    assert.ok(text.includes(`…ほか ${100 - shown} 件`));
    assert.equal(text.match(/当選者数/g).length, 10);

    const normal = await list(20, 3, '景品');
    assert.doesNotThrow(() => new EmbedBuilder(normal));
    assert.ok(!JSON.stringify(normal).includes('…ほか'));
});
