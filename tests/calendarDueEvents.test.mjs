import assert from 'node:assert/strict';
import test from 'node:test';

import { calendarDeliveryId } from '../src/lib/calendarDelivery.js';
import { buildCalendarNotificationKey } from '../src/lib/calendarNotificationKey.js';
import { selectDueCalendarEvents } from '../src/lib/taskMonitor.js';

const monitor = { guild_id: '1', channel_id: '2', trigger_keyword: 'お知らせ' };
const now = new Date('2027-01-10T13:00:00Z'); // 22:00 JST
const at = minutes => new Date(now.getTime() + minutes * 60_000);
const event = (id, startMinutes, minutes = 30) => ({
    id,
    start: { dateTime: at(startMinutes).toISOString() },
    end: { dateTime: at(startMinutes + minutes).toISOString() },
});

function fakePool({ recorded = {}, attempted = [] } = {}) {
    return { async query(sql, [keys]) {
        if (sql.includes('notified_events')) {
            return { rows: keys.filter(key => recorded[key]).map(key => ({ event_id: key, notified_at: recorded[key] })) };
        }
        return { rows: keys.filter(id => attempted.includes(id)).map(id => ({ delivery_id: id })) };
    } };
}

const dueIds = async (events, state) => (await selectDueCalendarEvents(fakePool(state), monitor, events, now)).map(item => item.event.id);

test('events are due from their start time until ten minutes after it, never before', async () => {
    assert.deepEqual(await dueIds([
        event('future', 1), event('on-time', 0), event('late', -9), event('too-late', -11), event('already-ended', -2, 1),
    ]), ['on-time', 'late', 'already-ended']);
});

test('a posted event is due again only after it is moved to a later time', async () => {
    const key = buildCalendarNotificationKey(monitor, 'e');
    for (const recordKey of ['e', key]) {
        assert.deepEqual(await dueIds([event('e', 0)], { recorded: { [recordKey]: at(-24 * 60) } }), ['e']);
        assert.deepEqual(await dueIds([event('e', 0)], { recorded: { [recordKey]: at(0) } }), []);
        // Posted early by an older release, or start edited backwards after posting.
        assert.deepEqual(await dueIds([event('e', 0)], { recorded: { [recordKey]: at(-10) } }), []);
        assert.deepEqual(await dueIds([event('e', -5)], { recorded: { [recordKey]: at(-1) } }), []);
    }
});

test('an event moved after posting gets a new delivery claim, and an interrupted one keeps its claim', async () => {
    const [moved] = await selectDueCalendarEvents(fakePool(), monitor, [event('e', 0)], now);
    assert.notEqual(moved.deliveryKey, buildCalendarNotificationKey(monitor, 'e', at(-60)));
    assert.equal(moved.deliveryKey, buildCalendarNotificationKey(monitor, 'e', '2027-01-10T22:00:00+09:00'));

    const interrupted = calendarDeliveryId(buildCalendarNotificationKey(monitor, 'e', at(-20)), 'prize:0');
    assert.deepEqual(await dueIds([event('e', -20), event('other', -20)], { attempted: [interrupted] }), ['e']);
});

test('all-day events start at midnight in Japan', async () => {
    const allDay = { id: 'day', start: { date: '2027-01-11' }, end: { date: '2027-01-12' } };
    const select = time => selectDueCalendarEvents(fakePool(), monitor, [allDay], new Date(time));
    assert.equal((await select('2027-01-10T14:59:00Z')).length, 0);
    assert.equal((await select('2027-01-10T15:00:30Z')).length, 1);
});
