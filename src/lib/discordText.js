export const DISCORD_CONTENT_LIMIT = 2000;
const EMBED_TITLE_LIMIT = 256;

// Same as the admin page. Every title wrapper below fits around it.
export const MAX_PRIZE_LENGTH = 200;

export function truncateText(value, maxLength) {
    const text = String(value ?? '');
    if (text.length <= maxLength) return text;
    // Never leave half of a surrogate pair (emoji) at the cut.
    return `${text.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

// Joins parts into as few messages as fit the limit, never splitting a part.
export function joinIntoMessages(parts, separator, limit = DISCORD_CONTENT_LIMIT) {
    const messages = [];
    let current = '';
    for (const rawPart of parts) {
        const part = truncateText(rawPart, limit);
        if (current && current.length + separator.length + part.length > limit) {
            messages.push(current);
            current = part;
        } else {
            current = current ? `${current}${separator}${part}` : part;
        }
    }
    if (current) messages.push(current);
    return messages;
}

// Prizes typed directly into Google Calendar have no length limit, so the
// title has to cope with any length.
export function giveawayTitle(prize, { prefix = '🎉 景品: ', suffix = '' } = {}) {
    return `${prefix}${truncateText(prize, EMBED_TITLE_LIMIT - prefix.length - suffix.length)}${suffix}`;
}

export function assertPrizeLength(prize, label = '景品') {
    const length = String(prize ?? '').trim().length;
    if (length <= MAX_PRIZE_LENGTH) return;
    throw new Error(`${label}の名前が${length}文字あります。${MAX_PRIZE_LENGTH}文字以内にしてください。`);
}
