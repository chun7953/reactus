import { randomInt } from 'node:crypto';

export function pickRandomWinners(participants, winnerCount, { randomIntFn = randomInt } = {}) {
    const pool = Array.isArray(participants) ? [...participants] : [];
    const count = Math.max(0, Math.min(pool.length, Math.trunc(Number(winnerCount) || 0)));
    for (let i = 0; i < count; i += 1) {
        const j = randomIntFn(i, pool.length);
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, count);
}

const PERMANENT_DISCORD_ERROR_CODES = new Set([
    10003, // Unknown Channel
    10004, // Unknown Guild
    50001, // Missing Access
    50006, // Cannot send an empty message
    50013, // Missing Permissions
    50035, // Invalid Form Body
]);

export function giveawayResultNotificationKey(messageId) {
    return `giveaway-result:${messageId}`;
}

export function isPermanentGiveawayDeliveryError(error) {
    return PERMANENT_DISCORD_ERROR_CODES.has(Number(error?.code));
}

export async function claimFinishedGiveaway(pool, messageId) {
    const result = await pool.query(
        `UPDATE giveaways
         SET status = 'ENDING'
         WHERE message_id = $1
           AND status = 'RUNNING'
           AND end_time <= NOW()
         RETURNING *`,
        [messageId],
    );
    return result.rows[0] || null;
}

export async function persistClaimedGiveawayWinners(pool, messageId, winners) {
    const result = await pool.query(
        `UPDATE giveaways
         SET winners = COALESCE(winners, $1)
         WHERE message_id = $2 AND status = 'ENDING'
         RETURNING winners`,
        [winners, messageId],
    );
    return result.rows[0]?.winners ?? null;
}

export async function releaseClaimedGiveaway(pool, messageId) {
    return pool.query(
        `UPDATE giveaways
         SET status = 'RUNNING'
         WHERE message_id = $1 AND status = 'ENDING'`,
        [messageId],
    );
}

export async function completeClaimedGiveaway(pool, messageId, winners) {
    return pool.query(
        `UPDATE giveaways
         SET status = 'ENDED', winners = $1
         WHERE message_id = $2 AND status = 'ENDING'`,
        [winners, messageId],
    );
}

export async function failClaimedGiveaway(pool, messageId) {
    return pool.query(
        `UPDATE giveaways
         SET status = 'ERRORED'
         WHERE message_id = $1 AND status = 'ENDING'`,
        [messageId],
    );
}

export async function recoverStaleGiveawayClaims(pool) {
    return pool.query(
        `UPDATE giveaways
         SET status = 'RUNNING'
         WHERE status = 'ENDING'
           AND end_time < NOW() - INTERVAL '15 minutes'`,
    );
}
