import { MessageFlags, PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { get } from '../../lib/settingsCache.js';
import { formatCalendarPostDescription } from '../../lib/calendarDescription.js';
import { isCalendarDeliveryMarkerEmbed } from '../../lib/calendarDelivery.js';

export async function editPostedMessage({ interaction, mode, messageId, targetChannelId = interaction.channelId, body, lookupAnnouncement = get.announcement }) {
    messageId = String(messageId || '').trim();
    if (!/^\d{17,20}$/.test(messageId)) return 'DiscordのメッセージIDを指定してください。';
    const guildId = interaction.guildId;
    const channelId = targetChannelId;
    const channel = await interaction.client.channels.fetch(channelId, { force: true });
    if (!channel || channel.guildId !== guildId || !channel.isTextBased() || !channel.messages) return '指定されたチャンネルを利用できません。';
    const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    const required = PermissionsBitField.Flags;
    if (!channel.permissionsFor(member)?.has([required.ViewChannel, required.ReadMessageHistory, required.ManageMessages])) {
        return '投稿先チャンネルでメッセージ管理・閲覧・履歴閲覧の権限が必要です。';
    }
    const message = await channel.messages.fetch({ message: messageId, force: true });
    if (message.author.id !== interaction.client.user.id || !message.editable || !message.content ||
        message.webhookId || message.poll || message.components.length || message.embeds.some(embed => (embed.data.type === 'rich' || !embed.data.type) && !isCalendarDeliveryMarkerEmbed(embed))) {
        return 'Reactus自身が投稿した通常のテキストメッセージのみ編集できます。抽選・投票等は対象外です。';
    }
    const announcement = await lookupAnnouncement(guildId, channelId);
    if (announcement?.message === message.content) return '下部固定案内は管理画面または /startannounce で変更してください。';
    const content = mode === 'repair'
        ? formatCalendarPostDescription(message.content, { decodeEntities: false })
        : body;
    if (typeof content !== 'string' || !content.trim() || content.length > 2000) return '本文は空欄にできません。2000文字以内にしてください。';
    if (content === message.content) return '変更はありません。';
    await message.edit({ content, allowedMentions: { parse: [], repliedUser: false } });
    return `✅ 投稿を編集しました。${message.url}`;
}

const addMessageId = subcommand => subcommand.addStringOption(option => option
    .setName('message_id')
    .setDescription('編集する投稿のメッセージID')
    .setRequired(true));

const addChannel = subcommand => subcommand.addChannelOption(option => option
    .setName('channel')
    .setDescription('投稿先チャンネル（省略時は現在のチャンネル）')
    .setRequired(false));

export default {
    data: new SlashCommandBuilder()
        .setName('editpost')
        .setDescription('Reactusが投稿済みの通常メッセージを編集します。')
        .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageMessages)
        .addSubcommand(subcommand => addChannel(addMessageId(subcommand
            .setName('repair')
            .setDescription('HTMLの改行や太字などを修復する'))))
        .addSubcommand(subcommand => addChannel(addMessageId(subcommand
            .setName('edit')
            .setDescription('投稿済みメッセージの本文を置き換える'))
            .addStringOption(option => option.setName('body')
                .setDescription('修正後の本文（全文）')
                .setMaxLength(2000)
                .setRequired(true)))),
    async execute(interaction) {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        try {
            const result = await editPostedMessage({
                interaction,
                mode: interaction.options.getSubcommand(),
                messageId: interaction.options.getString('message_id', true),
                targetChannelId: interaction.options.getChannel('channel')?.id ?? interaction.channelId,
                body: interaction.options.getString('body'),
            });
            await interaction.editReply(result);
        } catch (error) {
            console.error('[editpost] 投稿編集に失敗:', error);
            await interaction.editReply('メッセージが見つからないか、権限・通信・編集処理でエラーが発生しました。');
        }
    },
};
