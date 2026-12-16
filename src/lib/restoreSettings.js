import { unverifiedCalendarIds } from './calendarClaimService.js';

const REQUIRED_COLUMNS = {
    reactions: [1, 2, 3],
    announcements: [1, 2],
    calendarMonitors: [1, 2, 3],
};

function validateRequiredColumns(rows, datasetName) {
    const requiredColumns = REQUIRED_COLUMNS[datasetName] || [];

    rows.forEach((row, rowIndex) => {
        if (!Array.isArray(row)) {
            throw new TypeError(`${datasetName} row ${rowIndex + 2} is invalid`);
        }

        for (const columnIndex of requiredColumns) {
            if (row[columnIndex] === undefined || row[columnIndex] === null || row[columnIndex] === '') {
                throw new Error(`${datasetName} row ${rowIndex + 2} is missing required data`);
            }
        }
    });
}

function parseManagerRoles(value) {
    if (!value) return [];
    return String(value)
        .split(',')
        .map(role => role.trim())
        .filter(Boolean);
}

export function normalizeRestoreData(guildId, data) {
    if (!guildId) throw new Error('guildId is required');

    const reactions = data.reactions || [];
    const announcements = data.announcements || [];
    const calendarMonitors = data.calendarMonitors || [];
    const guildConfigs = data.guildConfigs || [];

    validateRequiredColumns(reactions, 'reactions');
    validateRequiredColumns(announcements, 'announcements');
    validateRequiredColumns(calendarMonitors, 'calendarMonitors');

    for (const [rowIndex, row] of guildConfigs.entries()) {
        if (!Array.isArray(row)) {
            throw new TypeError(`guildConfigs row ${rowIndex + 2} is invalid`);
        }
    }

    return {
        reactions: reactions.map(row => [guildId, row[1], row[2], row[3]]),
        announcements: announcements.map(row => [guildId, row[1], row[2]]),
        calendarMonitors: calendarMonitors.map(row => [
            guildId,
            row[1],
            row[2],
            row[3],
            row[4] || null,
        ]),
        guildConfigs: guildConfigs.map(row => [
            guildId,
            row[1] || null,
            parseManagerRoles(row[2]),
        ]),
    };
}

function restoredCalendarIds(data) {
    return [
        ...data.calendarMonitors.map(row => row[2]),
        ...data.guildConfigs.map(row => row[1]),
    ].filter(Boolean);
}

async function assertRestoredCalendarsAreVerified(pool, guildId, data) {
    const unverified = await unverifiedCalendarIds(pool, guildId, restoredCalendarIds(data));
    if (unverified.length === 0) return;
    const error = new Error(
        `バックアップに、このDiscordサーバーで所有確認されていないGoogleカレンダーが含まれています: ${unverified.join(', ')}。` +
        ' 先にサーバー管理者が `/verify-calendar` で各カレンダーの所有確認を完了してから、復元をやり直してください。',
    );
    error.code = 'UNVERIFIED_CALENDAR_RESTORE';
    error.calendarIds = unverified;
    throw error;
}

const RESTORE_BATCH_ROWS = 100;

// Table and column names are fixed by the callers. All spreadsheet values stay
// parameterized, including PostgreSQL text[] role values.
async function insertRows(client, table, columns, rows, conflict = '') {
    for (let offset = 0; offset < rows.length; offset += RESTORE_BATCH_ROWS) {
        const batch = rows.slice(offset, offset + RESTORE_BATCH_ROWS);
        const placeholders = batch.map((row, index) => (
            '(' + row.map((_, column) => '$' + (index * columns.length + column + 1)).join(', ') + ')'
        )).join(', ');
        await client.query(
            `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}${conflict}`,
            batch.flat(),
        );
    }
}

async function replaceGuildSettings(client, guildId, data) {
    await client.query('DELETE FROM reactions WHERE guild_id = $1', [guildId]);
    await insertRows(client, 'reactions', ['guild_id', 'channel_id', 'emojis', 'trigger'], data.reactions);

    await client.query('DELETE FROM announcements WHERE guild_id = $1', [guildId]);
    // The old sequential upsert kept the last row for each channel. A multi-row
    // upsert cannot update the same key twice, so preserve that result explicitly.
    const announcements = [...new Map(data.announcements.map(row => [String(row[1]), row])).values()];
    await insertRows(client, 'announcements', ['guild_id', 'channel_id', 'message'], announcements,
        ' ON CONFLICT (guild_id, channel_id) DO UPDATE SET message = EXCLUDED.message');

    await client.query('DELETE FROM calendar_monitors WHERE guild_id = $1', [guildId]);
    await insertRows(client, 'calendar_monitors',
        ['guild_id', 'channel_id', 'calendar_id', 'trigger_keyword', 'mention_role'], data.calendarMonitors);

    await client.query('DELETE FROM guild_configs WHERE guild_id = $1', [guildId]);
    // At most one row per guild; retain the last-row-wins result of the old upserts.
    await insertRows(client, 'guild_configs', ['guild_id', 'main_calendar_id', 'giveaway_manager_roles'],
        data.guildConfigs.slice(-1),
        ' ON CONFLICT (guild_id) DO UPDATE SET main_calendar_id = EXCLUDED.main_calendar_id, giveaway_manager_roles = EXCLUDED.giveaway_manager_roles');
}

export async function restoreGuildSettings(pool, guildId, rawData) {
    // Validate and normalize untrusted spreadsheet data before opening a transaction.
    const data = normalizeRestoreData(guildId, rawData);
    await assertRestoredCalendarsAreVerified(pool, guildId, data);
    const client = await pool.connect();
    let transactionOpen = false;
    let releaseError;

    try {
        await client.query('BEGIN');
        transactionOpen = true;
        await client.query("SET LOCAL statement_timeout = '30s'");
        await replaceGuildSettings(client, guildId, data);
        await client.query('COMMIT');
        transactionOpen = false;

        return {
            reactions: data.reactions.length,
            announces: data.announcements.length,
            monitors: data.calendarMonitors.length,
            configs: data.guildConfigs.length,
        };
    } catch (error) {
        if (transactionOpen) {
            try {
                await client.query('ROLLBACK');
                transactionOpen = false;
            } catch (rollbackError) {
                releaseError = rollbackError;
                console.error('Restore rollback failed:', rollbackError);
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}

export { assertRestoredCalendarsAreVerified };