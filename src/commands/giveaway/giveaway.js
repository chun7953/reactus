// src/commands/giveaway/giveaway.js (修正後・完全版)

import { SlashCommandBuilder, MessageFlags, EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder } from 'discord.js';
import { getDBPool, get } from '../../lib/settingsCache.js';
import { parseDuration } from '../../lib/timeUtils.js';
import { parseJstDateTime } from '../../lib/calendarScheduling.js';
import { pickRandomWinners } from '../../lib/giveawayLifecycle.js';
import {
    buildRunningGiveawayEmbed,
    isRunningGiveaway,
    loadAuthoritativeGiveaway,
    runExclusiveGiveawayMessageOp,
} from '../../lib/giveawayMessageSync.js';
import { hasGiveawayPermission } from '../../lib/permissionUtils.js';
import { giveawayTitle, joinIntoMessages, MAX_PRIZE_LENGTH, truncateText } from '../../lib/discordText.js';

// An embed holds 6000 characters in total; leave room for headings and counts.
const LIST_EMBED_BUDGET = 5500;
const LIST_FIELD_LIMIT = 1024;

// Adds as many entries as the budget allows, then counts the rest.
function appendListFields(embed, fieldName, entries, budget) {
    const shown = [];
    let used = 0;
    for (const entry of entries) {
        if (used + entry.length > budget) break;
        shown.push(entry);
        used += entry.length;
    }
    if (shown.length < entries.length) shown.push(`…ほか ${entries.length - shown.length} 件`);
    for (const value of joinIntoMessages(shown, '', LIST_FIELD_LIMIT)) {
        embed.addFields({ name: fieldName, value, inline: false });
    }
}

export default {
    data: new SlashCommandBuilder()
        .setName('giveaway')
        .setDescription('抽選を管理します。')
        .addSubcommand(subcommand => subcommand
            .setName('start')
            .setDescription('新しい抽選をすぐに開始します。')
            .addStringOption(option => option.setName('prize').setDescription('賞品').setMaxLength(MAX_PRIZE_LENGTH).setRequired(true))
            .addIntegerOption(option => option.setName('winners').setDescription('当選者数').setRequired(true).setMinValue(1).setMaxValue(100))
            .addStringOption(option => option.setName('duration').setDescription('期間 (例: 10m, 1h, 2d)').setRequired(false))
            .addStringOption(option => option.setName('end_time').setDescription('終了日時 (例: 2025-07-22 21:00)').setRequired(false)))
        .addSubcommand(subcommand => subcommand
            .setName('schedule')
            .setDescription('未来の指定した日時に抽選を開始するよう予約します。')
            .addStringOption(option => option.setName('prize').setDescription('賞品').setMaxLength(MAX_PRIZE_LENGTH).setRequired(true))
            .addIntegerOption(option => option.setName('winners').setDescription('当選者数').setRequired(true).setMinValue(1).setMaxValue(100))
            .addStringOption(option => option.setName('start_time').setDescription('開始日時 (例: 2025-07-22 21:00)').setRequired(true))
            .addStringOption(option => option.setName('duration').setDescription('期間 (例: 1h, 2d)').setRequired(false))
            .addStringOption(option => option.setName('end_time').setDescription('終了日時 (例: 2025-07-22 22:00)').setRequired(false)))
        .addSubcommand(subcommand => subcommand.setName('end').setDescription('進行中の抽選をただちに終了します。').addStringOption(option => option.setName('message_id').setDescription('終了したい抽選のメッセージID').setRequired(true)))
        .addSubcommand(subcommand => subcommand.setName('reroll').setDescription('終了した抽選の当選者を再抽選します。').addStringOption(option => option.setName('message_id').setDescription('再抽選したい抽選のメッセージID').setRequired(true)))
        .addSubcommand(subcommand => subcommand.setName('list').setDescription('進行中および予約中の抽選の一覧を表示します。'))
        .addSubcommand(subcommand =>
            subcommand
                .setName('unschedule')
                .setDescription('予約された抽選を削除します。')
                .addIntegerOption(option =>
                    option.setName('id')
                        .setDescription('削除したい予約抽選のID')
                        .setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('delete')
                .setDescription('進行中または終了した抽選を完全に削除します。')
                .addStringOption(option =>
                    option.setName('message_id')
                        .setDescription('削除したい抽選のメッセージID')
                        .setRequired(true)))
        .addSubcommand(subcommand => subcommand.setName('fix').setDescription('不具合のある抽選を、参加者を引き継いで作り直します。').addStringOption(option => option.setName('message_id').setDescription('不具合のある抽選のメッセージID').setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('edit')
                .setDescription('進行中の抽選の情報を編集します。')
                .addStringOption(option =>
                    option.setName('message_id')
                        .setDescription('編集したい抽選のメッセージID')
                        .setRequired(true))
                .addStringOption(option =>
                    option.setName('prize')
                        .setDescription('新しい賞品')
                        .setMaxLength(MAX_PRIZE_LENGTH)
                        .setRequired(false))
                .addIntegerOption(option =>
                    option.setName('winners')
                        .setDescription('新しい当選者数')
                        .setRequired(false)
                        .setMinValue(1)
                        .setMaxValue(100))
                .addStringOption(option =>
                    option.setName('end_time')
                        .setDescription('新しい終了日時 (例: 2025-07-22 21:00)')
                        .setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('restore')
                .setDescription('エラー状態になった抽選を、進行中に復元します。')
                .addStringOption(option =>
                    option.setName('message_id')
                        .setDescription('復元したい抽選のメッセージID')
                        .setRequired(true))),
    async execute(interaction, deps = {}) {
        const subcommand = interaction.options.getSubcommand();
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

        const checkPermission = deps.checkPermission || hasGiveawayPermission;
        if (subcommand !== 'list' && !(await checkPermission(interaction))) {
            return interaction.editReply({ content: 'このコマンドを実行する権限がありません。' });
        }

        const getPool = deps.getPool || getDBPool;
        const getActiveGiveaways = deps.getActiveGiveaways || get.activeGiveaways;
        const getScheduledGiveaways = deps.getScheduledGiveaways || get.scheduledGiveaways;
        const pool = await getPool();

        if (subcommand === 'start') {
            const prize = String(interaction.options.getString('prize') || '').trim();
            const winnerCount = interaction.options.getInteger('winners');
            const durationStr = interaction.options.getString('duration');
            const endTimeStr = interaction.options.getString('end_time');
            const channel = interaction.channel;
            if (!prize) { return interaction.editReply('エラー: 賞品名を入力してください。'); }
            if (prize.length > MAX_PRIZE_LENGTH) { return interaction.editReply(`エラー: 賞品名は${MAX_PRIZE_LENGTH}文字以内で入力してください。`); }
            if (!Number.isInteger(winnerCount) || winnerCount < 1 || winnerCount > 100) {
                return interaction.editReply('エラー: 当選者数は1〜100人で指定してください。');
            }
            if (!durationStr && !endTimeStr) { return interaction.editReply('エラー: `duration`または`end_time`のどちらか一方を必ず指定してください。'); }
            if (durationStr && endTimeStr) { return interaction.editReply('エラー: `duration`と`end_time`を同時に指定することはできません。'); }

            let endTime;
            if (durationStr) {
                const durationMs = parseDuration(durationStr);
                if (!durationMs) { return interaction.editReply('期間の形式が正しくありません。(例: 10m, 1h, 2d)'); }
                endTime = new Date(Date.now() + durationMs);
            } else {
                const date = parseJstDateTime(endTimeStr);
                if (!date || date <= new Date()) { return interaction.editReply('エラー: 終了日時は未来の正しい日時を指定してください。(例: 2025-07-22 21:00)'); }
                endTime = date;
            }

            const giveawayEmbed = new EmbedBuilder()
                .setTitle(giveawayTitle(prize))
                .setDescription(`下のボタンを押して参加しよう！\n**終了日時: <t:${Math.floor(endTime.getTime() / 1000)}:F>**`)
                .addFields(
                    { name: '当選者数', value: `${winnerCount}名`, inline: true },
                    { name: '参加者', value: '0名', inline: true },
                    { name: '主催者', value: `${interaction.user}`, inline: true }
                )
                .setColor(0x5865F2)
                .setTimestamp(endTime);

            const customId = `giveaway_participate:${interaction.guildId}:${channel.id}`;
            const disabledRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(customId).setLabel('参加する').setStyle(ButtonStyle.Primary).setDisabled(true),
            );
            const activeRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(customId).setLabel('参加する').setStyle(ButtonStyle.Primary),
            );

            let message = null;
            let persisted = false;
            try {
                message = await channel.send({ embeds: [giveawayEmbed], components: [disabledRow] });
                const sql = 'INSERT INTO giveaways (message_id, guild_id, channel_id, prize, winner_count, end_time) VALUES ($1, $2, $3, $4, $5, $6)';
                await pool.query(sql, [message.id, interaction.guildId, channel.id, prize, winnerCount, endTime]);
                persisted = true;

                giveawayEmbed.setFooter({ text: `メッセージID: ${message.id}` });
                await message.edit({ embeds: [giveawayEmbed], components: [activeRow] });

                await interaction.editReply({ content: '✅ 抽選を作成しました！' });
            } catch (error) {
                console.error('抽選開始に失敗:', error);
                if (message && !persisted) {
                    await message.delete().catch(() => {});
                }
                await interaction.editReply({ content: '抽選の作成中にエラーが発生しました。' });
            }
        } else if (subcommand === 'schedule') {
            const prize = String(interaction.options.getString('prize') || '').trim();
            const winnerCount = interaction.options.getInteger('winners');
            const startTimeStr = interaction.options.getString('start_time');
            const channel = interaction.channel;
            const durationStr = interaction.options.getString('duration');
            const endTimeStr = interaction.options.getString('end_time');
            if (!prize) { return interaction.editReply('エラー: 賞品名を入力してください。'); }
            if (prize.length > MAX_PRIZE_LENGTH) { return interaction.editReply(`エラー: 賞品名は${MAX_PRIZE_LENGTH}文字以内で入力してください。`); }
            if (!Number.isInteger(winnerCount) || winnerCount < 1 || winnerCount > 100) {
                return interaction.editReply('エラー: 当選者数は1〜100人で指定してください。');
            }
            if (!durationStr && !endTimeStr) { return interaction.editReply('エラー: `duration`または`end_time`のどちらか一方を必ず指定してください。'); }
            if (durationStr && endTimeStr) { return interaction.editReply('エラー: `duration`と`end_time`を同時に指定することはできません。'); }
            const startTime = parseJstDateTime(startTimeStr);
            if (!startTime || startTime <= new Date()) { return interaction.editReply('エラー: 開始日時は未来の正しい日時を指定してください。'); }
            let durationHours = null;
            let endTime = null;
            if (durationStr) {
                const durationMs = parseDuration(durationStr);
                if (!durationMs) { return interaction.editReply('エラー: 期間の形式が正しくありません。(例: 1h, 2d)'); }
                durationHours = durationMs / (1000 * 60 * 60);
            } else {
                endTime = parseJstDateTime(endTimeStr);
                if (!endTime || endTime <= startTime) { return interaction.editReply('エラー: 終了日時は、開始日時より後の正しい日時を指定してください。'); }
            }
            const sql = 'INSERT INTO scheduled_giveaways (guild_id, prize, winner_count, start_time, duration_hours, end_time, giveaway_channel_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *';
            await pool.query(sql, [interaction.guildId, prize, winnerCount, startTime, durationHours, endTime, channel.id]);
            await interaction.editReply(`✅ 抽選の予約が完了しました。\n<t:${Math.floor(startTime.getTime() / 1000)}:F> に、${channel} で **「${prize}」** の抽選が開始されます。`);
        }
        else if (subcommand === 'end') {
            const messageId = interaction.options.getString('message_id');
            const activeGiveaways = await getActiveGiveaways(interaction.guildId);
            const giveaway = activeGiveaways.find(g => g.message_id === messageId);
            if (!giveaway) { return interaction.editReply('エラー: 指定されたIDの進行中抽選が見つかりません。'); }
            const newEndTime = new Date();
            await pool.query("UPDATE giveaways SET end_time = $1 WHERE message_id = $2 AND guild_id = $3 AND status = 'RUNNING'", [newEndTime, messageId, interaction.guildId]);
            await interaction.editReply(`✅ 抽選「${giveaway.prize}」を終了しました。次の監視タイミング（最大1分後）に抽選が行われます。`);
        } else if (subcommand === 'reroll') {
            const messageId = interaction.options.getString('message_id');
            const result = await pool.query("SELECT * FROM giveaways WHERE message_id = $1 AND guild_id = $2 AND status = 'ENDED'", [messageId, interaction.guildId]);
            const giveaway = result.rows[0];
            if (!giveaway) { return interaction.editReply('エラー: 指定されたIDの終了済み抽選が見つかりません。'); }
            try {
                const channel = await interaction.guild.channels.fetch(giveaway.channel_id);
                const participants = giveaway.participants || [];

                if (participants.length < giveaway.winner_count) { return interaction.editReply('エラー: 当選者数より参加者が少ないため、再抽選できません。'); }

                const newWinnerIds = pickRandomWinners(participants, giveaway.winner_count);
                const mentions = newWinnerIds.map(id => `<@${id}>`);
                const newWinnerMentions = mentions.join(' ');
                // Close to 90 mentions no longer fit in one message.
                const [firstMentions, ...moreMentions] = joinIntoMessages(mentions, ' ');

                await channel.send({
                    content: firstMentions,
                    embeds: [
                        new EmbedBuilder()
                            .setTitle(giveawayTitle(giveaway.prize, { suffix: ' の再抽選結果！' }))
                            .setDescription(`新しい当選者は ${newWinnerMentions} です！おめでとうございます🎉`)
                            .setColor(0x2ECC71)
                            .setTimestamp(),
                    ],
                });
                await pool.query("UPDATE giveaways SET winners = $1 WHERE message_id = $2 AND guild_id = $3", [newWinnerIds, messageId, interaction.guildId]);
                try {
                    for (const content of moreMentions) await channel.send({ content });
                } catch (error) {
                    console.error('再抽選の当選者への追加メンションに失敗:', error);
                    return interaction.editReply('✅ 新しい当選者を再抽選しました。ただし、一部の当選者にメンションを送れませんでした。全員の名前は結果の投稿に載っています。');
                }
                await interaction.editReply('✅ 新しい当選者を再抽選しました。');
            } catch (error) { console.error('再抽選の処理中にエラー:', error); await interaction.editReply('再抽選の処理中にエラーが発生しました。'); }
        } else if (subcommand === 'list') {
            const activeGiveaways = await getActiveGiveaways(interaction.guildId);
            const scheduledGiveaways = await getScheduledGiveaways(interaction.guildId);

            if (activeGiveaways.length === 0 && scheduledGiveaways.length === 0) {
                return interaction.editReply('現在、このサーバーで進行中または予約中の抽選はありません。');
            }

            const embed = new EmbedBuilder()
                .setTitle('🎁 抽選一覧')
                .setColor(0x5865F2);

            const activeEntries = activeGiveaways.map(g => `**${truncateText(g.prize, MAX_PRIZE_LENGTH)}**\n- [メッセージに飛ぶ](https://discord.com/channels/${g.guild_id}/${g.channel_id}/${g.message_id})\n- 終了日時: <t:${Math.floor(new Date(g.end_time).getTime() / 1000)}:F>\n\n`);
            const scheduledEntries = scheduledGiveaways.slice(0, 10).map(s => `**${truncateText(s.prize, MAX_PRIZE_LENGTH)}** (ID: \`${s.id}\`)\n- 当選者数: ${s.winner_count}名\n- 開始日時: <t:${Math.floor(new Date(s.start_time).getTime() / 1000)}:F>\n- チャンネル: <#${s.giveaway_channel_id}>\n\n`);
            const scheduledLength = scheduledEntries.join('').length;
            appendListFields(embed, '🚀 進行中の抽選', activeEntries, LIST_EMBED_BUDGET - scheduledLength);
            appendListFields(embed, '⏰ 予約中の抽選', scheduledEntries, scheduledLength);

            await interaction.editReply({ embeds: [embed] });
        } else if (subcommand === 'restore') {
            const messageId = interaction.options.getString('message_id');

            try {
                const { rows } = await pool.query(
                    "UPDATE giveaways SET status = 'RUNNING', validation_fails = 0 WHERE message_id = $1 AND guild_id = $2 AND status = 'ERRORED' RETURNING *",
                    [messageId, interaction.guildId],
                );
                if (rows.length === 0) {
                    return interaction.editReply('エラー: 指定されたIDのエラー状態の抽選が見つかりませんでした。');
                }

                await interaction.editReply(`✅ 抽選 (ID: \`${messageId}\`) を進行中に復元しました。`);
            } catch (error) {
                console.error('Giveaway restore failed:', error);
                await interaction.editReply('抽選の復元中にエラーが発生しました。');
            }
        } else if (subcommand === 'unschedule') {
            const scheduledId = interaction.options.getInteger('id');

            try {
                const result = await pool.query('DELETE FROM scheduled_giveaways WHERE id = $1 AND guild_id = $2', [scheduledId, interaction.guildId]);
                if (result.rowCount > 0) {
                    await interaction.editReply(`✅ 予約抽選 (ID: \`${scheduledId}\`) を削除しました。`);
                } else {
                    await interaction.editReply('エラー: 指定されたIDの予約抽選が見つかりませんでした。');
                }
            } catch (error) {
                console.error('予約抽選の解除に失敗:', error);
                await interaction.editReply('予約抽選の削除中にエラーが発生しました。');
            }
        } else if (subcommand === 'delete') {
            const messageId = interaction.options.getString('message_id');
            const giveawayResult = await pool.query("SELECT * FROM giveaways WHERE message_id = $1 AND guild_id = $2", [messageId, interaction.guildId]);
            const giveaway = giveawayResult.rows[0];

            if (!giveaway) {
                return interaction.editReply('エラー: 指定されたIDの抽選が見つかりませんでした。');
            }

            const deleteResult = await pool.query('DELETE FROM giveaways WHERE message_id = $1 AND guild_id = $2', [messageId, interaction.guildId]);

            if (deleteResult.rowCount > 0) {
                await runExclusiveGiveawayMessageOp(interaction.client, messageId, async () => {
                    try {
                        const channel = await interaction.client.channels.fetch(giveaway.channel_id);
                        const message = await channel.messages.fetch(messageId);
                        await message.delete();
                    } catch (error) {
                        console.log(`Giveaway message ${messageId} could not be deleted (may already be gone):`, error.message);
                    }
                });
                await interaction.editReply(`✅ 抽選「${giveaway.prize}」(ID: \`${messageId}\`) を完全に削除しました。`);
            } else {
                await interaction.editReply('データベースからの削除中にエラーが発生しました。');
            }
        } else if (subcommand === 'fix') {
            const messageId = interaction.options.getString('message_id');
            const giveawayResult = await pool.query("SELECT * FROM giveaways WHERE message_id = $1 AND guild_id = $2", [messageId, interaction.guildId]);
            const existing = giveawayResult.rows[0];

            if (!existing) {
                return interaction.editReply('エラー: 指定されたIDの抽選が見つかりません。');
            }

            if (existing.status !== 'RUNNING') {
                return interaction.editReply('エラー: この抽選は進行中ではありません。修復できるのは進行中の抽選のみです。');
            }

            let cancelledOld = false;
            let newMessage = null;
            let insertedNew = false;
            try {
                const channel = await interaction.guild.channels.fetch(existing.channel_id);
                const oldMessage = await channel.messages.fetch(messageId);
                const hostValue = oldMessage.embeds?.[0]?.fields?.[2]?.value || `${interaction.user}`;

                // Atomically cancel the old row first to capture the final participant snapshot without losing late clicks.
                const cancelledResult = await pool.query(
                    "UPDATE giveaways SET status = 'CANCELLED' WHERE message_id = $1 AND guild_id = $2 AND status = 'RUNNING' RETURNING *",
                    [messageId, interaction.guildId],
                );
                const giveaway = cancelledResult.rows[0];
                if (!giveaway) {
                    return interaction.editReply('エラー: この抽選は既に終了または別処理中です。');
                }
                cancelledOld = true;

                const validParticipantIds = giveaway.participants || [];
                let finalEndTime = new Date(giveaway.end_time);
                if (isNaN(finalEndTime.getTime())) {
                    finalEndTime = new Date(Date.now() + 24 * 60 * 60 * 1000);
                }

                const newEmbed = new EmbedBuilder()
                    .setTitle(giveawayTitle(giveaway.prize))
                    .setDescription(`下のボタンを押して参加しよう！\n**終了日時: <t:${Math.floor(finalEndTime.getTime() / 1000)}:F>**`)
                    .setColor(0x5865F2)
                    .setTimestamp(finalEndTime)
                    .addFields(
                        { name: '当選者数', value: `${giveaway.winner_count}名`, inline: true },
                        { name: '参加者', value: `${validParticipantIds.length}名`, inline: true },
                        { name: '主催者', value: hostValue }
                    );

                const disabledRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('giveaway_participate').setLabel('参加する').setStyle(ButtonStyle.Primary).setEmoji('🎉').setDisabled(true),
                );
                const activeRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('giveaway_participate').setLabel('参加する').setStyle(ButtonStyle.Primary).setEmoji('🎉'),
                );

                newMessage = await channel.send({ content: '🔧 **抽選を再作成しました！** 🔧', embeds: [newEmbed], components: [disabledRow] });
                const sql = 'INSERT INTO giveaways (message_id, guild_id, channel_id, prize, winner_count, end_time, participants) VALUES ($1, $2, $3, $4, $5, $6, $7)';
                await pool.query(sql, [newMessage.id, giveaway.guild_id, giveaway.channel_id, giveaway.prize, giveaway.winner_count, finalEndTime, validParticipantIds]);
                insertedNew = true;

                newEmbed.setFooter({ text: `メッセージID: ${newMessage.id}` });
                await newMessage.edit({ embeds: [newEmbed], components: [activeRow] });
                await runExclusiveGiveawayMessageOp(interaction.client, messageId, () => (
                    oldMessage.edit({ content: '⚠️ **この抽選は不具合のため、新しいメッセージに移動しました。**', embeds: [], components: [] }).catch(() => {})
                ));

                await interaction.editReply('✅ 抽選を作り直しました！');
            } catch (error) {
                console.error('抽選の修復中にエラー:', error);
                if (newMessage && !insertedNew) {
                    await newMessage.delete().catch(() => {});
                }
                if (cancelledOld && !insertedNew) {
                    await pool.query(
                        "UPDATE giveaways SET status = 'RUNNING' WHERE message_id = $1 AND guild_id = $2 AND status = 'CANCELLED'",
                        [messageId, interaction.guildId],
                    ).catch(rollbackError => console.error('抽選修復のロールバックに失敗:', rollbackError));
                }
                await interaction.editReply('抽選の修復中にエラーが発生しました。管理者にお問い合わせください。');
            }
        } else if (subcommand === 'edit') {
            const messageId = interaction.options.getString('message_id');
            const newPrizeRaw = interaction.options.getString('prize');
            const newPrize = newPrizeRaw !== null ? newPrizeRaw.trim() : null;
            const newWinnerCount = interaction.options.getInteger('winners');
            const newEndTimeStr = interaction.options.getString('end_time');

            const giveawayResult = await pool.query("SELECT * FROM giveaways WHERE message_id = $1 AND guild_id = $2 AND status = 'RUNNING'", [messageId, interaction.guildId]);
            const giveaway = giveawayResult.rows[0];

            if (!giveaway) {
                return interaction.editReply('エラー: 指定されたIDの進行中抽選が見つからないか、既に終了しています。');
            }

            let updateFields = [];
            let updateValues = [];
            let paramIndex = 1;

            if (newPrizeRaw !== null) {
                if (!newPrize) return interaction.editReply('エラー: 新しい賞品名は空にできません。');
                if (newPrize.length > MAX_PRIZE_LENGTH) return interaction.editReply(`エラー: 新しい賞品名は${MAX_PRIZE_LENGTH}文字以内で入力してください。`);
                updateFields.push(`prize = $${paramIndex++}`);
                updateValues.push(newPrize);
            }
            if (newWinnerCount !== null) {
                if (!Number.isInteger(newWinnerCount) || newWinnerCount < 1 || newWinnerCount > 100) {
                    return interaction.editReply('エラー: 新しい当選者数は1〜100人で指定してください。');
                }
                updateFields.push(`winner_count = $${paramIndex++}`);
                updateValues.push(newWinnerCount);
            }
            if (newEndTimeStr) {
                const newTime = parseJstDateTime(newEndTimeStr);
                if (!newTime || newTime <= new Date()) {
                    return interaction.editReply('エラー: 新しい終了日時は未来の正しい日時を指定してください。(例: 2025-07-22 21:00)');
                }
                updateFields.push(`end_time = $${paramIndex++}`);
                updateValues.push(newTime);
            }

            if (updateFields.length === 0) {
                return interaction.editReply('エラー: 更新する情報が指定されていません。');
            }

            const updateSql = `UPDATE giveaways SET ${updateFields.join(', ')} WHERE message_id = $${paramIndex++} AND guild_id = $${paramIndex} AND status = 'RUNNING' RETURNING *`;
            updateValues.push(messageId, interaction.guildId);
            const updatedResult = await pool.query(updateSql, updateValues);
            const updatedGiveaway = updatedResult.rows[0];
            if (!updatedGiveaway) {
                return interaction.editReply('エラー: 抽選は既に終了しているか更新できませんでした。');
            }

            try {
                await runExclusiveGiveawayMessageOp(interaction.client, messageId, async () => {
                    const current = await loadAuthoritativeGiveaway(pool, messageId);
                    if (!isRunningGiveaway(current)) return;
                    const channel = await interaction.guild.channels.fetch(current.channel_id);
                    const message = await channel.messages.fetch(messageId);
                    const existingEmbed = message.embeds?.[0];
                    const updatedEmbed = buildRunningGiveawayEmbed(
                        current,
                        existingEmbed,
                        `ボット(${interaction.client.user.username})`,
                        { updateDetails: true },
                    );
                    await message.edit({ embeds: [updatedEmbed] });
                });
                await interaction.editReply(`✅ 抽選 (ID: \`${messageId}\`) の情報を更新しました。`);
            } catch (error) {
                console.error('抽選メッセージの編集に失敗:', error);
                await interaction.editReply('抽選情報の更新中にエラーが発生しましたが、データベースは更新されました。メッセージの表示更新に失敗しました。');
            }
        }
    },
};