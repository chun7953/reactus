import { createHash, randomUUID } from 'node:crypto';

const DISCORD_EPOCH_MS = 1420070400000;
const CLAIM_TIMEOUT = '5 minutes';
const HISTORY_PAGE_LIMIT = 100;
const HISTORY_LOOKBACK_MS = 20 * 60 * 1000;

// Retain the existing physical journal name so rolling deployments and existing
// giveaway claims share the same durable delivery authority.

// A stable nonce is also a temporary recovery marker in the sent embed's footer.
// Discord only enforces nonce uniqueness for a few minutes, so the database
// claim and history reconciliation are both required.
export function calendarDeliveryId(notificationKey, slot) {
    return createHash('sha256')
        .update(String(notificationKey))
        .update('\0')
        .update(String(slot))
        .digest('hex')
        .slice(0, 24);
}

export function calendarDeliveryMarker(deliveryId) {
    return `Reactus投稿: ${deliveryId}`;
}

// A plain scheduled post keeps its text and attachments; the footer-only
// embed is the durable recovery identity, not a second copy of the body.
export function isCalendarDeliveryMarkerEmbed(embed) {
    const data = embed?.data ?? embed;
    return Boolean(data && /^Reactus投稿: [a-f0-9]{24}$/.test(data.footer?.text || '')
        && !data.footer?.icon_url && !data.footer?.proxy_icon_url
        && Object.keys(data).every(key => ['type', 'footer', 'flags'].includes(key))
        && (data.flags === undefined || data.flags === 0)
        && (!data.type || data.type === 'rich'));
}

export function calendarPostPayload(marker, content, imageFile) {
    return { content, ...(imageFile ? { files: [imageFile] } : {}), embeds: [{ footer: { text: marker } }] };
}

// Never edit a message that has not been durably finalized. Callers use the
// POSTED journal row (or the successful fenced UPDATE) as their authority.
// Only the standalone internal embed is removed; giveaway embeds and other
// embeds are left intact, including Discord-generated link previews.
async function removeStandaloneMarker(message, deliveryId) {
    const marker = calendarDeliveryMarker(deliveryId);
    const embeds = message.embeds ?? [];
    const hasMarker = embed => (embed.data ?? embed).footer?.text === marker;
    if (!embeds.some(hasMarker)) return 'absent';
    if (embeds.length !== 1 || !isCalendarDeliveryMarkerEmbed(embeds[0])
        || (!message.content && !message.attachments?.size)) return 'unsupported';
    const edited = await message.edit({ embeds: [] });
    if (!Array.isArray(edited?.embeds) || edited.embeds.some(hasMarker)) {
        throw new Error('Discord did not confirm calendar marker removal');
    }
    return 'removed';
}

async function markCleanupDone(pool, deliveryId, messageId) {
    await pool.query(
        `UPDATE calendar_giveaway_posts SET marker_cleanup_due_at = NULL
         WHERE delivery_id = $1 AND message_id = $2 AND status = 'POSTED'`,
        [deliveryId, messageId],
    );
}

// Existing housekeeping owns the bounded retry/backfill, not the send loop.
// Never scan channel history or access a guild the bot is no longer in.
export async function reconcileCalendarDeliveryMarkers(pool, client, logger = console) {
    const guildIds = [...client.guilds.cache.keys()];
    if (!guildIds.length) return;
    const { rows } = await pool.query(
        `SELECT delivery_id, guild_id, channel_id, message_id
         FROM calendar_giveaway_posts
         WHERE status = 'POSTED' AND message_id IS NOT NULL
           AND marker_cleanup_due_at <= NOW() AND guild_id = ANY($1::text[])
         ORDER BY marker_cleanup_due_at, delivery_id LIMIT 25`,
        [guildIds],
    );
    const stats = { removed: 0, absent: 0, unsupported: 0, missing: 0, deferred: 0 };
    for (const row of rows) {
        try {
            const channel = await client.channels.fetch(row.channel_id, { force: true });
            if (!channel || channel.guildId !== row.guild_id || !channel.messages?.fetch
                || !client.guilds.cache.has(row.guild_id)) {
                throw new Error('Calendar marker cleanup channel cannot be verified');
            }
            const message = await channel.messages.fetch({ message: row.message_id, force: true });
            if (message.id !== row.message_id || message.author?.id !== client.user?.id) {
                throw new Error('Calendar marker cleanup message cannot be verified');
            }
            const outcome = await removeStandaloneMarker(message, row.delivery_id);
            await markCleanupDone(pool, row.delivery_id, row.message_id);
            stats[outcome]++;
        } catch (error) {
            if (error.code === 10003 || error.code === 10008) {
                await markCleanupDone(pool, row.delivery_id, row.message_id);
                stats.missing++;
                continue;
            }
            // Move a failed row behind the other pending rows, without ever
            // replaying the delivery or dropping its journal record.
            await pool.query(
                `UPDATE calendar_giveaway_posts
                 SET marker_cleanup_due_at = NOW() + INTERVAL '10 minutes'
                 WHERE delivery_id = $1 AND message_id = $2 AND status = 'POSTED'
                   AND marker_cleanup_due_at IS NOT NULL`,
                [row.delivery_id, row.message_id],
            );
            stats.deferred++;
            logger.warn(`[TaskMonitor] カレンダー投稿 ${row.message_id} の識別表示削除を保留:`, error);
        }
    }
    if (rows.length) logger.info?.('[TaskMonitor] カレンダー投稿の識別表示整理:', stats);
    return stats;
}

export async function hasCalendarDeliveryAttempt(pool, notificationKey, slot) {
    const result = await pool.query('SELECT 1 FROM calendar_giveaway_posts WHERE delivery_id = $1', [calendarDeliveryId(notificationKey, slot)]);
    return result.rows.length > 0;
}

async function claimDelivery(pool, deliveryId, channel) {
    const claimToken = randomUUID();
    const inserted = await pool.query(
        `INSERT INTO calendar_giveaway_posts (delivery_id, guild_id, channel_id, claim_token)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (delivery_id) DO NOTHING
         RETURNING claim_token`,
        [deliveryId, channel.guildId, channel.id, claimToken],
    );
    if (inserted.rows.length > 0) {
        return { state: 'new', claimToken: inserted.rows[0].claim_token };
    }

    // The claim is durable across processes. Do not treat a not-yet-expired
    // claim as a failure and send again from another worker.
    const recovered = await pool.query(
        `UPDATE calendar_giveaway_posts
         SET claimed_at = NOW(), claim_token = $4
         WHERE delivery_id = $1 AND guild_id = $2 AND channel_id = $3
           AND status = 'CLAIMED'
           AND claimed_at < NOW() - INTERVAL '${CLAIM_TIMEOUT}'
         RETURNING claim_token`,
        [deliveryId, channel.guildId, channel.id, claimToken],
    );
    if (recovered.rows.length > 0) {
        return { state: 'recover', claimToken: recovered.rows[0].claim_token };
    }

    const existing = await pool.query(
        'SELECT status, message_id FROM calendar_giveaway_posts WHERE delivery_id = $1 AND guild_id = $2 AND channel_id = $3',
        [deliveryId, channel.guildId, channel.id],
    );
    if (existing.rows[0]?.status === 'POSTED') {
        return { state: 'posted', messageId: existing.rows[0].message_id };
    }
    return { state: 'busy' };
}

function createdAtMs(message) {
    if (Number.isFinite(message.createdTimestamp)) return message.createdTimestamp;
    return Number(BigInt(message.id) >> 22n) + DISCORD_EPOCH_MS;
}

export async function findExistingCalendarMessage(channel, deliveryId, startTime) {
    if (!channel.messages?.fetch) throw new Error('Discord message history cannot be checked');
    const cutoff = new Date(startTime).getTime() - HISTORY_LOOKBACK_MS;
    if (!Number.isFinite(cutoff)) throw new Error('Invalid calendar delivery start time');

    const marker = calendarDeliveryMarker(deliveryId);
    const botId = channel.client?.user?.id;
    if (!botId) throw new Error('Discord bot identity cannot be checked');
    let before;
    for (let page = 0; page < HISTORY_PAGE_LIMIT; page += 1) {
        const fetched = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        const messages = [...fetched.values()];
        if (messages.length === 0) return null;

        for (const message of messages) {
            if (createdAtMs(message) < cutoff) return null;
            if (message.author?.id !== botId) continue;
            if (message.embeds?.some(embed => {
                const footer = String(embed.footer?.text || '');
                return footer === marker || footer === `メッセージID: ${message.id} | ${marker}`;
            })) {
                return message;
            }
        }
        if (messages.length < 100) return null;
        before = messages[messages.length - 1].id;
    }

    // If the history scan is incomplete, fail closed rather than risking a
    // duplicate. The event can be retried on the next monitor run.
    throw new Error(`Discord history scan exceeded ${HISTORY_PAGE_LIMIT} pages for ${deliveryId}`);
}

// One logical calendar item = one durable claim = at most one confirmed post.
// onMessage persists the associated giveaway row before the claim is finalized.
// onReady is required publication work, retried by the same durable claim.
// onPosted is optional best-effort presentation (e.g. adding the message ID).
export async function deliverCalendarItem({
    pool, channel, notificationKey, slot, startTime, buildPayload, onMessage, onReady, onPosted, logger = console,
}) {
    const deliveryId = calendarDeliveryId(notificationKey, slot);
    const marker = calendarDeliveryMarker(deliveryId);
    const claim = await claimDelivery(pool, deliveryId, channel);
    if (claim.state === 'posted') return { skipped: true, messageId: claim.messageId };
    if (claim.state === 'busy') {
        throw new Error(`Calendar delivery ${deliveryId} is owned by another active attempt`);
    }

    const recovered = claim.state === 'recover'
        ? await findExistingCalendarMessage(channel, deliveryId, startTime)
        : null;
    const message = recovered || await channel.send({
        ...buildPayload(marker),
        nonce: deliveryId,
        enforceNonce: true,
    });
    if (onMessage) await onMessage(message);
    if (onReady) await onReady(message, marker);

    const cleanupMarker = slot === 'post' || slot === 'supplement';
    const result = await pool.query(
        `UPDATE calendar_giveaway_posts
         SET status = 'POSTED', message_id = $2,
             marker_cleanup_due_at = CASE WHEN $4::boolean THEN NOW() ELSE NULL END
         WHERE delivery_id = $1 AND status = 'CLAIMED' AND claim_token = $3
         RETURNING message_id`,
        [deliveryId, message.id, claim.claimToken, cleanupMarker],
    );
    if (result.rowCount !== 1) {
        throw new Error(`Calendar delivery claim was lost before recording message ${message.id}`);
    }

    if (onPosted) {
        try {
            await onPosted(message, marker);
        } catch (error) {
            logger.warn(`[TaskMonitor] カレンダーメッセージ ${message.id} の投稿後処理に失敗:`, error);
        }
    }
    if (cleanupMarker) {
        try {
            const outcome = await removeStandaloneMarker(message, deliveryId);
            await markCleanupDone(pool, deliveryId, message.id);
            if (outcome === 'unsupported') logger.warn(`[TaskMonitor] カレンダー投稿 ${message.id} の識別表示は安全に削除できない形式です。`);
        } catch (error) {
            // The POSTED row remains authoritative; housekeeping retries only
            // the visual cleanup, never the Discord send.
            logger.warn(`[TaskMonitor] カレンダー投稿 ${message.id} の識別表示削除に失敗:`, error);
        }
    }
    return { skipped: false, recovered: Boolean(recovered), messageId: message.id };
}
