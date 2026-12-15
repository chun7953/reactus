import { providerTelemetry } from './providerTelemetry.js';
import { listAllCalendarEvents } from './calendarEventPager.js';

export function createCalendarEventsRunLoader(
    calendar,
    listOptions,
    { telemetry = providerTelemetry } = {},
) {
    const cache = new Map();

    return async function listCalendarEvents(calendarId) {
        const id = String(calendarId || '').trim();
        if (!id) throw new Error('Calendar event listing requires a calendar ID');
        if (cache.has(id)) return cache.get(id);

        // The monitor resolves recurring metadata lazily using its existing run cache.
        const items = await listAllCalendarEvents(calendar, {
            calendarId: id,
            ...listOptions,
        }, { prefetchMetadata: false, telemetry });
        cache.set(id, items);
        return items;
    };
}
