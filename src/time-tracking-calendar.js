import { wallTimeInZone } from './date-utils.js';

/** Marks the calendar events that sync-time-tracking made, and so may remove. */
export const TIME_TRACKING_EMOJI = '⏱️';

/** @returns {string} The title an entry's calendar event has */
export function timeTrackingTitle(description) {
  return `${TIME_TRACKING_EMOJI} ${description || ''}`.trim();
}

// The time log holds "…-05:00" and a calendar returns "…Z", so times are
// compared as instants. The calendar keeps no fraction of a second.
function toSeconds(value, timezone) {
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  const instant = hasZone ? new Date(value) : wallTimeInZone(value, timezone);
  return Math.floor(instant.getTime() / 1000);
}

/**
 * Work out which calendar events to add and remove so that each finished time
 * entry has one event. Only entries and events that start from `from` up to
 * `now` are considered: outside that, one side may be missing the other's match
 * just because it wasn't read.
 *
 * @param {object} options
 * @param {{ start_time: string, end_time: string, description: string }[]} options.entries
 * @param {{ id: string, title: string, start_date: string, end_date: string }[]} options.events -
 *   As read from the calendar. One event may appear more than once.
 * @param {Date} options.from
 * @param {Date} options.now
 * @param {string} options.timezone - For a time with no zone of its own
 * @returns {{ toAdd: object[], toRemove: object[], invalid: object[] }} `invalid`
 *   entries end before they start, which a calendar refuses, or have no
 *   readable end
 */
export function planTimeTrackingSync({ entries, events, from, now, timezone }) {
  const first = Math.floor(from.getTime() / 1000);
  const last = Math.floor(now.getTime() / 1000);
  const inRange = start => start >= first && start <= last;

  const wanted = new Map();
  const invalid = [];
  for (const entry of entries) {
    const start = toSeconds(entry.start_time, timezone);
    const end = toSeconds(entry.end_time, timezone);
    if (!inRange(start)) continue;
    if (!(end >= start)) {
      invalid.push(entry);
      continue;
    }
    const key = `${start}|${end}|${timeTrackingTitle(entry.description)}`;
    if (!wanted.has(key)) wanted.set(key, entry);
  }

  const toRemove = [];
  const present = new Set();
  const seen = new Set();
  for (const event of events) {
    const isOurs = event.title?.startsWith(TIME_TRACKING_EMOJI) && event.start_date.includes('T');
    if (!isOurs || seen.has(event.id)) continue;
    seen.add(event.id);

    const start = toSeconds(event.start_date, timezone);
    if (!inRange(start)) continue;
    const key = `${start}|${toSeconds(event.end_date, timezone)}|${event.title.trim()}`;
    // A second event for the same entry goes too: a create can report a
    // failure after the calendar has saved it, and the next run repeats it.
    if (!wanted.has(key) || present.has(key)) toRemove.push(event);
    else present.add(key);
  }

  const toAdd = [...wanted].filter(([key]) => !present.has(key)).map(([, entry]) => entry);
  return { toAdd, toRemove, invalid };
}
