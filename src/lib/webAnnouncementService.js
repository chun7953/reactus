import { MessageFlags } from 'discord.js';
import { getDBPool, invalidateAnnouncement } from './settingsCache.js';

export const MAX_ANNOUNCEMENT_LENGTH = 2000;

const channelAnnouncementQueues = new Map();

function channelQueueKey(guildId, channelId) {
    return `${String(guildId)}:${String(channelId)}`;
}

function getOrCreateQueueEntry(key) {
    let entry = channelAnnouncementQueues.get(key);
    if (!entry) {
        entry = { tail: Promise.resolve(), pendingRefresh: null };
        channelAnnouncementQueues.set(key, entry);
    }
    return entry;
}

function cleanupQueueEntry(key, entry, promise) {
    if (entry.tail === promise && !entry.pendingRefresh) {
        channelAnnouncementQueues.delete(key);
    }
}

export function enqueueChannelAnnouncement(guildId, channelId, task) {
    const key = channelQueueKey(guildId, channelId);
    const entry = getOrCreateQueueEntry(key);
    const run = entry.tail.catch(() => {}).then(task);
    const tail = run.catch(() => {});
    entry.tail = tail;
    return run.finally(() => cleanupQueueEntry(key, entry, tail));
}

export function enqueueStickyAnnouncementRefresh(guildId, channelId, task) {
    const key = channelQueueKey(guildId, channelId);
    const entry = getOrCreateQueueEntry(key);
    if (entry.pendingRefresh) {
        entry.pendingRefresh.task = task;
        return entry.pendingRefresh.promise;
    }

    const pending = { task, promise: null };
    entry.pendingRefresh = pending;
    const run = entry.tail.catch(() => {}).then(() => {
        if (entry.pendingRefresh === pending) {
            entry.pendingRefresh = null;
        }
        return pending.task();
    });
    pending.promise = run;
    const tail = run.catch(() => {});
    entry.tail = tail;
    return run.finally(() => cleanupQueueEntry(key, entry, tail));
}

function createUserError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function normalizeChannelId(value) {
    const id = String(value || '').trim();
    if (!/^\d{15,22}$/.test(id)) throw createUserError('チャンネルを選択してください。');
    return id;
}

export function normalizeAnnouncementText(value) {
    const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw createUserError('案内文を入力してください。');
    if (text.length > MAX_ANNOUNCEMENT_LENGTH) {
        throw createUserError(`案内文は${MAX_ANNOUNCEMENT_LENGTH}文字以内にしてください。`);
    }
    return text;
}

async function resolveAnnouncementChannel(guild, channelId) {
    const id = normalizeChannelId(channelId);
    const channel = guild.channels.cache.get(id) || await guild.channels.fetch(id).catch(() => null);
    if (!channel || !channel.isTextBased?.() || typeof channel.send !== 'function') {
        throw createUserError('案内を表示できるテキストチャンネルを選択してください。');
    }
    return channel;
}

export async function deleteVisibleCopies(channel, texts, { limit = 100 } = {}) {
    const targets = new Set(
        [...texts]
            .map(text => String(text ?? '').trim())
            .filter(Boolean),
    );
    if (targets.size === 0) return 0;
    const botId = channel.client?.user?.id;
    if (!botId) return 0;

    const messages = await channel.messages.fetch({ limit }).catch(() => null);
    if (!messages) return 0;
    let deleted = 0;
    for (const message of messages.values()) {
        if (message.author?.id !== botId || !targets.has(String(message.content || '').trim())) continue;
        const ok = await message.delete().then(() => true).catch(() => false);
        if (ok) deleted += 1;
    }
    return deleted;
}

export async function listWebAnnouncements(guildId, guild) {
    const pool = await getDBPool();
    const result = await pool.query(
        'SELECT channel_id, message FROM announcements WHERE guild_id = $1 ORDER BY channel_id',
        [guildId],
    );
    return result.rows.map(row => ({
        channelId: row.channel_id,
        channelName: guild.channels.cache.get(row.channel_id)?.name || row.channel_id,
        channelExists: Boolean(guild.channels.cache.get(row.channel_id)),
        message: row.message,
    }));
}

export async function saveWebAnnouncement(guildId, payload, guild, {
    getPool = getDBPool,
    invalidate = invalidateAnnouncement,
} = {}) {
    const channel = await resolveAnnouncementChannel(guild, payload?.channelId);
    const message = normalizeAnnouncementText(payload?.message);

    return enqueueChannelAnnouncement(guildId, channel.id, async () => {
        const pool = await getPool();
        const previous = await pool.query(
            'SELECT message FROM announcements WHERE guild_id = $1 AND channel_id = $2',
            [guildId, channel.id],
        );
        const previousMessage = previous.rows[0]?.message || null;

        await pool.query(
            `INSERT INTO announcements (guild_id, channel_id, message)
             VALUES ($1, $2, $3)
             ON CONFLICT (guild_id, channel_id) DO UPDATE SET message = EXCLUDED.message`,
            [guildId, channel.id, message],
        );
        invalidate(guildId, channel.id);

        await deleteVisibleCopies(channel, [previousMessage, message]);
        let posted = true;
        let warning = null;
        try {
            await channel.send({ content: message, flags: [MessageFlags.SuppressEmbeds] });
        } catch (error) {
            posted = false;
            warning = '設定は保存しましたが、Discordへの最初の表示に失敗しました。チャンネルでReactusに「メッセージを送信」権限があるか確認してください。';
            console.error('[Announcement] Initial sticky post failed:', error);
        }

        return {
            channelId: channel.id,
            channelName: channel.name || channel.id,
            message,
            posted,
            warning,
        };
    });
}

export async function deleteWebAnnouncement(guildId, payload, guild, {
    getPool = getDBPool,
    invalidate = invalidateAnnouncement,
} = {}) {
    const channelId = normalizeChannelId(payload?.channelId);

    return enqueueChannelAnnouncement(guildId, channelId, async () => {
        const pool = await getPool();
        const previous = await pool.query(
            'SELECT message FROM announcements WHERE guild_id = $1 AND channel_id = $2',
            [guildId, channelId],
        );
        const previousMessage = previous.rows[0]?.message || null;
        const result = await pool.query(
            'DELETE FROM announcements WHERE guild_id = $1 AND channel_id = $2',
            [guildId, channelId],
        );
        invalidate(guildId, channelId);

        const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        const removedVisibleMessages = previousMessage && channel?.isTextBased?.() && typeof channel.send === 'function'
            ? await deleteVisibleCopies(channel, [previousMessage])
            : 0;
        return {
            deleted: result.rowCount > 0,
            removedVisibleMessages,
        };
    });
}
