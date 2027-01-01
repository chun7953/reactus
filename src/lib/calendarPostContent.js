import { formatCalendarPostDescription, parseGiveawayPrizeLine } from './calendarDescription.js';
import { eventMentionTokens, extractDiscordMentions } from './calendarMentions.js';
import { DISCORD_CONTENT_LIMIT } from './discordText.js';

export function buildCalendarPostContent({ title, description, mentionTokens = [] }) {
    const mentions = new Set(mentionTokens);
    const parsed = extractDiscordMentions(formatCalendarPostDescription(description));
    parsed.mentions.forEach(mention => mentions.add(mention));
    let content = `**${title}**`;
    if (parsed.cleaned) content += `\n${parsed.cleaned}`;
    if (mentions.size) content += `\n\n${[...mentions].join(' ')}`;
    return content;
}

// Splits a giveaway description into its prizes and the message that follows
// the giveaway posts.
export function parseCalendarGiveaway({ description, mentionTokens = [] }) {
    const mentions = new Set(mentionTokens);
    const prizes = [];
    const messageLines = [];
    for (const rawLine of formatCalendarPostDescription(description).split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const prize = parseGiveawayPrizeLine(line);
        if (prize) {
            prizes.push(prize);
            continue;
        }
        const parsed = extractDiscordMentions(line);
        parsed.mentions.forEach(mention => mentions.add(mention));
        if (parsed.cleaned) messageLines.push(parsed.cleaned);
    }
    const content = `${[...mentions].join(' ')}\n${messageLines.join('\n').trim()}`.trim();
    return { prizes, content };
}

// Discord rejects messages over the limit when the schedule fires, so refuse
// to save one that could never be posted.
export function assertCalendarContentFits({ type, summary, description, privateProperties, monitor }) {
    const mentionTokens = eventMentionTokens(privateProperties || {}, monitor?.mention_role);
    const giveaway = type === 'giveaway';
    const content = giveaway
        ? parseCalendarGiveaway({ description, mentionTokens }).content
        : buildCalendarPostContent({ title: summary, description, mentionTokens });
    if (content.length <= DISCORD_CONTENT_LIMIT) return;
    throw new Error(
        `${giveaway ? '抽選の本文とメンション' : 'タイトル・本文・メンション'}の合計が${content.length}文字あります。`
        + `Discordに投稿できるのは${DISCORD_CONTENT_LIMIT}文字までなので、短くしてください。`,
    );
}
