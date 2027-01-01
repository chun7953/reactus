import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCalendarRoutingProperties,
  calendarDisplaySummary,
  resolveCalendarRoute,
  resolveMonitorRoute,
} from '../src/lib/calendarRouting.js';

const normal = {
  id: 11,
  channel_id: '100',
  calendar_id: 'calendar@example.com',
  trigger_keyword: 'ご連絡',
};
const giveaway = {
  id: 22,
  channel_id: '200',
  calendar_id: 'calendar@example.com',
  trigger_keyword: 'ラキショ',
};

test('metadata routes a clean Reactus event without a visible trigger prefix', () => {
  const properties = buildCalendarRoutingProperties(giveaway, 'giveaway');
  const event = { summary: '王位スキルブック', description: '【王位スキルブック/1】' };
  const route = resolveCalendarRoute(event, [normal, giveaway], properties);

  assert.equal(route.monitor.id, giveaway.id);
  assert.equal(route.type, 'giveaway');
  assert.equal(route.source, 'metadata');
  assert.equal(calendarDisplaySummary(event, route), '王位スキルブック');
});

test('metadata monitor identity wins over legacy-looking text', () => {
  const properties = buildCalendarRoutingProperties(normal, 'post');
  const event = { summary: '通常投稿', description: '本文に【ラキショ】という語がある' };
  const route = resolveCalendarRoute(event, [normal, giveaway], properties);

  assert.equal(route.monitor.id, normal.id);
  assert.equal(route.type, 'post');
  assert.equal(route.source, 'metadata');
});

test('legacy Google Calendar entries still route by bracket keyword', () => {
  const event = { summary: '【ラキショ】旧方式の抽選', description: '【景品/2】' };
  const route = resolveCalendarRoute(event, [normal, giveaway], {});

  assert.equal(route.monitor.id, giveaway.id);
  assert.equal(route.type, 'giveaway');
  assert.equal(route.source, 'legacy');
  assert.equal(calendarDisplaySummary(event, route), '旧方式の抽選');
});

test('unmanaged calendar entries are ignored', () => {
  const event = { summary: '個人的な予定', description: '' };
  assert.equal(resolveCalendarRoute(event, [normal, giveaway], {}), null);
});

test('falls back to reactusTriggerKeyword on multi-monitor channels after monitor IDs are reassigned by /restore', () => {
  const originalPost = { id: 1, channel_id: '100', calendar_id: 'calendar@example.com', trigger_keyword: 'ご連絡' };
  const originalUrgent = { id: 2, channel_id: '100', calendar_id: 'calendar@example.com', trigger_keyword: '緊急連絡' };
  const originalGiveaway = { id: 3, channel_id: '100', calendar_id: 'calendar@example.com', trigger_keyword: 'ラキショ' };

  const postProps = buildCalendarRoutingProperties(originalPost, 'post');
  const urgentProps = buildCalendarRoutingProperties(originalUrgent, 'post');
  const giveawayProps = buildCalendarRoutingProperties(originalGiveaway, 'giveaway');

  // After /restore, database serial IDs are reassigned on the same channel.
  const restoredMonitors = [
    { ...originalPost, id: 101 },
    { ...originalUrgent, id: 102 },
    { ...originalGiveaway, id: 103 },
  ];

  const event = { summary: 'クリーンタイトル', description: '' };
  assert.equal(resolveCalendarRoute(event, restoredMonitors, postProps)?.monitor.id, 101);
  assert.equal(resolveCalendarRoute(event, restoredMonitors, urgentProps)?.monitor.id, 102);
  assert.equal(resolveCalendarRoute(event, restoredMonitors, giveawayProps)?.monitor.id, 103);
});

test('falls back to reactusType on a post+giveaway channel when reactusTriggerKeyword is absent', () => {
  const restoredMonitors = [
    { id: 201, channel_id: '100', calendar_id: 'calendar@example.com', trigger_keyword: 'ご連絡' },
    { id: 202, channel_id: '100', calendar_id: 'calendar@example.com', trigger_keyword: 'ラキショ' },
  ];
  const event = { summary: '抽選イベント', description: '【景品/1】' };
  const route = resolveCalendarRoute(event, restoredMonitors, {
    reactusManaged: '1',
    reactusMonitorId: '999',
    reactusChannelId: '100',
    reactusType: 'giveaway',
  });
  assert.equal(route?.monitor.id, 202);
  assert.equal(route?.type, 'giveaway');
});

test('an event with metadata is posted by one monitor even when two share its channel and calendar', () => {
  const draw = { id: 1, guild_id: '9', channel_id: '100', calendar_id: 'c', trigger_keyword: 'ラキショ' };
  const notice = { id: 2, guild_id: '9', channel_id: '100', calendar_id: 'c', trigger_keyword: 'ラキショ抽選について' };
  const monitors = [draw, notice];
  const postedBy = (event, properties, list = monitors) => list
    .filter(monitor => resolveMonitorRoute(event, monitor, list, properties))
    .map(monitor => monitor.id);

  assert.deepEqual(postedBy({ summary: '抽選' }, buildCalendarRoutingProperties(draw, 'giveaway')), [1]);
  assert.deepEqual(postedBy({ summary: 'お知らせ' }, buildCalendarRoutingProperties(notice, 'post')), [2]);
  // After /restore the monitor IDs differ, and the keyword still decides.
  const restored = monitors.map(monitor => ({ ...monitor, id: monitor.id + 10 }));
  assert.deepEqual(postedBy({ summary: '抽選' }, buildCalendarRoutingProperties(draw, 'giveaway'), restored), [11]);
});

test('a legacy event is still posted to every channel that watches its keyword', () => {
  const monitors = ['100', '200'].map((channelId, index) => ({
    id: index + 1, guild_id: '9', channel_id: channelId, calendar_id: 'c', trigger_keyword: 'ご連絡',
  }));
  for (const monitor of monitors) {
    assert.equal(resolveMonitorRoute({ summary: '【ご連絡】お知らせ' }, monitor, monitors, {})?.monitor.id, monitor.id);
  }
});
