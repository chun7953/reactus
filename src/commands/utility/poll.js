import { SlashCommandBuilder, EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder, MessageFlags } from 'discord.js';
import { extractDiscordMentions } from '../../lib/calendarMentions.js';
import { isDiscordUnicodeEmoji } from '../../lib/discordEmoji.js';
import { assertMemberCanUseMentions } from '../../lib/permissionUtils.js';

const DEFAULT_EMOJIS = Array.from({ length: 20 }, (_, i) => String.fromCodePoint(0x1F1E6 + i)); // Regional indicators A-T

const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });

// "🍎 りんご" -> custom emoji + label. "21時" has no emoji: digits alone are
// \p{Emoji} but Discord does not accept them as reactions.
function splitLeadingEmoji(option) {
    const custom = option.match(/^<a?:\w+:\d+>/)?.[0];
    const first = custom || graphemes.segment(option)[Symbol.iterator]().next().value?.segment;
    if (!custom && !isDiscordUnicodeEmoji(first)) return null;
    return { emoji: first, text: option.slice(first.length).trim() || '\u200b' };
}

function parseMentionOption(value) {
    // Accept bare role IDs as the option description says.
    const text = value.replace(/(?<![\d&@!])\b\d{15,22}\b(?!>)/g, '<@&$&>');
    const { mentions, cleaned } = extractDiscordMentions(text);
    if (cleaned.replace(/[\s,、]+/g, '')) {
        const error = new Error('メンションは @everyone、@here、ロール、ユーザー、またはロールIDで指定してください。');
        error.statusCode = 400;
        throw error;
    }
    return mentions.join(' ');
}

export default {
    data: new SlashCommandBuilder()
        .setName('poll')
        .setDescription('簡単な投票を作成します。')
        .addStringOption(option =>
            option.setName('question')
                .setDescription('投票の質問')
                .setRequired(true))
        .addStringOption(option =>
            option.setName('options')
                .setDescription('選択肢（カンマ区切り、絵文字も利用可）')
                .setRequired(true))
        .addStringOption(option =>
            option.setName('mention')
                .setDescription('通知するメンション（@everyone, @here, ロールIDなど）')
                .setRequired(false)),
    async execute(interaction) {
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

        const question = interaction.options.getString('question');
        const optionsString = interaction.options.getString('options');
        let mention;
        try {
            mention = parseMentionOption(interaction.options.getString('mention') || '');
            assertMemberCanUseMentions({
                guild: interaction.guild,
                member: interaction.member,
                channel: interaction.channel,
                text: mention,
            });
        } catch (error) {
            return interaction.editReply(error.message);
        }

        const optionsArray = optionsString.split(',').map(opt => opt.trim()).filter(Boolean);

        if (optionsArray.length === 0) {
            return interaction.editReply("選択肢が指定されていません。");
        }
        if (optionsArray.length > 20) {
            return interaction.editReply("選択肢が多すぎます。20個以下にしてください。");
        }

        const finalOptions = [];
        let defaultEmojiIndex = 0;

        for (const opt of optionsArray) {
            finalOptions.push(splitLeadingEmoji(opt) || { emoji: DEFAULT_EMOJIS[defaultEmojiIndex++], text: opt });
        }
        
        const description = finalOptions.map(opt => `${opt.emoji} ${opt.text}`).join('\n');
        
        const pollEmbed = new EmbedBuilder()
            .setColor('#0099ff')
            .setTitle(question)
            .setDescription(description)
            .setFooter({ text: 'リアクションで投票してください。' });

        try {
            const pollMessage = await interaction.channel.send({
                // Mentions inside an embed do not notify anyone.
                ...(mention ? { content: mention } : {}),
                embeds: [pollEmbed],
            });

            for (const opt of finalOptions) {
                await pollMessage.react(opt.emoji).catch(console.error);
            }
            
            const csvButton = new ButtonBuilder()
                .setCustomId(`csvreactions_${pollMessage.id}`)
                .setLabel('集計結果を生成')
                .setStyle(ButtonStyle.Primary);

            const row = new ActionRowBuilder().addComponents(csvButton);
            
            await pollMessage.edit({ components: [row] });

            await interaction.editReply({ content: '投票を作成しました！' });

        } catch (error) {
            console.error("Error creating poll:", error);
            await interaction.editReply("投票の作成中にエラーが発生しました。");
        }
    },
};