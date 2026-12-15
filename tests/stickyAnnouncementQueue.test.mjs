import assert from 'node:assert/strict';
import test from 'node:test';
import { enqueueAutoAnnounce } from '../src/events/messageCreate.js';
import { saveWebAnnouncement } from '../src/lib/webAnnouncementService.js';

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

test('sticky announcement refreshes coalesce bursts, delete all trimmed duplicates, and ignore bot messages', async () => {
    const botId = 'bot-1';
    const visible = new Map();
    let seq = 1;
    const addMsg = (authorId, content) => {
        const id = String(seq++);
        visible.set(id, {
            id,
            author: { id: authorId },
            content,
            delete: async () => { visible.delete(id); },
        });
    };

    // Two stale copies exist, while DB still holds trailing whitespace.
    addMsg(botId, '固定案内');
    addMsg(botId, '固定案内');

    const firstFetchStarted = deferred();
    const firstFetchGate = deferred();
    let fetchCalls = 0;
    let sendCalls = 0;
    const channel = {
        id: '100000000000000001',
        client: { user: { id: botId } },
        messages: {
            fetch: async () => {
                fetchCalls += 1;
                if (fetchCalls === 1) {
                    firstFetchStarted.resolve();
                    await firstFetchGate.promise;
                }
                return new Map(visible);
            },
        },
        send: async payload => {
            sendCalls += 1;
            addMsg(botId, String(payload.content).trim());
        },
    };

    const humanMessage = id => ({
        id,
        guild: { id: 'guild-1' },
        channel,
        client: { user: { id: botId } },
        author: { id: 'user-1', bot: false },
    });

    const botMessage = {
        id: 'other-bot-msg',
        guild: { id: 'guild-1' },
        channel,
        client: { user: { id: botId } },
        author: { id: 'other-bot', bot: true },
    };

    const deps = {
        getAnnouncement: async () => ({ message: '  固定案内  \n' }),
    };

    // Bot message must be ignored completely.
    await enqueueAutoAnnounce(botMessage, deps);
    assert.equal(fetchCalls, 0);

    // Burst of 5 human messages while the first refresh is paused:
    // message 1 runs immediately; messages 2..5 coalesce into 1 trailing refresh.
    const p1 = enqueueAutoAnnounce(humanMessage('m1'), deps);
    await firstFetchStarted.promise;
    const p2 = enqueueAutoAnnounce(humanMessage('m2'), deps);
    const p3 = enqueueAutoAnnounce(humanMessage('m3'), deps);
    const p4 = enqueueAutoAnnounce(humanMessage('m4'), deps);
    const p5 = enqueueAutoAnnounce(humanMessage('m5'), deps);

    firstFetchGate.resolve();
    await Promise.all([p1, p2, p3, p4, p5]);

    assert.equal(fetchCalls, 2);
    assert.equal(sendCalls, 2);
    assert.equal([...visible.values()].filter(m => m.author.id === botId).length, 1);
});

test('saveWebAnnouncement and messageCreate auto-announce serialize on the same per-channel queue', async () => {
    const events = [];
    const saveSendGate = deferred();
    const botId = 'bot-1';
    const visible = new Map();
    let seq = 1;

    const channel = {
        id: '100000000000000099',
        name: 'announce',
        client: { user: { id: botId } },
        isTextBased: () => true,
        messages: {
            fetch: async () => {
                events.push('fetch');
                return new Map(visible);
            },
        },
        send: async payload => {
            events.push(`send:${payload.content}`);
            if (payload.content === '新案内' && events.filter(e => e === 'send:新案内').length === 1) {
                await saveSendGate.promise;
            }
            const id = String(seq++);
            visible.set(id, {
                id,
                author: { id: botId },
                content: payload.content,
                delete: async () => {
                    events.push(`delete:${payload.content}`);
                    visible.delete(id);
                },
            });
        },
    };
    const guild = {
        channels: {
            cache: new Map([[channel.id, channel]]),
            fetch: async () => channel,
        },
    };
    let storedMessage = null;
    const fakePool = {
        query: async (sql, params) => {
            if (sql.startsWith('SELECT message')) {
                return { rows: storedMessage ? [{ message: storedMessage }] : [] };
            }
            if (sql.startsWith('INSERT INTO announcements')) {
                storedMessage = params[2];
                return { rowCount: 1, rows: [] };
            }
            return { rowCount: 0, rows: [] };
        },
    };

    const savePromise = saveWebAnnouncement(
        'guild-2',
        { channelId: channel.id, message: '新案内' },
        guild,
        { getPool: async () => fakePool, invalidate: () => {} },
    );
    // Let saveWebAnnouncement enter channel.send and pause there.
    await new Promise(resolve => setTimeout(resolve, 10));

    const refreshPromise = enqueueAutoAnnounce(
        {
            guild: { id: 'guild-2' },
            channel,
            client: { user: { id: botId } },
            author: { id: 'user-2', bot: false },
        },
        { getAnnouncement: async () => ({ message: storedMessage }) },
    );

    // Refresh must not fetch/send while saveWebAnnouncement is still in progress.
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(events, ['fetch', 'send:新案内']);

    saveSendGate.resolve();
    await Promise.all([savePromise, refreshPromise]);

    assert.deepEqual(events, [
        'fetch',
        'send:新案内',
        'fetch',
        'delete:新案内',
        'send:新案内',
    ]);
    assert.equal(visible.size, 1);
});
