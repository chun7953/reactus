export function basicDecodeHtmlEntities(text) {
    if (!text || typeof text !== 'string') {
        return '';
    }
    return text.replace(/&amp;/g, '&')
               .replace(/&lt;/g, '<')
               .replace(/&gt;/g, '>')
               .replace(/&quot;/g, '"')
               .replace(/&#39;/g, "'")
               .replace(/&apos;/g, "'");
}

export function formatCalendarPostDescription(description, { decodeEntities = true } = {}) {
    if (typeof description !== 'string') return '';
    const markers = { b: '**', strong: '**', i: '*', em: '*', u: '__', s: '~~', strike: '~~', del: '~~' };
    const depth = new Map();
    // Recognize only supported Calendar HTML tags, not Discord angle-bracket tokens.
    const tags = /<(\/?)(br|div|p|h[1-6]|b|strong|i|em|u|s|strike|del|span|font)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
    let result = '';
    let cursor = 0;
    const lineBreak = () => {
        if (result && !result.endsWith('\n')) result += '\n';
    };
    for (const match of description.matchAll(tags)) {
        result += description.slice(cursor, match.index);
        cursor = match.index + match[0].length;
        const closing = Boolean(match[1]);
        const tag = match[2].toLowerCase();
        if (tag === 'br') {
            result += '\n';
        } else if (/^h[1-6]$/.test(tag)) {
            lineBreak();
            if (!closing) result += '#'.repeat(Math.min(Number(tag[1]), 3)) + ' ';
        } else if (tag === 'div' || tag === 'p') {
            lineBreak();
        } else if (markers[tag]) {
            const marker = markers[tag];
            const count = depth.get(marker) || 0;
            if (closing) {
                if (count === 1) result += marker;
                if (count > 0) depth.set(marker, count - 1);
            } else {
                if (count === 0) result += marker;
                depth.set(marker, count + 1);
            }
        }
    }
    result += description.slice(cursor);
    return decodeEntities ? basicDecodeHtmlEntities(result.replace(/&nbsp;/g, ' ')) : result;
}

// A prize line is 【景品/人数】. Calendar may wrap it in bold or heading markup.
export function parseGiveawayPrizeLine(line) {
    const match = String(line || '').trim().match(/^(?:#{1,3} )?[*_~]*【(.+)\/(\d+)】[*_~]*$/);
    return match ? { prize: match[1].trim(), winners: Number(match[2]) } : null;
}
