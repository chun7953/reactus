import { get } from './settingsCache.js';
import {
    bindCalendarPostImageOwner,
    cloneCalendarPostImage,
    deleteCalendarPostImage,
} from './calendarPostAssets.js';
import { invalidateWebScheduleCache } from './webCalendarAdmin.js';
import {
    buildDuplicatedEventBody,
    mergeDuplicatePrivateProperties,
} from './calendarDuplicateHelpers.js';
import { assertCalendarContentFits } from './calendarPostContent.js';
import {
    buildCalendarRoutingProperties,
    calendarDisplaySummary,
    resolveCalendarRoute,
} from './calendarRouting.js';
import {
    calendarPermissionHelp,
    createGoogleCalendarClient,
    parseRequiredWebDateTime,
} from './webCalendarShared.js';

function permissionHelp(auth, calendarId) {
    return calendarPermissionHelp(auth, calendarId, '予定を書き込めません');
}

async function effectivePrivateProperties(calendar, calendarId, source) {
    const instancePrivate = source.extendedProperties?.private || {};
    if (!source.recurringEventId) return instancePrivate;

    try {
        const master = (await calendar.events.get({ calendarId, eventId: source.recurringEventId })).data;
        return mergeDuplicatePrivateProperties(
            master.extendedProperties?.private || {},
            instancePrivate,
        );
    } catch (error) {
        if (error?.code === 404) return instancePrivate;
        throw error;
    }
}

export async function duplicateWebSchedule(guildId, { calendarId, eventId, startTime }) {
    if (!calendarId || !eventId) throw new Error('複製元の予定を特定できません。');
    const newStart = parseRequiredWebDateTime(startTime, '複製先の開始日時');
    const monitors = await get.monitorsByGuild(guildId);
    const calendarMonitors = monitors.filter(monitor => monitor.calendar_id === calendarId);
    if (!calendarMonitors.length) throw new Error('このカレンダーを操作する権限がありません。');

    const { calendar, auth } = await createGoogleCalendarClient();
    let source;
    try {
        source = (await calendar.events.get({ calendarId, eventId })).data;
    } catch (error) {
        if (error?.code === 403) throw new Error(permissionHelp(auth, calendarId));
        if (error?.code === 404) throw new Error('複製元の予定が見つかりません。');
        throw error;
    }

    let sourcePrivate;
    try {
        sourcePrivate = await effectivePrivateProperties(calendar, calendarId, source);
    } catch (error) {
        if (error?.code === 403) throw new Error(permissionHelp(auth, calendarId));
        throw error;
    }
    const route = resolveCalendarRoute(source, calendarMonitors, sourcePrivate);
    if (!route) throw new Error('Reactusが管理している予定ではありません。');

    const sourceAssetId = sourcePrivate.reactusAssetId || null;
    const sourceWithEffectiveMetadata = {
        ...source,
        extendedProperties: {
            ...(source.extendedProperties || {}),
            private: sourcePrivate,
        },
    };

    let clonedAssetId = null;
    try {
        if (sourceAssetId) {
            clonedAssetId = await cloneCalendarPostImage(guildId, sourceAssetId);
            if (!clonedAssetId) throw new Error('複製元の画像を読み込めませんでした。');
        }

        const requestBody = buildDuplicatedEventBody(sourceWithEffectiveMetadata, newStart, {
            assetId: clonedAssetId,
            fallbackSummary: '複製',
        });
        requestBody.summary = calendarDisplaySummary(source, route);
        requestBody.extendedProperties = {
            ...(requestBody.extendedProperties || {}),
            private: {
                ...(requestBody.extendedProperties?.private || {}),
                ...buildCalendarRoutingProperties(route.monitor, route.type),
            },
        };

        assertCalendarContentFits({
            type: route.type,
            summary: requestBody.summary,
            description: requestBody.description,
            privateProperties: requestBody.extendedProperties.private,
            monitor: route.monitor,
        });
        const response = await calendar.events.insert({ calendarId, requestBody });
        if (clonedAssetId) {
            await bindCalendarPostImageOwner(clonedAssetId, guildId, {
                calendarId,
                eventId: response.data.id,
            });
        }
        invalidateWebScheduleCache(guildId);
        return response.data;
    } catch (error) {
        if (clonedAssetId) await deleteCalendarPostImage(clonedAssetId, guildId).catch(() => {});
        if (error?.code === 403 || error?.code === 404) throw new Error(permissionHelp(auth, calendarId));
        throw error;
    }
}
