import { MessageFlags, PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { get } from '../../lib/settingsCache.js';
import { formatCalendarPostDescription } from '../../lib/calendarDescription.js';

export async function editPostedMessage({ interaction, mode, url, body, lookupAnnouncement = get.announcement }) {
    const match = String(url || '').trim().match(/^https:\/\/(?:discord\.com|discordapp\.com)\/channels\/(\d{17,20})\/(\d{17,20})\/(\d{17,20})\/?$/);
    if (!match || match[1] !== interaction.guildId) return 'このサーバー内のDiscordメッセージリンクを指定してください。';
    const [, guildId, channelId, messageId] = match;
    const channel = await interaction.client.channels.fetch(channelId, { force: true });
    if (!channel || channel.guildId !== guildId || !channel.isTextBased() || !channel.messages) return '指定されたチャンネルを利用できません。';
    const member = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
    const required = PermissionsBitField.Flags;
    if (!channel.permissionsFor(member)?.has([required.ViewChannel, required.ReadMessageHistory, required.ManageMessages])) {
        return '投稿先チャンネルでメッセージ管理・閲覧・履歴閲覧の権限が必要です。';
    }
    const message = await channel.messages.fetch({ message: messageId, force: true });
    if (message.author.id !== interaction.client.user.id || !message.editable || !message.content ||
        message.webhookId || message.poll || message.components.length || message.embeds.some(embed => embed.data.type === 'rich' || !embed.data.type)) {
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

const addLink = subcommand => subcommand.addStringOption(option => option
    .setName('message_url')
    .setDescription('編集する投稿のメッセージリンク')
    .setRequired(true));

export default {
    data: new SlashCommandBuilder()
        .setName('editpost')
        .setDescription('Reactusが投稿済みの通常メッセージを編集します。')
        .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageMessages)
        .addSubcommand(subcommand => addLink(subcommand
            .setName('repair')
            .setDescription('HTMLの改行や太字などを修復する')))
        .addSubcommand(subcommand => addLink(subcommand
            .setName('edit')
            .setDescription('投稿済みメッセージの本文を置き換える'))
            .addStringOption(option => option.setName('body')
                .setDescription('修正後の本文（全文）')
                .setMaxLength(2000)
                .setRequired(true))),
    async execute(interaction) {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        try {
            const result = await editPostedMessage({
                interaction,
                mode: interaction.options.getSubcommand(),
                url: interaction.options.getString('message_url', true),
                body: interaction.options.getString('body'),
            });
            await interaction.editReply(result);
        } catch (error) {
            console.error('[editpost] 投稿編集に失敗:', error);
            await interaction.editReply('メッセージが見つからないか、権限・通信・編集処理でエラーが発生しました。');
        }
    },
};
