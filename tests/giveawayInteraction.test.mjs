import assert from 'node:assert/strict';
import test from 'node:test';
import { EmbedBuilder } from 'discord.js';
import { handleGiveawayParticipation } from '../src/events/interactionCreate.js';

function fixture() {
    const calls = [];
    const interaction = {
        createdTimestamp: Date.now(),
        user: { id: 'user-1' },
        client: { user: { username: 'Reactus' } },
        message: {
            id: 'message-1',
            embeds: [new EmbedBuilder().setTitle('Prize').addFields({ name: '当選者数', value: '1名' })],
            async edit() { calls.push('display'); },
        },
        async deferReply() { calls.push('ack'); },
        async editReply(message) { calls.push(message); },
    };
    const dependencies = {
        getPool: async () => {
            calls.push('pool');
            return {
                async query() {
                    return {
                        rows: [{
                            message_id: 'message-1',
                            prize: 'Prize',
                            winner_count: 1,
                            participants: ['user-1'],
                            status: 'RUNNING',
                            end_time: new Date(Date.now() + 60_000),
                        }],
                    };
                },
            };
        },
        toggleParticipant: async () => {
            calls.push('toggle');
            return { joined: true, winner_count: 1, participants: ['user-1'] };
        },
        logger: { error() { calls.push('error'); }, warn() {} },
    };
    return { calls, interaction, dependencies };
}

test('a failed initial response cannot mutate participation or reject the event handler', async () => {
    const { calls, interaction, dependencies } = fixture();
    interaction.deferReply = async () => { calls.push('ack'); throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); };
    await handleGiveawayParticipation(interaction, dependencies);
    assert.deepEqual(calls, ['ack', 'error']);
});

test('registered participation is acknowledged before a failed public display edit', async () => {
    const { calls, interaction, dependencies } = fixture();
    interaction.message.edit = async () => { calls.push('display'); throw new Error('rate limit'); };
    await handleGiveawayParticipation(interaction, dependencies);
    assert.deepEqual(calls, ['ack', 'pool', 'toggle', '✅ 抽選に参加しました！', 'display', 'error']);
});

test('database failure is contained and does not report successful participation', async () => {
    const { calls, interaction, dependencies } = fixture();
    dependencies.toggleParticipant = async () => { calls.push('toggle'); throw new Error('database unavailable'); };
    await handleGiveawayParticipation(interaction, dependencies);
    assert.deepEqual(calls, ['ack', 'pool', 'toggle', 'error', '参加状態を確認できませんでした。連打せず、管理者に確認してください。']);
});

test('a failed completion response does not reject or repeat the database toggle', async () => {
    const { calls, interaction, dependencies } = fixture();
    interaction.editReply = async () => { calls.push('reply'); throw new Error('network failure'); };
    await handleGiveawayParticipation(interaction, dependencies);
    assert.deepEqual(calls, ['ack', 'pool', 'toggle', 'reply', 'error', 'display']);
});
