// Room status follows booking edges (a start, an end) rather than being
// recomputed every sync, so a status set by hand survives until the next edge.

import { wallTimeInZone } from '../../src/date-utils.js';
import { isValidTimezone } from '../../src/timezone-resolver.js';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export function localDate(value, timezone, eventTimezone = timezone) {
  if (DATE_ONLY.test(value)) return value;
  const date = HAS_ZONE.test(value)
    ? new Date(value)
    : wallTimeInZone(value.slice(0, 19), isValidTimezone(eventTimezone) ? eventTimezone : timezone);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export function occupancyDateBounds(today) {
  const addDays = days => {
    const [year, month, day] = today.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
  };
  return { earliestEnd: addDays(-1), latestStart: addDays(31) };
}

export function localNow(timezone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(now).map(p => [p.type, p.value])
  );
  return { today: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * The most recent booking edge that has happened by now, or null.
 * @returns {{status: 'Occupied'|'Dirty', key: string}|null}
 */
export function currentEdge(events, { today, time, checkinTime, checkoutTime, timezone }) {
  const bookings = events.map(e => ({
    start: localDate(e.start, timezone, e.start_timezone),
    end: localDate(e.end, timezone, e.end_timezone),
  }));

  const arrived = bookings
    .filter(b => b.start <= today && b.end > today && (b.start < today || time >= checkinTime))
    .sort((a, b) => b.start.localeCompare(a.start))[0];
  if (arrived) return { status: 'Occupied', key: `Occupied:${arrived.start}` };

  const departed = bookings.find(b => b.end === today && time >= checkoutTime);
  if (departed) return { status: 'Dirty', key: `Dirty:${departed.end}` };

  return null;
}

/**
 * Whether to write the edge's status. With no edge on record (first run),
 * the edge is recorded without a write, so an existing status is not clobbered.
 * @returns {{write: boolean, record: boolean}}
 */
export function decide(edge, lastKey) {
  if (!edge) return { write: false, record: lastKey === undefined };
  if (edge.key === lastKey) return { write: false, record: false };
  if (lastKey === undefined) return { write: false, record: true };
  return { write: true, record: true };
}

/**
 * Calendar entries as local dates, each labeled relative to today, for the
 * context an AI reads. An entry that ended yesterday is kept, as "ended
 * yesterday", after current and today's entries but before upcoming ones, so a
 * room left after a stay stays visible; older ones are dropped.
 * Given the local time and the check-in and checkout times, today's edges say
 * "arrived" or "checked out" once those times pass, as currentEdge does.
 * Dates stay as YYYY-MM-DD strings: parsing a bare date with new Date() gives
 * UTC midnight, which reads as the day before anywhere west of Greenwich.
 * @returns {{start: string, end: string, title: string, when: string}[]}
 */
export function describeStays(events, { today, timezone, time, checkinTime, checkoutTime }) {
  const { earliestEnd: yesterday } = occupancyDateBounds(today);
  const edgeLabel = (future, past, edgeTime) => {
    if (edgeTime === undefined) return `${future} today`;
    return time !== undefined && time >= edgeTime ? `${past} today (at ${edgeTime})` : `${future} today at ${edgeTime}`;
  };
  const rank = b => (b.end === yesterday ? 1 : b.start <= today ? 0 : 2);
  return events
    .map(e => ({
      ...e,
      start: localDate(e.start, timezone, e.start_timezone),
      end: localDate(e.end, timezone, e.end_timezone),
    }))
    .filter(b => b.end >= yesterday)
    // Current and today's entries first, then yesterday's, then upcoming ones,
    // so the context's first lines show what the rooms need now.
    .sort((a, b) => rank(a) - rank(b) || a.start.localeCompare(b.start))
    .map(b => {
      let when;
      if (b.end === yesterday) when = 'ended yesterday';
      else if (b.end === today) when = edgeLabel('checks out', 'checked out', checkoutTime);
      else if (b.start === today) when = edgeLabel('arrives', 'arrived', checkinTime);
      else if (b.start < today) when = `staying, checks out ${b.end}`;
      else when = 'upcoming';
      return { ...b, when };
    });
}

/** One context line for a stay from describeStays. */
export function formatStayLine(stay) {
  const link = stay.reservationUrl ? ` (${stay.reservationUrl})` : '';
  return `${stay.start} → ${stay.end}: ${stay.title}, ${stay.when}${link}`;
}
