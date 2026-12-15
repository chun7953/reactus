/**
 * '10m', '1h', '2d' のような文字列をミリ秒に変換する
 * @param {string} durationStr 期間を表す文字列
 * @returns {number|null} 変換されたミリ秒、または無効な場合はnull
 */
export function parseDuration(durationStr) {
    if (typeof durationStr !== 'string') return null;
    const match = durationStr.match(/^\s*(\d+)\s*(m|h|d)\s*$/i);

    if (!match) return null;

    const value = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    const unit = match[2].toLowerCase();

    let multiplier;
    switch (unit) {
        case 'm':
            multiplier = 60 * 1000; // 分
            break;
        case 'h':
            multiplier = 60 * 60 * 1000; // 時間
            break;
        case 'd':
            multiplier = 24 * 60 * 60 * 1000; // 日
            break;
        default:
            return null;
    }

    const ms = value * multiplier;
    if (!Number.isSafeInteger(ms) || ms <= 0) return null;
    return ms;
}