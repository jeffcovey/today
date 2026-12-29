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
  const { emails, phones, street, postal_code, ...contact } = readContact(card);
  const row = { ...contact, id: `${SOURCE}:${contact.id}`, source: SOURCE, metadata: JSON.stringify({ emails, phones, street, postal_code }) };
  const columns = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO contacts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
}

const edit = (args, ctx = {}) => tool.handler({ contact_id: `${SOURCE}:CARD-1`, name: 'Ada Example', ...args }, { db, writeEntryAndSync: write, ...ctx });

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE contacts (${getSqlColumns('contacts')})`);
  card = ['BEGIN:VCARD', 'VERSION:3.0', 'N:Example;Ada;;;', 'FN:Ada Example', 'EMAIL;type=HOME:ada@example.com', 'NOTE:Old note', 'UID:CARD-1', 'END:VCARD', ''].join('\r\n');
  sync();
  write = jest.fn(async (type, entry) => {
    const { text: updated, changes } = updateCard(card, entry.updates);
    if (!entry.dry_run) {
      card = updated;
      sync();
    }
    return { success: true, writeResult: { success: true, changes } };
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
    action: 'update', search: { id: 'CARD-1' }, updates: { birthday: '1951-12-09' }, dry_run: true,
  }, { db, sourceFilter: SOURCE });
  expect(card).toBe(before);
});

test('with dry_run false it changes the contact and shows it as it is now', async () => {
  const result = await edit({ birthday: '1951-12-09', notes: 'New note', dry_run: false });
  expect(text(result)).toMatch(/^Changed Ada Example: .*notes Old note → New note/);
  expect(text(result)).not.toMatch(/Today's copy/);
  expect(json(result).contact).toMatchObject({ name: 'Ada Example', birthday: '1951-12-09', notes: 'New note', primary_email: 'ada@example.com' });
});

test('every argument reaches a field of the plugin, and every field has one', async () => {
  const { contact_id, name, dry_run, ...fields } = tool.inputSchema.properties;
  await edit({ ...Object.fromEntries(Object.keys(fields).map(key => [key, 'x'])), birthday: '1951-12-09' }).catch(() => {});
  expect(Object.keys(write.mock.calls[0][1].updates).sort()).toEqual([...UPDATE_FIELDS].sort());
});

test('refuses, and writes nothing, when the contact or the change is in doubt', async () => {
  const cases = [
    [{ contact_id: '' }, /contact_id is required/],
    [{ contact_id: 'CARD-2' }, /No contact with id CARD-2/],
    [{ name: '' }, /name is required/],
    [{ name: 'Bo Bare' }, /Name mismatch: the contact is "Ada Example"/],
    [{}, /Nothing to change/],
    [{ birthday: ' ' }, /birthday is empty/],
    [{ birthday: '1951-12-09', middle_name: 'B' }, /Can't set middle_name/],
  ];
  for (const [args, message] of cases) {
    const result = await edit({ dry_run: false, ...args });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(message);
  }
  expect(write).not.toHaveBeenCalled();
});

test('says so when there is nothing to change', async () => {
  const result = await edit({ notes: 'Old note', dry_run: false });
  expect(text(result)).toMatch(/No change: .*Nothing was sent/);
});

test('passes on why the address book refused', async () => {
  const refused = { success: false, error: 'Ada Example was changed elsewhere at the same moment. Nothing was changed here; try again.' };
  const result = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => refused });
  expect(result.isError).toBe(true);
  expect(text(result)).toMatch(/changed elsewhere/);

  const twice = { success: true, writeResult: { success: false, error: 'multiple_matches', message: 'Multiple contacts match. Please be more specific.' } };
  expect((await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => twice })).isError).toBe(true);
});

test('a change made but not yet read back is a success with a note', async () => {
  const changes = { notes: { from: 'Old note', to: 'x' } };
  const behind = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => ({ success: true, writeResult: { success: true, changes } }) });
  expect(behind.isError).toBeUndefined();
  expect(text(behind)).toMatch(/Changed Ada Example.*\nToday's copy doesn't show the change yet/);

  const failed = { success: false, partialSuccess: true, error: 'Write succeeded, but local sync failed: locked', writeResult: { success: true, changes } };
  const result = await edit({ notes: 'x', dry_run: false }, { writeEntryAndSync: async () => failed });
  expect(result.isError).toBeUndefined();
  expect(text(result)).toMatch(/Changed Ada Example.*\nThe local copy did not refresh: .*locked/);
});
