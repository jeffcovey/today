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

import { writeEntryAndSync } from '../plugin-loader.js';
import { verifyTitle, isDryRun, jsonResult, errorResult } from '../mcp-safeguards.js';
import { remoteEventId } from './calendar-writes.js';
import { contactRecord } from './contacts.js';
import { cap, freshen, isMissingTable, lead } from './_medium-reads-helpers.js';

/** Each argument, and the field of the contacts plugin it sets. */
const FIELDS = {
  new_name: ['full_name', 'New full name. Pass first_name and last_name too when it has more than two words'],
  first_name: ['first_name', 'First name'],
  last_name: ['last_name', 'Last name'],
  nickname: ['nickname', 'Nickname'],
  birthday: ['birthday', 'Birthday as YYYY-MM-DD, or --MM-DD when the year isn\'t known'],
  email: ['primary_email', 'Replaces the email shown as primary, or makes one of the contact\'s other emails primary. Other emails stay'],
  phone: ['primary_phone', 'Replaces the phone shown as primary, or makes one of the contact\'s other numbers primary. Other numbers stay'],
  cell_phone: ['cell_phone', 'Replaces the cell number, or adds one if there is none'],
  organization: ['organization', 'Company, or "Company;Department"'],
  job_title: ['job_title', 'Job title'],
  street: ['street', 'Street address. Address fields change the address shown; pass every part of a new one'],
  city: ['location_city', 'City'],
  state: ['location_state', 'State or region'],
  postal_code: ['postal_code', 'Postal code'],
  country: ['location_country', 'Country'],
  notes: ['notes', 'Replaces the whole note: to add to it, send the old text too'],
};
const KNOWN_ARGS = new Set(['contact_id', 'name', 'dry_run', ...Object.keys(FIELDS)]);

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
    const value = String(args[arg]).trim();
    if (!value) return { error: `${arg} is empty; clearing a field isn't supported here.` };
    updates[field] = value;
  }
  if (Object.keys(updates).length === 0) return { error: `Nothing to change: pass ${Object.keys(FIELDS).join(', ')}.` };
  return { updates };
}

const describe = changes => Object.entries(changes)
  .map(([field, { from, to }]) => `${field} ${cap(from ?? '(none)', 80).text} → ${cap(to ?? '(none)', 80).text}`)
  .join(', ');

async function editContact(args, ctx) {
  const id = String(args.contact_id ?? '').trim();
  if (!id) return errorResult('contact_id is required. Find it with search_contacts.');
  const note = await freshen(ctx, 'contacts', 'contacts');
  const row = getRow(ctx.db, id);
  if (!row) return errorResult(`No contact with id ${id}. Find it with search_contacts.`);
  const check = verifyTitle(args.name, row.full_name, { what: 'contact' });
  if (!check.ok) return errorResult(check.error.replace('title is required', 'name is required').replace('Title mismatch', 'Name mismatch'));
  const { updates, error } = buildUpdates(args);
  if (error) return errorResult(`${error} Nothing was changed.`);

  const dryRun = isDryRun(args);
  const write = ctx.writeEntryAndSync || writeEntryAndSync;
  const entry = { action: 'update', search: { id: remoteEventId(row) }, updates, dry_run: dryRun };
  const result = await write('contacts', entry, { db: ctx.db, sourceFilter: row.source });
  const written = result.writeResult;
  if (written?.success === false) return errorResult(written.message || written.error);
  if (!result.success && !result.partialSuccess) return errorResult(result.error);

  const { changes } = written;
  if (Object.keys(changes).length === 0) {
    return jsonResult({ dry_run: dryRun, changes, contact: contactRecord(row) }, lead(`No change: ${row.full_name} already has that. Nothing was sent.`, note));
  }
  if (dryRun) {
    return jsonResult({ dry_run: true, changes, contact: contactRecord(row) },
      lead(`Dry run: nothing was changed. Would change ${row.full_name}: ${describe(changes)}. Call again with dry_run: false to apply.`, note));
  }

  // The address book has the change. Whether the local copy shows it is
  // another matter, and never a failure of the edit.
  const now = getRow(ctx.db, id);
  const behind = !now || Object.entries(changes).some(([field, { to }]) =>
    field in now && field !== 'organization' && (now[field] || null) !== to);
  const syncNote = result.partialSuccess
    ? `The local copy did not refresh: ${result.error}`
    : (behind ? 'Today\'s copy doesn\'t show the change yet; it will after a later sync.' : null);
  return jsonResult({ dry_run: false, changes, contact: contactRecord(now || row) },
    lead(`Changed ${row.full_name}: ${describe(changes)}.`, syncNote));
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
        name: { type: 'string', description: 'The contact\'s current name (or a distinctive part of it), to confirm which contact this is' },
        ...Object.fromEntries(Object.entries(FIELDS).map(([arg, [, description]]) => [arg, { type: 'string', description }])),
        dry_run: { type: 'boolean', description: 'Default true: show what would change and change nothing. Send false to apply.' },
      },
      required: ['contact_id', 'name'],
    },
    handler: editContact,
  },
];
