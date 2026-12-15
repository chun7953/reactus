import { AttachmentBuilder, MessageFlags } from 'discord.js';

const REACTION_FETCH_PAGE_SIZE = 100;
const MAX_REACTION_FETCH_PAGES = 50;
const MEMBER_BATCH_SIZE = 100;

function formatJstCompactDate(timestamp) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Tokyo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(new Date(timestamp));
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return `${map.year}${map.month}${map.day}`;
}

async function fetchAllReactionUsers(reaction) {
    const collected = [];
    let after;
    for (let page = 0; page < MAX_REACTION_FETCH_PAGES; page += 1) {
        const batch = await reaction.users.fetch({
            limit: REACTION_FETCH_PAGE_SIZE,
            ...(after ? { after } : {}),
        });
        const items = batch ? [...batch.values()] : [];
        if (items.length === 0) break;
        collected.push(...items);
        if (items.length < REACTION_FETCH_PAGE_SIZE) break;
        const lastId = items[items.length - 1]?.id;
        if (!lastId || lastId === after) break;
        after = lastId;
    }
    return collected;
}

async function resolveDisplayNames(guild, userMap) {
    const missingIds = [];
    const displayNames = new Map();

    for (const [userId, user] of userMap.entries()) {
        const cached = guild?.members?.cache?.get?.(userId);
        if (cached?.displayName) {
            displayNames.set(userId, cached.displayName);
        } else {
            missingIds.push(userId);
            displayNames.set(userId, user.username || userId);
        }
    }

    if (!guild?.members?.fetch || missingIds.length === 0) {
        return displayNames;
    }

    for (let i = 0; i < missingIds.length; i += MEMBER_BATCH_SIZE) {
        const chunk = missingIds.slice(i, i + MEMBER_BATCH_SIZE);
        try {
            const fetched = await guild.members.fetch({ user: chunk });
            if (fetched && typeof fetched.values === 'function') {
                for (const member of fetched.values()) {
                    if (member?.id && member.displayName) {
                        displayNames.set(member.id, member.displayName);
                    }
                }
            }
        } catch {
            // Fall back to cached usernames if bulk member lookup fails.
        }
    }
    return displayNames;
}

export class ReactionExporter {
    constructor(client, message) {
        this.client = client;
        this.message = message;
    }

    // 第2引数で公開・非公開を受け取る
    async execute(interaction, isPublic = false) {
        try {
            // 「処理中...」という一時的なメッセージを本人にだけ表示
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

            const csvData = await this.generateCSV();
            const channel = this.message.channel;
            const channelName = channel.name || 'unknown-channel';

            const formattedDate = formatJstCompactDate(this.message.createdTimestamp || Date.now());
            const attachment = new AttachmentBuilder(Buffer.from(csvData, 'utf-8'), { name: `${channelName}_${formattedDate}.csv` });

            if (isPublic) {
                // public=trueならチャンネルに投稿
                const questionTitle = this.message.embeds?.[0]?.title;
                const content = questionTitle ? `**「${questionTitle}」の集計結果**` : '集計結果';
                await channel.send({ content: content, files: [attachment] });
                await interaction.editReply({ content: 'リアクションの集計が完了し、チャンネルにCSVファイルを送信しました。' });
            } else {
                // public=falseなら本人にだけ見えるメッセージで返信
                await interaction.editReply({ content: 'リアクションの集計が完了しました。', files: [attachment] });
            }
        } catch (error) {
            console.error('Error in ReactionExporter execute:', error);
            const errorMessage = 'CSVファイルの生成中にエラーが発生しました。';
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.editReply({ content: errorMessage });
                } else {
                    await interaction.reply({ content: errorMessage, flags: [MessageFlags.Ephemeral] });
                }
            } catch (replyError) {
                console.error('Error replying in ReactionExporter:', replyError);
            }
        }
    }

    async generateCSV() {
        if (!this.message || !this.message.channel) {
            throw new Error('Message or channel is undefined.');
        }

        let csvContent = '\uFEFF'; // BOM for UTF-8 Excel compatibility

        const reactions = this.message.reactions.cache;
        if (reactions.size === 0) {
            return 'このメッセージにはリアクションがありません。';
        }

        const userReactions = new Map();
        const userObjects = new Map();

        for (const reaction of reactions.values()) {
            const users = await fetchAllReactionUsers(reaction);
            for (const user of users) {
                if (user.bot) continue;
                if (!userReactions.has(user.id)) {
                    userReactions.set(user.id, new Set());
                    userObjects.set(user.id, user);
                }
                userReactions.get(user.id).add(reaction.emoji.name);
            }
        }

        const displayNames = await resolveDisplayNames(this.message.guild, userObjects);
        const question = String(this.message.embeds?.[0]?.title || this.message.content || '');
        csvContent += `質問:,"${question.replace(/"/g, '""')}"\n`;
        csvContent += `総リアクションユーザー数:,${userReactions.size}\n\n`;
        csvContent += 'ユーザー名,リアクション\n';

        for (const [userId, emojiSet] of userReactions.entries()) {
            const displayName = String(displayNames.get(userId) || userId);
            csvContent += `"${displayName.replace(/"/g, '""')}","${[...emojiSet].join(', ')}"\n`;
        }

        return csvContent;
    }
}