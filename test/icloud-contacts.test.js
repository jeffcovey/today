/**
 * The iCloud contacts plugin: an edit changes the fields it is given and
 * leaves the rest of the card as it was. All cards here are made up, and a
 * stand-in answers for iCloud's CardDAV server.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { foldLine, parseBirthday, readContact, updateCard, UPDATE_FIELDS } from '../plugins/icloud-contacts/vcard.js';

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugins/icloud-contacts');

const card = (...lines) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD', ''].join('\r\n');
const lines = text => text.split('\r\n');
/** What an update took out of a card and put in. */
const diff = (before, after) => ({
  removed: lines(before).filter(line => !lines(after).includes(line)),
  added: lines(after).filter(line => !lines(before).includes(line)),
});
const edit = (before, updates) => {
  const { text, changes } = updateCard(before, updates);
  return { ...diff(before, text), text, changes };
};

const PHOTO = foldLine(`PHOTO;ENCODING=b;TYPE=JPEG;X-ABCROP-RECTANGLE="ABClipRect_1&0&0&9&9&x==":${'QUJD'.repeat(60)}`);
// The shape of card Apple Contacts makes, with a bit of everything.
const FULL = card(
  'PRODID:-//Apple Inc.//iOS 26.1//EN',
  'N:Example;Ada;Marie;Dr.;Jr.',
  'FN:Dr. Ada Marie Example Jr.',
  'NICKNAME:Addie',
  'X-PHONETIC-FIRST-NAME:AY-da',
  'ORG:Sample Works\\, Inc.;Research;',
  'TITLE:Engineer',
  'EMAIL;type=INTERNET;type=HOME;type=pref:ada@example.com',
  'item1.EMAIL;type=INTERNET:ada.work@example.org',
  'item1.X-ABLabel:Lab',
  'TEL;type=HOME;type=VOICE;type=pref:+1 555 0100',
  'TEL;type=CELL;type=VOICE:+1 555 0101',
  'item2.TEL:+1 555 0102',
  'item2.X-ABLabel:_$!<Other>!$_',
  'item3.ADR;type=WORK:;;9 Old Mill Rd;Oldtown;VT;05001;USA',
  'item3.X-ABADR:us',
  'item4.ADR;type=HOME;type=pref:;Apt 2;1 First St\\, Rear;Springfield;VT;05156;USA',
  'item4.X-ABADR:us',
  'item5.URL;type=pref:https\\://example.com/ada',
  'item5.X-ABLabel:_$!<HomePage>!$_',
  'item6.X-ABRELATEDNAMES:Grace Example',
  'item6.X-ABLabel:_$!<Sister>!$_',
  'X-SOCIALPROFILE;type=mastodon;x-user=ada:https://social.example/@ada',
  'IMPP;X-SERVICE-TYPE=Skype;type=HOME:skype:ada.example',
  'NOTE:Met at the fair\\, liked the pie\\; call\\nafter',
  '  six',
  ...PHOTO,
  'REV:2026-01-02T03:04:05Z',
  'UID:CARD-1',
);

describe('updateCard', () => {
  test('a new birthday is the only line that changes', () => {
    const { removed, added, changes } = edit(FULL, { birthday: '1951-12-09' });
    expect(removed).toEqual([]);
    expect(added).toEqual(['BDAY;VALUE=date:1951-12-09']);
    expect(changes).toEqual({ birthday: { from: null, to: '1951-12-09' } });
  });

  test.each([
    ['nickname', { nickname: 'Ace' }, 'NICKNAME:Addie', 'NICKNAME:Ace'],
    ['first name', { first_name: 'Ida' }, ['N:Example;Ada;Marie;Dr.;Jr.', 'FN:Dr. Ada Marie Example Jr.'], ['N:Example;Ida;Marie;Dr.;Jr.', 'FN:Dr. Ida Marie Example Jr.']],
    ['last name', { last_name: 'Tester' }, ['N:Example;Ada;Marie;Dr.;Jr.', 'FN:Dr. Ada Marie Example Jr.'], ['N:Tester;Ada;Marie;Dr.;Jr.', 'FN:Dr. Ada Marie Tester Jr.']],
    ['organization, keeping the department', { organization: 'New, Co' }, 'ORG:Sample Works\\, Inc.;Research;', 'ORG:New\\, Co;Research;'],
    ['title', { job_title: 'Chief' }, 'TITLE:Engineer', 'TITLE:Chief'],
    ['email, keeping its label and the other one', { primary_email: 'ada@example.net' }, 'EMAIL;type=INTERNET;type=HOME;type=pref:ada@example.com', 'EMAIL;type=INTERNET;type=HOME;type=pref:ada@example.net'],
    ['phone, keeping its label and the others', { primary_phone: '+1 555 0199' }, 'TEL;type=HOME;type=VOICE;type=pref:+1 555 0100', 'TEL;type=HOME;type=VOICE;type=pref:+1 555 0199'],
    ['cell phone', { cell_phone: '+1 555 0198' }, 'TEL;type=CELL;type=VOICE:+1 555 0101', 'TEL;type=CELL;type=VOICE:+1 555 0198'],
    ['part of the address, keeping the rest of it', { location_city: 'Shelbyville' }, 'item4.ADR;type=HOME;type=pref:;Apt 2;1 First St\\, Rear;Springfield;VT;05156;USA', 'item4.ADR;type=HOME;type=pref:;Apt 2;1 First St\\, Rear;Shelbyville;VT;05156;USA'],
    ['notes, replacing every folded line', { notes: 'One, two\nthree\\' }, ['NOTE:Met at the fair\\, liked the pie\\; call\\nafter', '  six'], ['NOTE:One\\, two\\nthree\\\\']],
  ])('%s', (_, updates, removed, added) => {
    const result = edit(FULL, updates);
    expect(result.removed).toEqual([removed].flat());
    expect(result.added.join('\n').replace(/\n /g, '')).toBe([added].flat().join('\n'));
  });

  test('reads back what it wrote, for every field', () => {
    const updates = {
      full_name: 'Zoë; "Zo" O\\Neil, X', first_name: 'Zoë', last_name: 'O\\Neil', nickname: 'Z,o', organization: 'A;B,\\C', job_title: 'a\\nb',
      primary_email: 'zoe@example.com', primary_phone: '555', cell_phone: '556', birthday: '2000-02-29', notes: 'x\n\ny; z\\n',
      street: '1 A St\nRear', location_city: 'B, C', location_state: 'D', postal_code: '1', location_country: 'E',
    };
    expect(Object.keys(updates).sort()).toEqual([...UPDATE_FIELDS].sort());
    for (const before of [FULL.replace(';Research;', ''), card('N:;;;;', 'FN:Someone', 'UID:CARD-2')]) {
      const { cell_phone, ...expected } = updates;
      const { text } = updateCard(before, updates);
      const contact = readContact(text);
      expect(contact).toMatchObject(expected);
      expect(contact.phones).toEqual(expect.arrayContaining(['555', cell_phone]));
      expect(updateCard(text, updates)).toEqual({ text, changes: {} });
    }
  });

  test('a card with only a name gets the lines it lacks, before the end', () => {
    const { text } = updateCard(card('N:Bare;Bo;;;', 'FN:Bo Bare', 'UID:CARD-3'), { primary_email: 'bo@example.com', cell_phone: '555', location_city: 'Oldtown' });
    expect(text).toBe(card('N:Bare;Bo;;;', 'FN:Bo Bare', 'UID:CARD-3', 'EMAIL;type=INTERNET:bo@example.com', 'TEL;type=CELL:555', 'ADR;type=HOME:;;;Oldtown;;;'));
  });

  test('a birthday replaces one with no year, and can have none', () => {
    const noYear = card('N:Bare;Bo;;;', 'FN:Bo Bare', 'item1.BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=date:1604-03-05');
    expect(edit(noYear, { birthday: '1960-03-05' })).toMatchObject({
      added: ['item1.BDAY;VALUE=date:1960-03-05'], changes: { birthday: { from: '--03-05', to: '1960-03-05' } },
    });
    expect(updateCard(noYear, { birthday: '--03-05' }).changes).toEqual({});
    expect(edit(FULL, { birthday: '--0229' }).added).toEqual(['BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=date:1604-02-29']);
    // The same day written another way is no change.
    expect(updateCard(card('FN:Bo', 'BDAY:19600305'), { birthday: '1960-03-05' }).changes).toEqual({});
    for (const bad of ['1951-13-01', '1951-02-29', '12/9/1951', 'soon']) expect(() => parseBirthday(bad)).toThrow(/not a date/);
  });

  test('a phone and a cell given together each get their own line and label', () => {
    const phones = (before, updates) => lines(updateCard(card('FN:Bo Bare', ...before), updates).text).filter(line => line.startsWith('TEL'));
    const both = { primary_phone: '2', cell_phone: '3' };
    expect(phones(['TEL;type=CELL:1'], both)).toEqual(['TEL;type=VOICE:2', 'TEL;type=CELL:3']);
    expect(phones(['TEL;type=VOICE:2', 'TEL;type=CELL:3'], both)).toEqual(['TEL;type=VOICE:2', 'TEL;type=CELL:3']);
    expect(phones(['TEL;type=HOME:1'], both)).toEqual(['TEL;type=HOME:2', 'TEL;type=CELL:3']);
    // One number, given twice or already there, is one line.
    expect(phones(['TEL;type=HOME:1'], { primary_phone: '2', cell_phone: '2' })).toEqual(['TEL;type=HOME:2']);
    expect(phones(['TEL;type=HOME:1'], { cell_phone: '1' })).toEqual(['TEL;type=HOME:1']);
    // An old cell number still gives way when the new one is the phone's too.
    expect(phones(['TEL;type=HOME:1', 'TEL;type=CELL:9'], { primary_phone: '2', cell_phone: '2' })).toEqual(['TEL;type=HOME:2', 'TEL;type=CELL:2']);
  });

  test('an email or phone the card has already becomes the one shown, and none is lost', () => {
    const after = (before, updates) => {
      const { text, changes } = updateCard(card('FN:Bo Bare', ...before), updates);
      const { emails, primary_email, phones, primary_phone } = readContact(text);
      return { changed: Object.keys(changes), emails, primary_email, phones, primary_phone };
    };
    expect(after(['EMAIL;type=HOME:a@example.com', 'item1.EMAIL:b@example.com'], { primary_email: 'b@example.com' }))
      .toMatchObject({ changed: ['primary_email'], emails: ['b@example.com', 'a@example.com'], primary_email: 'b@example.com' });
    expect(after(['TEL;type=CELL:1', 'TEL;type=HOME:2'], { primary_phone: '2', cell_phone: '3' })).toMatchObject({ phones: ['2', '3'], primary_phone: '2' });
    expect(after(['TEL;type=CELL:1', 'TEL;type=HOME:2'], { primary_phone: '2', cell_phone: '1' }))
      .toMatchObject({ changed: ['primary_phone'], phones: ['2', '1'], primary_phone: '2' });
    expect(after(['TEL;TYPE=CELL;TYPE=PREF:1'], { primary_phone: '2', cell_phone: '3' })).toMatchObject({ phones: ['3', '2'], primary_phone: '2' });
    expect(after(['TEL;TYPE=CELL;TYPE=PREF:1', 'TEL;type=HOME:2', 'TEL:4'], { primary_phone: '2' })).toMatchObject({ phones: ['1', '4', '2'], primary_phone: '2' });
  });

  test('takes the organization and birthday as the contacts table shows them', () => {
    const before = card('FN:Bo Bare', 'ORG:Sample Works;Research;', 'BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=date:1604-03-05');
    const { organization, birthday } = readContact(before);
    expect(updateCard(before, { organization, birthday })).toEqual({ text: before, changes: {} });
    expect(edit(before, { organization: 'New Works;Research' }).added).toEqual(['ORG:New Works;Research;']);
    expect(edit(before, { organization: 'Sample Works;Sales' }).added).toEqual(['ORG:Sample Works;Sales;']);
    const noCompany = card('FN:Bo Bare', 'ORG:;Research');
    expect(updateCard(noCompany, { organization: ';Research' }).changes).toEqual({});
    expect(edit(noCompany, { organization: 'Sample Works' })).toMatchObject({
      added: ['ORG:Sample Works;Research'], changes: { organization: { from: ';Research', to: 'Sample Works;Research' } },
    });
    expect(updateCard(before, { birthday: '1604-03-05' }).changes).toEqual({});
  });

  test('a whole new name keeps the parts it still has', () => {
    const name = (before, full_name) => updateCard(card(...before), { full_name }).text;
    expect(name(['N:Lee;Mary Ann;;;', 'FN:Mary Ann Lee'], 'Mary Ann Sample')).toContain('N:Sample;Mary Ann;;;\r\nFN:Mary Ann Sample');
    expect(name(['N:Van Dyke;Jo;;;', 'FN:Jo Van Dyke'], 'Jo Q Van Dyke')).toContain('N:Van Dyke;Jo;Q;;\r\n');
    expect(name(['N:Lee;Mary;Q;;', 'FN:Mary Q Lee'], 'Mary Lee')).toContain('N:Lee;Mary;;;\r\n');
    expect(name(['N:Smith;;;Mr.;', 'FN:Mr. Smith'], 'Mr. Jones')).toContain('N:Jones;;;Mr.;\r\n');
    expect(updateCard(FULL, { full_name: 'Dr. Ada Marie Sample Jr.' }).text).toContain('N:Sample;Ada;Marie;Dr.;Jr.\r\n');
  });

  test('a whole new name that could be split two ways needs its first and last name', () => {
    const before = card('N:Lee;Mary;;;', 'FN:Mary Lee');
    expect(() => updateCard(before, { full_name: 'Mary Ann Sample' })).toThrow(/Give the first name and the last name too/);
    expect(edit(before, { full_name: 'Mary Ann Sample', first_name: 'Mary Ann', last_name: 'Sample' }).added).toEqual(['N:Sample;Mary Ann;;;', 'FN:Mary Ann Sample']);
    expect(edit(before, { full_name: 'Mary Ann Lee', first_name: 'Mary Ann', last_name: 'Lee' }).added).toEqual(['N:Lee;Mary Ann;;;', 'FN:Mary Ann Lee']);
  });

  test('a display name written another way than the parts still changes with them', () => {
    const names = (n, fn, updates) => edit(card(`N:${n};;;`, `FN:${fn}`), updates).added;
    expect(names('Smith;Robert', 'Bob Smith', { full_name: 'Bob Jones' })).toEqual(['N:Jones;Bob;;;', 'FN:Bob Jones']);
    expect(names('Smith;John', 'JOHN SMITH', { full_name: 'John Jones' })).toEqual(['N:Jones;John;;;', 'FN:John Jones']);
    expect(names('Smith;Robert', 'Bob Smith', { last_name: 'Jones' })).toEqual(['N:Jones;Robert;;;', 'FN:Bob Jones']);
    expect(names('Smith;John', 'Smith, John (Work)', { last_name: 'Jones', first_name: 'Jon' })).toEqual(['N:Jones;Jon;;;', 'FN:Jones\\, Jon (Work)']);
  });

  test('a display name that is not made of the name stays', () => {
    expect(edit(card('N:Example;June;;;', 'FN:Mom'), { last_name: 'Sample' }).added).toEqual(['N:Sample;June;;;']);
    // A card with nothing but a display name doesn't lose its first name.
    expect(edit(card('N:;;;;', 'FN:June Example'), { last_name: 'Sample' }).added).toEqual(['N:Sample;June;;;', 'FN:June Sample']);
    // With more words, which are the last name is a guess it doesn't make.
    const threeWords = card('N:;;;;', 'FN:Mary Ann Lee');
    expect(() => updateCard(threeWords, { last_name: 'Sample' })).toThrow(/Give the first name and the last name too/);
    expect(() => updateCard(threeWords, { full_name: 'Mary Ann Sample' })).toThrow(/Give the first name and the last name too/);
    expect(edit(threeWords, { first_name: 'Mary Ann', last_name: 'Lee' }).added).toEqual(['N:Lee;Mary Ann;;;']);
    expect(edit(threeWords, { first_name: 'Mary Ann', last_name: 'Sample' }).added).toEqual(['N:Sample;Mary Ann;;;', 'FN:Mary Ann Sample']);
  });

  test('a new display name leaves alone the parts the old one did not show', () => {
    const mom = card('N:Example;June;Marie;;', 'FN:Mom');
    expect(edit(mom, { full_name: 'Mother' }).added).toEqual(['FN:Mother']);
    const short = card('N:Example;June;Marie;Dr.;', 'FN:June Example');
    expect(edit(short, { full_name: 'June Sample' }).added).toEqual(['N:Sample;June;Marie;Dr.;', 'FN:June Sample']);
    expect(edit(short, { full_name: 'June Example', notes: 'x' }).added).toEqual(['NOTE:x']);
    // A part that does go is reported.
    expect(edit(card('N:Lee;Mary;Q;;', 'FN:Mary Q Lee'), { full_name: 'Mary Lee' }).changes).toEqual({
      middle_name: { from: 'Q', to: null }, full_name: { from: 'Mary Q Lee', to: 'Mary Lee' },
    });
  });

  test('a company goes by its organization', () => {
    const company = card('N:;;;;', 'FN:Sample Plumbing', 'ORG:Sample Plumbing;', 'X-ABShowAs:COMPANY');
    expect(edit(company, { organization: 'Sample Pipes' }).added).toEqual(['FN:Sample Pipes', 'ORG:Sample Pipes;']);
    expect(edit(company, { full_name: 'Sample Pipes' }).added).toEqual(['FN:Sample Pipes', 'ORG:Sample Pipes;']);
  });

  test('folds long lines at 75 octets, between characters', () => {
    const notes = 'é🎂'.repeat(60);
    const { text, added } = edit(FULL, { notes });
    expect(added.length).toBeGreaterThan(1);
    expect(added.every(line => Buffer.byteLength(line) <= 75)).toBe(true);
    expect(text).not.toContain('\uFFFD');
    expect(readContact(text).notes).toBe(notes);
  });

  test('refuses what it cannot do safely', () => {
    for (const updates of [{}, undefined, { birthday: '' }, { notes: null }, { photo: 'x' }, { primary_email: 'a@example.com\r\nX-EVIL:1' }]) {
      expect(() => updateCard(FULL, updates)).toThrow();
    }
    expect(() => updateCard('BEGIN:VCARD\r\nVERSION:2.1\r\nFN:Bo\r\nEND:VCARD', { notes: 'x' })).toThrow(/can't be edited safely/);
    expect(() => updateCard(FULL + FULL, { notes: 'x' })).toThrow(/can't be edited safely/);
    expect(() => updateCard(FULL.replace('END:VCARD', ''), { notes: 'x' })).toThrow(/can't be edited safely/);
  });
});

test('readContact unescapes text and finds every email and phone', () => {
  expect(readContact(FULL)).toEqual({
    id: 'CARD-1', full_name: 'Dr. Ada Marie Example Jr.', first_name: 'Ada', last_name: 'Example', nickname: 'Addie',
    organization: 'Sample Works, Inc.;Research', job_title: 'Engineer',
    emails: ['ada@example.com', 'ada.work@example.org'], primary_email: 'ada@example.com',
    phones: ['+1 555 0100', '+1 555 0101', '+1 555 0102'], primary_phone: '+1 555 0100',
    street: '1 First St, Rear', location_city: 'Springfield', location_state: 'VT', postal_code: '05156', location_country: 'USA',
    notes: 'Met at the fair, liked the pie; call\nafter six',
  });
});

test('readContact passes over blank lines, and writes every birthday one way', () => {
  expect(readContact(card('FN:Bo', 'EMAIL:', 'EMAIL:bo@example.com', 'TEL:', 'TEL:1'))).toMatchObject({ primary_email: 'bo@example.com', primary_phone: '1' });
  const birthday = line => readContact(card('FN:Bo', line)).birthday;
  expect(birthday('BDAY:19600305')).toBe('1960-03-05');
  expect(birthday('BDAY;VALUE=date:1960-03-05')).toBe('1960-03-05');
  expect(birthday('BDAY:1960-03-05T00:00:00Z')).toBe('1960-03-05');
  expect(birthday('BDAY;X-APPLE-OMIT-YEAR=1604;VALUE=date:1604-03-05')).toBe('--03-05');
  expect(birthday('BDAY:in March')).toBe('in March');
});

// Stands in for iCloud's CardDAV server, over fetch. Cards live in cards.json
// as { "/card/1.vcf": { etag, data } }; a write needs the current etag, as
// iCloud asks for with If-Match.
const FAKE_ICLOUD = `
import fs from 'fs';
import path from 'path';
const dir = import.meta.dirname;
const file = path.join(dir, 'cards.json');
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const xml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\\r/g, '&#13;');
const response = (href, prop) => '<d:response><d:href>' + href + '</d:href><d:propstat><d:prop>' + prop + '</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>';
const multistatus = (...all) => new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">' + all.join('') + '</d:multistatus>', { status: 207, headers: { 'content-type': 'text/xml' } });
globalThis.fetch = async (address, init = {}) => {
  const { pathname } = new URL(address);
  const headers = new Headers(init.headers);
  const body = String(init.body ?? '');
  if (init.method === 'PUT') {
    state.puts = [...(state.puts || []), { pathname, ifMatch: headers.get('if-match'), body }];
    if (state.drop) { save(); throw new TypeError('fetch failed'); }
    const card = state.cards[pathname];
    const refused = card && headers.get('if-match') !== null && headers.get('if-match') !== (state.changedElsewhere ? '"other"' : card.etag);
    if (!refused) state.cards[pathname] = { etag: '"new"', data: body };
    save();
    return new Response(null, { status: refused ? 412 : 204 });
  }
  if (init.method === 'REPORT') {
    return multistatus(...Object.entries(state.cards).map(([href, card]) => response(href,
      (card.etag ? '<d:getetag>' + card.etag + '</d:getetag>' : '') + (body.includes('multiget') ? '<card:address-data>' + xml(card.data) + '</card:address-data>' : ''))));
  }
  if (body.includes('current-user-principal')) return multistatus(response(pathname, '<d:current-user-principal><d:href>/me/</d:href></d:current-user-principal>'));
  if (body.includes('addressbook-home-set')) return multistatus(response(pathname, '<card:addressbook-home-set><d:href>/home/</d:href></card:addressbook-home-set>'));
  if (pathname === '/home/') return multistatus(response('/card/', '<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Card</d:displayname>'));
  return multistatus(response(pathname, '<d:resourcetype/>'));
};
await import(process.argv[2]);
`;

describe('against a stand-in for iCloud', () => {
  let dir;
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'cards.json'), 'utf8'));
  const serve = (cards, more = {}) => fs.writeFileSync(path.join(dir, 'cards.json'), JSON.stringify({
    ...more, cards: Object.fromEntries(cards.map((data, i) => [`/card/${i}.vcf`, { etag: `"v${i}"`, data }])),
  }));
  const run = (script, entry) => {
    const result = spawnSync(process.execPath, [path.join(dir, 'icloud.mjs'), pathToFileURL(path.join(PLUGIN, script)).href], {
      encoding: 'utf8',
      env: {
        ...process.env, NO_COLOR: '1', ENTRY_JSON: JSON.stringify(entry ?? {}),
        PLUGIN_CONFIG: JSON.stringify({ apple_id: 'me@example.com', app_password: 'not-a-password' }),
      },
    });
    return JSON.parse(result.stdout.trim().split('\n').pop());
  };
  const update = (search, updates) => run('write.js', { action: 'update', search, updates });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'today-icloud-contacts-'));
    fs.writeFileSync(path.join(dir, 'icloud.mjs'), FAKE_ICLOUD);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bare = (id, name, ...more) => card(`N:${name.split(' ')[1] ?? ''};${name.split(' ')[0]};;;`, `FN:${name}`, `UID:${id}`, ...more);

  test('sends the card back whole, with the etag it was read under', () => {
    // A photo past the XML parser's 64 KB buffer comes back in one piece.
    const big = card(...foldLine(`PHOTO;ENCODING=b;TYPE=JPEG:${'QUJD'.repeat(50000)}`), ...lines(FULL).slice(2, -2));
    serve([bare('CARD-9', 'Someone Else'), big]);
    expect(update({ id: 'CARD-1' }, { birthday: '1951-12-09' })).toMatchObject({
      success: true, id: 'CARD-1', changes: { birthday: { from: null, to: '1951-12-09' } },
    });
    const { puts, cards } = state();
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ pathname: '/card/1.vcf', ifMatch: '"v1"' });
    expect(diff(big, puts[0].body)).toEqual({ removed: [], added: ['BDAY;VALUE=date:1951-12-09'] });
    expect(cards['/card/0.vcf'].etag).toBe('"v0"');
    expect(run('read.js').entries.map(e => [e.id, e.birthday])).toEqual([['CARD-9', undefined], ['CARD-1', '1951-12-09']]);
  });

  test('a dry run shows the change and sends nothing', () => {
    serve([FULL]);
    expect(run('write.js', { action: 'update', search: { id: 'CARD-1' }, updates: { nickname: 'Ace' }, dry_run: true })).toMatchObject({
      success: true, dry_run: true, needs_sync: false, changes: { nickname: { from: 'Addie', to: 'Ace' } },
    });
    expect(state().puts).toBeUndefined();
  });

  test('a card changed elsewhere is not overwritten', () => {
    serve([FULL], { changedElsewhere: true });
    const result = update({ id: 'CARD-1' }, { notes: 'mine' });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/changed elsewhere.*Nothing was changed/) });
    expect(state().cards['/card/0.vcf'].data).toBe(FULL);
  });

  test('without an etag nothing is sent, and neither is an edit that changes nothing', () => {
    fs.writeFileSync(path.join(dir, 'cards.json'), JSON.stringify({ cards: { '/card/0.vcf': { data: FULL } } }));
    expect(update({ id: 'CARD-1' }, { notes: 'mine' })).toMatchObject({ success: false, error: expect.stringMatching(/no version/) });
    expect(update({ id: 'CARD-1' }, { nickname: 'Addie' })).toMatchObject({ success: true, changes: {}, needs_sync: false });
    expect(state().puts).toBeUndefined();
  });

  test('a lost connection does not claim that nothing changed', () => {
    serve([FULL], { drop: true });
    const { success, error } = update({ id: 'CARD-1' }, { notes: 'mine' });
    expect(success).toBe(false);
    expect(error).toMatch(/check whether the change was made/);
  });

  test('finds a contact by any email, and by whole words of a name', () => {
    const cards = [FULL, bare('CARD-2', 'Joanna Lee'), bare('CARD-3', 'Ann Leeson'), bare('CARD-4', 'Ann Lee'), bare('CARD-5', 'Ann Lee')];
    const changed = (search) => {
      serve(cards);
      const result = update(search, { nickname: 'New' });
      return result.success ? result.id : result.matches?.map(m => m.id) ?? result.error;
    };
    expect(changed({ email: 'ADA.work@example.org' })).toBe('CARD-1');
    expect(changed({ name: 'joanna' })).toBe('CARD-2');
    expect(changed({ name: 'Joann' })).toMatch(/No contact found/);
    expect(changed({ name: 'Ann Leeson' })).toBe('CARD-3');
    expect(changed({ name: 'ann lee' })).toEqual(['CARD-4', 'CARD-5']);
    expect(changed({ name: 'Ann' })).toEqual(['CARD-3', 'CARD-4', 'CARD-5']);
    expect(changed({ name: ' ' })).toMatch(/No contact found/);
    // Marks that combine with a letter are part of the word.
    cards.push(bare('CARD-6', 'Andre\u0301a Test'), bare('CARD-7', 'रीम Test'));
    expect(changed({ name: 'Andre' })).toMatch(/No contact found/);
    expect(changed({ name: 'राम' })).toMatch(/No contact found/);
    expect(changed({ name: 'andr\u00e9a' })).toBe('CARD-6');
    cards.push(bare('CARD-8', 'Andr\u00e9a Test'), bare('CARD-9', 'Andr\u00e9a Test-Lee'));
    expect(changed({ name: 'Andr\u00e9a Test' })).toEqual(['CARD-6', 'CARD-8']);
  });

  test('a cell number a new contact was given is the one an edit replaces', () => {
    serve([]);
    run('write.js', { action: 'create', full_name: 'Bo Bare', cell_phone: '1' });
    expect(readContact(updateCard(state().puts[0].body, { cell_phone: '2' }).text).phones).toEqual(['2']);
  });

  test('a new contact is escaped too', () => {
    serve([]);
    run('write.js', { action: 'create', full_name: 'Bo Bare', first_name: 'Bo', last_name: 'Bare', organization: 'A;B, C', birthday: '1960-03-05', notes: 'x\\y\nz' });
    expect(readContact(state().puts[0].body)).toMatchObject({ organization: 'A;B, C', birthday: '1960-03-05', notes: 'x\\y\nz' });
  });
});
