import { get } from './settingsCache.js';
import { calendarEventTime, calendarTimeValue, formatJstDateTime } from './calendarScheduling.js';
import {
    bindCalendarPostImageOwner,
    deleteCalendarPostImage,
    storeCalendarPostImageBuffer,
} from './calendarPostAssets.js';
import { listAllCalendarEvents } from './calendarEventPager.js';
import { recurrenceBeforeTarget, recurringTargetStart } from './calendarSeriesSplit.js';
import { resolveCalendarEventPrivateProperties } from './calendarEventMetadata.js';
import { formatCalendarPostDescription } from './calendarDescription.js';
import { assertCalendarContentFits } from './calendarPostContent.js';
import { mentionPrivateProperties } from './calendarMentions.js';
import {
    buildCalendarRoutingProperties,
    calendarDisplaySummary,
    cleanCalendarTrigger,
    resolveCalendarRoute,
} from './calendarRouting.js';
import {
    calendarPermissionHelp,
    createGoogleCalendarClient,
    decodeWebImage,
    normalizeWebPrizes,
    normalizeWebRecurrence,
    parseRequiredWebDateTime,
} from './webCalendarShared.js';

function cleanKeyword(value) {
    return cleanCalendarTrigger(value);
}

function permissionHelp(auth, calendarId) {
    return calendarPermissionHelp(auth, calendarId, '予定を書き込めません');
}

async function findMonitor(guildId, monitorId, type, getMonitors = get.monitorsByGuild) {
    const monitors = await getMonitors(guildId);
    const monitor = monitors.find(candidate => String(candidate.id) === String(monitorId));
    if (!monitor) throw new Error('投稿先のカレンダー設定が見つかりません。');
    const keyword = cleanKeyword(monitor.trigger_keyword);
    if (type === 'giveaway' && keyword !== 'ラキショ') {
        throw new Error('選択した投稿先は抽選用に設定されていません。');
    }
    if (type === 'post' && keyword === 'ラキショ') {
        throw new Error('選択した投稿先は通常投稿用に設定されていません。');
    }
    return monitor;
}

async function insertEvent({ calendar, auth, monitor, type, requestBody }) {
    assertCalendarContentFits({
        type,
        summary: requestBody.summary,
        description: requestBody.description,
        privateProperties: requestBody.extendedProperties.private,
        monitor,
    });
    try {
        const response = await calendar.events.insert({
            calendarId: monitor.calendar_id,
            requestBody,
        });
        return response.data;
    } catch (error) {
        if (error?.code === 403 || error?.code === 404) {
            throw new Error(permissionHelp(auth, monitor.calendar_id));
        }
        throw error;
    }
}

export async function createWebSchedule(guildId, payload, deps = {}) {
    const getMonitors = deps.getMonitors || get.monitorsByGuild;
    const getCalendarClient = deps.getCalendarClient || createGoogleCalendarClient;
    const type = payload?.type;
    if (!['post', 'giveaway'].includes(type)) throw new Error('予定の種類が正しくありません。');
    const monitor = await findMonitor(guildId, payload.monitorId, type, getMonitors);
    const start = parseRequiredWebDateTime(payload.startTime, type === 'giveaway' ? '抽選開始日時' : '投稿日時');
    const recurrence = normalizeWebRecurrence(payload.recurrence, start);
    const mentionProperties = mentionPrivateProperties(payload.mention || {});
    const image = decodeWebImage(payload.image);
    let assetId = null;

    try {
        if (image) {
            assetId = deps.storeImage
                ? await deps.storeImage(guildId, image)
                : await storeCalendarPostImageBuffer(guildId, image);
        }
        const privateProperties = {
            ...mentionProperties,
            ...buildCalendarRoutingProperties(monitor, type),
            ...(assetId ? { reactusAssetId: assetId } : {}),
        };
        const { calendar, auth } = await getCalendarClient();

        if (type === 'post') {
            const title = String(payload.title || '').trim();
            if (!title) throw new Error('タイトルを入力してください。');
            const durationMinutes = Number(payload.durationMinutes || 30);
            if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
                throw new Error('予定の長さは1〜1440分で指定してください。');
            }
            const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
            const event = await insertEvent({
                calendar,
                auth,
                monitor,
                type,
                requestBody: {
                    summary: title,
                    description: String(payload.body || ''),
                    start: { dateTime: formatJstDateTime(start), timeZone: 'Asia/Tokyo' },
                    end: { dateTime: formatJstDateTime(end), timeZone: 'Asia/Tokyo' },
                    extendedProperties: { private: privateProperties },
                    ...(recurrence ? { recurrence } : {}),
                },
            });
            if (assetId) {
                if (deps.bindImage) {
                    await deps.bindImage(assetId, guildId, {
                        calendarId: monitor.calendar_id,
                        eventId: event.id,
                    });
                } else {
                    await bindCalendarPostImageOwner(assetId, guildId, {
                        calendarId: monitor.calendar_id,
                        eventId: event.id,
                    });
                }
            }
            return event;
        }

        const end = parseRequiredWebDateTime(payload.endTime, '抽選終了日時');
        if (end <= start) throw new Error('抽選終了日時は開始日時より後にしてください。');
        const prizes = normalizeWebPrizes(payload.prizes);
        const prizeLines = prizes.map(({ prize, winners }) => `【${prize}/${winners}】`);
        const description = [prizeLines.join('\n'), String(payload.message || '').trim()].filter(Boolean).join('\n');
        const event = await insertEvent({
            calendar,
            auth,
            monitor,
            type,
            requestBody: {
                summary: prizes[0].prize,
                description,
                start: { dateTime: formatJstDateTime(start), timeZone: 'Asia/Tokyo' },
                end: { dateTime: formatJstDateTime(end), timeZone: 'Asia/Tokyo' },
                extendedProperties: { private: privateProperties },
                ...(recurrence ? { recurrence } : {}),
            },
        });
        if (assetId) {
            if (deps.bindImage) {
                await deps.bindImage(assetId, guildId, {
                    calendarId: monitor.calendar_id,
                    eventId: event.id,
                });
            } else {
                await bindCalendarPostImageOwner(assetId, guildId, {
                    calendarId: monitor.calendar_id,
                    eventId: event.id,
                });
            }
        }
        return event;
    } catch (error) {
        if (assetId) {
            await (deps.deleteImage
                ? deps.deleteImage(assetId, guildId)
                : deleteCalendarPostImage(assetId, guildId)).catch(() => {});
        }
        throw error;
    }
}

export async function listWebSchedules(guildId, days = 90, pastDays = 0) {
    const safeDays = Math.max(1, Math.min(365, Number(days) || 90));
    const safePastDays = Math.max(0, Math.min(365, Number(pastDays) || 0));
    const monitors = await get.monitorsByGuild(guildId);
    const byCalendar = new Map();
    for (const monitor of monitors) {
        if (!byCalendar.has(monitor.calendar_id)) byCalendar.set(monitor.calendar_id, []);
        byCalendar.get(monitor.calendar_id).push(monitor);
    }
    if (byCalendar.size === 0) return [];

    const { calendar } = await createGoogleCalendarClient();
    const now = new Date();
    const timeMin = new Date(now.getTime() - safePastDays * 24 * 60 * 60 * 1000);
    const timeMax = new Date(now.getTime() + safeDays * 24 * 60 * 60 * 1000);
    const rows = [];
    const masterMetadataCache = new Map();
    for (const [calendarId, calendarMonitors] of byCalendar) {
        const events = await listAllCalendarEvents(calendar, {
            calendarId,
            timeMin: timeMin.toISOString(),
            timeMax: timeMax.toISOString(),
            singleEvents: true,
            orderBy: 'startTime',
            maxResults: 250,
            timeZone: 'Asia/Tokyo',
        });
        for (const event of events) {
            const privateProperties = await resolveCalendarEventPrivateProperties(
                calendar,
                calendarId,
                event,
                masterMetadataCache,
            );
            const route = resolveCalendarRoute(event, calendarMonitors, privateProperties);
            if (!route) continue;
            const monitor = route.monitor;
            rows.push({
                id: event.id,
                calendarId,
                monitorId: monitor.id,
                channelId: monitor.channel_id,
                triggerKeyword: cleanKeyword(monitor.trigger_keyword),
                type: route.type,
                summary: calendarDisplaySummary(event, route),
                description: route.type === 'giveaway'
                    ? formatCalendarPostDescription(event.description)
                    : (event.description || ''),
                start: calendarTimeValue(event.start),
                end: calendarTimeValue(event.end),
                recurringEventId: event.recurringEventId || null,
                hasImage: Boolean(privateProperties.reactusAssetId),
                htmlLink: event.htmlLink || null,
                isPast: calendarEventTime(event.end || event.start) < now,
            });
        }
    }
    rows.sort((a, b) => new Date(a.start) - new Date(b.start));
    return rows;
}

function sameOccurrenceStart(instance, master) {
    const instanceStart = recurringTargetStart(instance).getTime();
    const masterStart = calendarEventTime(master.start).getTime();
    return Number.isFinite(masterStart) && instanceStart === masterStart;
}

export async function deleteWebSchedule(guildId, { calendarId, eventId, scope = 'instance' }) {
    if (!['instance', 'future', 'series'].includes(scope)) throw new Error('削除範囲が正しくありません。');
    const monitors = await get.monitorsByGuild(guildId);
    const calendarMonitors = monitors.filter(monitor => monitor.calendar_id === calendarId);
    if (calendarMonitors.length === 0) throw new Error('このカレンダーを操作する権限がありません。');
    const { calendar, auth } = await createGoogleCalendarClient();
    try {
        const response = await calendar.events.get({ calendarId, eventId });
        const event = response.data;
        const privateProperties = await resolveCalendarEventPrivateProperties(calendar, calendarId, event);
        const route = resolveCalendarRoute(event, calendarMonitors, privateProperties);
        if (!route) throw new Error('Reactusが管理している予定ではありません。');

        let master = null;
        if (event.recurringEventId) {
            master = (await calendar.events.get({ calendarId, eventId: event.recurringEventId })).data;
        }

        if (scope === 'future') {
            if (!master) throw new Error('「これ以降を削除」は繰り返し予定の各回で使用してください。');
            const assetId = master.extendedProperties?.private?.reactusAssetId || null;
            if (sameOccurrenceStart(event, master)) {
                await calendar.events.delete({ calendarId, eventId: master.id });
                await deleteCalendarPostImage(assetId, guildId).catch(() => {});
                return { deletedSeries: true, deletedFuture: true };
            }
            const targetStart = recurringTargetStart(event);
            await calendar.events.patch({
                calendarId,
                eventId: master.id,
                requestBody: { recurrence: recurrenceBeforeTarget(master.recurrence || [], targetStart) },
            });
            return { deletedSeries: false, deletedFuture: true };
        }

        const deleteSeries = scope === 'series' && Boolean(master);
        const deleteId = deleteSeries ? master.id : event.id;
        const assetId = deleteSeries
            ? master.extendedProperties?.private?.reactusAssetId || null
            : event.extendedProperties?.private?.reactusAssetId || null;
        await calendar.events.delete({ calendarId, eventId: deleteId });
        if (!event.recurringEventId || deleteSeries) {
            await deleteCalendarPostImage(assetId, guildId).catch(() => {});
        }
        return { deletedSeries: Boolean(deleteSeries), deletedFuture: false };
    } catch (error) {
        if (error?.code === 403) {
            throw new Error(permissionHelp(auth, calendarId));
        }
        if (error?.code === 404) throw new Error('予定が見つかりません。既に削除されている可能性があります。');
        throw error;
    }
}
