import assert from 'node:assert/strict';
import test from 'node:test';
import { EmbedBuilder } from 'discord.js';
import giveawayCommand from '../src/commands/giveaway/giveaway.js';

function createInteraction({
    subcommand,
    strings = {},
    integers = {},
    channel = null,
    guildChannels = new Map(),
} = {}) {
    const replies = [];
    let deferred = false;
    const defaultChannel = channel || {
        id: '100000000000000001',
        toString: () => '<#100000000000000001>',
        send: async () => ({ id: 'msg-new', edit: async () => {}, delete: async () => {} }),
        messages: { fetch: async () => null },
    };
    guildChannels.set(defaultChannel.id, defaultChannel);
    return {
        guildId: 'guild-1',
        channelId: defaultChannel.id,
        channel: defaultChannel,
        user: { id: 'user-1', toString: () => '<@user-1>' },
        client: { user: { id: 'bot-1', username: 'Reactus' } },
        guild: {
            channels: {
                fetch: async id => guildChannels.get(id) || null,
            },
        },
        options: {
            getSubcommand: () => subcommand,
            getString: name => (Object.prototype.hasOwnProperty.call(strings, name) ? strings[name] : null),
            getInteger: name => (Object.prototype.hasOwnProperty.call(integers, name) ? integers[name] : null),
        },
        deferReply: async () => { deferred = true; },
        editReply: async payload => {
            replies.push(typeof payload === 'string' ? payload : payload.content);
        },
        get deferred() { return deferred; },
        replies,
    };
}

test('/giveaway schema enforces winners min=1 on start, schedule, and edit', () => {
    const json = giveawayCommand.data.toJSON();
    for (const subName of ['start', 'schedule', 'edit']) {
        const sub = json.options.find(opt => opt.name === subName);
        const winnersOpt = sub.options.find(opt => opt.name === 'winners');
        assert.equal(winnersOpt.min_value, 1, `${subName}.winners must have min_value=1`);
        assert.equal(winnersOpt.max_value, 100, `${subName}.winners must have max_value=100`);
    }
});

test('/giveaway edit succeeds on calendar-created giveaway embed without fields[2] (host field)', async () => {
    const editedPayloads = [];
    const calendarEmbed = new EmbedBuilder()
        .setTitle('🎉 景品: 旧景品')
        .setDescription('リアクションを押して参加しよう！')
        .addFields({ name: '当選者数', value: '1名', inline: true }); // Only 1 field, no fields[2]!

    const message = {
        id: 'msg-cal-1',
        embeds: [calendarEmbed],
        edit: async payload => { editedPayloads.push(payload); },
    };
    const channel = {
        id: '100000000000000001',
        messages: { fetch: async () => message },
    };
    const pool = {
        query: async (sql) => {
            if (sql.startsWith('SELECT * FROM giveaways')) {
                return {
                    rows: [{
                        message_id: 'msg-cal-1',
                        guild_id: 'guild-1',
                        channel_id: channel.id,
                        prize: '旧景品',
                        winner_count: 1,
                        end_time: new Date(Date.now() + 3600_000),
                        participants: [],
                        status: 'RUNNING',
                    }],
                };
            }
            if (sql.startsWith('UPDATE giveaways SET')) {
                assert.match(sql, /AND guild_id = \$\d+ AND status = 'RUNNING'/);
                return {
                    rows: [{
                        message_id: 'msg-cal-1',
                        guild_id: 'guild-1',
                        channel_id: channel.id,
                        prize: '新景品',
                        winner_count: 3,
                        end_time: new Date(Date.now() + 3600_000),
                        participants: ['u1'],
                        status: 'RUNNING',
                    }],
                };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };

    const interaction = createInteraction({
        subcommand: 'edit',
        strings: { message_id: 'msg-cal-1', prize: '新景品' },
        integers: { winners: 3 },
        channel,
    });
    await giveawayCommand.execute(interaction, {
        checkPermission: async () => true,
        getPool: async () => pool,
    });

    assert.equal(editedPayloads.length, 1);
    const updatedFields = editedPayloads[0].embeds[0].toJSON().fields;
    assert.equal(updatedFields[0].value, '3名');
    assert.equal(updatedFields[1].value, '1名');
    assert.equal(updatedFields[2].value, 'ボット(Reactus)');
    assert.match(interaction.replies[0], /情報を更新しました/);
});

test('/giveaway restore resets validation_fails to 0 atomically', async () => {
    const queries = [];
    const pool = {
        query: async (sql, params) => {
            queries.push({ sql, params });
            return { rows: [{ message_id: 'msg-err', status: 'RUNNING', validation_fails: 0 }] };
        },
    };
    const interaction = createInteraction({
        subcommand: 'restore',
        strings: { message_id: 'msg-err' },
    });

    await giveawayCommand.execute(interaction, {
        checkPermission: async () => true,
        getPool: async () => pool,
    });

    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /SET status = 'RUNNING', validation_fails = 0/);
    assert.match(queries[0].sql, /AND guild_id = \$2 AND status = 'ERRORED'/);
    assert.match(interaction.replies[0], /進行中に復元しました/);
});

test('/giveaway start posts disabled button before DB insert, enables after, and cleans up on DB failure', async () => {
    const steps = [];
    let deleted = false;
    const channel = {
        id: '100000000000000001',
        send: async payload => {
            const btn = payload.components[0].toJSON().components[0];
            steps.push(`send:disabled=${Boolean(btn.disabled)}`);
            return {
                id: 'msg-start-1',
                edit: async editPayload => {
                    const editBtn = editPayload.components[0].toJSON().components[0];
                    steps.push(`edit:disabled=${Boolean(editBtn.disabled)}`);
                },
                delete: async () => { deleted = true; },
            };
        },
    };
    const pool = {
        query: async () => {
            steps.push('db:insert');
            return { rowCount: 1 };
        },
    };

    const interaction = createInteraction({
        subcommand: 'start',
        strings: { prize: '景品A', duration: '1h' },
        integers: { winners: 2 },
        channel,
    });
    await giveawayCommand.execute(interaction, {
        checkPermission: async () => true,
        getPool: async () => pool,
    });

    assert.deepEqual(steps, ['send:disabled=true', 'db:insert', 'edit:disabled=false']);
    assert.equal(deleted, false);

    // If DB insert fails, the orphaned message is deleted.
    const failingPool = { query: async () => { throw new Error('DB down'); } };
    const interaction2 = createInteraction({
        subcommand: 'start',
        strings: { prize: '景品B', duration: '1h' },
        integers: { winners: 1 },
        channel,
    });
    await giveawayCommand.execute(interaction2, {
        checkPermission: async () => true,
        getPool: async () => failingPool,
    });
    assert.equal(deleted, true);
});

test('/giveaway fix rolls back old giveaway to RUNNING if recreating the new message fails', async () => {
    const queries = [];
    const oldMessage = {
        id: 'msg-old',
        embeds: [new EmbedBuilder().addFields(
            { name: '当選者数', value: '1名' },
            { name: '参加者', value: '2名' },
            { name: '主催者', value: '<@host>' },
        )],
        edit: async () => {},
    };
    const channel = {
        id: '100000000000000001',
        messages: { fetch: async () => oldMessage },
        send: async () => { throw new Error('Discord send failed'); },
    };
    const pool = {
        query: async (sql, params) => {
            queries.push({ sql, params });
            if (sql.startsWith('SELECT * FROM giveaways')) {
                return {
                    rows: [{
                        message_id: 'msg-old',
                        guild_id: 'guild-1',
                        channel_id: channel.id,
                        prize: '景品X',
                        winner_count: 1,
                        end_time: new Date(Date.now() + 3600_000),
                        participants: ['u1', 'u2'],
                        status: 'RUNNING',
                    }],
                };
            }
            if (sql.includes("SET status = 'CANCELLED'")) {
                return {
                    rows: [{
                        message_id: 'msg-old',
                        guild_id: 'guild-1',
                        channel_id: channel.id,
                        prize: '景品X',
                        winner_count: 1,
                        end_time: new Date(Date.now() + 3600_000),
                        participants: ['u1', 'u2', 'u3'],
                        status: 'CANCELLED',
                    }],
                };
            }
            return { rowCount: 1, rows: [] };
        },
    };

    const interaction = createInteraction({
        subcommand: 'fix',
        strings: { message_id: 'msg-old' },
        channel,
    });
    await giveawayCommand.execute(interaction, {
        checkPermission: async () => true,
        getPool: async () => pool,
    });

    assert.equal(queries.some(q => q.sql.includes("SET status = 'RUNNING'") && q.sql.includes("status = 'CANCELLED'")), true);
    assert.match(interaction.replies[0], /エラーが発生しました/);
});

test('/giveaway schedule uses Discord timestamp format and rejects invalid calendar dates', async () => {
    let inserted = false;
    const pool = {
        query: async () => {
            inserted = true;
            return { rows: [{ id: 1 }] };
        },
    };

    const badDate = createInteraction({
        subcommand: 'schedule',
        strings: { prize: '景品', start_time: '2099-02-31 21:00', duration: '1h' },
        integers: { winners: 1 },
    });
    await giveawayCommand.execute(badDate, {
        checkPermission: async () => true,
        getPool: async () => pool,
    });
    assert.equal(inserted, false);
    assert.match(badDate.replies[0], /未来の正しい日時/);

    const goodDate = createInteraction({
        subcommand: 'schedule',
        strings: { prize: '景品', start_time: '2099-05-01 21:00', duration: '1h' },
        integers: { winners: 1 },
    });
    await giveawayCommand.execute(goodDate, {
        checkPermission: async () => true,
        getPool: async () => pool,
    });
    assert.equal(inserted, true);
    assert.match(goodDate.replies[0], /<t:\d+:F>/);
});
