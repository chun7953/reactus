// src/lib/permissionUtils.js (修正後・完全版)

import { PermissionsBitField } from 'discord.js';
import { get } from './settingsCache.js';

/**
 * Giveaway関連のコマンドを実行する権限があるかチェックする
 * @param {import('discord.js').Interaction} interaction
 * @returns {Promise<boolean>}
 */
export async function hasGiveawayPermission(interaction) {
    if (!interaction.member) return false;

    if (interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) {
        return true;
    }

    const config = await get.guildConfig(interaction.guildId);
    const managerRoles = config?.giveaway_manager_roles || [];
    
    return interaction.member.roles.cache.some(role => managerRoles.includes(role.id));
}

const BROADCAST_MENTION_RE = /(?:^|[^A-Za-z0-9_])@(?:everyone|here)(?![A-Za-z0-9_])|<@(?:everyone|here)>/i;
const ROLE_MENTION_RE = /<@&(\d+)>/g;

export function createPermissionError(message, statusCode = 403) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

export function canViewGuildChannel(member, channel) {
    if (!member || !channel?.isTextBased?.() || channel?.isDMBased?.()) return false;
    const permissions = channel.permissionsFor?.(member);
    return Boolean(permissions?.has(PermissionsBitField.Flags.ViewChannel));
}

export function canManageGuildChannel(member, channel) {
    if (!canViewGuildChannel(member, channel)) return false;
    const permissions = channel.permissionsFor?.(member);
    return Boolean(permissions?.has(PermissionsBitField.Flags.ManageMessages));
}

export async function resolveInteractionMember(interaction) {
    if (interaction?.member?.permissions) return interaction.member;
    const userId = interaction?.user?.id;
    if (!interaction?.guild?.members || !userId) return null;
    return interaction.guild.members.cache?.get?.(userId)
        || await interaction.guild.members.fetch(userId).catch(() => null);
}

export async function fetchGuildChannel(guild, channelId, { force = false } = {}) {
    const id = String(channelId || '').trim();
    if (!guild?.channels || !id) return null;
    const channel = force
        ? await guild.channels.fetch(id, { force: true }).catch(() => null)
        : (guild.channels.cache?.get?.(id) || await guild.channels.fetch?.(id).catch(() => null));
    if (!channel) return null;
    if (channel.guildId && guild.id && String(channel.guildId) !== String(guild.id)) return null;
    return channel;
}

export async function requireMemberManageChannel({
    guild,
    member,
    channel = null,
    channelId = null,
    forceFetch = false,
} = {}) {
    const targetChannel = channel || await fetchGuildChannel(guild, channelId, { force: forceFetch });
    if (!targetChannel || (targetChannel.guildId && guild?.id && String(targetChannel.guildId) !== String(guild.id))) {
        throw createPermissionError('このチャンネルを管理する権限がありません。', 403);
    }
    if (!canManageGuildChannel(member, targetChannel)) {
        throw createPermissionError('このチャンネルを管理する権限がありません。', 403);
    }
    return targetChannel;
}

export function collectMentionIntent({ text = '', mention = null, roleIds = [] } = {}) {
    const rawText = String(text || '');
    let hasBroadcast = BROADCAST_MENTION_RE.test(rawText);
    const roles = new Set();

    for (const match of rawText.matchAll(ROLE_MENTION_RE)) {
        if (match[1]) roles.add(match[1]);
    }

    if (mention && typeof mention === 'object') {
        if (mention.mode === 'role' && mention.roleId) {
            roles.add(String(mention.roleId).trim());
        } else if (mention.mode === 'custom' && Array.isArray(mention.targets)) {
            for (const target of mention.targets) {
                if (target?.type === 'everyone' || target?.type === 'here') {
                    hasBroadcast = true;
                } else if (target?.type === 'role' && target?.id) {
                    roles.add(String(target.id).trim());
                }
            }
        }
    }

    for (const roleId of roleIds || []) {
        const normalized = String(roleId || '').trim();
        if (normalized) roles.add(normalized);
    }

    return { hasBroadcast, roleIds: roles };
}

export function assertMemberCanUseMentions({
    guild,
    member,
    channel,
    text = '',
    mention = null,
    roleIds = [],
} = {}) {
    const intent = collectMentionIntent({ text, mention, roleIds });
    if (!intent.hasBroadcast && intent.roleIds.size === 0) return;

    const permissions = channel?.permissionsFor?.(member);
    const canMentionEveryone = Boolean(permissions?.has(PermissionsBitField.Flags.MentionEveryone));

    if (intent.hasBroadcast && !canMentionEveryone) {
        throw createPermissionError(
            '@everyone や @here を含む設定には、対象チャンネルで「@everyone、@here、全てのロールにメンション」権限が必要です。',
            403,
        );
    }

    for (const roleId of intent.roleIds) {
        if (guild?.id && roleId === String(guild.id)) {
            if (!canMentionEveryone) {
                throw createPermissionError(
                    '@everyone や @here を含む設定には、対象チャンネルで「@everyone、@here、全てのロールにメンション」権限が必要です。',
                    403,
                );
            }
            continue;
        }
        const roleCache = guild?.roles?.cache;
        if (!roleCache) continue;
        const role = roleCache.get(roleId);
        if (!role) {
            throw createPermissionError('このサーバーに存在しないロールはメンション指定できません。', 400);
        }
        if (!role.mentionable && !canMentionEveryone) {
            throw createPermissionError(
                'メンション不可のロールを指定するには、対象チャンネルで「@everyone、@here、全てのロールにメンション」権限が必要です。',
                403,
            );
        }
    }
}