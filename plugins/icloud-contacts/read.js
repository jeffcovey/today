#!/usr/bin/env node

// Sync contacts from iCloud CardDAV to contacts table
// Input: Config via environment variables (PLUGIN_CONFIG as JSON)
// Output: JSON object with entries and metadata

import { autoDotenvx } from '../../bin/lib/dotenvx-loader.js';
autoDotenvx();

import { createDAVClient } from 'tsdav';
import { contactId, readContact } from './vcard.js';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');

// Sync from iCloud
async function synciCloudContacts() {
  if (!config.apple_id || !config.app_password) {
    return {
      error: 'iCloud not configured',
      message: 'Configure apple_id and app_password'
    };
  }

  // Create DAV client
  const client = await createDAVClient({
    serverUrl: 'https://contacts.icloud.com',
    credentials: { username: config.apple_id, password: config.app_password },
    authMethod: 'Basic',
    defaultAccountType: 'carddav',
  });

  // Fetch address books
  const addressBooks = await client.fetchAddressBooks();
  if (!addressBooks || addressBooks.length === 0) {
    return { error: 'No address books found' };
  }

  // Fetch vCards from the first (default) address book
  const vcards = await client.fetchVCards({
    addressBook: addressBooks[0],
  });

  if (!vcards || vcards.length === 0) {
    return { error: 'No contacts found in address book' };
  }

  // Parse vCards
  const contacts = [];
  for (const vcard of vcards) {
    if (vcard.data) {
      const contact = readContact(vcard.data);
      if (contact.full_name) {
        // Generate ID if not provided
        contact.id = contactId(contact);

        // Store all emails, phones, and address as metadata
        if (contact.emails || contact.phones || contact.street) {
          const meta = {
            emails: contact.emails || [],
            phones: contact.phones || [],
          };
          if (contact.street) meta.street = contact.street;
          if (contact.postal_code) meta.postal_code = contact.postal_code;
          contact.metadata = JSON.stringify(meta);
        }

        // Clean up temporary arrays
        delete contact.emails;
        delete contact.phones;

        contacts.push(contact);
      }
    }
  }

  return { contacts, count: contacts.length };
}

// Main execution
async function main() {
  try {
    const result = await synciCloudContacts();

    if (result.error) {
      console.log(JSON.stringify({
        entries: [],
        metadata: { error: result.error, message: result.message }
      }));
      process.exit(0);
    }

    console.log(JSON.stringify({
      entries: result.contacts,
      metadata: {
        synced: result.count,
        sync_time: new Date().toISOString()
      }
    }));

  } catch (error) {
    console.log(JSON.stringify({
      entries: [],
      metadata: { error: 'Unexpected error', message: error.message }
    }));
    process.exit(1);
  }
}

main();
