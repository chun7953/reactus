import assert from 'node:assert/strict';
import test from 'node:test';
import { editPostedMessage } from '../src/commands/utility/editpost.js';

const url = 'https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333';
const fixture = ({ allow = true, author = 'bot', sticky = false, components = [], embeds = [], content = 'A<br>B', guildId = '111111111111111111' } = {}) => {
    const calls = [];
    const message = { author: { id: author }, editable: true, content, components, embeds, url, edit: async payload => calls.push(payload) };
    const channel = { guildId, isTextBased: () => true, messages: { fetch: async () => message }, permissionsFor: () => ({ has: () => allow }) };
    const interaction = { guildId: '111111111111111111', client: { user: { id: 'bot' }, channels: { fetch: async () => channel } }, user: { id: 'member' }, guild: { members: { fetch: async () => ({}) } } };
    return { calls, interaction, lookupAnnouncement: async () => sticky ? { message: content } : null };
};

test('repair edits the same message without changing attachments, embeds or reactions or pinging mentions', async () => {
    const f = fixture({ content: 'A<br><b>B</b>\n<@&123>' });
    await editPostedMessage({ ...f, mode: 'repair', url });
    assert.deepEqual(f.calls, [{ content: 'A\n**B**\n<@&123>', allowedMentions: { parse: [], repliedUser: false } }]);
});

test('manual edit preserves raw Markdown and only changes content', async () => {
    const f = fixture();
    await editPostedMessage({ ...f, mode: 'edit', url, body: '**更新**\n<@&123>' });
    assert.deepEqual(f.calls, [{ content: '**更新**\n<@&123>', allowedMentions: { parse: [], repliedUser: false } }]);
});

for (const [name, options, args] of [
    ['missing permission', { allow: false }, {}],
    ['other author', { author: 'other' }, {}],
    ['sticky announcement', { sticky: true }, {}],
    ['interactive post', { components: [{}] }, {}],
    ['rich embed', { embeds: [{ data: { type: 'rich' } }] }, {}],
    ['foreign channel', { guildId: '444444444444444444' }, {}],
    ['foreign URL', {}, { url: url.replace('111111111111111111', '444444444444444444') }],
    ['empty body', {}, { mode: 'edit', body: '' }],
    ['oversize body', {}, { mode: 'edit', body: 'a'.repeat(2001) }],
    ['unchanged', {}, { mode: 'edit', body: 'A<br>B' }],
    ['already decoded entity', { content: 'A &lt; B' }, {}],
]) {
    test('does not edit: ' + name, async () => {
        const f = fixture(options);
        await editPostedMessage({ ...f, mode: 'repair', url, ...args });
        assert.equal(f.calls.length, 0);
    });
}
