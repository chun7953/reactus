import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { PermissionsBitField } from 'discord.js';
import { createAdminHandler } from '../src/web/adminHandler.js';

function createChannel(id, name, permsByMember) {
    return {
        id,
        name,
        guildId: 'guild-1',
        rawPosition: Number(id.replace(/\D/g, '')) || 0,
        isTextBased: () => true,
        isDMBased: () => false,
        permissionsFor: member => new PermissionsBitField(permsByMember[member.id] || []),
    };
}

function createFakeClient({
    memberPermissions = [PermissionsBitField.Flags.ManageMessages],
    channelPermissions = {},
    roles = [],
} = {}) {
    const member = {
        id: 'mod-1',
        displayName: 'Moderator',
        permissions: new PermissionsBitField(memberPermissions),
    };

    const channelsMap = new Map([
        ['100000000000000001', createChannel('100000000000000001', 'general', {
            'mod-1': channelPermissions['100000000000000001'] ?? [
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.ManageMessages,
            ],
        })],
        ['100000000000000002', createChannel('100000000000000002', 'readonly', {
            'mod-1': channelPermissions['100000000000000002'] ?? [
                PermissionsBitField.Flags.ViewChannel,
            ],
        })],
        ['100000000000000003', createChannel('100000000000000003', 'secret', {
            'mod-1': channelPermissions['100000000000000003'] ?? [],
        })],
    ]);

    const rolesMap = new Map([
        ['guild-1', { id: 'guild-1', name: '@everyone', position: 0, mentionable: false }],
        ...roles.map(role => [role.id, role]),
    ]);

    const guild = {
        id: 'guild-1',
        name: 'Test Guild',
        channels: {
            cache: channelsMap,
            fetch: async id => channelsMap.get(String(id)) || null,
        },
        roles: { cache: rolesMap },
        emojis: { cache: new Map() },
        members: {
            cache: new Map([['mod-1', member]]),
            fetch: async id => (id === 'mod-1' ? member : null),
        },
    };

    return {
        isReady: () => true,
        guilds: {
            cache: new Map([['guild-1', guild]]),
            fetch: async id => (id === 'guild-1' ? guild : null),
        },
    };
}

async function invokeHandler(handler, { method = 'GET', url, body = null }) {
    const rawBody = body === null ? '' : JSON.stringify(body);
    const req = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
    req.method = method;
    req.url = url;
    req.headers = {
        cookie: 'reactus_admin=valid-token',
    };

    let statusCode = 0;
    let headers = {};
    let responseBody = '';
    const res = {
        writeHead(code, hdrs = {}) {
            statusCode = code;
            headers = hdrs;
        },
        end(chunk) {
            if (chunk) responseBody += chunk.toString();
        },
    };

    const handled = await handler(req, res, new URL(url, 'https://reactus.fly.dev'));
    assert.equal(handled, true);
    return {
        statusCode,
        headers,
        json: responseBody ? JSON.parse(responseBody) : null,
    };
}

function baseDeps(overrides = {}) {
    const monitors = [
        { id: 1, guild_id: 'guild-1', channel_id: '100000000000000001', calendar_id: 'shared@cal', trigger_keyword: '連絡', mention_role: null },
        { id: 2, guild_id: 'guild-1', channel_id: '100000000000000002', calendar_id: 'shared@cal', trigger_keyword: '閲覧', mention_role: null },
        { id: 3, guild_id: 'guild-1', channel_id: '100000000000000003', calendar_id: 'shared@cal', trigger_keyword: '極秘', mention_role: null },
    ];
    return {
        getWebAdminSession: async () => ({ guild_id: 'guild-1', user_id: 'mod-1', expires_at: new Date(Date.now() + 60_000) }),
        getMonitorsByGuild: async () => monitors,
        currentMainCalendar: async () => 'shared@cal',
        listWebReactionRules: async () => [
            { channelId: '100000000000000001', trigger: 'ok', emojis: [] },
            { channelId: '100000000000000003', trigger: 'secret', emojis: [] },
        ],
        listWebSchedules: async () => [
            { id: 'ev-1', channelId: '100000000000000001', monitorId: 1, summary: 'public' },
            { id: 'ev-3', channelId: '100000000000000003', monitorId: 3, summary: 'secret' },
        ],
        listWebAnnouncements: async () => [
            { channelId: '100000000000000001', message: 'hello' },
            { channelId: '100000000000000003', message: 'top secret' },
        ],
        triggerBackup: async () => true,
        ...overrides,
    };
}

test('web admin hides channels the moderator cannot view and distinguishes canManage', async () => {
    const handler = createAdminHandler({ client: createFakeClient(), deps: baseDeps() });

    const boot = await invokeHandler(handler, { url: '/api/admin/bootstrap' });
    assert.equal(boot.statusCode, 200);
    assert.deepEqual(boot.json.channels.map(c => [c.id, c.canManage]), [
        ['100000000000000001', true],
        ['100000000000000002', false],
    ]);
    assert.deepEqual(boot.json.monitors.map(m => [m.id, m.canManage]), [
        [1, true],
        [2, false],
    ]);
    assert.deepEqual(boot.json.reactionRules.map(r => r.channelId), ['100000000000000001']);

    const events = await invokeHandler(handler, { url: '/api/admin/events' });
    assert.equal(events.statusCode, 200);
    assert.deepEqual(events.json.events.map(e => e.id), ['ev-1']);

    const announcements = await invokeHandler(handler, { url: '/api/admin/announcements' });
    assert.equal(announcements.statusCode, 200);
    assert.deepEqual(announcements.json.announcements.map(a => a.channelId), ['100000000000000001']);
});

test('POST /api/admin/calendar-monitors/update blocks hijacking a monitor owned by an unmanageable channel', async () => {
    let updateCalled = false;
    const handler = createAdminHandler({
        client: createFakeClient(),
        deps: baseDeps({
            updateWebCalendarMonitor: async () => {
                updateCalled = true;
                return { id: 3 };
            },
        }),
    });

    const response = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/calendar-monitors/update',
        body: {
            id: 3, // belongs to private channel 100000000000000003
            channelId: '100000000000000001', // manageable channel supplied by attacker
            calendarId: 'shared@cal',
            triggerKeyword: '極秘',
        },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(updateCalled, false);
});

test('POST /api/admin/update blocks editing an event owned by an unmanageable channel even with a forged monitorId', async () => {
    let updateCalled = false;
    const handler = createAdminHandler({
        client: createFakeClient(),
        deps: baseDeps({
            getWebScheduleDetail: async () => ({
                id: 'ev-3',
                calendarId: 'shared@cal',
                monitorId: 3, // private channel monitor
                channelId: '100000000000000003',
                type: 'post',
            }),
            updateWebSchedule: async () => {
                updateCalled = true;
                return { id: 'ev-3', summary: 'hijacked' };
            },
        }),
    });

    const response = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/update',
        body: {
            calendarId: 'shared@cal',
            eventId: 'ev-3',
            monitorId: 1, // forged manageable monitorId
            type: 'post',
            title: 'hijacked',
            body: 'owned',
        },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(updateCalled, false);
});

test('POST /api/admin/update rejects mismatched monitorId even for a manageable event', async () => {
    let updateCalled = false;
    const handler = createAdminHandler({
        client: createFakeClient(),
        deps: baseDeps({
            getWebScheduleDetail: async () => ({
                id: 'ev-1',
                calendarId: 'shared@cal',
                monitorId: 1,
                channelId: '100000000000000001',
                type: 'post',
            }),
            updateWebSchedule: async () => {
                updateCalled = true;
                return { id: 'ev-1', summary: 'ok' };
            },
        }),
    });

    const response = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/update',
        body: {
            calendarId: 'shared@cal',
            eventId: 'ev-1',
            monitorId: 2,
            type: 'post',
            title: 'ok',
        },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(updateCalled, false);
});

test('web admin write endpoints block @everyone, @here, and non-mentionable roles without MentionEveryone', async () => {
    const roles = [
        { id: '200000000000000001', name: 'OpenRole', position: 2, mentionable: true },
        { id: '200000000000000002', name: 'LockedRole', position: 3, mentionable: false },
    ];
    let createdCount = 0;
    const handler = createAdminHandler({
        client: createFakeClient({ roles }),
        deps: baseDeps({
            createWebSchedule: async () => {
                createdCount += 1;
                return { id: 'ev-new', summary: 'ok' };
            },
            saveWebAnnouncement: async () => {
                createdCount += 1;
                return { channelId: '100000000000000001', message: 'ok', posted: true };
            },
        }),
    });

    // @everyone in custom mention targets -> blocked
    const resEveryone = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/schedules',
        body: {
            monitorId: 1,
            type: 'post',
            title: 'test',
            body: 'hello',
            mention: { mode: 'custom', targets: [{ type: 'everyone' }] },
        },
    });
    assert.equal(resEveryone.statusCode, 403);

    // @everyone in post title -> blocked
    const resTitleEveryone = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/schedules',
        body: {
            monitorId: 1,
            type: 'post',
            title: '重要 @everyone',
            body: 'hello',
            mention: { mode: 'none' },
        },
    });
    assert.equal(resTitleEveryone.statusCode, 403);

    // @here in sticky announcement -> blocked
    const resAnnounceHere = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/announcements',
        body: { channelId: '100000000000000001', message: '重要 @here 確認してください' },
    });
    assert.equal(resAnnounceHere.statusCode, 403);

    // Non-mentionable role in schedule -> blocked
    const resLockedRole = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/schedules',
        body: {
            monitorId: 1,
            type: 'post',
            title: 'test',
            body: 'hello',
            mention: { mode: 'custom', targets: [{ type: 'role', id: '200000000000000002' }] },
        },
    });
    assert.equal(resLockedRole.statusCode, 403);
    assert.equal(createdCount, 0);

    // Mentionable role -> allowed
    const resOpenRole = await invokeHandler(handler, {
        method: 'POST',
        url: '/api/admin/schedules',
        body: {
            monitorId: 1,
            type: 'post',
            title: 'test',
            body: 'hello',
            mention: { mode: 'custom', targets: [{ type: 'role', id: '200000000000000001' }] },
        },
    });
    assert.equal(resOpenRole.statusCode, 201);
    assert.equal(createdCount, 1);

    // With MentionEveryone permission -> @everyone and locked role are allowed
    const privilegedHandler = createAdminHandler({
        client: createFakeClient({
            roles,
            channelPermissions: {
                '100000000000000001': [
                    PermissionsBitField.Flags.ViewChannel,
                    PermissionsBitField.Flags.ManageMessages,
                    PermissionsBitField.Flags.MentionEveryone,
                ],
            },
        }),
        deps: baseDeps({
            saveWebAnnouncement: async () => ({ channelId: '100000000000000001', message: '@everyone', posted: true }),
        }),
    });
    const resAllowed = await invokeHandler(privilegedHandler, {
        method: 'POST',
        url: '/api/admin/announcements',
        body: { channelId: '100000000000000001', message: '@everyone 確認してください' },
    });
    assert.equal(resAllowed.statusCode, 200);
});