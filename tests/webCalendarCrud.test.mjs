import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebSchedule } from '../src/lib/webCalendarAdminCore.js';
import {
    getWebScheduleDetail,
    updateWebSchedule,
} from '../src/lib/webCalendarEditService.js';

const MONITOR = {
    id: 10,
    guild_id: 'guild-1',
    channel_id: '100000000000000001',
    calendar_id: 'cal@example.com',
    trigger_keyword: 'ご連絡',
    mention_role: '200000000000000001',
};

test('createWebSchedule writes rich custom mentions in a single events.insert without extra PATCH or description clutter', async () => {
    const insertCalls = [];
    let patchCalls = 0;
    const calendar = {
        events: {
            insert: async params => {
                insertCalls.push(params);
                return { data: { id: 'ev-1', summary: params.requestBody.summary } };
            },
            patch: async () => {
                patchCalls += 1;
                return { data: {} };
            },
        },
    };

    const created = await createWebSchedule('guild-1', {
        monitorId: MONITOR.id,
        type: 'post',
        title: '定期メンテ告知',
        body: '今夜22時から実施します',
        startTime: '2026-12-20T22:00',
        durationMinutes: 30,
        mention: {
            mode: 'custom',
            targets: [
                { type: 'role', id: '200000000000000002' },
                { type: 'everyone' },
            ],
        },
    }, {
        getMonitors: async () => [MONITOR],
        getCalendarClient: async () => ({ calendar, auth: {} }),
    });

    assert.equal(created.id, 'ev-1');
    assert.equal(insertCalls.length, 1);
    assert.equal(patchCalls, 0);
    const body = insertCalls[0].requestBody;
    assert.equal(body.description, '今夜22時から実施します');
    assert.equal(body.extendedProperties.private.reactusMentionMode, 'none');
    assert.equal(body.extendedProperties.private.reactusMentionTargets, 'r:200000000000000002,everyone');
    assert.equal(body.extendedProperties.private.reactusTriggerKeyword, 'ご連絡');
    assert.equal(
        Object.values(body.extendedProperties.private).every(v => typeof v === 'string'),
        true,
    );
});

test('getWebScheduleDetail inherits master image and mention metadata on scope=instance and merges inline legacy tokens', async () => {
    const masterEvent = {
        id: 'series-1',
        summary: '週次連絡',
        description: '本文',
        start: { dateTime: '2026-12-15T21:00:00+09:00' },
        end: { dateTime: '2026-12-15T21:30:00+09:00' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
        extendedProperties: {
            private: {
                reactusManaged: '1',
                reactusMonitorId: String(MONITOR.id),
                reactusChannelId: MONITOR.channel_id,
                reactusType: 'post',
                reactusTriggerKeyword: 'ご連絡',
                reactusAssetId: 'asset-master',
                reactusMentionMode: 'none',
                reactusMentionTargets: 'r:200000000000000002',
            },
        },
    };
    const instanceEvent = {
        id: 'series-1_20261222T120000Z',
        recurringEventId: 'series-1',
        summary: '週次連絡',
        description: '今週の本文\n<@300000000000000001>',
        start: { dateTime: '2026-12-22T21:00:00+09:00' },
        end: { dateTime: '2026-12-22T21:30:00+09:00' },
        // Instance omits extendedProperties.private, as Google Calendar often does for unedited occurrences.
    };

    const calendar = {
        events: {
            get: async ({ eventId }) => ({ data: eventId === 'series-1' ? masterEvent : instanceEvent }),
        },
    };

    const detail = await getWebScheduleDetail('guild-1', {
        calendarId: MONITOR.calendar_id,
        eventId: instanceEvent.id,
        scope: 'instance',
    }, {
        getMonitors: async () => [MONITOR],
        getCalendarClient: async () => ({ calendar, auth: {} }),
    });

    assert.equal(detail.hasImage, true);
    assert.equal(detail.type, 'post');
    assert.equal(detail.body, '今週の本文');
    assert.deepEqual(detail.mention, {
        mode: 'custom',
        targets: [
            { type: 'role', id: '200000000000000002' },
            { type: 'user', id: '300000000000000001' },
        ],
    });
});

test('updateWebSchedule deletes removed image and mention keys with explicit null in a single PATCH and invalidates cache', async () => {
    const patchCalls = [];
    const deletedAssets = [];
    const invalidatedGuilds = [];
    const standaloneEvent = {
        id: 'ev-standalone',
        summary: '旧タイトル',
        description: '旧本文',
        start: { dateTime: '2026-12-20T21:00:00+09:00' },
        end: { dateTime: '2026-12-20T21:30:00+09:00' },
        extendedProperties: {
            private: {
                reactusManaged: '1',
                reactusMonitorId: String(MONITOR.id),
                reactusChannelId: MONITOR.channel_id,
                reactusType: 'post',
                reactusTriggerKeyword: 'ご連絡',
                reactusAssetId: 'old-asset',
                reactusMentionMode: 'none',
                reactusMentionTargets: 'r:200000000000000002',
                reactusMentionRoleId: '200000000000000002',
            },
        },
    };
    const calendar = {
        events: {
            get: async () => ({ data: standaloneEvent }),
            patch: async params => {
                patchCalls.push(params);
                return { data: { id: standaloneEvent.id, summary: params.requestBody.summary } };
            },
        },
    };

    await updateWebSchedule('guild-1', {
        calendarId: MONITOR.calendar_id,
        eventId: standaloneEvent.id,
        scope: 'instance',
        type: 'post',
        title: '新タイトル',
        body: '新本文',
        startTime: '2026-12-20T22:00',
        durationMinutes: 45,
        mention: { mode: 'none' },
        imageMode: 'remove',
        recurrence: { unit: 'once', interval: 1 },
    }, {
        getMonitors: async () => [MONITOR],
        getCalendarClient: async () => ({ calendar, auth: {} }),
        deleteImage: async (assetId, guildId) => { deletedAssets.push([assetId, guildId]); },
        invalidateCache: guildId => { invalidatedGuilds.push(guildId); },
    });

    assert.equal(patchCalls.length, 1);
    const patchedPrivate = patchCalls[0].requestBody.extendedProperties.private;
    assert.equal(patchedPrivate.reactusAssetId, null);
    assert.equal(patchedPrivate.reactusMentionMode, 'none');
    assert.equal(patchedPrivate.reactusMentionRoleId, null);
    assert.equal(patchedPrivate.reactusMentionTargets, null);
    assert.deepEqual(deletedAssets, [['old-asset', 'guild-1']]);
    assert.deepEqual(invalidatedGuilds, ['guild-1']);
});

test('updateWebSchedule on scope=instance preserves master assetId and shadows master custom mentions with empty string', async () => {
    const patchCalls = [];
    const masterEvent = {
        id: 'series-2',
        summary: '週次連絡',
        description: '本文',
        start: { dateTime: '2026-12-15T21:00:00+09:00' },
        end: { dateTime: '2026-12-15T21:30:00+09:00' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
        extendedProperties: {
            private: {
                reactusManaged: '1',
                reactusMonitorId: String(MONITOR.id),
                reactusChannelId: MONITOR.channel_id,
                reactusType: 'post',
                reactusTriggerKeyword: 'ご連絡',
                reactusAssetId: 'master-img-1',
                reactusMentionMode: 'none',
                reactusMentionTargets: 'r:200000000000000002',
            },
        },
    };
    const instanceEvent = {
        id: 'series-2_20261222T120000Z',
        recurringEventId: 'series-2',
        summary: '週次連絡',
        description: '本文',
        start: { dateTime: '2026-12-22T21:00:00+09:00' },
        end: { dateTime: '2026-12-22T21:30:00+09:00' },
    };
    const calendar = {
        events: {
            get: async ({ eventId }) => ({ data: eventId === 'series-2' ? masterEvent : instanceEvent }),
            patch: async params => {
                patchCalls.push(params);
                return { data: { id: instanceEvent.id, summary: params.requestBody.summary } };
            },
        },
    };

    await updateWebSchedule('guild-1', {
        calendarId: MONITOR.calendar_id,
        eventId: instanceEvent.id,
        scope: 'instance',
        type: 'post',
        title: '今週だけメンションなし',
        body: '静かに投稿',
        startTime: '2026-12-22T21:00',
        durationMinutes: 30,
        mention: { mode: 'none' },
        imageMode: 'keep',
    }, {
        getMonitors: async () => [MONITOR],
        getCalendarClient: async () => ({ calendar, auth: {} }),
        invalidateCache: () => {},
    });

    assert.equal(patchCalls.length, 1);
    const patchedPrivate = patchCalls[0].requestBody.extendedProperties.private;
    assert.equal(patchedPrivate.reactusAssetId, 'master-img-1');
    assert.equal(patchedPrivate.reactusMentionMode, 'none');
    assert.equal(patchedPrivate.reactusMentionTargets, '');
});

test('updateWebSchedule on scope=future strips nulls from events.insert when removing image and mentions', async () => {
    const insertCalls = [];
    const patchCalls = [];
    const masterEvent = {
        id: 'series-3',
        summary: '週次連絡',
        description: '本文',
        start: { dateTime: '2026-12-15T21:00:00+09:00' },
        end: { dateTime: '2026-12-15T21:30:00+09:00' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
        extendedProperties: {
            private: {
                reactusManaged: '1',
                reactusMonitorId: String(MONITOR.id),
                reactusChannelId: MONITOR.channel_id,
                reactusType: 'post',
                reactusTriggerKeyword: 'ご連絡',
                reactusAssetId: 'master-img-3',
                reactusMentionMode: 'none',
                reactusMentionTargets: 'r:200000000000000002',
            },
        },
    };
    const instanceEvent = {
        id: 'series-3_20261222T120000Z',
        recurringEventId: 'series-3',
        originalStartTime: { dateTime: '2026-12-22T21:00:00+09:00' },
        summary: '週次連絡',
        description: '本文',
        start: { dateTime: '2026-12-22T21:00:00+09:00' },
        end: { dateTime: '2026-12-22T21:30:00+09:00' },
    };
    const calendar = {
        events: {
            get: async ({ eventId }) => ({ data: eventId === 'series-3' ? masterEvent : instanceEvent }),
            instances: async () => ({ data: { items: [{ id: 'series-3_20261215T120000Z' }] } }),
            patch: async params => {
                patchCalls.push(params);
                return { data: {} };
            },
            insert: async params => {
                insertCalls.push(params);
                return { data: { id: 'series-3-split', summary: params.requestBody.summary } };
            },
        },
    };

    await updateWebSchedule('guild-1', {
        calendarId: MONITOR.calendar_id,
        eventId: instanceEvent.id,
        scope: 'future',
        type: 'post',
        title: '今後の週次連絡',
        body: '画像もメンションもなし',
        startTime: '2026-12-22T21:00',
        durationMinutes: 30,
        mention: { mode: 'none' },
        imageMode: 'remove',
        recurrence: { unit: 'week', interval: 1 },
    }, {
        getMonitors: async () => [MONITOR],
        getCalendarClient: async () => ({ calendar, auth: {} }),
        invalidateCache: () => {},
    });

    assert.equal(patchCalls.length, 1);
    assert.equal(insertCalls.length, 1);
    const insertedPrivate = insertCalls[0].requestBody.extendedProperties.private;
    assert.equal('reactusAssetId' in insertedPrivate, false);
    assert.equal('reactusMentionTargets' in insertedPrivate, false);
    assert.equal('reactusMentionRoleId' in insertedPrivate, false);
    assert.equal(insertedPrivate.reactusMentionMode, 'none');
    assert.equal(Object.values(insertedPrivate).every(v => typeof v === 'string'), true);
});

function allDayCalendar(overrides = {}) {
    const calls = [];
    const event = {
        id: 'day-1',
        summary: '終日のお知らせ',
        description: '本文',
        start: { date: '2027-01-05' },
        end: { date: '2027-01-06' },
        extendedProperties: { private: {
            reactusManaged: '1', reactusMonitorId: '10', reactusType: 'post', reactusMentionMode: 'none',
        } },
        ...overrides,
    };
    const record = async params => {
        calls.push(params);
        return { data: { ...event, ...params.requestBody } };
    };
    return {
        calls,
        deps: {
            getMonitors: async () => [MONITOR],
            getCalendarClient: async () => ({
                calendar: { events: { get: async () => ({ data: event }), patch: record, insert: record } },
                auth: {},
            }),
            invalidateCache: () => {},
        },
    };
}

test('an all-day event opens at the midnight it is posted and keeps that time when saved', async () => {
    const { calls, deps } = allDayCalendar();
    const detail = await getWebScheduleDetail('guild-1', { calendarId: MONITOR.calendar_id, eventId: 'day-1' }, deps);
    assert.equal(detail.startTime, '2027-01-05T00:00');
    assert.equal(detail.endTime, '2027-01-06T00:00');

    await updateWebSchedule('guild-1', { ...detail, eventId: 'day-1' }, deps);
    assert.deepEqual(calls[0].requestBody.start, {
        dateTime: '2027-01-05T00:00:00+09:00', timeZone: 'Asia/Tokyo', date: null,
    });
    assert.deepEqual(calls[0].requestBody.end, {
        dateTime: '2027-01-06T00:00:00+09:00', timeZone: 'Asia/Tokyo', date: null,
    });
});

test('creating or editing a schedule too long for Discord fails before Google Calendar is changed', async () => {
    const { calls, deps } = allDayCalendar();
    const payload = {
        monitorId: 10,
        calendarId: MONITOR.calendar_id,
        eventId: 'day-1',
        type: 'post',
        title: 'お知らせ',
        body: 'あ'.repeat(2000),
        startTime: '2027-01-05T09:00',
        mention: { mode: 'none' },
    };
    await assert.rejects(createWebSchedule('guild-1', payload, deps), /2000文字まで/);
    await assert.rejects(updateWebSchedule('guild-1', payload, deps), /2000文字まで/);
    assert.equal(calls.length, 0);
});
