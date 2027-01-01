function encodePart(value) {
    const text = String(value);
    return `${text.length}:${text}`;
}

// With startTime the key identifies one delivery, so an event moved to a later
// time after it was posted gets a fresh delivery claim.
export function buildCalendarNotificationKey(monitor, eventId, startTime) {
    const parts = [monitor?.guild_id, monitor?.channel_id, monitor?.trigger_keyword, eventId];
    if (startTime !== undefined) parts.push(new Date(startTime).toISOString());
    if (parts.some(value => value === undefined || value === null || value === '')) {
        throw new Error('Calendar notification key requires guild, channel, trigger, and event IDs');
    }

    return parts.map(encodePart).join('|');
}
