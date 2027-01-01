import { createCalendar } from './googleRestClient.js';
import { initializeSheetsAPI } from './sheetsAPI.js';
import { assertPrizeLength } from './discordText.js';
import { buildRecurrence, parseJstDateTime } from './calendarScheduling.js';

export async function createGoogleCalendarClient() {
    const { auth } = await initializeSheetsAPI();
    return { calendar: createCalendar({ version: 'v3', auth }), auth };
}

export function calendarPermissionHelp(auth, calendarId, verb = '予定を書き込めません') {
    const email = auth?.email ? ` サービスアカウント: ${auth.email}` : '';
    return `カレンダー ${calendarId} に${verb}。GoogleカレンダーでReactusのサービスアカウントに「予定の変更」権限を付けてください。${email}`;
}

export function parseRequiredWebDateTime(value, label) {
    const result = parseJstDateTime(String(value || '').replace('T', ' '));
    if (!result) throw new Error(`${label}を正しく入力してください。`);
    return result;
}

export function normalizeWebRecurrence(input, start) {
    const recurrence = input || {};
    return buildRecurrence({
        unit: recurrence.unit || 'once',
        interval: Number(recurrence.interval || 1),
        weekdays: Array.isArray(recurrence.weekdays) ? recurrence.weekdays.join(',') : recurrence.weekdays,
        monthlyDay: recurrence.monthlyDay === '' || recurrence.monthlyDay === undefined || recurrence.monthlyDay === null
            ? null : Number(recurrence.monthlyDay),
        monthlyWeek: recurrence.monthlyWeek || null,
        monthlyWeekday: recurrence.monthlyWeekday || null,
        until: recurrence.until || null,
        count: recurrence.count === '' || recurrence.count === undefined || recurrence.count === null
            ? null : Number(recurrence.count),
        start,
    });
}

export function normalizeWebPrizes(rawPrizes) {
    const prizes = Array.isArray(rawPrizes) ? rawPrizes : [];
    if (prizes.length < 1) throw new Error('景品を1つ以上追加してください。');
    if (prizes.length > 50) throw new Error('1つの予定に登録できる景品は50件までです。');
    return prizes.map((entry, index) => {
        const prize = String(entry?.name || '').trim();
        const winners = Number(entry?.winners);
        if (!prize) throw new Error(`景品${index + 1}の名前を入力してください。`);
        assertPrizeLength(prize, `景品${index + 1}`);
        if (!Number.isInteger(winners) || winners < 1 || winners > 100) {
            throw new Error(`景品${index + 1}の当選人数は1〜100人で指定してください。`);
        }
        return { prize, winners };
    });
}

export function decodeWebImage(image) {
    if (!image) return null;
    if (!String(image.contentType || '').startsWith('image/')) throw new Error('画像ファイルを指定してください。');
    const data = Buffer.from(String(image.base64 || ''), 'base64');
    if (data.length === 0) throw new Error('画像データを読み込めませんでした。');
    return {
        filename: String(image.filename || 'image').slice(0, 255),
        contentType: String(image.contentType),
        data,
    };
}
