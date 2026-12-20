// src/lib/settingsCache.js

import { closeDatabase, initializeDatabase } from '../db/database.js';
import { createAsyncCache } from './asyncCache.js';

const HOT_SETTINGS_TTL_MS = 60_000;
const hotSettingsCache = createAsyncCache({ ttlMs: HOT_SETTINGS_TTL_MS });

const DISCORD_EPOCH_MS = 1420070400000n;

// Smallest Discord snowflake created at the given time.
export function snowflakeAt(date) {
    return ((BigInt(date.getTime()) - DISCORD_EPOCH_MS) << 22n).toString();
}

function reactionKey(guildId) {
    return `reaction:${guildId}`;
}

function announcementKey(guildId, channelId) {
    return `announcement:${guildId}:${channelId}`;
}

export async function getDBPool() {
    return initializeDatabase();
}

export async function closeDBPool() {
    hotSettingsCache.clear();
    return closeDatabase();
}

export function invalidateReactionSettings(guildId) {
    hotSettingsCache.invalidate(reactionKey(guildId));
}

export function invalidateAnnouncement(guildId, channelId) {
    hotSettingsCache.invalidate(announcementKey(guildId, channelId));
}

export function invalidateGuildHotSettings(guildId) {
    const reactionPrefix = reactionKey(guildId);
    const announcementPrefix = `announcement:${guildId}:`;
    hotSettingsCache.invalidateWhere(key => key === reactionPrefix || key.startsWith(announcementPrefix));
}

export const get = {
    reactionSettings: async (guildId) => hotSettingsCache.get(reactionKey(guildId), async () => {
        const db = await getDBPool();
        const res = await db.query('SELECT * FROM reactions WHERE guild_id = $1', [guildId]);
        return res.rows || [];
    }),
    announcement: async (guildId, channelId) => hotSettingsCache.get(announcementKey(guildId, channelId), async () => {
        const db = await getDBPool();
        const res = await db.query('SELECT * FROM announcements WHERE guild_id = $1 AND channel_id = $2', [guildId, channelId]);
        return res.rows[0];
    }),
    monitorsByGuild: async (guildId) => {
        const db = await getDBPool();
        const res = await db.query(
            `SELECT cm.*
             FROM calendar_monitors cm
             INNER JOIN calendar_claims cc
               ON cc.guild_id = cm.guild_id
              AND cc.calendar_id = cm.calendar_id
              AND cc.verified_at IS NOT NULL
             WHERE cm.guild_id = $1`,
            [guildId],
        );
        return res.rows || [];
    },
    allMonitors: async () => {
        const db = await getDBPool();
        const res = await db.query(
            `SELECT cm.*
             FROM calendar_monitors cm
             INNER JOIN calendar_claims cc
               ON cc.guild_id = cm.guild_id
              AND cc.calendar_id = cm.calendar_id
              AND cc.verified_at IS NOT NULL`,
        );
        return res.rows || [];
    },
    guildConfig: async (guildId) => {
        const db = await getDBPool();
        const res = await db.query(
            `SELECT
                gc.guild_id,
                CASE
                    WHEN gc.main_calendar_id IS NULL OR cc.verified_at IS NOT NULL
                    THEN gc.main_calendar_id
                    ELSE NULL
                END AS main_calendar_id,
                gc.giveaway_manager_roles
             FROM guild_configs gc
             LEFT JOIN calendar_claims cc
               ON cc.guild_id = gc.guild_id
              AND cc.calendar_id = gc.main_calendar_id
              AND cc.verified_at IS NOT NULL
             WHERE gc.guild_id = $1`,
            [guildId],
        );
        return res.rows[0] || { guild_id: guildId, main_calendar_id: null, giveaway_manager_roles: [] };
    },
    activeGiveaways: async (guildId) => {
        const db = await getDBPool();
        const res = await db.query("SELECT * FROM giveaways WHERE guild_id = $1 AND status = 'RUNNING'", [guildId]);
        return res.rows || [];
    },
    dueGiveaways: async (now) => {
        const db = await getDBPool();
        const res = await db.query(
            "SELECT message_id, end_time FROM giveaways WHERE status = 'RUNNING' AND end_time <= $1",
            [now],
        );
        return res.rows || [];
    },
    // Discord message IDs are snowflakes, so the posting time is encoded in
    // message_id and no extra column is needed.
    giveawaysPostedBetween: async (start, end) => {
        const db = await getDBPool();
        const res = await db.query(
            `SELECT message_id, channel_id FROM giveaways
             WHERE status = 'RUNNING' AND end_time > NOW()
               AND (CASE WHEN message_id ~ '^[0-9]+$' THEN message_id::numeric END)
                   BETWEEN $1::numeric AND $2::numeric - 1`,
            [snowflakeAt(start), snowflakeAt(end)],
        );
        return res.rows || [];
    },
    scheduledGiveaways: async (guildId) => {
        const db = await getDBPool();
        const res = await db.query('SELECT * FROM scheduled_giveaways WHERE guild_id = $1', [guildId]);
        return res.rows || [];
    },
    dueScheduledGiveaways: async (now) => {
        const db = await getDBPool();
        const res = await db.query(
            'SELECT id, guild_id, prize, winner_count, giveaway_channel_id, start_time, duration_hours, end_time FROM scheduled_giveaways WHERE start_time <= $1 OR start_time IS NULL',
            [now],
        );
        return res.rows || [];
    },
};