// src/events/interactionCreate.js (修正後・完全版)

import { Events, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, Collection, EmbedBuilder } from 'discord.js';
import { logCommandError } from '../lib/logger.js';
import { getDBPool } from '../lib/settingsCache.js';
import { toggleGiveawayParticipant } from '../lib/giveawayParticipation.js';
import { providerTelemetry } from '../lib/providerTelemetry.js';

// A failed interaction must not escape to the process-level shutdown handler.
export async function handleGiveawayParticipation(interaction, {
    getPool = getDBPool, toggleParticipant = toggleGiveawayParticipant, logger = console,
    telemetry = providerTelemetry,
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
    try {
        const currentHostValue = interaction.message.embeds[0]?.fields?.[2]?.value || `ボット(${interaction.client.user.username})`;
        const newEmbed = EmbedBuilder.from(interaction.message.embeds[0]).setFields(
            { name: '当選者数', value: `${giveaway.winner_count}名`, inline: true },
            { name: '参加者', value: `${giveaway.participants.length}名`, inline: true },
            { name: '主催者', value: currentHostValue },
        );
        await interaction.message.edit({ embeds: [newEmbed] });
    } catch (error) {
        logger.error('[Giveaway] Participant display update failed:', error);
    }
}

export default {
    name: Events.InteractionCreate,
    async execute(interaction) {
        if (!interaction.inGuild()) return;

        if (interaction.isChatInputCommand()) {
            const command = interaction.client.commands.get(interaction.commandName);
            if (!command) { console.error(`No command matching ${interaction.commandName} was found.`); await interaction.reply({ content: '存在しないコマンドです。', flags: [MessageFlags.Ephemeral] }); return; }
            const { cooldowns } = interaction.client;
            if (!cooldowns.has(command.data.name)) { cooldowns.set(command.data.name, new Collection()); }
            const now = Date.now();
            const timestamps = cooldowns.get(command.data.name);
            const defaultCooldownDuration = 3;
            const cooldownAmount = (command.cooldown ?? defaultCooldownDuration) * 1000;
            if (timestamps.has(interaction.user.id)) {
                const expirationTime = timestamps.get(interaction.user.id) + cooldownAmount;
                if (now < expirationTime) {
                    const expiredTimestamp = Math.round(expirationTime / 1000);
                    return interaction.reply({ content: `このコマンドを再度使用するには、<t:${expiredTimestamp}:R>までお待ちください。`, flags: [MessageFlags.Ephemeral] });
                }
            }
            timestamps.set(interaction.user.id, now);
            setTimeout(() => timestamps.delete(interaction.user.id), cooldownAmount);
            try {
                await command.execute(interaction);
            } catch (error) {
                console.error(`Error executing ${interaction.commandName}:`, error);
                logCommandError(interaction, error);
                const errorMessage = 'コマンドの実行中にエラーが発生しました！';
                if (interaction.replied || interaction.deferred) { await interaction.followUp({ content: errorMessage, flags: [MessageFlags.Ephemeral] }); }
                else { await interaction.reply({ content: errorMessage, flags: [MessageFlags.Ephemeral] }); }
            }
        }
        else if (interaction.isButton()) {
            if (interaction.customId.startsWith('giveaway_participate')) {
                await handleGiveawayParticipation(interaction);
                return;
            }

            if (interaction.customId.startsWith('csvreactions_')) {
                const messageId = interaction.customId.split('_')[1];
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`csv_public_${messageId}`).setLabel('全員に公開').setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`csv_ephemeral_${messageId}`).setLabel('自分のみに表示').setStyle(ButtonStyle.Primary)
                );
                await interaction.reply({ content: '集計結果の表示方法を選んでください。', components: [row], flags: [MessageFlags.Ephemeral] });
                return;
            }
            const isPublic = interaction.customId.startsWith('csv_public_');
            const isEphemeral = interaction.customId.startsWith('csv_ephemeral_');
            if (isPublic || isEphemeral) {
                const messageId = interaction.customId.split('_')[2];
                try {
                    const message = await interaction.channel.messages.fetch(messageId);
                    const { ReactionExporter } = await import('../lib/reactionExporter.js');
                    const exporter = new ReactionExporter(interaction.client, message);
                    await exporter.execute(interaction, isPublic);
                } catch (error) {
                    console.error('Button interaction for CSV export failed:', error);
                    if (interaction.deferred || interaction.replied) { await interaction.editReply({ content: '集計対象のメッセージが見つからないか、エラーが発生しました。' }); }
                    else { await interaction.reply({ content: '集計対象のメッセージが見つからないか、エラーが発生しました。', flags: [MessageFlags.Ephemeral] }); }
                }
            }
        }
    },
};
