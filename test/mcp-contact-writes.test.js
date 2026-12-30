/**
 * edit_contact, called directly. The address book behind it is one made-up
 * card, changed by the iCloud plugin's own updateCard and read back into the
 * contacts table as a sync would.
 */

import { jest } from '@jest/globals';
import Database from 'better-sqlite3';
import { getSqlColumns } from '../src/plugin-schemas.js';
import { getRegisteredTools, setRegisteredToolsForTesting } from '../src/mcp-tools/index.js';
import { tools } from '../src/mcp-tools/contact-writes.js';
import { readContact, updateCard, UPDATE_FIELDS } from '../plugins/icloud-contacts/vcard.js';

const [tool] = tools;
const SOURCE = 'icloud-contacts/default';
const text = result => result.content.map(c => c.text).join('\n');
const json = result => JSON.parse(result.content.at(-1).text);

let db;
let card;
let write;

/** Put the card in the contacts table, as a sync does. */
function sync() {
  const { emails, phones, ...contact } = readContact(card);
  const row = { ...contact, id: `${SOURCE}:${contact.id}`, source: SOURCE, ...(emails || phones || contact.street
    ? { metadata: JSON.stringify({ emails, phones, street: contact.street, postal_code: contact.postal_code }) } : {}) };
  const columns = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO contacts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
}

const edit = (args, ctx = {}) => tool.handler({ contact_id: `${SOURCE}:CARD-1`, name: 'Ada Example', ...args }, {
  db, writeEntryAndSync: write, getWritableSource: async () => ({ success: true, source: { sourceId: SOURCE } }), ...ctx,
});

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE contacts (${getSqlColumns('contacts')})`);
  card = ['BEGIN:VCARD', 'VERSION:3.0', 'N:Example;Ada;;;', 'FN:Ada Example', 'EMAIL;type=HOME:ada@example.com', 'NOTE:Old note', 'UID:CARD-1', 'END:VCARD', ''].join('\r\n');
  sync();
  write = jest.fn(async (type, entry) => {
    let result;
    try {
      result = updateCard(card, entry.updates, { maxReplacedNote: entry.max_replaced_note });
    } catch (error) {
      return { success: false, error: error.message };
    }
    const { text: updated, changes } = result;
    if (!entry.dry_run) {
      card = updated;
      sync();
    }
    return { success: true, writeResult: { success: true, changes, ...(entry.dry_run && { dry_run: true }) } };
  });
});

afterEach(() => db.close());

test('is registered as destructive, for a contacts plugin', async () => {
  setRegisteredToolsForTesting(null);
  expect((await getRegisteredTools()).get('edit_contact')).toMatchObject({ kind: 'destructive', pluginType: 'contacts' });
});

test('is a dry run unless told otherwise', async () => {
  const before = card;
  const result = await edit({ birthday: '1951-12-09' });
  expect(result.isError).toBeUndefined();
  expect(text(result)).toMatch(/Dry run: nothing was changed\. Would change Ada Example: birthday \(none\) → 1951-12-09/);
  expect(json(result)).toMatchObject({ dry_run: true, changes: { birthday: { from: null, to: '1951-12-09' } }, contact: { birthday: null } });
  expect(write).toHaveBeenCalledWith('contacts', {
    action: 'update', search: { id: 'CARD-1' }, updates: { birthday: '1951-12-09' }, dry_run: true, max_replaced_note: 500,
  }, { db, sourceFilter: SOURCE });
  expect(card).toBe(before);
});

test('with dry_run false it changes the contact and shows it as it is now', async () => {
  const result = await edit({ birthday: '1951-12-09', notes: 'New note', dry_run: false });
  expect(text(result)).toMatch(/^Changed Ada Example: .*notes Old note → New note/);
  expect(text(result)).not.toMatch(/Today's copy/);
  expect(json(result).contact).toMatchObject({ name: 'Ada Example', birthday: '1951-12-09', notes: 'New note', primary_email: 'ada@example.com' });
});

test('every argument reaches its own field of the plugin, and every field has one', async () => {
  const { contact_id, name, dry_run, replace_long_note, ...fields } = tool.inputSchema.properties;
  let sent;
  await edit(Object.fromEntries(Object.keys(fields).map(key => [key, `new ${key}`])), {
    writeEntryAndSync: async (type, { updates }) => { sent = updates; return { success: false, error: 'stop here' }; },
  });
  expect(sent).toEqual({
    full_name: 'new new_name', first_name: 'new first_name', middle_name: 'new middle_name', last_name: 'new last_name', nickname: 'new nickname',
    birthday: 'new birthday', primary_email: 'new email', primary_phone: 'new phone', cell_phone: 'new cell_phone',
    organization: 'new organization', job_title: 'new job_title', notes: 'new notes', add_to_notes: 'new add_to_notes',
    street: 'new street', location_city: 'new city', location_state: 'new state', postal_code: 'new postal_code', location_country: 'new country',
  });
  expect(Object.keys(sent).sort()).toEqual([...UPDATE_FIELDS, 'add_to_notes'].sort());
});

test('a new address is shown whole, with what is left of the old one', async () => {
  card = card.replace('UID:', 'ADR;type=HOME:;;1 Old St;Oldtown;ST;11111;USA\r\nUID:');
  sync();
  const result = await edit({ street: '2 New St', city: 'Newtown' });
  expect(json(result).changes.address).toEqual({ from: '1 Old St, Oldtown, ST, 11111, USA', to: '2 New St, Newtown, ST, 11111, USA' });
});

test('a postal code is seen where the table keeps it, with or without a street', async () => {
  card = card.replace(/EMAIL.*\r\n/, 'ADR:;;;Oldtown;;;\r\n');
  db.exec('DELETE FROM contacts');
  sync();
  expect(text(await edit({ postal_code: '11111', dry_run: false }))).not.toMatch(/doesn't show/);
});

test('a note is added to on the card, and a long one is replaced only when that is said', async () => {
  const long = 'All of it matters. '.repeat(40).trim();
  card = card.replace('NOTE:Old note', `NOTE:${long}`);
  sync();
  expect(json(await edit({ birthday: '1951-12-09' })).contact.notes.length).toBeLessThan(long.length);
  // It goes by the note on the card, which may be longer than Today's copy.
  db.exec("UPDATE contacts SET notes = 'Short'");
  for (const dry_run of [true, false]) {
    const refused = await edit({ notes: `${long} And more.`, dry_run });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/use add_to_notes.*replace_long_note: true/);
  }
  expect(readContact(card).notes).toBe(long);

  const added = await edit({ add_to_notes: 'And more.', dry_run: false });
  expect(text(added)).toMatch(/^Changed Ada Example: notes with "And more\." added below\./);
  expect(readContact(card).notes).toBe(`${long}\nAnd more.`);
  const replaced = await edit({ notes: 'New', replace_long_note: true, dry_run: false });
  expect(readContact(card).notes).toBe('New');
  // The old note goes to the write log, whole.
  expect(replaced.replaced).toEqual({ contact: 'Ada Example', notes: `${long}\nAnd more.` });
});

test('refuses, and writes nothing, when the contact or the change is in doubt', async () => {
  const cases = [
    [{ contact_id: '' }, /contact_id is required/],
    [{ contact_id: 'CARD-2' }, /No contact with id CARD-2/],
    [{ name: '' }, /name is required/],
    [{ name: 'Bo Bare' }, /Name mismatch: the contact is "Ada Example"/],
    [{}, /Nothing to change/],
    [{ birthday: ' ' }, /birthday is empty/],
    [{ birthday: '1951-12-09', photo: 'x' }, /Can't set photo/],
    [{ email: ['a@example.com', 'b@example.com'] }, /email must be text/],
    [{ phone: true }, /phone must be text/],
  ];
  for (const [args, message] of cases) {
    const result = await edit({ dry_run: false, ...args });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(message);
  }
  expect(write).not.toHaveBeenCalled();
});

test('only the whole name confirms a contact, whatever is in it', async () => {
  const named = async (actual, name) => {
    db.prepare('UPDATE contacts SET full_name = ?').run(actual);
    return !(await edit({ name, nickname: 'x' })).isError;
  };
  for (const [actual, name] of [['❌ Bob', '❌ Bob'], ['❌ Bob', 'bob'], ['🔁', '🔁'], ['Zoe\u0308 Kay', 'Zo\u00eb Kay'], ['Dr. Ada Example-Lee', 'dr ada example lee']]) {
    expect([actual, name, await named(actual, name)]).toEqual([actual, name, true]);
  }
  for (const [actual, name] of [
    ['Joanna Smith', 'Anna'], ['❌ Bob Smith', '✅ Alice Smith'], ['John A. Smith', 'a'], ['Mom\'s Vet', 'Mom'],
    ['🔁', '❌'], ['\u2708\ufe0f', '\u2764\ufe0f'], ['Ada Example', '-'], ['', 'Ada'],
  ]) {
    expect([actual, name, await named(actual, name)]).toEqual([actual, name, false]);
  }
});

test('names fields as its own arguments, in changes and in errors', async () => {
  card = card.replace('UID:', 'TEL;type=CELL:111\r\nUID:');
  const changed = await edit({ email: 'new@example.com', phone: '222', new_name: 'Ada E.', last_name: 'E', dry_run: false });
  expect(json(changed).changes).toMatchObject({ email: { from: 'ada@example.com', to: 'new@example.com' }, phone: { from: '111', to: '222' }, new_name: { to: 'Ada E.' } });
  expect(changed.replaced).toMatchObject({ email: 'ada@example.com', phone: '111', new_name: 'Ada Example' });
  expect(text(await edit({ name: 'Ada E.', city: 'A\nB' }))).toMatch(/^Error: city has a line break/);
  expect(text(await edit({ name: 'Ada E.', add_to_notes: 'A\vB' }))).toMatch(/^Error: add_to_notes has a line break/);
});

test('writes only to the source the contact came from', async () => {
  for (const found of [{ success: true, source: { sourceId: `${SOURCE}2` } }, { success: false, error: 'No contacts plugins with write support are enabled' }]) {
    const result = await edit({ notes: 'x', dry_run: false }, { getWritableSource: async () => found });
    expect(text(result)).toMatch(/icloud-contacts\/default, where this contact is from, can't be written to/);
  }
  expect(write).not.toHaveBeenCalled();
});

test('does not call a change a dry run on a plugin\'s word alone', async () => {
  const result = await edit({ notes: 'x' }, { writeEntryAndSync: async () => ({ success: true, writeResult: { success: true, changes: { notes: { from: 'Old note', to: 'x' } } } }) });
  expect(result).toMatchObject({ isError: true, replaced: { notes: 'Old note' } });
  expect(text(result)).toMatch(/may have been made/);
});

test('says so when there is nothing to change', async () => {
  const result = await edit({ notes: 'Old note', dry_run: false });
  expect(text(result)).toMatch(/No change: .*Nothing was sent/);
});

test('passes on why the address book refused', async () => {
  const refused = { success: false, error: 'Ada Example was changed elsewhere at the same moment. Nothing was changed here; try again.' };
  const result = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => ({ ...refused, writeResult: refused }) });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/changed elsewhere.*try again\.$/);

  const silent = async () => ({ success: true, writeResult: { success: true } });
  expect(text(await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: silent }))).toMatch(/^Error: .*didn't say what it changed/);

  const twice = { success: true, writeResult: { success: false, error: 'multiple_matches', message: 'Multiple contacts match. Please be more specific.' } };
  expect((await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => twice })).isError).toBe(true);

  // When the change may have been made, what it replaced is logged.
  const lost = { success: false, error: 'Lost the connection', changes: { notes: { from: 'Old note', to: 'x' } } };
  const unsure = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => ({ success: false, error: lost.error, writeResult: lost }) });
  expect(unsure).toMatchObject({ isError: true, replaced: { contact: 'Ada Example', notes: 'Old note' } });

  // A plugin that was stopped has no answer to pass on.
  const stopped = async () => ({ success: false, error: 'Plugin write timed out after 8 minutes' });
  expect(text(await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: stopped }))).toMatch(/8 minutes\. Check in the address book itself whether the change was made/);
  expect(text(await edit({ notes: 'x' }, { writeEntryAndSync: stopped }))).toMatch(/8 minutes$/);
});

test('a change made but not yet read back is a success with a note', async () => {
  const changes = { notes: { from: 'Old note', to: 'x' } };
  let locked = false;
  const lockedDb = { prepare: (sql) => { if (locked) throw new Error('database is locked'); return db.prepare(sql); } };
  const unread = await edit({ notes: 'x', dry_run: false }, {
    db: lockedDb,
    writeEntryAndSync: async () => { locked = true; return { success: true, writeResult: { success: true, changes } }; },
  });
  expect(unread).toMatchObject({ replaced: { notes: 'Old note' } });
  expect(unread.isError).toBeUndefined();
  expect(text(unread)).toMatch(/Changed Ada Example.*\nToday's copy can't be read just now: database is locked/);
  const behind = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => ({ success: true, writeResult: { success: true, changes } }) });
  expect(behind.isError).toBeUndefined();
  expect(text(behind)).toMatch(/Changed Ada Example.*\nToday's copy doesn't show the change yet/);
  // Also for what the table keeps outside its own columns.
  for (const [field, to] of [['organization', 'New Co'], ['cell_phone', '555'], ['street', '2 New St']]) {
    const reply = await edit({ [field]: to, dry_run: false }, {
      writeEntryAndSync: async () => ({ success: true, writeResult: { success: true, changes: { [field]: { from: null, to } } } }),
    });
    expect(text(reply)).toMatch(/doesn't show the change yet/);
    expect(text(await edit({ [field]: to, dry_run: false }))).not.toMatch(/doesn't show/);
  }

  const failed = { success: false, partialSuccess: true, error: 'Write succeeded, but local sync failed: locked', writeResult: { success: true, changes } };
  const result = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => failed });
  expect(result.isError).toBeUndefined();
  expect(text(result)).toMatch(/Changed Ada Example.*\nThe local copy did not refresh: .*locked/);
});
