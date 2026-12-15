import assert from 'node:assert/strict';
import test from 'node:test';
import {
    MAX_ANNOUNCEMENT_LENGTH,
    deleteWebAnnouncement,
    normalizeAnnouncementText,
    saveWebAnnouncement,
} from '../src/lib/webAnnouncementService.js';

test('sticky announcement preserves line breaks, URLs, and Discord channel links while trimming outer whitespace', () => {
    const input = '  質問はこちら\r\n<#123456789012345678>\r\nhttps://example.com/help \r\n';
    assert.equal(
        normalizeAnnouncementText(input),
        '質問はこちら\n<#123456789012345678>\nhttps://example.com/help',
    );
});

test('sticky announcement rejects blank text and Discord-overlong messages', () => {
    assert.throws(() => normalizeAnnouncementText('  \n  '), /案内文を入力/);
    assert.throws(() => normalizeAnnouncementText('あ'.repeat(MAX_ANNOUNCEMENT_LENGTH + 1)), /2000文字以内/);
    assert.equal(normalizeAnnouncementText('あ'.repeat(MAX_ANNOUNCEMENT_LENGTH)).length, MAX_ANNOUNCEMENT_LENGTH);
});

test('saveWebAnnouncement and deleteWebAnnouncement clean up trimmed visible copies and send suppressed embeds', async () => {
    const stored = new Map();
    const visibleMessages = new Map();
    let seq = 1;

    const addVisible = (authorId, content) => {
        const id = String(seq++);
        visibleMessages.set(id, {
            id,
            author: { id: authorId },
            content,
            delete: async () => { visibleMessages.delete(id); },
        });
    };

    // Simulate an old announcement stored with trailing whitespace while Discord trimmed the visible copy.
    stored.set('guild-1:100000000000000001', '古い案内   \n');
    addVisible('bot-1', '古い案内');
    addVisible('bot-1', '古い案内');
    addVisible('user-1', '通常の会話');

    const sentPayloads = [];
    const channel = {
        id: '100000000000000001',
        name: 'general',
        client: { user: { id: 'bot-1' } },
        isTextBased: () => true,
        messages: {
            fetch: async () => new Map(visibleMessages),
        },
        send: async payload => {
            sentPayloads.push(payload);
            addVisible('bot-1', String(payload.content).trim());
        },
    };
    const guild = {
        channels: {
            cache: new Map([[channel.id, channel]]),
            fetch: async id => (id === channel.id ? channel : null),
        },
    };
    const fakePool = {
        query: async (sql, params) => {
            const key = `${params[0]}:${params[1]}`;
            if (sql.startsWith('SELECT message FROM announcements')) {
                const value = stored.get(key);
                return { rows: value ? [{ message: value }] : [] };
            }
            if (sql.startsWith('INSERT INTO announcements')) {
                stored.set(key, params[2]);
                return { rowCount: 1, rows: [] };
            }
            if (sql.startsWith('DELETE FROM announcements')) {
                const existed = stored.delete(key);
                return { rowCount: existed ? 1 : 0, rows: [] };
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
    };

    const invalidated = [];
    const saved = await saveWebAnnouncement(
        'guild-1',
        { channelId: channel.id, message: '  新しい案内\nリンク <#100000000000000002>  ' },
        guild,
        {
            getPool: async () => fakePool,
            invalidate: (g, c) => invalidated.push(`${g}:${c}`),
        },
    );

    assert.equal(saved.message, '新しい案内\nリンク <#100000000000000002>');
    assert.equal(saved.posted, true);
    assert.equal(stored.get('guild-1:100000000000000001'), '新しい案内\nリンク <#100000000000000002>');
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual([...visibleMessages.values()].map(m => m.content), [
        '通常の会話',
        '新しい案内\nリンク <#100000000000000002>',
    ]);

    const removed = await deleteWebAnnouncement(
        'guild-1',
        { channelId: channel.id },
        guild,
        {
            getPool: async () => fakePool,
            invalidate: (g, c) => invalidated.push(`${g}:${c}`),
        },
    );
    assert.equal(removed.deleted, true);
    assert.equal(removed.removedVisibleMessages, 1);
    assert.deepEqual([...visibleMessages.values()].map(m => m.content), ['通常の会話']);
    assert.equal(invalidated.length, 2);
});
