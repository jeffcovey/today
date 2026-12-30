/**
 * edit_contact: the MCP version of `bin/contacts edit`. It writes to an
 * outside address book, so it is destructive: the caller must name the
 * contact, and dry_run is on unless sent false.
 *
 * The write is the CLI's: writeEntryAndSync('contacts', entry), with the
 * card's own id (the database id carries a "plugin/source:" prefix). The
 * plugin changes only the fields given and leaves the rest of the card as it
 * was. A dry run goes through the plugin too, so it shows the change against
 * the card as it is now, not against the local copy.
 */

import { getWritableSource, writeEntryAndSync } from '../plugin-loader.js';
import { isDryRun, jsonResult, errorResult } from '../mcp-safeguards.js';
import { remoteEventId } from './calendar-writes.js';
import { contactRecord, NOTES_CHARS } from './contacts.js';
import { cap, freshen, isMissingTable, lead, parseJson } from './_medium-reads-helpers.js';

/** Each argument, and the field of the contacts plugin it sets. */
const FIELDS = {
  first_name: ['first_name', 'First name. The full name follows a changed first, middle or last name'],
  middle_name: ['middle_name', 'Middle name'],
  last_name: ['last_name', 'Last name'],
  new_name: ['full_name', 'The full name shown, for one that isn\'t "First Last". Pass the parts that change with it'],
  nickname: ['nickname', 'Nickname'],
  birthday: ['birthday', 'Birthday as YYYY-MM-DD, or --MM-DD when the year isn\'t known'],
  email: ['primary_email', 'Replaces the email shown as primary, or makes one of the contact\'s other emails primary. Other emails stay'],
  phone: ['primary_phone', 'Replaces the phone shown as primary, or makes one of the contact\'s other numbers primary. Other numbers stay'],
  cell_phone: ['cell_phone', 'Replaces the cell number, or adds one if there is none'],
  organization: ['organization', 'Company, or "Company;Department"'],
  job_title: ['job_title', 'Job title'],
  street: ['street', 'Street address. For a new address pass every part: one left out keeps its old value. The dry run shows the whole address'],
  city: ['location_city', 'City'],
  state: ['location_state', 'State or region'],
  postal_code: ['postal_code', 'Postal code'],
  country: ['location_country', 'Country'],
  add_to_notes: ['add_to_notes', 'Text to add below the note there is. Use this to add; notes replaces'],
  notes: ['notes', 'Replaces the whole note'],
};
const KNOWN_ARGS = new Set(['contact_id', 'name', 'dry_run', 'replace_long_note', ...Object.keys(FIELDS)]);

/** The plugin's names for fields, as this tool's arguments: what a caller reads here can be sent back. */
const ARGS = Object.fromEntries(Object.entries(FIELDS).map(([arg, [field]]) => [field, arg]));
const byArg = (changes = {}) => Object.fromEntries(Object.entries(changes).map(([field, change]) => [ARGS[field] ?? field, change]));
const inArgs = message => String(message).replace(/^\w+/, word => ARGS[word] ?? word);

/**
 * Whether a name confirms a contact. It has to be the whole name, since a part
 * of one fits others too; case, punctuation and the spelling of an accent don't count.
 */
function confirms(given, actual) {
  const plain = name => String(name ?? '').normalize('NFC').toLowerCase().trim();
  const words = name => (plain(name).match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []).join(' ');
  return plain(given) === plain(actual) || (words(given) !== '' && words(given) === words(actual));
}

function getRow(db, id) {
  try {
    return db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
  } catch (error) {
    if (isMissingTable(error)) return undefined;
    throw error;
  }
}

/** The plugin's updates for the caller's arguments. */
function buildUpdates(args) {
  const unknown = Object.keys(args).filter(key => !KNOWN_ARGS.has(key));
  if (unknown.length > 0) return { error: `Can't set ${unknown.join(', ')}. The fields are ${Object.keys(FIELDS).join(', ')}.` };
  const updates = {};
  for (const [arg, [field]] of Object.entries(FIELDS)) {
    if (args[arg] === undefined || args[arg] === null) continue;
    if (typeof args[arg] !== 'string') return { error: `${arg} must be text, one value.` };
    const value = args[arg].trim();
    if (!value) return { error: `${arg} is empty; clearing a field isn't supported here.` };
    updates[field] = value;
  }
  if (Object.keys(updates).length === 0) return { error: `Nothing to change: pass ${Object.keys(FIELDS).join(', ')}.` };
  return { updates };
}

/** The changes in one line. Text added to a note is given itself: it is at the end, where a long note is cut. */
const describe = (changes, added) => Object.entries(changes)
  .map(([arg, { from, to }]) => (arg === 'notes' && added
    ? `notes with "${cap(added.trim(), 200).text}" added below`
    : `${arg} ${cap(from ?? '(none)', 80).text} → ${cap(to ?? '(none)', 80).text}`))
  .join(', ');

/** Whether a row shows the changes. A part of the name the table has no column for can't tell. */
function shows(row, changes) {
  const { phones = [], street, postal_code } = parseJson(row.metadata);
  const stored = { ...row, street: row.street || street, postal_code: row.postal_code || postal_code };
  return Object.entries(changes).every(([field, { to }]) =>
    (field === 'cell_phone' ? phones.includes(to) : !(field in stored) || (stored[field] || null) === to));
}

/** The old values that go in the write log, as a handler's `replaced`. */
function replacedBy(row, changes) {
  const old = Object.entries(changes).filter(([, { from }]) => from).map(([field, { from }]) => [field, from]);
  return old.length > 0 ? { replaced: { contact: row.full_name, ...Object.fromEntries(old) } } : {};
}

async function editContact(args, ctx) {
  const id = String(args.contact_id ?? '').trim();
  if (!id) return errorResult('contact_id is required. Find it with search_contacts.');
  const note = await freshen(ctx, 'contacts', 'contacts');
  const row = getRow(ctx.db, id);
  if (!row) return errorResult(`No contact with id ${id}. Find it with search_contacts.`);
  const name = String(args.name ?? '').trim();
  if (!name) return errorResult('name is required to confirm which contact to change');
  if (!confirms(name, row.full_name)) return errorResult(`Name mismatch: the contact is "${row.full_name ?? ''}", not "${name}". Nothing was changed.`);
  const { updates, error } = buildUpdates(args);
  if (error) return errorResult(`${error} Nothing was changed.`);
  const { source, error: sourceError } = await (ctx.getWritableSource || getWritableSource)('contacts', row.source);
  if (source?.sourceId !== row.source) {
    return errorResult(`${row.source}, where this contact is from, can't be written to: ${sourceError || 'it is not enabled'}. Nothing was changed.`);
  }

  const dryRun = isDryRun(args);
  const write = ctx.writeEntryAndSync || writeEntryAndSync;
  const entry = { action: 'update', search: { id: remoteEventId(row) }, updates, dry_run: dryRun };
  // search_contacts shows only the start of a long note, so the caller may be
  // about to replace text it has never seen.
  if (args.replace_long_note !== true) entry.max_replaced_note = NOTES_CHARS;
  const result = await write('contacts', entry, { db: ctx.db, sourceFilter: row.source });
  const written = result.writeResult;
  const changes = byArg(written?.changes);
  const replaced = replacedBy(row, changes);
  // `replaced` is logged with an error too: the change may have been made.
  if (written?.success === false) return { ...errorResult(inArgs(written.message || written.error)), ...replaced };
  if (!result.success && !result.partialSuccess) {
    // The plugin was stopped before it could answer, perhaps after the write.
    return errorResult(dryRun ? inArgs(result.error) : `${inArgs(result.error)}. Check in the address book itself whether the change was made before trying again.`);
  }
  if (!written?.changes) return errorResult(`${row.source} didn't say what it changed. Check the contact in the address book itself.`);
  if (dryRun && !written.dry_run) {
    return { ...errorResult(`${row.source} doesn't do dry runs, so the change may have been made. Check the contact.`), ...replaced };
  }

  if (dryRun) {
    const text = Object.keys(changes).length > 0
      ? `Dry run: nothing was changed. Would change ${row.full_name}: ${describe(changes, args.add_to_notes)}. Call again with dry_run: false to apply.`
      : `Dry run: nothing would change. ${row.full_name} already has that.`;
    return jsonResult({ dry_run: true, changes, contact: contactRecord(row) }, lead(text, note));
  }

  // The address book has the change. Whether the local copy shows it is
  // another matter, and never a failure of the edit.
  let now, readError, syncNote = null;
  try {
    now = getRow(ctx.db, id);
  } catch (error) {
    readError = error.message;
  }
  if (readError) syncNote = `Today's copy can't be read just now: ${readError}`;
  else if (result.partialSuccess) syncNote = `The local copy did not refresh: ${result.error}`;
  else if (!now) syncNote = 'It is no longer under this id in Today\'s copy. Find it again with search_contacts.';
  else if (!shows(now, written.changes)) syncNote = 'Today\'s copy doesn\'t show the change yet; it will after a later sync.';
  const text = Object.keys(changes).length > 0
    ? `Changed ${row.full_name}: ${describe(changes, args.add_to_notes)}.`
    : `No change: ${row.full_name} already has that. Nothing was sent.`;
  return { ...jsonResult({ dry_run: false, changes, contact: contactRecord(now || row) }, lead(text, syncNote)), ...replaced };
}

export const tools = [
  {
    name: 'edit_contact',
    kind: 'destructive',
    pluginType: 'contacts',
    description: 'Change a contact in the user\'s address book, such as iCloud (like `bin/contacts edit`): add a birthday, correct a phone number. ' +
      'Requires the contact\'s id from search_contacts and its current name. Only the fields given change; the rest of the card, its photo and labels included, stays. ' +
      'dry_run is on by default and shows the exact change; send dry_run: false to apply it. It can\'t clear a field, add a second email, or add a contact.',
    inputSchema: {
      type: 'object',
      properties: {
        contact_id: { type: 'string', description: 'The contact\'s id from search_contacts' },
        name: { type: 'string', description: 'The contact\'s current whole name, to confirm which contact this is' },
        ...Object.fromEntries(Object.entries(FIELDS).map(([arg, [, description]]) => [arg, { type: 'string', description }])),
        replace_long_note: { type: 'boolean', description: `Send true with notes to replace a note longer than ${NOTES_CHARS} characters, once the user wants all of it gone or you have it whole from query_database` },
        dry_run: { type: 'boolean', description: 'Default true: show what would change and change nothing. Send false to apply.' },
      },
      required: ['contact_id', 'name'],
    },
    handler: editContact,
  },
];
