#!/usr/bin/env node

// Write contacts to iCloud CardDAV
// Supports: create, update, delete operations
// Input: PLUGIN_CONFIG (JSON), ENTRY_JSON (JSON with action and data)
// Output: JSON with success/error status
//
// Supported actions:
// - create: Add a new contact
// - update: Update an existing contact (search + updates; dry_run changes nothing)
// - delete: Delete a contact (search criteria)

import { autoDotenvx } from '../../bin/lib/dotenvx-loader.js';
autoDotenvx();

import { createDAVClient } from 'tsdav';
import { randomUUID } from 'crypto';
import { birthdayProperty, contactId, escapeText, foldLine, nameWords, parseBirthday, readContact, updateCard } from './vcard.js';

const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const entryJson = process.env.ENTRY_JSON || '{}';

let entry;
try {
  entry = JSON.parse(entryJson);
} catch (error) {
  console.log(JSON.stringify({ success: false, error: `Invalid ENTRY_JSON: ${error.message}` }));
  process.exit(1);
}

const action = entry.action || 'create';

// Build vCard string from contact data
function buildVCard(contact) {
  const lines = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `UID:${contact.id || randomUUID()}`,
  ];

  // Name fields
  const lastName = contact.last_name || '';
  const firstName = contact.first_name || '';
  lines.push(`N:${escapeText(lastName)};${escapeText(firstName)};;;`);

  if (contact.full_name) {
    lines.push(`FN:${escapeText(contact.full_name)}`);
  } else if (firstName || lastName) {
    lines.push(`FN:${escapeText(`${firstName} ${lastName}`.trim())}`);
  }

  if (contact.nickname) {
    lines.push(`NICKNAME:${escapeText(contact.nickname)}`);
  }

  // Organization
  if (contact.organization) {
    lines.push(`ORG:${contact.organization.split(';').map(escapeText).join(';')}`);
  }
  if (contact.job_title) {
    lines.push(`TITLE:${escapeText(contact.job_title)}`);
  }

  // Contact info - emails
  if (contact.email || contact.primary_email) {
    lines.push(`EMAIL;TYPE=INTERNET:${escapeText(contact.email || contact.primary_email)}`);
  }

  // Contact info - phones
  const phone = contact.phone || contact.primary_phone;
  if (phone) lines.push(`TEL;TYPE=WORK:${escapeText(phone)}`);
  if (contact.cell_phone && contact.cell_phone !== phone) lines.push(`TEL;TYPE=CELL:${escapeText(contact.cell_phone)}`);

  // Birthday (format: YYYY-MM-DD or YYYYMMDD)
  if (contact.birthday) {
    const { params, value } = birthdayProperty(parseBirthday(contact.birthday));
    lines.push(`BDAY${params}:${value}`);
  }

  // Address
  if (contact.location_city || contact.location_state || contact.location_country) {
    const parts = [contact.street, contact.location_city, contact.location_state, contact.postal_code, contact.location_country];
    lines.push(`ADR:;;${parts.map(part => escapeText(part || '')).join(';')}`);
  }

  // Notes
  if (contact.notes) {
    lines.push(`NOTE:${escapeText(contact.notes)}`);
  }

  lines.push('END:VCARD');
  return lines.flatMap(foldLine).join('\r\n');
}

// Get DAV client
async function getClient() {
  if (!config.apple_id || !config.app_password) {
    throw new Error('iCloud not configured: missing apple_id or app_password');
  }

  return createDAVClient({
    serverUrl: 'https://contacts.icloud.com',
    credentials: { username: config.apple_id, password: config.app_password },
    authMethod: 'Basic',
    defaultAccountType: 'carddav',
  });
}

const words = text => ` ${nameWords(text).join(' ')} `;

// Find vCard by search criteria (for update/delete): a contact's id, any of its
// emails, or its name. A whole name wins over names it is only a part of, and
// a part has to be whole words, so "Ann" is never taken for "Joanna".
async function findVCard(client, addressBook, search) {
  const vcards = await client.fetchVCards({ addressBook });
  const matches = [];
  const name = search.name?.trim().normalize('NFC').toLowerCase();
  const partial = [];

  for (const vcard of vcards) {
    if (!vcard.data) continue;

    const contact = readContact(vcard.data);
    const fullName = contact.full_name || '';
    const match = { vcard, fullName, email: contact.primary_email || '', uid: contactId(contact) };

    if (search.id) {
      if (match.uid === search.id) matches.push(match);
    } else if (search.email) {
      const email = search.email.trim().toLowerCase();
      if (contact.emails?.some(e => e.toLowerCase() === email)) matches.push(match);
    } else if (name) {
      if (fullName.normalize('NFC').toLowerCase() === name) matches.push(match);
      else if (words(name).trim() && words(fullName).includes(words(name))) partial.push(match);
    }
  }

  const found = matches.length > 0 ? matches : partial;
  if (found.length === 0) return null;
  // Several matches: return them all for disambiguation
  return found.length === 1 ? found[0] : { multiple: true, matches: found };
}

// Create a new contact
async function createContact(contact) {
  const client = await getClient();
  const addressBooks = await client.fetchAddressBooks();

  if (!addressBooks || addressBooks.length === 0) {
    throw new Error('No address books found');
  }

  const vCardString = buildVCard(contact);
  const filename = `${randomUUID()}.vcf`;

  const result = await client.createVCard({
    addressBook: addressBooks[0],
    filename,
    vCardString,
  });

  if (!result.ok) {
    throw new Error(`Failed to create contact: ${result.statusText}`);
  }

  return {
    success: true,
    message: `Created contact: ${contact.full_name || contact.first_name}`,
    id: contact.id
  };
}

// Update an existing contact: only the fields in updates change, and the rest of
// the card goes back as it came
async function updateContact({ search, updates, dry_run: dryRun = false, max_replaced_note: maxReplacedNote }) {
  const client = await getClient();
  const addressBooks = await client.fetchAddressBooks();

  if (!addressBooks || addressBooks.length === 0) {
    throw new Error('No address books found');
  }

  const found = await findVCard(client, addressBooks[0], search);

  if (!found) {
    throw new Error(`No contact found matching: ${JSON.stringify(search)}`);
  }

  if (found.multiple) {
    return {
      success: false,
      error: 'multiple_matches',
      needs_sync: false,
      message: 'Multiple contacts match. Please be more specific.',
      matches: found.matches.map(m => ({
        name: m.fullName,
        email: m.email || '(no email)',
        id: m.uid
      }))
    };
  }

  const { url, etag, data } = found.vcard;
  const { text, changes } = updateCard(data, updates, { maxReplacedNote });
  if (dryRun) {
    return { success: true, dry_run: true, message: `Would update contact: ${found.fullName}`, id: found.uid, changes, needs_sync: false };
  }

  if (Object.keys(changes).length === 0) {
    return {
      success: true,
      message: `No change: ${found.fullName} already has that`,
      id: found.uid,
      changes
    };
  }

  // Without the etag, the write would replace whatever is there by now.
  if (!etag) {
    throw new Error('iCloud gave no version for this contact, so a change made elsewhere could be lost. Nothing was changed.');
  }

  // No promise that trying again is safe: the name or email it was found by may
  // just have changed, and the same search could then land on another contact.
  const unsure = why => new Error(`${why} while updating ${found.fullName}, so check in iCloud whether the change was made before trying again. Today shows it only after the next contacts sync`, { cause: { changes } });
  let result;
  try {
    result = await client.updateVCard({ vCard: { url, data: text, etag } });
  } catch (error) {
    throw unsure(`Lost the connection (${error.message})`);
  }
  if (result.status >= 500) throw unsure(`iCloud answered ${result.status}`);

  if (result.status === 412) {
    throw new Error(`${found.fullName} was changed elsewhere at the same moment. Nothing was changed here; try again.`);
  }
  if (!result.ok) {
    throw new Error(`Failed to update contact: ${result.status} ${result.statusText}`.trim());
  }

  return {
    success: true,
    message: `Updated contact: ${found.fullName}`,
    id: found.uid,
    changes
  };
}

// Delete a contact
async function deleteContact(search) {
  const client = await getClient();
  const addressBooks = await client.fetchAddressBooks();

  if (!addressBooks || addressBooks.length === 0) {
    throw new Error('No address books found');
  }

  const found = await findVCard(client, addressBooks[0], search);

  if (!found) {
    throw new Error(`No contact found matching: ${JSON.stringify(search)}`);
  }

  if (found.multiple) {
    return {
      success: false,
      error: 'multiple_matches',
      needs_sync: false,
      message: 'Multiple contacts match. Please be more specific.',
      matches: found.matches.map(m => ({
        name: m.fullName,
        email: m.email || '(no email)',
        id: m.uid
      }))
    };
  }

  const result = await client.deleteVCard({
    vCard: {
      url: found.vcard.url,
      etag: found.vcard.etag,
    },
  });

  if (!result.ok) {
    throw new Error(`Failed to delete contact: ${result.statusText}`);
  }

  return {
    success: true,
    message: `Deleted contact: ${found.fullName}`
  };
}

// Main execution
async function main() {
  try {
    let result;

    switch (action) {
      case 'create':
        // entry contains the contact data directly
        result = await createContact(entry);
        break;
      case 'update':
        // entry contains { search, updates }, dry_run to see the change only, and
        // max_replaced_note to refuse replacing a longer note
        result = await updateContact(entry);
        break;
      case 'delete':
        // entry contains { search }
        result = await deleteContact(entry.search);
        break;
      default:
        throw new Error(`Unknown action: ${action}`);
    }

    console.log(JSON.stringify(result));

  } catch (error) {
    console.log(JSON.stringify({
      success: false,
      error: error.message,
      // What an update that may have gone through would have replaced
      ...(error.cause?.changes && { changes: error.cause.changes })
    }));
    process.exit(1);
  }
}

main();
