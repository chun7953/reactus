const RECORD_NOTIFICATION_SQL =
    'INSERT INTO notified_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO UPDATE SET notified_at = CURRENT_TIMESTAMP';

// One read per monitor run: already-notified keys mapped to when they were
// recorded.
export async function loadRecordedNotifications(pool, eventIds) {
    const ids = [...new Set(eventIds)];
    if (!ids.length) return new Map();
    const { rows } = await pool.query(
        'SELECT event_id, notified_at FROM notified_events WHERE event_id = ANY($1::TEXT[])',
        [ids],
    );
    return new Map(rows.map(row => [row.event_id, new Date(row.notified_at)]));
}

export async function recordNotification(pool, eventId) {
    await pool.query(RECORD_NOTIFICATION_SQL, [eventId]);
}

