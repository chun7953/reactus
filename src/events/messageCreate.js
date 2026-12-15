// src/events/messageCreate.js

import { Events, MessageFlags } from 'discord.js';
import { get } from '../lib/settingsCache.js';
import { applyConfiguredAutoReactions } from '../lib/autoReactionService.js';
import { hasCalendarDeliveryMarker } from '../lib/calendarDelivery.js';
import {
    deleteVisibleCopies,
    enqueueStickyAnnouncementRefresh,
} from '../lib/webAnnouncementService.js';

export function isOwnCalendarDeliveryMessage(message) {
    const botId = message?.client?.user?.id;
    return Boolean(botId && message?.author?.id === botId && hasCalendarDeliveryMarker(message));
}

export async function handleAutoReaction(message, {
    applyAutoReactions = applyConfiguredAutoReactions,
    logger = console,
} = {}) {
    // Calendar deliveries own their own auto-reactions via deliverCalendarItem's
    // onPosted hook (covering both initial delivery and crash recovery).
    if (isOwnCalendarDeliveryMessage(message)) return { matched: false, reacted: 0, skipped: true };
    try {
        return await applyAutoReactions(message);
    } catch (error) {
        logger.error('Error in handleAutoReaction:', error);
        return { matched: false, reacted: 0, error: true };
    }
}

export async function handleAutoAnnounce(message, {
    getAnnouncement = get.announcement,
    logger = console,
} = {}) {
    if (!message?.guild?.id || !message?.channel?.id) return;
    if (message.author?.bot || message.author?.id === message.client?.user?.id) return;
    try {
        const announcement = await getAnnouncement(message.guild.id, message.channel.id);
        if (!announcement?.message) return;
        const normalizedMessage = String(announcement.message).trim();
        if (!normalizedMessage) return;

        await deleteVisibleCopies(message.channel, [announcement.message], { limit: 20 });
        await message.channel.send({
            content: normalizedMessage,
            flags: [MessageFlags.SuppressEmbeds],
        });
    } catch (error) {
        logger.error('Error in handleAutoAnnounce:', error);
    }
}

export function enqueueAutoAnnounce(message, deps = {}) {
    if (!message?.guild?.id || !message?.channel?.id) return Promise.resolve();
    if (message.author?.bot || message.author?.id === message.client?.user?.id) return Promise.resolve();
    return enqueueStickyAnnouncementRefresh(
        message.guild.id,
        message.channel.id,
        () => handleAutoAnnounce(message, deps),
    );
}

export default {
    name: Events.MessageCreate,
    async execute(message) {
        if (!message.guild) return;
        await Promise.all([
            handleAutoReaction(message),
            enqueueAutoAnnounce(message),
        ]);
    },
};
