import { createHash, randomUUID } from 'node:crypto';

const DISCORD_EPOCH_MS = 1420070400000;
const CLAIM_TIMEOUT = '5 minutes';
const HISTORY_PAGE_LIMIT = 100;
const HISTORY_LOOKBACK_MS = 20 * 60 * 1000;

// Retain the existing physical journal name so rolling deployments and existing
// giveaway claims share the same durable delivery authority.

// Discord enforces nonce uniqueness only for a few minutes. Giveaways have
// an existing rich embed for exact history recovery; plain messages deliberately
// carry no visible recovery marker and never replay an unconfirmed claim.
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

// Legacy plain-message markers remain recognizable for the existing manual
// editpost command. New plain deliveries never author these embeds.
export function isCalendarDeliveryMarkerEmbed(embed) {
    const data = embed?.data ?? embed;
    return Boolean(data && /^Reactus投稿: [a-f0-9]{24}$/.test(data.footer?.text || '')
        && !data.footer?.icon_url && !data.footer?.proxy_icon_url
        && Object.keys(data).every(key => ['type', 'footer', 'flags'].includes(key))
        && (data.flags === undefined || data.flags === 0)
        && (!data.type || data.type === 'rich'));
}

export function calendarPostPayload(content, imageFile) {
    return { ...(content ? { content } : {}), ...(imageFile ? { files: [imageFile] } : {}) };
}

export async function hasCalendarDeliveryAttempt(pool, notificationKey, slot) {
    const result = await pool.query('SELECT 1 FROM calendar_giveaway_posts WHERE delivery_id = $1', [calendarDeliveryId(notificationKey, slot)]);
    return result.rows.length > 0;
}

async function claimDelivery(pool, deliveryId, channel, recoverable) {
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
    if (recoverable) {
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
    }

    const existing = await pool.query(
        'SELECT status, message_id FROM calendar_giveaway_posts WHERE delivery_id = $1 AND guild_id = $2 AND channel_id = $3',
        [deliveryId, channel.guildId, channel.id],
    );
    if (existing.rows[0]?.status === 'POSTED') {
        return { state: 'posted', messageId: existing.rows[0].message_id };
    }
    // For plain sends, CLAIMED without a committed message ID is uncertain.
    // Never treat elapsed time as proof that Discord did not accept the send.
    return { state: recoverable ? 'busy' : 'unconfirmed' };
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
    const plain = slot === 'post' || slot === 'supplement';
    const marker = plain ? undefined : calendarDeliveryMarker(deliveryId);
    // Construct the payload before the durable claim, so a local construction
    // failure cannot strand a claim for a request that was never attempted.
    const payload = buildPayload(marker);
    const claim = await claimDelivery(pool, deliveryId, channel, !plain);
    if (claim.state === 'posted') return { skipped: true, messageId: claim.messageId };
    if (claim.state === 'unconfirmed') {
        throw new Error(`Plain calendar delivery ${deliveryId} is unconfirmed; automatic resend is disabled to prevent duplicates`);
    }
    if (claim.state === 'busy') {
        throw new Error(`Calendar delivery ${deliveryId} is owned by another active attempt`);
    }

    const recovered = claim.state === 'recover'
        ? await findExistingCalendarMessage(channel, deliveryId, startTime)
        : null;
    const message = recovered || await channel.send({
        ...payload,
        nonce: deliveryId,
        enforceNonce: true,
    });
    if (onMessage) await onMessage(message);
    if (onReady) await onReady(message, marker);

    const result = await pool.query(
        `UPDATE calendar_giveaway_posts
         SET status = 'POSTED', message_id = $2
         WHERE delivery_id = $1 AND status = 'CLAIMED' AND claim_token = $3
         RETURNING message_id`,
        [deliveryId, message.id, claim.claimToken],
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
    return { skipped: false, recovered: Boolean(recovered), messageId: message.id };
}
