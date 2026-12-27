import { wallTimeInZone } from './date-utils.js';

/**
 * Whether an event had ended by the start of a day.
 * @param {{ start_date: string, end_date?: string }} event - As the calendar
 *   readers return it: UTC times, or YYYY-MM-DD for an all-day event, whose
 *   end is the day after its last one
 * @param {string} day - YYYY-MM-DD
 * @param {string} timezone - The zone that says when the day starts
 * @returns {boolean}
 */
export function isOverBefore({ start_date: start, end_date: end }, day, timezone) {
  if (!start.includes('T')) return start < day && (!end || end <= day);
  const dayStart = wallTimeInZone(`${day}T00:00:00`, timezone);
  return new Date(start) < dayStart && (!end || new Date(end) <= dayStart);
}
