import { EmbedBuilder } from 'discord.js';
import { giveawayTitle } from './discordText.js';

export const GIVEAWAY_DISPLAY_COOLDOWN_MS = 2000;

const messageStatesByClient = new WeakMap();
const fallbackMessageStates = new Map();

function getStateMap(client) {
    if (!client || typeof client !== 'object') return fallbackMessageStates;
    let states = messageStatesByClient.get(client);
    if (!states) {
        states = new Map();
        messageStatesByClient.set(client, states);
    }
    return states;
}

function getOrCreateState(states, messageId) {
    let state = states.get(messageId);
    if (!state) {
        state = {
            tail: Promise.resolve(),
            activeOps: 0,
            syncQueued: false,
            syncTimer: null,
            cooldownUntil: 0,
            syncContext: null,
        };
        states.set(messageId, state);
    }
    return state;
}

function cleanupIfIdle(states, messageId, state, nowMs = Date.now()) {
    if (state.activeOps === 0 && !state.syncQueued && !state.syncTimer) {
        if (state.cooldownUntil > nowMs) {
            armSyncTimer(states, messageId, state, () => nowMs);
            return;
        }
        if (states.get(messageId) === state) {
            states.delete(messageId);
        }
    }
}

function cancelPendingSync(state, { resetCooldown = false } = {}) {
    if (state.syncTimer) {
        clearTimeout(state.syncTimer);
        state.syncTimer = null;
    }
    state.syncQueued = false;
    state.syncContext = null;
    if (resetCooldown) {
        state.cooldownUntil = 0;
    }
}

function enqueueSerialized(states, messageId, state, task, nowFn = Date.now) {
    state.activeOps += 1;
    const run = state.tail.catch(() => {}).then(task);
    state.tail = run.catch(() => {});
    return run.finally(() => {
        state.activeOps -= 1;
        cleanupIfIdle(states, messageId, state, nowFn());
    });
}

export async function loadAuthoritativeGiveaway(pool, messageId) {
    const { rows } = await pool.query(
        'SELECT message_id, guild_id, channel_id, prize, winner_count, end_time, status, winners, participants FROM giveaways WHERE message_id = $1',
        [messageId],
    );
    return rows[0] || null;
}

export function isRunningGiveaway(giveaway, nowMs = Date.now()) {
    if (!giveaway || giveaway.status !== 'RUNNING') return false;
    const endMs = new Date(giveaway.end_time).getTime();
    return Number.isFinite(endMs) && endMs > nowMs;
}

export function buildRunningGiveawayEmbed(giveaway, existingEmbed, fallbackHost, {
    updateDetails = false,
} = {}) {
    const participantsCount = Array.isArray(giveaway.participants) ? giveaway.participants.length : 0;
    const hostValue = existingEmbed?.fields?.[2]?.value || fallbackHost;
    const endTime = giveaway.end_time ? new Date(giveaway.end_time) : null;
    const hasValidEnd = Boolean(endTime && !Number.isNaN(endTime.getTime()));

    const embed = existingEmbed
        ? EmbedBuilder.from(existingEmbed)
        : new EmbedBuilder().setColor(0x5865F2);

    embed.setTitle(giveawayTitle(giveaway.prize));
    if (updateDetails && hasValidEnd) {
        embed
            .setDescription(`下のボタンを押して参加しよう！\n**終了日時: <t:${Math.floor(endTime.getTime() / 1000)}:F>**`)
            .setTimestamp(endTime);
        if (giveaway.message_id) {
            embed.setFooter({ text: `メッセージID: ${giveaway.message_id}` });
        }
    }
    embed.setFields(
        { name: '当選者数', value: `${giveaway.winner_count}名`, inline: true },
        { name: '参加者', value: `${participantsCount}名`, inline: true },
        { name: '主催者', value: hostValue },
    );
    return embed;
}

export function buildEndedGiveawayEmbed(giveaway, winners, existingEmbed) {
    const participantsCount = Array.isArray(giveaway.participants) ? giveaway.participants.length : 0;
    const winnerMentions = (Array.isArray(winners) ? winners : []).map(id => `<@${id}>`).join(' ');
    const baseEmbed = existingEmbed
        ? EmbedBuilder.from(existingEmbed)
        : new EmbedBuilder().setTitle(giveawayTitle(giveaway.prize));

    return baseEmbed
        .setDescription(`**終了しました**\n参加者: ${participantsCount}名\n当選者: ${winnerMentions || 'なし'}`)
        .setColor(0x95A5A6);
}

// Serializes exclusive message operations (end, edit, fix, delete, open) against
// any in-flight participant display sync and drops pending trailing syncs.
export async function runExclusiveGiveawayMessageOp(client, messageId, opFn) {
    const states = getStateMap(client);
    const state = getOrCreateState(states, messageId);
    cancelPendingSync(state, { resetCooldown: true });
    return enqueueSerialized(states, messageId, state, async () => {
        cancelPendingSync(state, { resetCooldown: true });
        return opFn();
    });
}

function executeQueuedDisplaySync(states, messageId, state) {
    const ctx = state.syncContext;
    state.syncContext = null;
    state.syncQueued = false;
    if (!ctx) {
        cleanupIfIdle(states, messageId, state);
        return Promise.resolve(false);
    }

    return enqueueSerialized(states, messageId, state, async () => {
        try {
            const current = await ctx.loadGiveaway(ctx.pool, messageId);
            if (!isRunningGiveaway(current, ctx.now())) return false;
            const existingEmbed = ctx.message.embeds?.[0];
            const embed = buildRunningGiveawayEmbed(current, existingEmbed, ctx.fallbackHost);
            await ctx.message.edit({ embeds: [embed] });
            return true;
        } catch (error) {
            ctx.logger.error('[Giveaway] Participant display update failed:', error);
            return false;
        } finally {
            state.cooldownUntil = ctx.now() + ctx.cooldownMs;
            if (state.syncQueued && state.syncContext) {
                armSyncTimer(states, messageId, state, ctx.now);
            }
        }
    }, ctx.now);
}

function armSyncTimer(states, messageId, state, nowFn = Date.now) {
    if (state.syncTimer) return;
    const waitMs = Math.max(0, state.cooldownUntil - nowFn());
    if (waitMs === 0 && (!state.syncQueued || !state.syncContext)) {
        if (state.activeOps === 0 && states.get(messageId) === state) {
            states.delete(messageId);
        }
        return;
    }
    state.syncTimer = setTimeout(() => {
        state.syncTimer = null;
        if (state.activeOps > 0) return;
        if (state.syncQueued && state.syncContext) {
            void executeQueuedDisplaySync(states, messageId, state);
            return;
        }
        if (states.get(messageId) === state) {
            states.delete(messageId);
        }
    }, waitMs);
    state.syncTimer.unref?.();
}

// Re-reads the authoritative DB row at edit time so participant counts never roll
// back and ended/cancelled/deleted giveaways are never overwritten by stale edits.
export async function scheduleGiveawayDisplaySync(client, messageId, {
    pool,
    message,
    fallbackHost,
    loadGiveaway = loadAuthoritativeGiveaway,
    cooldownMs = GIVEAWAY_DISPLAY_COOLDOWN_MS,
    logger = console,
    now = Date.now,
}) {
    const states = getStateMap(client);
    const state = getOrCreateState(states, messageId);
    const context = { pool, message, fallbackHost, loadGiveaway, cooldownMs, logger, now };
    state.syncContext = context;

    if (state.activeOps === 0 && !state.syncTimer && now() >= state.cooldownUntil) {
        return executeQueuedDisplaySync(states, messageId, state);
    }

    state.syncQueued = true;
    if (state.activeOps === 0) {
        armSyncTimer(states, messageId, state, now);
    }
    return false;
}
