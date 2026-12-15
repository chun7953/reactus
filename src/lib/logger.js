// src/lib/logger.js (修正版)

import { WebhookClient, EmbedBuilder } from 'discord.js';

const webhookUrl = process.env.ERROR_WEBHOOK_URL;
export let webhookClient;

if (webhookUrl) {
    try {
        webhookClient = new WebhookClient({ url: webhookUrl });
        console.log('✅ Error reporting webhook is configured.');
    } catch (error) {
        console.error('❌ FATAL: Webhook URL is invalid. Error reporting will be disabled.', error);
    }
} else {
    console.log('⚠️ INFO: ERROR_WEBHOOK_URL is not set. Error reporting to Discord is disabled.');
}

const MAX_EMBED_TITLE = 256;
const MAX_FIELD_NAME = 256;
const MAX_FIELD_VALUE = 1024;
const MAX_EMBED_FIELDS = 25;

export function truncateEmbedText(value, maxLength, fallback = 'N/A') {
    const text = String(value ?? '').trim();
    if (!text) return fallback;
    if (text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function formatEmbedCodeBlock(value, maxInnerLength = MAX_FIELD_VALUE - 6, fallback = 'N/A') {
    const raw = String(value ?? '').replace(/```/g, '` ` `').trim() || fallback;
    const truncated = raw.length > maxInnerLength
        ? `${raw.slice(0, Math.max(0, maxInnerLength - 1))}…`
        : raw;
    return `\`\`\`${truncated}\`\`\``;
}

function sanitizeFields(fields = []) {
    if (!Array.isArray(fields)) return [];
    return fields.slice(0, MAX_EMBED_FIELDS).map(field => ({
        name: truncateEmbedText(field?.name, MAX_FIELD_NAME, 'Info'),
        value: truncateEmbedText(field?.value, MAX_FIELD_VALUE, 'N/A'),
        inline: Boolean(field?.inline),
    }));
}

export function logCommandError(interaction, error, client = webhookClient) {
    if (!client) return;
    try {
        const commandName = interaction?.commandName || 'unknown';
        const userLabel = interaction?.user
            ? `${interaction.user.tag || interaction.user.username || 'unknown'} (\`${interaction.user.id || 'unknown'}\`)`
            : 'Unknown User';
        const guildLabel = interaction?.guild
            ? `${interaction.guild.name || 'unknown'} (\`${interaction.guild.id || 'unknown'}\`)`
            : 'DM / Unknown Server';
        const isErrorObject = error instanceof Error;
        const messageText = isErrorObject ? error.message : String(error ?? 'Unknown error');
        const stackText = isErrorObject ? (error.stack || 'No stack trace.') : 'No stack trace.';

        const errorEmbed = new EmbedBuilder()
            .setColor(0xFF0000) // Red for critical errors
            .setTitle('🚨 Command Execution Error')
            .addFields(
                { name: 'Command', value: truncateEmbedText(`\`/${commandName}\``, MAX_FIELD_VALUE), inline: true },
                { name: 'User', value: truncateEmbedText(userLabel, MAX_FIELD_VALUE), inline: true },
                { name: 'Server', value: truncateEmbedText(guildLabel, MAX_FIELD_VALUE), inline: true },
                { name: 'Error Message', value: formatEmbedCodeBlock(messageText, 1000, 'No message.') },
                { name: 'Stack Trace', value: formatEmbedCodeBlock(stackText, 1000, 'No stack trace.') },
            )
            .setTimestamp();
        client.send({ username: 'Reactus Error Log', embeds: [errorEmbed] }).catch(console.error);
    } catch (loggingError) {
        console.error('[Logger] Failed to send command error embed:', loggingError);
    }
}

export function logGlobalError(error, type, client = webhookClient) {
    if (!client) return;
    try {
        const isErrorObject = error instanceof Error;
        const messageText = isErrorObject ? error.message : String(error ?? 'Unknown error');
        const stackText = isErrorObject ? (error.stack || 'N/A') : 'N/A';

        const errorEmbed = new EmbedBuilder()
            .setColor(0xFF0000) // Red for critical errors
            .setTitle(truncateEmbedText(`🚨 Global Error: ${type || 'Unknown'}`, MAX_EMBED_TITLE))
            .addFields(
                { name: 'Error Message', value: formatEmbedCodeBlock(messageText, 1000, 'No message.') },
                { name: 'Stack Trace', value: formatEmbedCodeBlock(stackText, 1000, 'N/A') },
            )
            .setTimestamp();
        client.send({ username: 'Reactus Error Log', embeds: [errorEmbed] }).catch(console.error);
    } catch (loggingError) {
        console.error('[Logger] Failed to send global error embed:', loggingError);
    }
}

// ★★★ ここからが新しい関数 ★★★
export function logSystemNotice({ title, fields }, client = webhookClient) {
    if (!client) return;
    try {
        const noticeEmbed = new EmbedBuilder()
            .setColor(0xFFEB3B) // Yellow for notices/warnings
            .setTitle(truncateEmbedText(title, MAX_EMBED_TITLE, 'System Notice'))
            .addFields(sanitizeFields(fields))
            .setTimestamp();
        client.send({ username: 'Reactus System Notice', embeds: [noticeEmbed] }).catch(console.error);
    } catch (loggingError) {
        console.error('[Logger] Failed to send system notice embed:', loggingError);
    }
}
// ★★★ ここまで ★★★