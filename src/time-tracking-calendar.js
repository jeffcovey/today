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

const DAY = 24 * 60 * 60;

/**
 * Work out which calendar events to add and remove so that each finished time
 * entry has one event. Only entries and events that start from `from` up to
 * `now` are matched: outside that, one side may be missing the other's match
 * just because it wasn't read.
 *
 * An event with no matching entry is removed only when it can't be the old
 * version of an entry that gets no event this time. While any entry about these
 * days has times that can't be used, that is every event: there is no telling
 * which one was its.
 *
 * @param {object} options
 * @param {{ id: string, start_time: string, end_time: string|null, description: string }[]} options.entries -
 *   The whole time log
 * @param {{ id: string, title: string, start_date: string, end_date: string }[]} options.events -
 *   As read from the calendar. One event may appear more than once.
 * @param {Date} options.from
 * @param {Date} options.now
 * @param {string} options.timezone - For a time with no zone of its own
 * @returns {{ matchable: number, toAdd: object[], toRemove: object[], kept: object[], invalid: object[] }}
 *   `matchable` counts the finished entries in the range, `kept` are the unmatched events left in place, and `invalid` the entries
 *   with a time that can't be read, an end before the start or over a day after
 *   it, or a start still to come
 */
export function planTimeTrackingSync({ entries, events, from, now, timezone }) {
  const first = Math.floor(from.getTime() / 1000);
  const last = Math.floor(now.getTime() / 1000);
  const firstMonth = new Date(from).toLocaleDateString('en-CA', { timeZone: timezone }).slice(0, 7);

  // Whether an unusable entry could be about these days, by whichever of its
  // times can be read, or else by the monthly file it is in.
  const isRecent = (entry, times) => {
    const readable = times.filter(time => Number.isFinite(time));
    if (readable.length > 0) return Math.max(...readable) >= first - DAY;
    const month = /(\d{4}-\d{2})\.md:\d+$/.exec(entry.id)?.[1];
    return !month || month >= firstMonth;
  };

  const wanted = new Map();
  const invalid = [];
  const withoutEvent = [];
  for (const entry of entries) {
    const start = toSeconds(entry.start_time, timezone);
    // Unfinished, so it may cover any time from its start on
    const end = entry.end_time ? toSeconds(entry.end_time, timezone) : Infinity;

    // A finished entry longer than a day is taken for a mistyped date
    if (!(start <= last && end >= start) || (end < Infinity && end - start > DAY)) {
      if (isRecent(entry, [start, end])) invalid.push(entry);
    } else if (end === Infinity || start < first) {
      if (start >= first - DAY || end < Infinity) withoutEvent.push({ start, end });
    } else {
      const key = `${start}|${end}|${timeTrackingTitle(entry.description)}`;
      if (!wanted.has(key)) wanted.set(key, entry);
    }
  }

  const toRemove = [];
  const kept = [];
  const present = new Set();
  const seen = new Set();
  for (const event of events) {
    const isOurs = event.title?.startsWith(TIME_TRACKING_EMOJI) && event.start_date.includes('T');
    if (!isOurs || seen.has(event.id)) continue;
    seen.add(event.id);

    const start = toSeconds(event.start_date, timezone);
    const end = toSeconds(event.end_date, timezone);
    if (!(start >= first && start <= last)) continue;

    const key = `${start}|${end}|${event.title.trim()}`;
    if (wanted.has(key)) {
      // A second event for the same entry goes: a create can report a failure
      // after the calendar has saved it, and the next run repeats it.
      if (present.has(key)) toRemove.push(event);
      present.add(key);
    } else if (invalid.length > 0 || withoutEvent.some(entry => entry.start < end && entry.end > start)) {
      kept.push(event);
    } else {
      toRemove.push(event);
    }
  }

  const toAdd = [...wanted].filter(([key]) => !present.has(key)).map(([, entry]) => entry);
  return { matchable: wanted.size, toAdd, toRemove, kept, invalid };
}
