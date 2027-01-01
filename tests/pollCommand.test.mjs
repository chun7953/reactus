import assert from 'node:assert/strict';
import test from 'node:test';
import { PermissionsBitField } from 'discord.js';

import poll from '../src/commands/utility/poll.js';

async function run(options, { mention = null, canMentionEveryone = true } = {}) {
    const reactions = [];
    const replies = [];
    let sent = null;
    const message = { id: '1', react: async emoji => { reactions.push(emoji); }, edit: async () => {} };
    await poll.execute({
        options: { getString: name => ({ question: 'Q', options, mention })[name] },
        guild: { id: '100000000000000000', roles: { cache: new Map([['123456789012345678', { mentionable: false }]]) } },
        member: {},
        channel: {
            permissionsFor: () => new PermissionsBitField(canMentionEveryone ? PermissionsBitField.Flags.MentionEveryone : 0n),
            send: async payload => { sent = payload; return message; },
        },
        deferReply: async () => {},
        editReply: async reply => { replies.push(reply.content ?? reply); },
    });
    return { reactions, replies, sent, description: sent?.embeds[0].data.description };
}

test('options starting with digits get letter reactions and keep their text', async () => {
    const { reactions, description } = await run('21時,1番,#3,赤');
    assert.deepEqual(reactions, ['🇦', '🇧', '🇨', '🇩']);
    assert.equal(description, '🇦 21時\n🇧 1番\n🇨 #3\n🇩 赤');
});

test('leading unicode, keycap, joined and custom emoji are still used as reactions', async () => {
    const { reactions, description } = await run('🍎 りんご,1️⃣ 一番,👩‍💻開発,<:ok:123456> 可,👍');
    assert.deepEqual(reactions, ['🍎', '1️⃣', '👩‍💻', '<:ok:123456>', '👍']);
    assert.match(description, /^🍎 りんご\n1️⃣ 一番\n👩‍💻 開発\n<:ok:123456> 可\n👍 \u200b$/u);
});

test('mentions are sent as message content so that they notify', async () => {
    assert.equal((await run('a,b', { mention: '@everyone' })).sent.content, '@everyone');
    for (const mention of ['123456789012345678', '<@&123456789012345678>']) {
        assert.equal((await run('a,b', { mention })).sent.content, '<@&123456789012345678>');
    }
    assert.equal((await run('a,b')).sent.content, undefined);
});

test('mentions need permission and must be recognizable', async () => {
    for (const mention of ['@everyone', '123456789012345678']) {
        const { sent, replies } = await run('a,b', { mention, canMentionEveryone: false });
        assert.equal(sent, null);
        assert.match(replies[0], /権限が必要です/);
    }
    const unknown = await run('a,b', { mention: 'みんな' });
    assert.equal(unknown.sent, null);
    assert.match(unknown.replies[0], /ロールID/);
});
