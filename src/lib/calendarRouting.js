export function cleanCalendarTrigger(value) {
    return String(value || '').replace(/[【】]/g, '').trim();
}

export function buildCalendarRoutingProperties(monitor, type) {
    if (!monitor?.id || !monitor?.channel_id) {
        throw new Error('カレンダー投稿先の情報が不足しています。');
    }
    if (!['post', 'giveaway'].includes(type)) {
        throw new Error('カレンダー予定の種類が正しくありません。');
    }
    return {
        reactusManaged: '1',
        reactusMonitorId: String(monitor.id),
        reactusChannelId: String(monitor.channel_id),
        reactusType: type,
        reactusTriggerKeyword: cleanCalendarTrigger(monitor.trigger_keyword),
    };
}

export function hasCalendarRoutingMetadata(properties = {}) {
    return String(properties?.reactusManaged || '') === '1'
        || Boolean(properties?.reactusMonitorId)
        || Boolean(properties?.reactusType);
}

function legacyMonitorForEvent(event, monitors) {
    const text = `${event?.summary || ''}\n${event?.description || ''}`;
    return (monitors || []).find(monitor => {
        const keyword = cleanCalendarTrigger(monitor?.trigger_keyword);
        return keyword && text.includes(`【${keyword}】`);
    }) || null;
}

export function resolveCalendarRoute(event, monitors, properties = event?.extendedProperties?.private || {}) {
    const list = monitors || [];
    if (hasCalendarRoutingMetadata(properties)) {
        const monitorId = String(properties?.reactusMonitorId || '');
        const channelId = String(properties?.reactusChannelId || '');
        const triggerKeyword = cleanCalendarTrigger(properties?.reactusTriggerKeyword);
        const metadataType = String(properties?.reactusType || '');
        let monitor = monitorId
            ? list.find(candidate => String(candidate?.id) === monitorId) || null
            : null;
        if (!monitor && channelId) {
            const sameChannel = list.filter(candidate => String(candidate?.channel_id) === channelId);
            if (triggerKeyword) {
                const byKeyword = sameChannel.filter(
                    candidate => cleanCalendarTrigger(candidate?.trigger_keyword) === triggerKeyword,
                );
                if (byKeyword.length === 1) monitor = byKeyword[0];
            }
            if (!monitor && sameChannel.length === 1) {
                monitor = sameChannel[0];
            }
            if (!monitor && sameChannel.length > 1 && (metadataType === 'giveaway' || metadataType === 'post')) {
                const byType = sameChannel.filter(candidate => {
                    const isGiveaway = cleanCalendarTrigger(candidate?.trigger_keyword) === 'ラキショ';
                    return metadataType === 'giveaway' ? isGiveaway : !isGiveaway;
                });
                if (byType.length === 1) monitor = byType[0];
            }
        } else if (!monitor && !channelId && triggerKeyword) {
            const byKeyword = list.filter(
                candidate => cleanCalendarTrigger(candidate?.trigger_keyword) === triggerKeyword,
            );
            if (byKeyword.length === 1) monitor = byKeyword[0];
        }
        if (!monitor) return null;
        const type = metadataType === 'giveaway' || metadataType === 'post'
            ? metadataType
            : (cleanCalendarTrigger(monitor.trigger_keyword) === 'ラキショ' ? 'giveaway' : 'post');
        return {
            monitor,
            type,
            triggerKeyword: cleanCalendarTrigger(monitor.trigger_keyword),
            source: 'metadata',
        };
    }

    const monitor = legacyMonitorForEvent(event, list);
    if (!monitor) return null;
    const triggerKeyword = cleanCalendarTrigger(monitor.trigger_keyword);
    return {
        monitor,
        type: triggerKeyword === 'ラキショ' ? 'giveaway' : 'post',
        triggerKeyword,
        source: 'legacy',
    };
}

// Whether this monitor should post the event. Metadata names one destination,
// so it is resolved against every monitor watching the same calendar. A legacy
// 【keyword】 event is posted by each monitor whose keyword it contains.
export function resolveMonitorRoute(event, monitor, monitors, properties) {
    if (!hasCalendarRoutingMetadata(properties)) return resolveCalendarRoute(event, [monitor], properties);
    const calendarMonitors = monitors.filter(candidate => (
        candidate.guild_id === monitor.guild_id && candidate.calendar_id === monitor.calendar_id
    ));
    const route = resolveCalendarRoute(event, calendarMonitors, properties);
    return route?.monitor.id === monitor.id ? route : null;
}

export function calendarDisplaySummary(event, route = null) {
    const summary = String(event?.summary || '').trim();
    if (!summary) return 'タイトルなし';
    if (route?.source === 'metadata') return summary;
    return summary.replace(/^【[^】]+】\s*/, '') || summary;
}
