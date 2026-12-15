// src/events/interactionCreate.js (修正後・完全版)

import { Events, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, Collection, EmbedBuilder } from 'discord.js';
import { logCommandError } from '../lib/logger.js';
import { getDBPool } from '../lib/settingsCache.js';
import { toggleGiveawayParticipant } from '../lib/giveawayParticipation.js';
import { providerTelemetry } from '../lib/providerTelemetry.js';

const GIVEAWAY_DISPLAY_COOLDOWN_MS = 2000;
const giveawayDisplayStatesByClient = new WeakMap();

function getGiveawayDisplayMap(client) {
    if (!client || typeof client !== 'object') return new Map();
    let map = giveawayDisplayStatesByClient.get(client);
    if (!map) {
        map = new Map();
        giveawayDisplayStatesByClient.set(client, map);
    }
    return map;
}

async function scheduleGiveawayDisplayUpdate(client, messageId, updateFn, {
    cooldownMs = GIVEAWAY_DISPLAY_COOLDOWN_MS,
    logger = console,
} = {}) {
    const states = getGiveawayDisplayMap(client);
    let state = states.get(messageId);
    if (!state) {
        state = { inFlight: false, cooldownUntil: 0, pendingFn: null, timer: null };
        states.set(messageId, state);
    }

    const scheduleNext = () => {
        if (state.timer) return;
        const waitMs = Math.max(0, state.cooldownUntil - Date.now());
        if (waitMs === 0 && !state.pendingFn) {
            if (!state.inFlight) states.delete(messageId);
            return;
        }
        state.timer = setTimeout(() => {
            state.timer = null;
            if (state.inFlight) return;
            const nextFn = state.pendingFn;
            state.pendingFn = null;
            if (nextFn) {
                void runUpdate(nextFn);
            } else {
                states.delete(messageId);
            }
        }, waitMs);
        state.timer.unref?.();
    };

    const runUpdate = async (fn) => {
        state.inFlight = true;
        try {
            await fn();
        } catch (error) {
            logger.error('[Giveaway] Participant display update failed:', error);
        } finally {
            state.inFlight = false;
            state.cooldownUntil = Date.now() + cooldownMs;
            scheduleNext();
        }
    };

    if (!state.inFlight && !state.timer && Date.now() >= state.cooldownUntil) {
        await runUpdate(updateFn);
        return;
    }

    state.pendingFn = updateFn;
    if (!state.inFlight) {
        scheduleNext();
    }
}

// A failed interaction must not escape to the process-level shutdown handler.
export async function handleGiveawayParticipation(interaction, {
    getPool = getDBPool, toggleParticipant = toggleGiveawayParticipant, logger = console,
    telemetry = providerTelemetry, displayCooldownMs = GIVEAWAY_DISPLAY_COOLDOWN_MS,
} = {}) {
    const started = performance.now();
    const arrivalAgeMs = Date.now() - interaction.createdTimestamp;
    try {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
    } catch (error) {
        const elapsedMs = Math.round(performance.now() - started);
        telemetry.recordGiveawayAck({ elapsedMs, arrivalAgeMs, failed: true });
        logger.error('[Giveaway] Initial response failed:', { arrivalAgeMs, elapsedMs, code: error.code });
        // Do not toggle if Discord did not acknowledge the interaction.
        return;
    }
    const ackMs = Math.round(performance.now() - started);
    telemetry.recordGiveawayAck({ elapsedMs: ackMs, arrivalAgeMs });
    if (ackMs >= 1000 || arrivalAgeMs >= 1000) {
        logger.warn('[Giveaway] Slow initial response:', { arrivalAgeMs, ackMs });
    }

    let giveaway;
    try {
        giveaway = await toggleParticipant(await getPool(), interaction.message.id, interaction.user.id);
    } catch (error) {
        logger.error('[Giveaway] Participant database update failed:', error);
        try {
            await interaction.editReply('参加状態を確認できませんでした。連打せず、管理者に確認してください。');
        } catch (replyError) {
            logger.error('[Giveaway] Error response failed:', replyError);
        }
        return;
    }

    // The database is authoritative. A presentation failure must not imply
    // the already committed toggle failed or invite users to toggle again.
    try {
        await interaction.editReply(!giveaway
            ? 'この抽選は受付前、終了またはキャンセルされた状態です。'
            : giveaway.joined ? '✅ 抽選に参加しました！' : '✅ 参加を取り消しました。');
    } catch (error) {
        logger.error('[Giveaway] Participation response failed:', error);
    }
    if (!giveaway) return;

    await scheduleGiveawayDisplayUpdate(
        interaction.client,
        interaction.message.id,
        async () => {
            const existingEmbed = interaction.message.embeds?.[0];
            const currentHostValue = existingEmbed?.fields?.[2]?.value || `ボット(${interaction.client.user.username})`;
            const baseEmbed = existingEmbed
                ? EmbedBuilder.from(existingEmbed)
                : new EmbedBuilder().setTitle(`🎉 景品: ${giveaway.prize}`).setColor(0x5865F2);
            const newEmbed = baseEmbed.setFields(
                { name: '当選者数', value: `${giveaway.winner_count}名`, inline: true },
                { name: '参加者', value: `${giveaway.participants.length}名`, inline: true },
                { name: '主催者', value: currentHostValue },
            );
            await interaction.message.edit({ embeds: [newEmbed] });
        },
        { cooldownMs: displayCooldownMs, logger },
    );
}

const IGNORABLE_INTERACTION_ERROR_CODES = new Set([10062, 40060]);

export function isIgnorableInteractionError(error) {
    return IGNORABLE_INTERACTION_ERROR_CODES.has(Number(error?.code));
}

export async function safeInteractionRespond(interaction, payload, { logger = console } = {}) {
    const options = typeof payload === 'string'
        ? { content: payload, flags: [MessageFlags.Ephemeral] }
        : payload;
    try {
        if (interaction.replied) {
            await interaction.followUp(options);
        } else if (interaction.deferred) {
            const editPayload = { ...options };
            delete editPayload.flags;
            await interaction.editReply(editPayload);
        } else {
            await interaction.reply(options);
        }
        return true;
    } catch (error) {
        if (isIgnorableInteractionError(error)) {
            logger.warn('[Interaction] Ignored expired or already-acknowledged response error:', { code: error.code });
        } else {
            logger.error('[Interaction] Failed to send interaction response:', error);
        }
        return false;
    }
}

export async function handleInteractionCreate(interaction, {
    logError = logCommandError,
    logger = console,
    loadReactionExporter = () => import('../lib/reactionExporter.js'),
    giveawayHandler = handleGiveawayParticipation,
} = {}) {
    try {
        if (!interaction?.inGuild?.()) return;

        if (interaction.isChatInputCommand?.()) {
            const command = interaction.client?.commands?.get(interaction.commandName);
            if (!command) {
                logger.error(`No command matching ${interaction.commandName} was found.`);
                await safeInteractionRespond(interaction, {
                    content: '存在しないコマンドです。',
                    flags: [MessageFlags.Ephemeral],
                }, { logger });
                return;
            }

            const { cooldowns } = interaction.client;
            if (cooldowns) {
                if (!cooldowns.has(command.data.name)) {
                    cooldowns.set(command.data.name, new Collection());
                }
                const now = Date.now();
                const timestamps = cooldowns.get(command.data.name);
                const defaultCooldownDuration = 3;
                const cooldownAmount = (command.cooldown ?? defaultCooldownDuration) * 1000;
                if (timestamps.has(interaction.user.id)) {
                    const expirationTime = timestamps.get(interaction.user.id) + cooldownAmount;
                    if (now < expirationTime) {
                        const expiredTimestamp = Math.round(expirationTime / 1000);
                        await safeInteractionRespond(interaction, {
                            content: `このコマンドを再度使用するには、<t:${expiredTimestamp}:R>までお待ちください。`,
                            flags: [MessageFlags.Ephemeral],
                        }, { logger });
                        return;
                    }
                }
                timestamps.set(interaction.user.id, now);
                const timer = setTimeout(() => timestamps.delete(interaction.user.id), cooldownAmount);
                timer.unref?.();
            }

            try {
                await command.execute(interaction);
            } catch (error) {
                if (isIgnorableInteractionError(error)) {
                    logger.warn(`[Interaction] Command /${interaction.commandName} hit expired/duplicate interaction:`, { code: error.code });
                    return;
                }
                logger.error(`Error executing ${interaction.commandName}:`, error);
                try {
                    logError(interaction, error);
                } catch (logErr) {
                    logger.error('[Interaction] logCommandError failed:', logErr);
                }
                await safeInteractionRespond(interaction, {
                    content: 'コマンドの実行中にエラーが発生しました！',
                    flags: [MessageFlags.Ephemeral],
                }, { logger });
            }
            return;
        }

        if (interaction.isButton?.()) {
            if (interaction.customId.startsWith('giveaway_participate')) {
                await giveawayHandler(interaction);
                return;
            }

            if (interaction.customId.startsWith('csvreactions_')) {
                const messageId = interaction.customId.split('_')[1];
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`csv_public_${messageId}`).setLabel('全員に公開').setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`csv_ephemeral_${messageId}`).setLabel('自分のみに表示').setStyle(ButtonStyle.Primary),
                );
                await safeInteractionRespond(interaction, {
                    content: '集計結果の表示方法を選んでください。',
                    components: [row],
                    flags: [MessageFlags.Ephemeral],
                }, { logger });
                return;
            }

            const isPublic = interaction.customId.startsWith('csv_public_');
            const isEphemeral = interaction.customId.startsWith('csv_ephemeral_');
            if (isPublic || isEphemeral) {
                const messageId = interaction.customId.split('_')[2];
                try {
                    const message = await interaction.channel.messages.fetch(messageId);
                    const { ReactionExporter } = await loadReactionExporter();
                    const exporter = new ReactionExporter(interaction.client, message);
                    await exporter.execute(interaction, isPublic);
                } catch (error) {
                    if (isIgnorableInteractionError(error)) {
                        logger.warn('[Interaction] CSV export button hit expired/duplicate interaction:', { code: error.code });
                        return;
                    }
                    logger.error('Button interaction for CSV export failed:', error);
                    await safeInteractionRespond(interaction, {
                        content: '集計対象のメッセージが見つからないか、エラーが発生しました。',
                        flags: [MessageFlags.Ephemeral],
                    }, { logger });
                }
            }
        }
    } catch (error) {
        if (isIgnorableInteractionError(error)) {
            logger.warn('[Interaction] Ignored top-level expired/duplicate interaction error:', { code: error.code });
            return;
        }
        logger.error('[Interaction] Unexpected error in interaction handler:', error);
    }
}

export default {
    name: Events.InteractionCreate,
    async execute(interaction) {
        await handleInteractionCreate(interaction);
    },
};
