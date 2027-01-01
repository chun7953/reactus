// src/lib/taskMonitor.js (最終修正版)

import { createCalendar } from './googleRestClient.js';
import { initializeSheetsAPI } from './sheetsAPI.js';
import { get, getDBPool } from './settingsCache.js';
import { EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder } from 'discord.js';
import { logSystemNotice } from './logger.js';
import { recordNotification, loadRecordedNotifications } from './notificationDelivery.js';
import {
    calendarPostPayload,
    deliverCalendarItem,
    hasPostedCalendarDelivery,
    loadAttemptedCalendarDeliveries,
} from './calendarDelivery.js';
import { applyConfiguredAutoReactions } from './autoReactionService.js';
import {
    claimFinishedGiveaway,
    completeClaimedGiveaway,
    failClaimedGiveaway,
    giveawayResultNotificationKey,
    isPermanentGiveawayDeliveryError,
    persistClaimedGiveawayWinners,
    pickRandomWinners,
    recoverStaleGiveawayClaims,
    releaseClaimedGiveaway,
} from './giveawayLifecycle.js';
import {
    buildEndedGiveawayEmbed,
    runExclusiveGiveawayMessageOp,
} from './giveawayMessageSync.js';
import { buildCalendarNotificationKey } from './calendarNotificationKey.js';
import { getCalendarPostImage } from './calendarPostAssets.js';
import { reconcileCalendarPostAssets } from './calendarAssetReconciliation.js';
import { createMonitorController } from './monitorController.js';
import { resolveCalendarEventPrivateProperties } from './calendarEventMetadata.js';
import { eventMentionTokens } from './calendarMentions.js';
import { buildCalendarPostContent, parseCalendarGiveaway } from './calendarPostContent.js';
import { calendarDisplaySummary, resolveMonitorRoute } from './calendarRouting.js';
import { calendarEventTime } from './calendarScheduling.js';
import { giveawayTitle, joinIntoMessages } from './discordText.js';
import { monitorsForActiveGuilds } from './calendarMonitorScope.js';
import { createCalendarEventsRunLoader } from './calendarEventsRunCache.js';

// A post Discord will keep rejecting is retried every minute, so report it once.
const reportedCalendarFailures = new Set();

export function reportCalendarDeliveryFailure(error, { deliveryKey, title, monitor }, notify = logSystemNotice) {
    if (!isPermanentGiveawayDeliveryError(error) || reportedCalendarFailures.has(deliveryKey)) return;
    if (reportedCalendarFailures.size >= 500) reportedCalendarFailures.clear();
    reportedCalendarFailures.add(deliveryKey);
    notify({
        title: 'カレンダーの予定を投稿できませんでした',
        fields: [
            { name: '予定', value: title },
            { name: '理由', value: String(error.message || error.code) },
            { name: 'サーバー / チャンネル', value: `${monitor.guild_id} / ${monitor.channel_id}` },
        ],
    });
}

async function eventImageFile(properties, guildId) {
    const assetId = properties?.reactusAssetId;
    if (!assetId) return null;
    try {
        const asset = await getCalendarPostImage(assetId, guildId);
        if (!asset) {
            console.warn(`[TaskMonitor] カレンダー投稿画像 ${assetId} が見つかりません。`);
            return null;
        }
        return { attachment: asset.data, name: asset.filename };
    } catch (error) {
        console.error(`[TaskMonitor] カレンダー投稿画像 ${assetId} の取得に失敗:`, error);
        return null;
    }
}

function giveawayParticipateButton(message) {
    const button = message?.components?.[0]?.components?.[0];
    return String(button?.customId || '').startsWith('giveaway_participate') ? button : null;
}

function firstEmbedFooter(message) {
    const embed = message?.embeds?.[0];
    return String((embed?.data ?? embed)?.footer?.text || '');
}

function isOpenGiveawayMessage(message, footer) {
    const button = giveawayParticipateButton(message);
    return Boolean(button && !button.disabled && firstEmbedFooter(message) === footer);
}

// Enables the participate button of a RUNNING giveaway and verifies that
// Discord applied it. A giveaway left with a disabled button cannot be joined,
// so an unconfirmed edit throws instead of being treated as success.
async function openGiveawayMessage(pool, message, footer, logger) {
    return runExclusiveGiveawayMessageOp(message.client, message.id, async () => {
        const existingButton = message.components?.[0]?.components?.[0];
        if (existingButton && !giveawayParticipateButton(message)) return false;
        if (isOpenGiveawayMessage(message, footer)) return false;
        const { rows } = await pool.query(
            "SELECT 1 FROM giveaways WHERE message_id = $1 AND status = 'RUNNING' AND end_time > NOW()",
            [message.id],
        );
        if (!rows.length) return false;
        const embed = EmbedBuilder.from(message.embeds[0]).setFooter({ text: footer });
        const button = new ButtonBuilder()
            .setCustomId(existingButton?.customId || 'giveaway_participate')
            .setLabel('参加する')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('🎉');
        const edited = await message.edit({ embeds: [embed], components: [new ActionRowBuilder().addComponents(button)] });
        if (!isOpenGiveawayMessage(edited, footer)) {
            logger.warn(`[TaskMonitor] 抽選 ${message.id} の参加受付開始を Discord が反映しませんでした。`, {
                footer: firstEmbedFooter(edited),
                disabled: giveawayParticipateButton(edited)?.disabled,
            });
            throw new Error(`Discord did not confirm opening giveaway ${message.id}`);
        }
        return true;
    });
}

// The delivery journal owns retries: a failed or unconfirmed opening keeps the
// claim open for the next recovery run. An already-open message is left alone,
// since its participant count may have changed.
export function openDeliveredGiveaway(pool, message, marker, { logger = console } = {}) {
    return openGiveawayMessage(pool, message, `メッセージID: ${message.id} | ${marker}`, logger);
}

// Safety net for a RUNNING giveaway whose participate button is still
// disabled after delivery (e.g. the opening edit was lost). Runs once per
// giveaway from the periodic recent-giveaway check.
export async function reopenStuckGiveaway(pool, message, { logger = console } = {}) {
    const button = giveawayParticipateButton(message);
    if (!button?.disabled || !message.embeds?.[0]) return false;
    const marker = firstEmbedFooter(message).match(/Reactus投稿: [a-f0-9]{24}$/)?.[0];
    const footer = marker ? `メッセージID: ${message.id} | ${marker}` : `メッセージID: ${message.id}`;
    if (!await openGiveawayMessage(pool, message, footer, logger)) return false;
    logger.log(`[TaskMonitor] 参加ボタンが無効のままだった抽選 ${message.id} を再度開きました。`);
    return true;
}

const CALENDAR_LATE_POST_LIMIT_MS = 10 * 60 * 1000;
// A notification record covers every start time up to this long after it was
// written. Earlier releases recorded posts up to 10 minutes before the start.
const NOTIFICATION_COVERAGE_MS = 11 * 60 * 1000;

// Events that have started and still need a post. New posts go out up to ten
// minutes late; older events stay in scope only to finish an interrupted batch.
// An event moved to a later time after it was posted is due again.
export async function selectDueCalendarEvents(pool, monitor, events, now) {
    const started = events
        .map(event => ({ event, startTime: calendarEventTime(event.start) }))
        .filter(({ startTime }) => startTime <= now)
        .map(item => ({
            ...item,
            notificationKey: buildCalendarNotificationKey(monitor, item.event.id),
            deliveryKey: buildCalendarNotificationKey(monitor, item.event.id, item.startTime),
        }));
    const recorded = await loadRecordedNotifications(
        pool,
        started.flatMap(({ event, notificationKey }) => [event.id, notificationKey]),
    );
    const pending = started.filter(({ event, notificationKey, startTime }) => (
        ![event.id, notificationKey].some(key => (
            recorded.get(key)?.getTime() >= startTime.getTime() - NOTIFICATION_COVERAGE_MS
        ))
    ));
    const isLate = ({ startTime }) => startTime.getTime() < now.getTime() - CALENDAR_LATE_POST_LIMIT_MS;
    const attempted = await loadAttemptedCalendarDeliveries(
        pool,
        pending.filter(isLate).map(({ deliveryKey }) => deliveryKey),
    );
    return pending.filter(item => !isLate(item) || attempted.has(item.deliveryKey));
}

async function checkCalendarEvents(client) {
    const monitors = monitorsForActiveGuilds(client, await get.allMonitors());
    if (monitors.length === 0) return;

    try {
        const { auth } = await initializeSheetsAPI();
        const calendar = createCalendar({ version: 'v3', auth });
        const pool = await getDBPool();
        const now = new Date();
        // Keep recently started events in scope long enough to reconcile an interrupted
        // prize batch after a restart and a temporarily active delivery claim.
        const timeMin = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
        const timeMax = now.toISOString();
        const masterMetadataCache = new Map();
        const listCalendarEvents = createCalendarEventsRunLoader(calendar, {
            timeMin,
            timeMax,
            singleEvents: true,
            orderBy: 'startTime',
            timeZone: 'Asia/Tokyo',
        });
        
        for (const monitor of monitors) {
            try {
                const events = await listCalendarEvents(monitor.calendar_id);
                if (events.length === 0) continue;

                const candidates = await selectDueCalendarEvents(pool, monitor, events, now);
                for (const { event, notificationKey, deliveryKey, startTime } of candidates) {
                    const privateProperties = await resolveCalendarEventPrivateProperties(
                        calendar,
                        monitor.calendar_id,
                        event,
                        masterMetadataCache,
                    );
                    const route = resolveMonitorRoute(event, monitor, monitors, privateProperties);
                    if (!route) continue;

                    // A short post is still due when its calendar slot has
                    // already ended; an ended giveaway cannot be joined.
                    const eventEndTime = calendarEventTime(event.end);
                    if (route.type === 'giveaway' && eventEndTime <= now) {
                        await recordNotification(pool, notificationKey);
                        continue;
                    }

                    const title = calendarDisplaySummary(event, route);
                    const mentionTokens = eventMentionTokens(privateProperties, monitor.mention_role);

                    if (route.type === 'giveaway') {
                        console.log(`[TaskMonitor] 抽選イベントを検出: ${title}`);
                        try {
                            const { prizes: prizesToCreate, content: supplement } = parseCalendarGiveaway({
                                description: event.description,
                                mentionTokens,
                            });
                            const mainSummaryPrize = title.trim();
                            if (mainSummaryPrize && prizesToCreate.length === 0) {
                                prizesToCreate.push({ prize: mainSummaryPrize, winners: 1 });
                            } else if (prizesToCreate.length === 0) {
                                prizesToCreate.push({ prize: '素敵なプレゼント', winners: 1 });
                            }
                            const endTime = eventEndTime;
                            const imageFile = await eventImageFile(privateProperties, monitor.guild_id);
                            const giveawayChannel = await client.channels.fetch(monitor.channel_id).catch(() => null);
                            if (giveawayChannel) {
                                for (const [index, prizeInfo] of prizesToCreate.entries()) {
                                    const delivery = await deliverCalendarItem({
                                        pool,
                                        channel: giveawayChannel,
                                        notificationKey: deliveryKey,
                                        slot: `prize:${index}`,
                                        startTime,
                                        buildPayload: marker => {
                                            const giveawayEmbed = new EmbedBuilder()
                                                .setTitle(giveawayTitle(prizeInfo.prize))
                                                .setDescription(`リアクションを押して参加しよう！\n**終了日時: <t:${Math.floor(endTime.getTime() / 1000)}:F>**`)
                                                .addFields({ name: '当選者数', value: `${prizeInfo.winners}名`, inline: true })
                                                .setColor(0x5865F2).setTimestamp(endTime)
                                                .setFooter({ text: marker });
                                            const participateButton = new ButtonBuilder().setCustomId('giveaway_participate').setLabel('参加する').setStyle(ButtonStyle.Primary).setEmoji('🎉').setDisabled(true);
                                            return { embeds: [giveawayEmbed], components: [new ActionRowBuilder().addComponents(participateButton)] };
                                        },
                                        onMessage: message => pool.query(
                                            'INSERT INTO giveaways (message_id, guild_id, channel_id, prize, winner_count, end_time) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (message_id) DO NOTHING',
                                            [message.id, monitor.guild_id, giveawayChannel.id, prizeInfo.prize, prizeInfo.winners, endTime],
                                        ),
                                        onReady: (message, marker) => openDeliveredGiveaway(pool, message, marker),
                                    });
                                    if (!delivery.skipped) {
                                        console.log(`カレンダーから自動作成された抽選「${prizeInfo.prize}」がチャンネル ${giveawayChannel.id} で開始されました。recovered=${delivery.recovered}`);
                                    }
                                }
                                if (supplement || imageFile) {
                                    await deliverCalendarItem({
                                        pool,
                                        channel: giveawayChannel,
                                        notificationKey: deliveryKey,
                                        slot: 'supplement',
                                        startTime,
                                        buildPayload: marker => calendarPostPayload(marker, supplement || undefined, imageFile),
                                        onReady: posted => applyConfiguredAutoReactions(posted),
                                    });
                                }
                                await recordNotification(pool, notificationKey);
                            } else {
                                console.error(`[TaskMonitor ERROR] 抽選の投稿先チャンネル ${monitor.channel_id} が見つからないか、アクセスできません。`);
                            }
                        } catch (e) {
                            console.error(`カレンダーイベント ${event.id} からの自動抽選作成に失敗:`, e);
                            reportCalendarDeliveryFailure(e, { deliveryKey, title, monitor });
                        }
                        continue;
                    }

                    if (route.type === 'post') {
                        const channel = await client.channels.fetch(monitor.channel_id).catch(() => null);
                        if (!channel) {
                             console.error(`[TaskMonitor ERROR] 指定された通知チャンネル ${monitor.channel_id} が見つからないか、アクセスできません。`);
                             continue;
                        }
                        const message = buildCalendarPostContent({ title, description: event.description, mentionTokens });
                        const imageFile = await eventImageFile(privateProperties, monitor.guild_id);
                        try {
                            await deliverCalendarItem({
                                pool, channel, notificationKey: deliveryKey, slot: 'post',
                                startTime,
                                buildPayload: marker => calendarPostPayload(marker, message, imageFile),
                                onReady: posted => applyConfiguredAutoReactions(posted),
                            });
                            await recordNotification(pool, notificationKey);
                        } catch (sendError) {
                            console.error(`[TaskMonitor ERROR] カレンダーイベント ${event.id} の通知送信に失敗:`, sendError);
                            reportCalendarDeliveryFailure(sendError, { deliveryKey, title, monitor });
                        }
                    }
                }
            } catch (calError) { console.error(`カレンダー(ID: ${monitor.calendar_id})の取得中にエラー:`, calError.message); }
        }
    } catch (error) { console.error('[TaskMonitor] カレンダーチェック中に予期せぬエラーが発生しました:', error); }
}

export async function checkFinishedGiveaways(client, activeGiveaways, now = new Date(), {
    getPool = getDBPool,
    deliverItem = deliverCalendarItem,
    checkPosted = hasPostedCalendarDelivery,
    pickWinners = pickRandomWinners,
    logger = console,
} = {}) {
    const finishedGiveaways = activeGiveaways.filter(g => new Date(g.end_time) <= now);
    if (finishedGiveaways.length === 0) return;
    const pool = await getPool();
    for (const candidate of finishedGiveaways) {
        let giveaway;
        try {
            giveaway = await claimFinishedGiveaway(pool, candidate.message_id);
            if (!giveaway) continue;

            // Step 1: Choose and durably persist winners BEFORE delivering to Discord,
            // reusing any already-persisted winners across retries or crash recovery.
            const participants = giveaway.participants || [];
            const winners = Array.isArray(giveaway.winners)
                ? giveaway.winners
                : await persistClaimedGiveawayWinners(
                    pool,
                    giveaway.message_id,
                    pickWinners(participants, giveaway.winner_count),
                );
            if (!Array.isArray(winners)) continue;

            // Step 2: Deliver the winner announcement idempotently via the durable journal.
            // If a previous run already committed POSTED before crashing, skip sending.
            // Close to 90 mentions no longer fit in one message; the rest follow in
            // messages of their own, each with its own journal slot.
            const resultKey = giveawayResultNotificationKey(giveaway.message_id);
            const mentions = winners.map(id => `<@${id}>`);
            const mentionMessages = joinIntoMessages(mentions, ' ');
            const pending = [];
            for (let index = 0; index < Math.max(1, mentionMessages.length); index += 1) {
                const slot = index === 0 ? 'result' : `result:${index}`;
                if (!await checkPosted(pool, resultKey, slot)) pending.push({ index, slot });
            }
            let announced = pending[0]?.index !== 0;
            let channel = null;
            let unresolved = false;
            try {
                if (pending.length > 0) {
                    channel = await client.channels.fetch(giveaway.channel_id);
                    if (!channel) {
                        const notFoundError = new Error(`Channel ${giveaway.channel_id} not found`);
                        notFoundError.code = 10003;
                        throw notFoundError;
                    }
                }
            } catch (channelError) {
                if (!isPermanentGiveawayDeliveryError(channelError)) {
                    logger.warn(`抽選 ${candidate.message_id} のチャンネル取得が一時失敗したため再試行します:`, channelError?.message || channelError);
                    await releaseClaimedGiveaway(pool, giveaway.message_id);
                    continue;
                }
                if (!announced) {
                    logger.error(`抽選 ${candidate.message_id} のチャンネル取得が恒久失敗したため ERRORED に設定:`, channelError);
                    await failClaimedGiveaway(pool, giveaway.message_id);
                    continue;
                }
                logger.error(`抽選 ${candidate.message_id} の追加メンションを送れません (当選結果は投稿済み):`, channelError);
                pending.length = 0;
            }

            for (const { index, slot } of pending) {
                try {
                    await deliverItem({
                        pool,
                        channel,
                        notificationKey: resultKey,
                        slot,
                        startTime: giveaway.end_time,
                        buildPayload: marker => {
                            const resultEmbed = new EmbedBuilder()
                                .setColor(0x2ECC71)
                                .setFooter({ text: marker });
                            if (index > 0) {
                                resultEmbed.setTitle(giveawayTitle(giveaway.prize, { prefix: '🎉 当選者の続き: ' }));
                            } else {
                                resultEmbed
                                    .setTitle(giveawayTitle(giveaway.prize, { prefix: '🎉 抽選終了: ' }))
                                    .setTimestamp(new Date(giveaway.end_time))
                                    .setDescription(winners.length > 0
                                        ? `**当選者:**\n${mentions.join(' ')}\n\nおめでとうございます！🎉`
                                        : '参加者がいなかったため、当選者はいません。');
                            }
                            return {
                                ...(mentionMessages[index] ? { content: mentionMessages[index] } : {}),
                                embeds: [resultEmbed],
                            };
                        },
                        logger,
                    });
                    announced = true;
                } catch (deliveryError) {
                    if (!isPermanentGiveawayDeliveryError(deliveryError)) {
                        // Transient failure (network timeout, 5xx, active claim, history error):
                        // keep ENDING so recovery reconciles safely against Discord history.
                        logger.warn(`抽選 ${candidate.message_id} の結果配信が一時失敗しました (安全復旧待ち):`, deliveryError?.message || deliveryError);
                        unresolved = true;
                    } else if (announced) {
                        // The result post already names every winner; only the ping is lost.
                        logger.error(`抽選 ${candidate.message_id} の追加メンションを送れません (当選結果は投稿済み):`, deliveryError);
                    } else {
                        logger.error(`抽選 ${candidate.message_id} の結果配信が恒久失敗したため ERRORED に設定:`, deliveryError);
                        await failClaimedGiveaway(pool, giveaway.message_id);
                        unresolved = true;
                    }
                    break;
                }
            }
            if (unresolved) continue;

            // Step 3: Delivery is durably POSTED; finalize giveaway state to ENDED.
            await completeClaimedGiveaway(pool, giveaway.message_id, winners);

            // Step 4: Best-effort update of the original giveaway message, serialized
            // against any in-flight participant display edits. Failures never revert ENDED.
            try {
                const targetChannel = channel || await client.channels.fetch(giveaway.channel_id);
                if (targetChannel?.messages?.fetch) {
                    await runExclusiveGiveawayMessageOp(client, giveaway.message_id, async () => {
                        const originalMessage = await targetChannel.messages.fetch(giveaway.message_id);
                        if (!originalMessage) return;
                        const endedEmbed = buildEndedGiveawayEmbed(giveaway, winners, originalMessage.embeds?.[0]);
                        await originalMessage.edit({ embeds: [endedEmbed], components: [] });
                    });
                }
            } catch (editError) {
                logger.warn(`抽選 ${giveaway.message_id} の元メッセージ終了表示更新に失敗 (抽選結果は確定済み):`, editError?.message || editError);
            }

            logger.log(`抽選「${giveaway.prize}」が終了しました。当選者が発表されました。`);
        } catch (error) {
            // Do not mark ERRORED on unexpected/transient DB errors; leave ENDING for safe recovery.
            logger.error(`抽選 ${candidate.message_id} の処理中にエラー:`, error);
        }
    }
}

const DELETED_CHANNEL_ERROR_CODES = new Set([10003, 10004]); // Unknown Channel / Guild

async function cancelScheduledGiveaway(pool, scheduled, reason, notify) {
    await pool.query('DELETE FROM scheduled_giveaways WHERE id = $1', [scheduled.id]);
    notify({
        title: '予約抽選をキャンセルしました',
        fields: [
            { name: '景品', value: scheduled.prize },
            { name: '理由', value: reason },
            { name: 'サーバー / チャンネル', value: `${scheduled.guild_id} / ${scheduled.giveaway_channel_id}` },
        ],
    });
}

export async function checkScheduledGiveaways(client, {
    getDue = get.dueScheduledGiveaways,
    getPool = getDBPool,
    deliverItem = deliverCalendarItem,
    notify = logSystemNotice,
} = {}) {
    const now = new Date();
    const dueGiveaways = await getDue(now);
    if (dueGiveaways.length === 0) return;
    const pool = await getPool();

    for (const scheduled of dueGiveaways) {
        try {
            const startTime = new Date(scheduled.start_time);
            if (now.getTime() - startTime.getTime() > 60 * 60 * 1000) {
                console.log(`[TaskMonitor] 予約抽選「${scheduled.prize}」(ID: ${scheduled.id})は開始時刻を1時間以上過ぎているため、自動的にキャンセルします。`);
                await cancelScheduledGiveaway(pool, scheduled, '開始時刻から1時間以内に開始できませんでした。', notify);
                continue;
            }
            // Only a deleted channel cancels the reservation. Anything else
            // (outage, missing access) throws and is retried every minute.
            const channel = await client.channels.fetch(scheduled.giveaway_channel_id).catch(error => {
                if (DELETED_CHANNEL_ERROR_CODES.has(Number(error?.code))) return null;
                throw error;
            });
            if (!channel) {
                console.warn(`[TaskMonitor] 予約抽選「${scheduled.prize}」(ID: ${scheduled.id})は投稿先チャンネルが削除されているため、キャンセルします。`);
                await cancelScheduledGiveaway(pool, scheduled, '投稿先チャンネルが削除されています。', notify);
                continue;
            }
            let endTime;
            if (scheduled.end_time) {
                endTime = new Date(scheduled.end_time);
            } else {
                endTime = new Date(Date.now() + scheduled.duration_hours * 60 * 60 * 1000);
            }
            await deliverItem({
                pool,
                channel,
                notificationKey: `scheduled:${scheduled.guild_id}:${scheduled.id}`,
                slot: 'prize:0',
                startTime: scheduled.start_time,
                buildPayload: marker => {
                    const giveawayEmbed = new EmbedBuilder()
                        .setTitle(giveawayTitle(scheduled.prize))
                        .setDescription(`リアクションを押して参加しよう！\n**終了日時: <t:${Math.floor(endTime.getTime() / 1000)}:F>**`)
                        .addFields({ name: '当選者数', value: `${scheduled.winner_count}名`, inline: true })
                        .setColor(0x5865F2).setTimestamp(endTime)
                        .setFooter({ text: marker });
                    const participateButton = new ButtonBuilder().setCustomId('giveaway_participate').setLabel('参加する').setStyle(ButtonStyle.Primary).setEmoji('🎉').setDisabled(true);
                    return { embeds: [giveawayEmbed], components: [new ActionRowBuilder().addComponents(participateButton)] };
                },
                onMessage: message => pool.query(
                    'INSERT INTO giveaways (message_id, guild_id, channel_id, prize, winner_count, end_time) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (message_id) DO NOTHING',
                    [message.id, scheduled.guild_id, channel.id, scheduled.prize, scheduled.winner_count, endTime],
                ),
                onReady: (message, marker) => openDeliveredGiveaway(pool, message, marker),
            });
            await pool.query('DELETE FROM scheduled_giveaways WHERE id = $1', [scheduled.id]);
            console.log(`予約された抽選「${scheduled.prize}」がチャンネル ${channel.id} で開始されました。`);
        } catch (error) { console.error(`予約された抽選 ${scheduled.id} の処理中にエラー:`, error); }
    }
}

async function recoverInterruptedGiveaways() {
    const pool = await getDBPool();
    try {
        const result = await recoverStaleGiveawayClaims(pool);
        if (result.rowCount > 0) {
            console.log(`[TaskMonitor] 中断された抽選処理 ${result.rowCount}件 を再試行対象に戻しました。`);
        }
    } catch (error) {
        console.error('[TaskMonitor] 中断された抽選処理の復旧中にエラー:', error);
    }
}

const RECENT_GIVEAWAY_CHECK_DELAY_MS = 5 * 60 * 1000;
const RECENT_GIVEAWAY_CATCH_UP_MS = 30 * 60 * 1000;
let lastRecentGiveawayCheckEnd = null;

// Each posted giveaway is checked once, about five minutes after it was
// posted: the window starts where the previous run ended. After a restart the
// first run catches up on the last 30 minutes.
export function recentGiveawayCheckWindow(now, previousEnd) {
    const end = new Date(now.getTime() - RECENT_GIVEAWAY_CHECK_DELAY_MS);
    const catchUpStart = new Date(now.getTime() - RECENT_GIVEAWAY_CATCH_UP_MS);
    const start = previousEnd && previousEnd > catchUpStart ? previousEnd : catchUpStart;
    return { start, end };
}

export async function checkRecentGiveawayButtons(client, giveaways, { getPool = getDBPool, logger = console } = {}) {
    if (giveaways.length === 0) return;
    const pool = await getPool();
    for (const giveaway of giveaways) {
        try {
            const channel = await client.channels.fetch(giveaway.channel_id);
            if (!channel?.messages?.fetch) continue;
            const message = await channel.messages.fetch(giveaway.message_id);
            await reopenStuckGiveaway(pool, message, { logger });
        } catch (error) {
            logger.error(`[TaskMonitor] 抽選 ${giveaway.message_id} の参加ボタン確認に失敗:`, error?.message || error);
        }
    }
}

async function cleanupOldGiveaways() {
    const pool = await getDBPool();
    try {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const result = await pool.query(
            "DELETE FROM giveaways WHERE status IN ('ENDED', 'ERRORED', 'CANCELLED') AND end_time < $1",
            [thirtyDaysAgo]
        );
        if (result.rowCount > 0) {
            console.log(`[TaskMonitor] 30日以上経過した古い抽選データ ${result.rowCount}件 を削除しました。`);
        }
    } catch (error) {
        console.error('[TaskMonitor] 古い抽選データのクリーンアップ中にエラー:', error);
    }
}

async function runHighFrequencyTasks(client) {
    try {
        await recoverInterruptedGiveaways();
        const now = new Date();
        const dueGiveaways = await get.dueGiveaways(now);
        await checkFinishedGiveaways(client, dueGiveaways, now);
        await checkScheduledGiveaways(client);
    } catch (error) { console.error('[TaskMonitor] 高頻度タスクループ中にエラー:', error); }
}

// Validation is housekeeping, not a prerequisite for timely draw/start.
async function runRecentGiveawayCheck(client) {
    const { start, end } = recentGiveawayCheckWindow(new Date(), lastRecentGiveawayCheckEnd);
    if (end <= start) return;
    const giveaways = await get.giveawaysPostedBetween(start, end);
    lastRecentGiveawayCheckEnd = end;
    await checkRecentGiveawayButtons(client, giveaways);
}

async function runCalendarCheck(client) {
    try {
        await checkCalendarEvents(client);
    } catch (error) { console.error('[TaskMonitor] カレンダー確認中にエラー:', error); }
}

export async function cleanupExpiredJournals({ getPool = getDBPool, logger = console } = {}) {
    const pool = await getPool();
    try {
        const [deliveryResult, tokenResult, sessionResult, notificationResult] = await Promise.all([
            pool.query(
                `DELETE FROM calendar_giveaway_posts
                 WHERE status = 'POSTED'
                   AND claimed_at < NOW() - INTERVAL '30 days'
                   AND NOT EXISTS (
                       SELECT 1 FROM giveaways g
                       WHERE g.status = 'ENDING'
                         AND g.guild_id = calendar_giveaway_posts.guild_id
                         AND g.channel_id = calendar_giveaway_posts.channel_id
                   )`,
            ),
            pool.query('DELETE FROM web_admin_login_tokens WHERE expires_at < NOW()'),
            pool.query('DELETE FROM web_admin_sessions WHERE expires_at < NOW()'),
            pool.query("DELETE FROM notified_events WHERE notified_at < NOW() - INTERVAL '14 days'"),
        ]);
        const pruned = (deliveryResult.rowCount || 0) + (tokenResult.rowCount || 0)
            + (sessionResult.rowCount || 0) + (notificationResult.rowCount || 0);
        if (pruned > 0) {
            logger.log(
                `[TaskMonitor] 期限切れレコードを整理しました (delivery=${deliveryResult.rowCount || 0}, loginTokens=${tokenResult.rowCount || 0}, sessions=${sessionResult.rowCount || 0}, notifications=${notificationResult.rowCount || 0})。`,
            );
        }
    } catch (error) {
        logger.error('[TaskMonitor] 期限切れジャーナルのクリーンアップ中にエラー:', error);
    }
}

async function runDailyTasks(client) {
    try {
        await cleanupOldGiveaways();
        await cleanupExpiredJournals();
        const stats = await reconcileCalendarPostAssets(client);
        if (stats.candidates > 0) {
            console.log(
                `[TaskMonitor] カレンダー画像参照確認: 候補${stats.candidates} / 生存${stats.verified}`
                + ` / 再接続${stats.rebound} / 不在初回${stats.missingMarked}`
                + ` / 削除${stats.deleted} / 保留${stats.deferred}`,
            );
        }
    } catch (error) { console.error('[TaskMonitor] デイリータスクループ中にエラー:', error); }
}

const monitorController = createMonitorController([
    { name: '高頻度', intervalMs: 1 * 60 * 1000, run: runHighFrequencyTasks },
    { name: 'カレンダー', intervalMs: 1 * 60 * 1000, offsetMs: 20_000, run: runCalendarCheck },
    { name: '抽選参加ボタン確認', intervalMs: 5 * 60 * 1000, offsetMs: 35_000, run: runRecentGiveawayCheck },
    { name: 'デイリー', intervalMs: 24 * 60 * 60 * 1000, run: runDailyTasks },
]);

export function startMonitoring(client) {
    const started = monitorController.start(client);
    if (started) {
        console.log('✅ タスク監視サービスを開始しました (高頻度: 1分, カレンダー: 1分, 抽選参加ボタン確認: 5分, デイリー)。');
    }
    return started;
}

export async function stopMonitoring(options) {
    const drained = await monitorController.stop(options);
    console.log(`✅ タスク監視サービスを停止しました (実行中タスク: ${drained ? 'なし' : '待機時間超過'})。`);
    return drained;
}

export function getMonitoringStatus() {
    return monitorController.getStatus();
}
