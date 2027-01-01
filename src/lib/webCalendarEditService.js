import { get } from './settingsCache.js';
import { timedEventTime } from './calendarScheduling.js';
import { buildPrivatePropertiesPatch } from './calendarEditHelpers.js';
import { assertCalendarContentFits } from './calendarPostContent.js';
import { mergeDetailMentions } from './calendarMentions.js';
import { webScheduleDetail } from './webCalendarEditHelpers.js';
import { invalidateWebScheduleCache } from './webCalendarAdmin.js';
import {
    bindCalendarPostImageOwner,
    cloneCalendarPostImage,
    deleteCalendarPostImage,
    storeCalendarPostImageBuffer,
} from './calendarPostAssets.js';
import {
    hasCountRule,
    recurrenceBeforeTarget,
    recurrenceForRemainingCount,
    recurringTargetStart,
} from './calendarSeriesSplit.js';
import {
    buildCalendarRoutingProperties,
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

function permissionHelp(auth, calendarId) {
    return calendarPermissionHelp(auth, calendarId, 'の予定を変更できません');
}

function effectivePrivate(master, source) {
    return {
        ...(master?.extendedProperties?.private || {}),
        ...(source?.extendedProperties?.private || {}),
    };
}

async function resolveEvent(guildId, { calendarId, eventId, scope = 'instance' }, deps = {}) {
    if (!calendarId || !eventId) throw new Error('予定を特定できません。');
    if (!['instance', 'future', 'series'].includes(scope)) throw new Error('編集範囲が正しくありません。');

    const getMonitors = deps.getMonitors || get.monitorsByGuild;
    const getCalendarClient = deps.getCalendarClient || createGoogleCalendarClient;
    const monitors = await getMonitors(guildId);
    const calendarMonitors = monitors.filter(monitor => monitor.calendar_id === calendarId);
    if (calendarMonitors.length === 0) throw new Error('このカレンダーを操作する権限がありません。');

    const { calendar, auth } = await getCalendarClient();
    let source;
    try {
        source = (await calendar.events.get({ calendarId, eventId })).data;
    } catch (error) {
        if (error?.code === 403) throw new Error(permissionHelp(auth, calendarId));
        if (error?.code === 404) throw new Error('予定が見つかりません。既に削除されている可能性があります。');
        throw error;
    }

    let master = source;
    if (source.recurringEventId) {
        try {
            master = (await calendar.events.get({ calendarId, eventId: source.recurringEventId })).data;
        } catch (error) {
            if (error?.code === 403) throw new Error(permissionHelp(auth, calendarId));
            if (error?.code === 404) throw new Error('繰り返し予定の元データが見つかりません。');
            throw error;
        }
    }

    const mergedPrivate = effectivePrivate(master, source);
    const sourceRoute = resolveCalendarRoute(source, calendarMonitors, mergedPrivate);
    if (!sourceRoute) throw new Error('Reactusが管理している予定ではありません。');

    if (scope === 'future' && !source.recurringEventId) {
        throw new Error('「これ以降」は繰り返し予定の各回から選択してください。');
    }

    const target = scope === 'series' ? master : source;
    const targetRoute = resolveCalendarRoute(
        target,
        calendarMonitors,
        target === source ? mergedPrivate : (target.extendedProperties?.private || {}),
    );
    const route = targetRoute || sourceRoute;
    if (!route) throw new Error('Reactusが管理している予定ではありません。');

    return {
        calendar,
        auth,
        calendarId,
        source,
        target,
        master,
        effectivePrivate: mergedPrivate,
        monitor: route.monitor,
        targetType: route.type,
        originalWasRecurring: Boolean(source.recurringEventId || source.recurrence?.length || master.recurrence?.length),
    };
}

async function countInstancesBefore(calendar, calendarId, recurringEventId, targetStart) {
    let count = 0;
    let pageToken = undefined;
    do {
        const response = await calendar.events.instances({
            calendarId,
            eventId: recurringEventId,
            timeMax: targetStart.toISOString(),
            showDeleted: true,
            maxResults: 2500,
            ...(pageToken ? { pageToken } : {}),
        });
        count += (response.data.items || []).length;
        pageToken = response.data.nextPageToken || undefined;
    } while (pageToken);
    return count;
}

async function futureDetailEvent(resolved) {
    let recurrence = resolved.master.recurrence || [];
    if (hasCountRule(recurrence)) {
        const skipped = await countInstancesBefore(
            resolved.calendar,
            resolved.calendarId,
            resolved.master.id,
            recurringTargetStart(resolved.source),
        );
        recurrence = recurrenceForRemainingCount(recurrence, skipped);
    }
    return {
        ...resolved.source,
        recurrence,
        recurringEventId: resolved.master.id,
        extendedProperties: {
            ...(resolved.source.extendedProperties || {}),
            private: resolved.effectivePrivate,
        },
    };
}

function targetDetailEvent(resolved) {
    if (resolved.target === resolved.source && resolved.source.recurringEventId) {
        return {
            ...resolved.source,
            extendedProperties: {
                ...(resolved.source.extendedProperties || {}),
                private: resolved.effectivePrivate,
            },
        };
    }
    return resolved.target;
}

export async function getWebScheduleDetail(guildId, request, deps = {}) {
    const resolved = await resolveEvent(guildId, request, deps);
    const detailEvent = request.scope === 'future'
        ? await futureDetailEvent(resolved)
        : targetDetailEvent(resolved);
    const detail = {
        ...webScheduleDetail(detailEvent, resolved.monitor),
        requestedEventId: resolved.source.id,
        editEventId: resolved.target.id,
        scope: request.scope || 'instance',
        originalWasRecurring: resolved.originalWasRecurring,
    };
    return mergeDetailMentions(detail, resolved.monitor);
}

function privatePropertiesForUpdate(existing, payload, imageMode, newAssetId, monitor, targetType, {
    forInsert = false,
    masterProperties = null,
} = {}) {
    const patched = buildPrivatePropertiesPatch(existing || {}, {
        mentionConfig: payload?.mention || { mode: 'default' },
        assetMode: imageMode,
        assetId: newAssetId,
        forInsert,
        masterProperties,
    });
    return {
        ...patched,
        ...buildCalendarRoutingProperties(monitor, targetType),
    };
}

function buildRequestBody({ monitor, replacedEvent = null, ...options }) {
    const requestBody = buildScheduleFields(options);
    const { start, end } = requestBody;
    assertCalendarContentFits({
        type: options.targetType,
        summary: requestBody.summary,
        description: requestBody.description,
        privateProperties: options.privateProperties,
        monitor,
    });
    return {
        ...requestBody,
        start: timedEventTime(start, replacedEvent?.start),
        end: timedEventTime(end, replacedEvent?.end),
    };
}

function buildScheduleFields({ targetType, payload, start, privateProperties, recurrenceIncluded, recurrence }) {
    if (targetType === 'post') {
        const title = String(payload.title || '').trim();
        if (!title) throw new Error('タイトルを入力してください。');
        const durationMinutes = Number(payload.durationMinutes || 30);
        if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
            throw new Error('予定の長さは1〜1440分で指定してください。');
        }
        const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
        return {
            summary: title,
            description: String(payload.body || ''),
            start,
            end,
            extendedProperties: { private: privateProperties },
            ...(recurrenceIncluded ? { recurrence: recurrence || [] } : {}),
        };
    }

    const end = parseRequiredWebDateTime(payload.endTime, '抽選終了日時');
    if (end <= start) throw new Error('抽選終了日時は開始日時より後にしてください。');
    const prizes = normalizeWebPrizes(payload.prizes);
    const prizeLines = prizes.map(({ prize, winners }) => `【${prize}/${winners}】`);
    const description = [prizeLines.join('\n'), String(payload.message || '').trim()].filter(Boolean).join('\n');
    return {
        summary: prizes[0].prize,
        description,
        start,
        end,
        extendedProperties: { private: privateProperties },
        ...(recurrenceIncluded ? { recurrence: recurrence || [] } : {}),
    };
}

async function updateFutureSchedule(guildId, payload, resolved, targetType, start, imageMode, image, deps = {}) {
    const invalidateCache = deps.invalidateCache || invalidateWebScheduleCache;
    const targetStart = recurringTargetStart(resolved.source);
    const skipped = await countInstancesBefore(
        resolved.calendar,
        resolved.calendarId,
        resolved.master.id,
        targetStart,
    );

    if (skipped === 0) {
        return updateWebSchedule(guildId, { ...payload, scope: 'series' }, deps);
    }

    const originalRecurrence = [...(resolved.master.recurrence || [])];
    if (!originalRecurrence.length) throw new Error('繰り返しルールが見つかりません。');
    const trimmedRecurrence = recurrenceBeforeTarget(originalRecurrence, targetStart);
    const futureRecurrence = normalizeWebRecurrence(payload.recurrence, start);
    const existingPrivate = resolved.effectivePrivate;
    const oldAssetId = existingPrivate.reactusAssetId || null;
    let newAssetId = null;

    try {
        if (imageMode === 'replace') {
            newAssetId = deps.storeImage
                ? await deps.storeImage(guildId, image)
                : await storeCalendarPostImageBuffer(guildId, image);
        } else if (imageMode === 'keep' && oldAssetId) {
            newAssetId = deps.cloneImage
                ? await deps.cloneImage(guildId, oldAssetId)
                : await cloneCalendarPostImage(guildId, oldAssetId);
            if (!newAssetId) throw new Error('定期投稿の既存画像を複製できませんでした。');
        }

        const assetModeForNewSeries = imageMode === 'remove'
            ? 'remove'
            : (newAssetId ? 'replace' : 'keep');
        const privateProperties = privatePropertiesForUpdate(
            existingPrivate,
            payload,
            assetModeForNewSeries,
            newAssetId,
            resolved.monitor,
            targetType,
            { forInsert: true },
        );
        const requestBody = buildRequestBody({
            monitor: resolved.monitor,
            targetType,
            payload,
            start,
            privateProperties,
            recurrenceIncluded: true,
            recurrence: futureRecurrence,
        });

        await resolved.calendar.events.patch({
            calendarId: resolved.calendarId,
            eventId: resolved.master.id,
            requestBody: { recurrence: trimmedRecurrence },
        });

        try {
            const created = (await resolved.calendar.events.insert({
                calendarId: resolved.calendarId,
                requestBody,
            })).data;
            if (newAssetId) {
                if (deps.bindImage) {
                    await deps.bindImage(newAssetId, guildId, {
                        calendarId: resolved.calendarId,
                        eventId: created.id,
                    });
                } else {
                    await bindCalendarPostImageOwner(newAssetId, guildId, {
                        calendarId: resolved.calendarId,
                        eventId: created.id,
                    });
                }
            }
            invalidateCache(guildId);
            return created;
        } catch (error) {
            await resolved.calendar.events.patch({
                calendarId: resolved.calendarId,
                eventId: resolved.master.id,
                requestBody: { recurrence: originalRecurrence },
            }).catch(rollbackError => {
                console.error('[WebCalendarEdit] 繰り返し予定の分割ロールバックに失敗:', rollbackError);
            });
            throw error;
        }
    } catch (error) {
        if (newAssetId) {
            await (deps.deleteImage
                ? deps.deleteImage(newAssetId, guildId)
                : deleteCalendarPostImage(newAssetId, guildId)).catch(() => {});
        }
        if (error?.code === 403) throw new Error(permissionHelp(resolved.auth, resolved.calendarId));
        throw error;
    }
}

export async function updateWebSchedule(guildId, payload, deps = {}) {
    const invalidateCache = deps.invalidateCache || invalidateWebScheduleCache;
    const scope = payload?.scope || 'instance';
    const resolved = await resolveEvent(guildId, {
        calendarId: payload?.calendarId,
        eventId: payload?.eventId,
        scope,
    }, deps);
    const targetType = resolved.targetType;
    if (payload?.type !== targetType) throw new Error('予定の種類は編集時に変更できません。');

    const start = parseRequiredWebDateTime(payload.startTime, targetType === 'giveaway' ? '抽選開始日時' : '投稿日時');
    const recurrenceAllowed = !resolved.originalWasRecurring || scope === 'series' || scope === 'future';
    const recurrence = recurrenceAllowed ? normalizeWebRecurrence(payload.recurrence, start) : undefined;

    const imageMode = payload?.imageMode || 'keep';
    if (!['keep', 'replace', 'remove'].includes(imageMode)) throw new Error('画像の変更方法が正しくありません。');
    if (resolved.originalWasRecurring && scope === 'instance' && imageMode !== 'keep') {
        throw new Error('定期予定の画像変更は「これ以降」または「繰り返し全体」で編集してください。');
    }
    const image = imageMode === 'replace' ? decodeWebImage(payload.image) : null;
    if (imageMode === 'replace' && !image) throw new Error('置き換える画像を選択してください。');

    if (scope === 'future') {
        return updateFutureSchedule(guildId, payload, resolved, targetType, start, imageMode, image, deps);
    }

    const existingPrivate = scope === 'series'
        ? (resolved.master.extendedProperties?.private || {})
        : resolved.effectivePrivate;
    const masterProperties = (scope === 'instance' && resolved.source.recurringEventId)
        ? (resolved.master.extendedProperties?.private || null)
        : null;
    const oldAssetId = existingPrivate.reactusAssetId || null;
    let newAssetId = null;
    try {
        if (image) {
            newAssetId = deps.storeImage
                ? await deps.storeImage(guildId, image)
                : await storeCalendarPostImageBuffer(guildId, image);
        }
        const privateProperties = privatePropertiesForUpdate(
            existingPrivate,
            payload,
            imageMode,
            newAssetId,
            resolved.monitor,
            targetType,
            { forInsert: false, masterProperties },
        );
        const requestBody = buildRequestBody({
            monitor: resolved.monitor,
            replacedEvent: resolved.target,
            targetType,
            payload,
            start,
            privateProperties,
            recurrenceIncluded: recurrenceAllowed,
            recurrence,
        });

        let updated;
        try {
            updated = (await resolved.calendar.events.patch({
                calendarId: resolved.calendarId,
                eventId: resolved.target.id,
                requestBody,
            })).data;
        } catch (error) {
            if (error?.code === 403) throw new Error(permissionHelp(resolved.auth, resolved.calendarId));
            if (error?.code === 404) throw new Error('編集対象の予定が見つかりません。');
            throw error;
        }

        if (newAssetId) {
            if (deps.bindImage) {
                await deps.bindImage(newAssetId, guildId, {
                    calendarId: resolved.calendarId,
                    eventId: resolved.target.id,
                });
            } else {
                await bindCalendarPostImageOwner(newAssetId, guildId, {
                    calendarId: resolved.calendarId,
                    eventId: resolved.target.id,
                });
            }
        }
        if (imageMode !== 'keep' && oldAssetId) {
            await (deps.deleteImage
                ? deps.deleteImage(oldAssetId, guildId)
                : deleteCalendarPostImage(oldAssetId, guildId)).catch(() => {});
        }
        invalidateCache(guildId);
        return updated;
    } catch (error) {
        if (newAssetId) {
            await (deps.deleteImage
                ? deps.deleteImage(newAssetId, guildId)
                : deleteCalendarPostImage(newAssetId, guildId)).catch(() => {});
        }
        throw error;
    }
}
