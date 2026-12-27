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
 * `now` are matched: outside that, one side may be missing the other's match
 * just because it wasn't read.
 *
 * An event with no matching entry is removed, unless it may be the old version
 * of an entry that gets no event this time: one still running, one now starting
 * before the range, or one whose times can't be used.
 *
 * @param {object} options
 * @param {{ start_time: string, end_time: string|null, description: string }[]} options.entries -
 *   Including those that start shortly before the range, or have an unreadable start
 * @param {{ id: string, title: string, start_date: string, end_date: string }[]} options.events -
 *   As read from the calendar. One event may appear more than once.
 * @param {Date} options.from
 * @param {Date} options.now
 * @param {string} options.timezone - For a time with no zone of its own
 * @returns {{ toAdd: object[], toRemove: object[], kept: object[], invalid: object[] }}
 *   `kept` are the unmatched events left in place, and `invalid` the entries
 *   with a time that can't be read or an end before the start
 */
export function planTimeTrackingSync({ entries, events, from, now, timezone }) {
  const first = Math.floor(from.getTime() / 1000);
  const last = Math.floor(now.getTime() / 1000);
  const inRange = start => start >= first && start <= last;

  const wanted = new Map();
  const invalid = [];
  const withoutEvent = [];
  for (const entry of entries) {
    const title = timeTrackingTitle(entry.description);
    const start = toSeconds(entry.start_time, timezone);
    const end = entry.end_time ? toSeconds(entry.end_time, timezone) : null;

    if (end !== null && !(end >= start)) {
      const times = [start, end].filter(time => !Number.isNaN(time));
      // Its times are in doubt, so its title counts too. One that is over by
      // the time it does give can't be about anything in the range.
      if (times.length > 0 && Math.max(...times) < first) continue;
      invalid.push(entry);
      withoutEvent.push({ title, start: Math.min(...times), end: Math.max(...times) });
    } else if (Number.isNaN(start)) {
      invalid.push(entry);
      withoutEvent.push({ title });
    } else if (end === null || start < first) {
      withoutEvent.push({ start, end: end ?? start });
    } else if (start <= last) {
      const key = `${start}|${end}|${title}`;
      if (!wanted.has(key)) wanted.set(key, entry);
    }
  }

  const mayBeOldVersion = (title, start, end) => withoutEvent.some(entry =>
    entry.title === title
    || (entry.start < end && Math.max(entry.end, entry.start + 1) > start));

  const toRemove = [];
  const kept = [];
  const present = new Set();
  const seen = new Set();
  for (const event of events) {
    const isOurs = event.title?.startsWith(TIME_TRACKING_EMOJI) && event.start_date.includes('T');
    if (!isOurs || seen.has(event.id)) continue;
    seen.add(event.id);

    const title = event.title.trim();
    const start = toSeconds(event.start_date, timezone);
    const end = toSeconds(event.end_date, timezone);
    if (!inRange(start)) continue;

    const key = `${start}|${end}|${title}`;
    if (wanted.has(key) && !present.has(key)) present.add(key);
    // A second event for the same entry goes too: a create can report a
    // failure after the calendar has saved it, and the next run repeats it.
    else if (wanted.has(key) || !mayBeOldVersion(title, start, end)) toRemove.push(event);
    else kept.push(event);
  }

  const toAdd = [...wanted].filter(([key]) => !present.has(key)).map(([, entry]) => entry);
  return { toAdd, toRemove, kept, invalid };
}
