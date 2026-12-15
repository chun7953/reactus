// src/events/interactionCreate.js (修正後・完全版)

import { Events, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, Collection, EmbedBuilder } from 'discord.js';
import { logCommandError } from '../lib/logger.js';
import { getDBPool } from '../lib/settingsCache.js';
import { toggleGiveawayParticipant } from '../lib/giveawayParticipation.js';
import { providerTelemetry } from '../lib/providerTelemetry.js';
import {
    GIVEAWAY_DISPLAY_COOLDOWN_MS,
    loadAuthoritativeGiveaway,
    scheduleGiveawayDisplaySync,
} from '../lib/giveawayMessageSync.js';

// A failed interaction must not escape to the process-level shutdown handler.
export async function handleGiveawayParticipation(interaction, {
    getPool = getDBPool,
    toggleParticipant = toggleGiveawayParticipant,
    loadGiveaway = loadAuthoritativeGiveaway,
    logger = console,
    telemetry = providerTelemetry,
    displayCooldownMs = GIVEAWAY_DISPLAY_COOLDOWN_MS,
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

    let pool;
    let giveaway;
    try {
        pool = await getPool();
        giveaway = await toggleParticipant(pool, interaction.message.id, interaction.user.id);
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

    await scheduleGiveawayDisplaySync(interaction.client, interaction.message.id, {
        pool,
        message: interaction.message,
        fallbackHost: `ボット(${interaction.client.user.username})`,
        loadGiveaway,
        cooldownMs: displayCooldownMs,
        logger,
    });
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
