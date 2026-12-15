import { PermissionsBitField } from 'discord.js';
import config from '../config.js';
import { get } from '../lib/settingsCache.js';
import { triggerAutoBackup } from '../lib/autoBackup.js';
import {
    consumeWebAdminLogin,
    getWebAdminSession,
    revokeWebAdminSession,
} from '../lib/webAdminAuth.js';
import {
    createWebSchedule,
    deleteWebSchedule,
    listWebSchedules,
} from '../lib/webCalendarAdmin.js';
import {
    getWebScheduleDetail,
    updateWebSchedule,
} from '../lib/webCalendarEditService.js';
import { duplicateWebSchedule } from '../lib/webCalendarDuplicateService.js';
import { moveWebSchedule } from '../lib/webCalendarMoveService.js';
import {
    clearWebMainCalendar,
    createWebCalendarMonitor,
    currentMainCalendar,
    deleteWebCalendarMonitor,
    setWebMainCalendar,
    updateWebCalendarMonitor,
} from '../lib/webCalendarMonitorService.js';
import {
    deleteWebAnnouncement,
    listWebAnnouncements,
    saveWebAnnouncement,
} from '../lib/webAnnouncementService.js';
import {
    createWebReactionRule,
    deleteWebReactionRule,
    guildEmojiPayload,
    listWebReactionRules,
    updateWebReactionRule,
} from '../lib/webAdminExtrasService.js';
import {
    assertMemberCanUseMentions,
    canManageGuildChannel,
    canViewGuildChannel,
} from '../lib/permissionUtils.js';

const SESSION_COOKIE = 'reactus_admin';
const MAX_JSON_BYTES = 12 * 1024 * 1024;
const ADMIN_AUTHORIZE_TIMEOUT_MS = 8000;
const ADMIN_BOOTSTRAP_TIMEOUT_MS = 8000;
const ADMIN_CHANNEL_REFRESH_TIMEOUT_MS = 15000;

function parseCookies(header) {
    const result = {};
    for (const part of String(header || '').split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        const key = part.slice(0, index).trim();
        const value = part.slice(index + 1).trim();
        if (key) result[key] = decodeURIComponent(value);
    }
    return result;
}

function sendJson(req, res, statusCode, body) {
    const content = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
}

function redirect(res, location, headers = {}) {
    res.writeHead(303, {
        Location: location,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        ...headers,
    });
    res.end();
}

function sessionCookie(token, maxAgeSeconds) {
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function clearSessionCookie() {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function timeoutError(message) {
    const error = new Error(message);
    error.statusCode = 503;
    return error;
}

async function withTimeout(promise, timeoutMs, message) {
    let timer;
    try {
        return await Promise.race([
            Promise.resolve(promise),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(timeoutError(message)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function readJson(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_JSON_BYTES) {
            const error = new Error('送信データが大きすぎます。画像は8MB以下にしてください。');
            error.statusCode = 413;
            throw error;
        }
        chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        const error = new Error('送信内容を読み取れませんでした。');
        error.statusCode = 400;
        throw error;
    }
}

function verifyOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
        return new URL(origin).origin === new URL(config.web.publicBaseUrl).origin;
    } catch {
        return false;
    }
}

async function authorize(req, client, { getSession = getWebAdminSession } = {}) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = await getSession(token);
    if (!session) return null;
    if (!client?.isReady?.()) return null;
    const guild = client.guilds.cache.get(session.guild_id)
        || await client.guilds.fetch(session.guild_id).catch(() => null);
    if (!guild) return null;
    const member = guild.members.cache.get(session.user_id)
        || await guild.members.fetch(session.user_id).catch(() => null);
    if (!member) return null;
    if (!member.permissions.has(PermissionsBitField.Flags.ManageMessages)) return null;
    return { token, session, guild, member };
}

function requireAdministrator(auth) {
    if (auth.member.permissions.has(PermissionsBitField.Flags.Administrator)) return;
    const error = new Error('メインカレンダーの変更にはサーバー管理者権限が必要です。');
    error.statusCode = 403;
    throw error;
}

function canViewChannel(auth, channel) {
    return canViewGuildChannel(auth.member, channel);
}

function canManageChannel(auth, channel) {
    return canManageGuildChannel(auth.member, channel);
}

function visibleChannelIds(auth) {
    return new Set(
        [...auth.guild.channels.cache.values()]
            .filter(channel => canViewChannel(auth, channel))
            .map(channel => String(channel.id)),
    );
}

function manageableChannelIds(auth) {
    return new Set(
        [...auth.guild.channels.cache.values()]
            .filter(channel => canManageChannel(auth, channel))
            .map(channel => String(channel.id)),
    );
}

async function hydrateConfiguredChannels(auth, monitors, { force = false } = {}) {
    const channelIds = [...new Set(
        monitors
            .map(monitor => String(monitor.channel_id || '').trim())
            .filter(id => id && (force || !auth.guild.channels.cache.has(id))),
    )];
    await Promise.all(
        channelIds.map(id => auth.guild.channels.fetch(id, { force }).catch(() => null)),
    );
}

async function requireManageableChannel(auth, channelId) {
    const id = String(channelId || '').trim();
    const channel = await auth.guild.channels.fetch(id, { force: true }).catch(() => null);
    if (!canManageChannel(auth, channel)) {
        const error = new Error('このチャンネルを管理する権限がありません。');
        error.statusCode = 403;
        throw error;
    }
    return channel;
}

async function requireMonitorAccess(auth, monitorId, { getMonitorsByGuild = get.monitorsByGuild } = {}) {
    const id = Number(monitorId);
    if (!Number.isInteger(id) || id < 1) {
        const error = new Error('投稿先を選択してください。');
        error.statusCode = 400;
        throw error;
    }
    const monitors = await getMonitorsByGuild(auth.session.guild_id);
    const monitor = monitors.find(item => Number(item.id) === id);
    if (!monitor) {
        const error = new Error('投稿先設定が見つかりません。');
        error.statusCode = 404;
        throw error;
    }
    const channel = await requireManageableChannel(auth, monitor.channel_id);
    return { monitor, channel };
}

async function requireEventAccess(auth, payload, deps = {}) {
    const fetchDetail = deps.getWebScheduleDetail || getWebScheduleDetail;
    const detail = await fetchDetail(auth.session.guild_id, {
        calendarId: payload?.calendarId,
        eventId: payload?.eventId,
        scope: 'instance',
    });
    const { monitor, channel } = await requireMonitorAccess(auth, detail.monitorId, deps);
    return { detail, monitor, channel };
}

async function bootstrap(auth, { channelMode = 'cached' } = {}, services = {}) {
    const channels = auth.guild.channels.cache;
    const roles = auth.guild.roles.cache;
    const getMonitors = services.getMonitorsByGuild || get.monitorsByGuild;
    const getMainCalendar = services.currentMainCalendar || currentMainCalendar;
    const getReactionRules = services.listWebReactionRules || listWebReactionRules;
    const [monitors, mainCalendarId, rawReactionRules] = await Promise.all([
        getMonitors(auth.session.guild_id),
        getMainCalendar(auth.session.guild_id),
        getReactionRules(auth.session.guild_id, auth.guild),
    ]);

    if (channelMode === 'hydrate' || channelMode === 'refresh') {
        await hydrateConfiguredChannels(auth, monitors, { force: channelMode === 'refresh' });
    }

    const visibleIds = visibleChannelIds(auth);
    const manageableIds = manageableChannelIds(auth);
    const reactionRules = rawReactionRules
        .filter(rule => visibleIds.has(String(rule.channelId)));
    const visibleMonitors = monitors.filter(monitor => visibleIds.has(String(monitor.channel_id)));
    const visibleChannels = [...channels.values()]
        .filter(channel => visibleIds.has(String(channel.id)))
        .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
        .map(channel => ({
            id: channel.id,
            name: channel.name || channel.id,
            canManage: manageableIds.has(String(channel.id)),
        }));

    return {
        guild: { id: auth.guild.id, name: auth.guild.name },
        user: { id: auth.member.id, displayName: auth.member.displayName },
        permissions: {
            manageMainCalendar: auth.member.permissions.has(PermissionsBitField.Flags.Administrator),
        },
        mainCalendarId,
        monitors: visibleMonitors.map(monitor => ({
            id: monitor.id,
            channelId: monitor.channel_id,
            channelName: channels.get(monitor.channel_id)?.name || monitor.channel_id,
            calendarId: monitor.calendar_id,
            triggerKeyword: String(monitor.trigger_keyword || '').replace(/[【】]/g, '').trim(),
            defaultMentionRoleId: monitor.mention_role || null,
            canManage: manageableIds.has(String(monitor.channel_id)),
        })),
        roles: [...roles.values()]
            .filter(role => role.id !== auth.guild.id)
            .sort((a, b) => b.position - a.position)
            .map(role => ({ id: role.id, name: role.name })),
        channels: visibleChannels,
        guildEmojis: guildEmojiPayload(auth.guild),
        reactionRules,
    };
}

function memberPayload(member) {
    return {
        id: member.id,
        displayName: member.displayName || member.user?.globalName || member.user?.username || member.id,
        username: member.user?.username || member.id,
        bot: Boolean(member.user?.bot),
        avatarUrl: member.displayAvatarURL?.({ size: 64 }) || null,
    };
}

async function searchGuildMembers(guild, rawQuery) {
    const query = String(rawQuery || '').trim().slice(0, 100);
    if (!query) return [];

    if (/^\d{15,22}$/.test(query)) {
        const exact = await guild.members.fetch(query).catch(() => null);
        if (exact) return [memberPayload(exact)];
    }

    try {
        const found = await guild.members.search({ query, limit: 25 });
        return [...found.values()].map(memberPayload);
    } catch (error) {
        console.warn('[WebAdmin] Discord member search failed, using cache:', error?.message || error);
        const needle = query.toLocaleLowerCase('ja');
        return [...guild.members.cache.values()]
            .filter(member => {
                const names = [member.displayName, member.user?.globalName, member.user?.username]
                    .filter(Boolean)
                    .join(' ')
                    .toLocaleLowerCase('ja');
                return names.includes(needle);
            })
            .slice(0, 25)
            .map(memberPayload);
    }
}

async function withBackup(guildId, result, { triggerBackup = triggerAutoBackup } = {}) {
    const backupOk = await triggerBackup(guildId).catch(() => false);
    return { ...result, backupOk };
}

export function createAdminHandler({ client, deps = {} }) {
    const services = {
        consumeWebAdminLogin,
        getWebAdminSession,
        revokeWebAdminSession,
        getMonitorsByGuild: get.monitorsByGuild,
        currentMainCalendar,
        listWebReactionRules,
        createWebCalendarMonitor,
        updateWebCalendarMonitor,
        deleteWebCalendarMonitor,
        clearWebMainCalendar,
        setWebMainCalendar,
        listWebSchedules,
        getWebScheduleDetail,
        createWebSchedule,
        duplicateWebSchedule,
        moveWebSchedule,
        updateWebSchedule,
        deleteWebSchedule,
        listWebAnnouncements,
        saveWebAnnouncement,
        deleteWebAnnouncement,
        createWebReactionRule,
        updateWebReactionRule,
        deleteWebReactionRule,
        triggerBackup: triggerAutoBackup,
        ...deps,
    };

    return async function handleAdmin(req, res, requestUrl) {
        const { pathname, searchParams } = requestUrl;

        if (pathname === '/admin/login' && req.method === 'GET') {
            const result = await services.consumeWebAdminLogin(searchParams.get('token'));
            if (!result) {
                redirect(res, '/admin?login=expired');
                return true;
            }
            redirect(res, '/admin', { 'Set-Cookie': sessionCookie(result.sessionToken, result.maxAgeSeconds) });
            return true;
        }

        if (!pathname.startsWith('/api/admin/')) return false;

        let auth;
        try {
            auth = await withTimeout(
                authorize(req, client, { getSession: services.getWebAdminSession }),
                ADMIN_AUTHORIZE_TIMEOUT_MS,
                '管理画面への接続に時間がかかっています。再試行してください。',
            );
        } catch (error) {
            console.error('[WebAdmin] authorization failed:', error);
            sendJson(req, res, 503, { error: error.message || '管理画面への接続に時間がかかっています。少し待って再試行してください。' });
            return true;
        }
        if (!auth) {
            sendJson(req, res, 401, { error: '管理画面のログインが必要です。Discordで `/reactus` を実行して開き直してください。' });
            return true;
        }

        if (req.method !== 'GET' && !verifyOrigin(req)) {
            sendJson(req, res, 403, { error: '不正な送信元です。' });
            return true;
        }

        try {
            if (pathname === '/api/admin/bootstrap' && req.method === 'GET') {
                const requestedChannelMode = searchParams.get('channels');
                const channelMode = requestedChannelMode === 'refresh'
                    ? 'refresh'
                    : requestedChannelMode === '1' ? 'hydrate' : 'cached';
                const payload = await withTimeout(
                    bootstrap(auth, { channelMode }, services),
                    channelMode === 'cached' ? ADMIN_BOOTSTRAP_TIMEOUT_MS : ADMIN_CHANNEL_REFRESH_TIMEOUT_MS,
                    channelMode === 'cached'
                        ? '初期情報の読み込みに時間がかかっています。再試行してください。'
                        : '投稿先の確認に時間がかかっています。再試行してください。',
                );
                sendJson(req, res, 200, payload);
                return true;
            }
            if (pathname === '/api/admin/members' && req.method === 'GET') {
                sendJson(req, res, 200, { members: await searchGuildMembers(auth.guild, searchParams.get('q')) });
                return true;
            }
            if (pathname === '/api/admin/calendar-monitors' && req.method === 'POST') {
                const payload = await readJson(req);
                const channel = await requireManageableChannel(auth, payload?.channelId);
                assertMemberCanUseMentions({
                    guild: auth.guild,
                    member: auth.member,
                    channel,
                    roleIds: payload?.mentionRoleId ? [payload.mentionRoleId] : [],
                });
                const monitor = await services.createWebCalendarMonitor(auth.session.guild_id, payload, auth.guild);
                sendJson(req, res, 201, await withBackup(auth.session.guild_id, { ok: true, monitor }, services));
                return true;
            }
            if (pathname === '/api/admin/calendar-monitors/update' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireMonitorAccess(auth, payload?.id, services);
                const channel = await requireManageableChannel(auth, payload?.channelId);
                assertMemberCanUseMentions({
                    guild: auth.guild,
                    member: auth.member,
                    channel,
                    roleIds: payload?.mentionRoleId ? [payload.mentionRoleId] : [],
                });
                const monitor = await services.updateWebCalendarMonitor(auth.session.guild_id, payload, auth.guild);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, monitor }, services));
                return true;
            }
            if (pathname === '/api/admin/calendar-monitors/delete' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireMonitorAccess(auth, payload?.id, services);
                const result = await services.deleteWebCalendarMonitor(auth.session.guild_id, payload);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, ...result }, services));
                return true;
            }
            if (pathname === '/api/admin/main-calendar' && req.method === 'POST') {
                requireAdministrator(auth);
                const payload = await readJson(req);
                const result = payload?.clear
                    ? await services.clearWebMainCalendar(auth.session.guild_id)
                    : await services.setWebMainCalendar(auth.session.guild_id, payload?.calendarId);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, ...result }, services));
                return true;
            }
            if (pathname === '/api/admin/events' && req.method === 'GET') {
                const days = Number(searchParams.get('days') || 90);
                const pastDays = Number(searchParams.get('pastDays') || 0);
                const forceRefresh = searchParams.get('refresh') === '1';
                const visibleIds = visibleChannelIds(auth);
                const events = await services.listWebSchedules(auth.session.guild_id, days, pastDays, { forceRefresh });
                sendJson(req, res, 200, {
                    events: events.filter(event => visibleIds.has(String(event.channelId))),
                });
                return true;
            }
            if (pathname === '/api/admin/event' && req.method === 'GET') {
                const detail = await services.getWebScheduleDetail(auth.session.guild_id, {
                    calendarId: searchParams.get('calendarId'),
                    eventId: searchParams.get('eventId'),
                    scope: searchParams.get('scope') || 'instance',
                });
                await requireMonitorAccess(auth, detail.monitorId, services);
                sendJson(req, res, 200, { event: detail });
                return true;
            }
            if (pathname === '/api/admin/schedules' && req.method === 'POST') {
                const payload = await readJson(req);
                const { channel } = await requireMonitorAccess(auth, payload?.monitorId, services);
                assertMemberCanUseMentions({
                    guild: auth.guild,
                    member: auth.member,
                    channel,
                    text: payload?.type === 'giveaway'
                        ? payload?.message
                        : [payload?.title, payload?.body].filter(Boolean).join('\n'),
                    mention: payload?.mention,
                });
                const event = await services.createWebSchedule(auth.session.guild_id, payload);
                sendJson(req, res, 201, { ok: true, event: { id: event.id, summary: event.summary, htmlLink: event.htmlLink || null } });
                return true;
            }
            if (pathname === '/api/admin/duplicate' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireEventAccess(auth, payload, services);
                const event = await services.duplicateWebSchedule(auth.session.guild_id, payload);
                sendJson(req, res, 201, { ok: true, event: { id: event.id, summary: event.summary, htmlLink: event.htmlLink || null } });
                return true;
            }
            if (pathname === '/api/admin/move' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireEventAccess(auth, payload, services);
                const event = await services.moveWebSchedule(auth.session.guild_id, payload);
                sendJson(req, res, 200, { ok: true, event: { id: event.id, summary: event.summary, htmlLink: event.htmlLink || null } });
                return true;
            }
            if (pathname === '/api/admin/update' && req.method === 'POST') {
                const payload = await readJson(req);
                const { detail, channel } = await requireEventAccess(auth, payload, services);
                if (
                    payload?.monitorId !== undefined
                    && payload?.monitorId !== null
                    && String(payload.monitorId) !== ''
                    && String(payload.monitorId) !== String(detail.monitorId)
                ) {
                    const error = new Error('予定の編集時に投稿先を変更することはできません。');
                    error.statusCode = 403;
                    throw error;
                }
                assertMemberCanUseMentions({
                    guild: auth.guild,
                    member: auth.member,
                    channel,
                    text: payload?.type === 'giveaway'
                        ? payload?.message
                        : [payload?.title, payload?.body].filter(Boolean).join('\n'),
                    mention: payload?.mention,
                });
                const event = await services.updateWebSchedule(auth.session.guild_id, {
                    ...payload,
                    monitorId: detail.monitorId,
                });
                sendJson(req, res, 200, { ok: true, event: { id: event.id, summary: event.summary, htmlLink: event.htmlLink || null } });
                return true;
            }
            if (pathname === '/api/admin/delete' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireEventAccess(auth, payload, services);
                sendJson(req, res, 200, { ok: true, ...(await services.deleteWebSchedule(auth.session.guild_id, payload)) });
                return true;
            }
            if (pathname === '/api/admin/announcements' && req.method === 'GET') {
                const visibleIds = visibleChannelIds(auth);
                const announcements = await services.listWebAnnouncements(auth.session.guild_id, auth.guild);
                sendJson(req, res, 200, {
                    announcements: announcements.filter(item => visibleIds.has(String(item.channelId))),
                });
                return true;
            }
            if (pathname === '/api/admin/announcements' && req.method === 'POST') {
                const payload = await readJson(req);
                const channel = await requireManageableChannel(auth, payload?.channelId);
                assertMemberCanUseMentions({
                    guild: auth.guild,
                    member: auth.member,
                    channel,
                    text: payload?.message,
                });
                const announcement = await services.saveWebAnnouncement(auth.session.guild_id, payload, auth.guild);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, announcement }, services));
                return true;
            }
            if (pathname === '/api/admin/announcements/delete' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireManageableChannel(auth, payload?.channelId);
                const result = await services.deleteWebAnnouncement(auth.session.guild_id, payload, auth.guild);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, ...result }, services));
                return true;
            }
            if (pathname === '/api/admin/reactions' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireManageableChannel(auth, payload?.channelId);
                const rule = await services.createWebReactionRule(auth.session.guild_id, payload, auth.guild);
                sendJson(req, res, 201, await withBackup(auth.session.guild_id, { ok: true, rule }, services));
                return true;
            }
            if (pathname === '/api/admin/reactions/update' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireManageableChannel(auth, payload?.originalChannelId);
                await requireManageableChannel(auth, payload?.channelId);
                const rule = await services.updateWebReactionRule(auth.session.guild_id, payload, auth.guild);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, rule }, services));
                return true;
            }
            if (pathname === '/api/admin/reactions/delete' && req.method === 'POST') {
                const payload = await readJson(req);
                await requireManageableChannel(auth, payload?.channelId);
                const result = await services.deleteWebReactionRule(auth.session.guild_id, payload);
                sendJson(req, res, 200, await withBackup(auth.session.guild_id, { ok: true, ...result }, services));
                return true;
            }
            if (pathname === '/api/admin/logout' && req.method === 'POST') {
                await services.revokeWebAdminSession(auth.token);
                res.writeHead(204, { 'Set-Cookie': clearSessionCookie(), 'Cache-Control': 'no-store' });
                res.end();
                return true;
            }
            sendJson(req, res, 404, { error: 'Not Found' });
            return true;
        } catch (error) {
            console.error('[WebAdmin] request failed:', error);
            sendJson(req, res, error.statusCode || 400, { error: error.message || '管理画面の操作に失敗しました。' });
            return true;
        }
    };
}