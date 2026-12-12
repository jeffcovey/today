import { currentEdge, decide, describeStays, formatStayLine, localDate, localNow, occupancyDateBounds } from '../plugins/hosting/status.js';

const tz = 'America/New_York';
const times = { checkinTime: '15:00', checkoutTime: '12:00', timezone: tz };
const at = (today, time) => ({ today, time, ...times });

describe('hosting status edges', () => {
  const stay = { start: '2026-11-09', end: '2026-11-13' };
  const next = { start: '2026-11-13', end: '2026-11-15' };

  test('a booking arrives on its start date only after check-in time', () => {
    expect(currentEdge([stay], at('2026-11-09', '14:59'))).toBeNull();
    expect(currentEdge([stay], at('2026-11-09', '15:00'))).toEqual({ status: 'Occupied', key: 'Occupied:2026-11-09' });
  });

  test('the arrival edge keeps the same key for the whole stay', () => {
    expect(currentEdge([stay], at('2026-11-11', '09:00')).key).toBe('Occupied:2026-11-09');
  });

  test('checkout day is Dirty after checkout time, not Occupied', () => {
    expect(currentEdge([stay], at('2026-11-13', '11:59'))).toBeNull();
    expect(currentEdge([stay], at('2026-11-13', '16:00'))).toEqual({ status: 'Dirty', key: 'Dirty:2026-11-13' });
  });

  test('back-to-back: Dirty after checkout, Occupied after the next check-in', () => {
    expect(currentEdge([stay, next], at('2026-11-13', '13:00')).status).toBe('Dirty');
    expect(currentEdge([stay, next], at('2026-11-13', '15:30'))).toEqual({ status: 'Occupied', key: 'Occupied:2026-11-13' });
  });

  test('datetime bookings are read in the configured time zone', () => {
    expect(localDate('2026-11-13T02:00:00Z', tz)).toBe('2026-11-12');
  });

  test('offsetless booking datetimes use their event time zone', () => {
    const event = { start: '2026-11-13T00:00:00', end: '2026-11-14T00:00:00', start_timezone: tz, end_timezone: tz };
    expect(localDate(event.start, 'UTC', event.start_timezone)).toBe('2026-11-13');
    expect(localDate(event.start, tz)).toBe('2026-11-13');
    expect(currentEdge([event], at('2026-11-13', '15:00'))).toEqual({ status: 'Occupied', key: 'Occupied:2026-11-13' });
  });

  test('checkout dates use the event end time zone', () => {
    const event = { start: '2026-11-10', end: '2026-11-13T00:00:00', end_timezone: tz };
    expect(currentEdge([event], at('2026-11-13', '12:00'))).toEqual({ status: 'Dirty', key: 'Dirty:2026-11-13' });
  });

  test('occupancy query bounds use the local day with a UTC date-conversion buffer', () => {
    expect(occupancyDateBounds('2026-11-13')).toEqual({
      earliestEnd: '2026-11-12',
      latestStart: '2026-12-14',
    });
  });

  test('localNow reports local date and time, not UTC', () => {
    expect(localNow(tz, new Date('2026-11-13T00:30:00Z'))).toEqual({ today: '2026-11-12', time: '19:30' });
  });
});

describe('decide', () => {
  const edge = { status: 'Occupied', key: 'Occupied:2026-11-09' };

  test('a manual status survives while the edge is unchanged', () => {
    expect(decide(edge, 'Occupied:2026-11-09')).toEqual({ write: false, record: false });
  });

  test('a new edge is written', () => {
    expect(decide(edge, 'Dirty:2026-11-08')).toEqual({ write: true, record: true });
  });

  test('the first run records the edge without overwriting', () => {
    expect(decide(edge, undefined)).toEqual({ write: false, record: true });
  });

  test('the first run with no edge records an initialized state', () => {
    expect(decide(null, undefined)).toEqual({ write: false, record: true });
  });

  test('an edge after an initialized no-edge state is written', () => {
    expect(decide(edge, null)).toEqual({ write: true, record: true });
  });

  test('no edge after initialization does not change state', () => {
    expect(decide(null, null)).toEqual({ write: false, record: false });
  });
});

describe('describeStays', () => {
  const events = [
    { start: '2026-12-08', end: '2026-12-10', title: 'Long gone' },
    { start: '2026-12-10', end: '2026-12-11', title: 'Gone' },
    { start: '2026-12-12', end: '2026-12-13', title: 'Arriving' },
    { start: '2026-12-11', end: '2026-12-12', title: 'Leaving' },
    { start: '2026-12-09', end: '2026-12-14', title: 'Staying' },
    { start: '2026-12-21', end: '2026-12-28', title: 'Later' },
  ];

  test('keeps bare dates as written, not shifted by the time zone', () => {
    const stays = describeStays(events, { today: '2026-12-12', timezone: tz });
    expect(stays.find(s => s.title === 'Arriving')).toMatchObject({ start: '2026-12-12', end: '2026-12-13' });
  });

  test('labels each stay relative to today, keeps yesterday\'s checkout and drops older ones', () => {
    const stays = describeStays(events, { today: '2026-12-12', timezone: tz });
    expect(stays.map(s => [s.title, s.when])).toEqual([
      ['Staying', 'staying, checks out 2026-12-14'],
      ['Leaving', 'checks out today'],
      ['Arriving', 'arrives today'],
      ['Gone', 'ended yesterday'],
      ['Later', 'upcoming'],
    ]);
  });

  test("yesterday's entry comes before upcoming ones, so it stays in the first lines", () => {
    const stays = describeStays([
      { start: '2026-12-22', end: '2026-12-24', title: 'U3' },
      { start: '2026-12-14', end: '2026-12-16', title: 'U1' },
      { start: '2026-12-09', end: '2026-12-11', title: 'Gone' },
      { start: '2026-12-18', end: '2026-12-20', title: 'U2' },
    ], { today: '2026-12-12', timezone: tz });
    expect(stays.slice(0, 3).map(s => s.title)).toEqual(['Gone', 'U1', 'U2']);
  });

  test("today's edges say they have passed once the local time reaches them", () => {
    const opts = { today: '2026-12-12', timezone: tz, checkinTime: '15:00', checkoutTime: '11:00' };
    const label = (time, title) => describeStays(events, { ...opts, time }).find(s => s.title === title).when;
    expect(label('10:59', 'Leaving')).toBe('checks out today at 11:00');
    expect(label('11:00', 'Leaving')).toBe('checked out today (at 11:00)');
    expect(label('14:59', 'Arriving')).toBe('arrives today at 15:00');
    expect(label('15:00', 'Arriving')).toBe('arrived today (at 15:00)');
  });

  test('timed bookings take their local date, not their UTC date', () => {
    const [stay] = describeStays(
      [{ start: '2026-12-11T20:00:00Z', end: '2026-12-13T03:00:00Z', title: 'Late checkout' }],
      { today: '2026-12-12', timezone: tz },
    );
    expect(stay).toMatchObject({ start: '2026-12-11', end: '2026-12-12', when: 'checks out today' });
  });

  test("zoneless times are read in the event's own time zone", () => {
    const [stay] = describeStays(
      [{ start: '2026-12-12T23:00:00', end: '2026-12-14T23:00:00', start_timezone: 'America/Los_Angeles', end_timezone: 'America/Los_Angeles', title: 'West coast' }],
      { today: '2026-12-14', timezone: tz },
    );
    expect(stay).toMatchObject({ start: '2026-12-13', end: '2026-12-15', when: 'staying, checks out 2026-12-15' });
  });

  test('formats a stay line with its local dates and label', () => {
    const [stay] = describeStays([{ start: '2026-12-12', end: '2026-12-13', title: 'Guest' }], { today: '2026-12-12', timezone: tz });
    expect(formatStayLine(stay)).toBe('2026-12-12 → 2026-12-13: Guest, arrives today');
    expect(formatStayLine({ ...stay, reservationUrl: 'https://example.com/r/1' })).toBe('2026-12-12 → 2026-12-13: Guest, arrives today (https://example.com/r/1)');
  });
});
