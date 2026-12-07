import assert from 'node:assert/strict';
import test from 'node:test';
import command, { editPostedMessage } from '../src/commands/utility/editpost.js';

const messageId = '333333333333333333';
const channelId = '222222222222222222';
const url = `https://discord.com/channels/111111111111111111/${channelId}/${messageId}`;
const fixture = ({ allow = true, author = 'bot', sticky = false, components = [], embeds = [], content = 'A<br>B', guildId = '111111111111111111' } = {}) => {
    const calls = [];
    const channelFetches = [];
    const messageFetches = [];
    const message = { author: { id: author }, editable: true, content, components, embeds, url, edit: async payload => calls.push(payload) };
    const channel = { guildId, isTextBased: () => true, messages: { fetch: async options => { messageFetches.push(options); return message; } }, permissionsFor: () => ({ has: () => allow }) };
    const interaction = { guildId: '111111111111111111', channelId, client: { user: { id: 'bot' }, channels: { fetch: async id => { channelFetches.push(id); return channel; } } }, user: { id: 'member' }, guild: { members: { fetch: async () => ({}) } } };
    return { calls, channelFetches, messageFetches, interaction, lookupAnnouncement: async () => sticky ? { message: content } : null };
};

test('repair edits the same message without changing attachments, embeds or reactions or pinging mentions', async () => {
    const f = fixture({ content: 'A<br><b>B</b>\n<@&123>' });
    await editPostedMessage({ ...f, mode: 'repair', messageId });
    assert.deepEqual(f.calls, [{ content: 'A\n**B**\n<@&123>', allowedMentions: { parse: [], repliedUser: false } }]);
});

test('manual edit preserves raw Markdown and only changes content', async () => {
    const f = fixture();
    await editPostedMessage({ ...f, mode: 'edit', messageId, body: '**更新**\n<@&123>' });
    assert.deepEqual(f.calls, [{ content: '**更新**\n<@&123>', allowedMentions: { parse: [], repliedUser: false } }]);
});

for (const [name, options, args] of [
    ['missing permission', { allow: false }, {}],
    ['other author', { author: 'other' }, {}],
    ['sticky announcement', { sticky: true }, {}],
    ['interactive post', { components: [{}] }, {}],
    ['rich embed', { embeds: [{ data: { type: 'rich' } }] }, {}],
    ['foreign channel', { guildId: '444444444444444444' }, {}],
    ['URL input is rejected', {}, { messageId: url }],
    ['invalid ID', {}, { messageId: '123' }],
    ['empty body', {}, { mode: 'edit', body: '' }],
    ['oversize body', {}, { mode: 'edit', body: 'a'.repeat(2001) }],
    ['unchanged', {}, { mode: 'edit', body: 'A<br>B' }],
    ['already decoded entity', { content: 'A &lt; B' }, {}],
]) {
    test('does not edit: ' + name, async () => {
        const f = fixture(options);
        await editPostedMessage({ ...f, mode: 'repair', messageId, ...args });
        assert.equal(f.calls.length, 0);
    });
}


test('default channel and message ID are used for a repair', async () => {
    const f = fixture();
    await editPostedMessage({ ...f, mode: 'repair', messageId });
    assert.deepEqual(f.channelFetches, [channelId]);
    assert.deepEqual(f.messageFetches, [{ message: messageId, force: true }]);
    assert.equal(f.calls.length, 1);
});

test('explicit channel is used instead of the interaction channel', async () => {
    const f = fixture();
    const targetChannelId = '555555555555555555';
    await editPostedMessage({ ...f, mode: 'repair', messageId, targetChannelId });
    assert.deepEqual(f.channelFetches, [targetChannelId]);
    assert.equal(f.calls.length, 1);
});

test('command payload uses ID and optional channel, with required options first', () => {
    const options = command.data.toJSON().options;
    assert.deepEqual(options.map(o => [o.name, o.options.map(p => [p.name, Boolean(p.required)])]), [
        ['repair', [['message_id', true], ['channel', false]]],
        ['edit', [['message_id', true], ['body', true], ['channel', false]]],
    ]);
});


test('normal scheduled post remains editable with its footer-only recovery marker', async () => {
    const f = fixture({ embeds: [{ data: { type: 'rich', footer: { text: 'Reactus投稿: 1234567890abcdef12345678' } } }] });
    await editPostedMessage({ ...f, mode: 'edit', messageId, body: 'updated' });
    assert.deepEqual(f.calls, [{ content: 'updated', allowedMentions: { parse: [], repliedUser: false } }]);
});
