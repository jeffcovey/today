#!/usr/bin/env node

// Read conversations from Front using the Core API
// Input: Config via environment variables (PLUGIN_CONFIG as JSON)
// Output: JSON object with entries array
//
// Every read is a full one: the loader replaces this source's rows with what it
// returns, so a conversation that no longer matches (archived, trashed,
// snoozed, assigned to someone else) leaves the table. Reading only what
// changed can't show that. Front's `after:` filter goes by a conversation's
// messages and comments, and closing or reassigning one adds neither.

import path from 'path';
import Database from 'better-sqlite3';

const API_BASE = 'https://api2.frontapp.com';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const inboxIds = config.inbox_ids ? config.inbox_ids.split(',').map(s => s.trim()) : [];
const assigneeEmail = config.assignee || '';
const includeArchived = config.include_archived === true || config.include_archived === 'true';
const limit = config.limit || 100;
const apiToken = config.api_token;  // Injected by plugin-loader from encrypted env var

if (!apiToken) {
  console.error(JSON.stringify({
    error: 'Front API token not configured. Use "bin/today configure" to set up credentials.'
  }));
  process.exit(1);
}

// Cache for teammate ID lookup
let assigneeTeammateId = null;

async function fetchFromFront(endpoint) {
  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE}${endpoint}`;

  const response = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${apiToken}`,
      'Accept': 'application/json'
    }
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Front API error ${response.status}: ${text}`);
  }

  return response.json();
}

async function lookupTeammateId(email) {
  const data = await fetchFromFront('/teammates');
  const teammates = data._results || [];
  const teammate = teammates.find(t => t.email === email);
  return teammate?.id || null;
}

async function fetchConversations() {
  // Build search query
  let searchParts = [];

  // Status filter
  if (!includeArchived) {
    searchParts.push('is:open');
  }

  // Assignee filter - need to look up teammate ID from email
  if (assigneeEmail) {
    assigneeTeammateId = await lookupTeammateId(assigneeEmail);
    if (assigneeTeammateId) {
      searchParts.push(`assignee:${assigneeTeammateId}`);
    } else {
      console.error(JSON.stringify({
        error: `Assignee not found: ${assigneeEmail}`
      }));
      process.exit(1);
    }
  }

  const searchQuery = searchParts.join(' ');

  // Without a search, list each configured inbox, or everything
  let endpoints = ['/conversations'];
  if (searchQuery) {
    endpoints = [`/conversations/search/${encodeURIComponent(searchQuery)}`];
  } else if (inboxIds.length > 0) {
    endpoints = inboxIds.map(id => `/inboxes/${id}/conversations`);
  }

  // By id, since a conversation can be in more than one inbox
  const found = new Map();
  let more = false;
  for (const endpoint of endpoints) {
    const page = await fetchPages(endpoint);
    for (const conv of page.conversations) found.set(conv.id, conv);
    more = more || page.more;
  }

  return {
    conversations: [...found.values()].slice(0, limit),
    truncated: more || found.size > limit
  };
}

// Conversations from an endpoint, up to the limit, and whether it has more
async function fetchPages(firstEndpoint) {
  const conversations = [];
  let endpoint = firstEndpoint;
  let pageCount = 0;
  const maxPages = 10; // Safety limit

  while (endpoint && pageCount < maxPages && conversations.length < limit) {
    const data = await fetchFromFront(endpoint);

    // An empty list clears the source's rows, so don't take a reply without
    // one for it
    if (!Array.isArray(data._results)) {
      throw new Error('Front API reply has no list of conversations');
    }
    conversations.push(...data._results);

    // Check for next page
    endpoint = data._pagination?.next || null;
    pageCount++;
  }

  return { conversations, more: Boolean(endpoint) };
}

// Bodies from earlier syncs, by conversation id. A conversation's first message
// doesn't change, so each is fetched only until it has been stored.
function storedBodies() {
  const sourceId = process.env.SOURCE_ID || '';
  const dbPath = path.join(process.env.PROJECT_ROOT || process.cwd(), '.data', 'today.db');
  let db;
  try {
    db = new Database(dbPath, { readonly: true, timeout: 5000 });
    const rows = db.prepare('SELECT id, body FROM issues WHERE source = ? AND body IS NOT NULL').all(sourceId);
    return new Map(rows.map(row => [row.id.slice(sourceId.length + 1), row.body]));
  } catch {
    return new Map(); // No database yet: fetch them all
  } finally {
    db?.close();
  }
}

async function fetchFirstMessage(conversationId) {
  try {
    // Get the oldest message (last in reverse chronological list)
    const data = await fetchFromFront(`/conversations/${conversationId}/messages`);
    const messages = data._results || [];
    // Messages are newest first, so get the last one for the original message
    const firstMessage = messages[messages.length - 1];
    if (firstMessage) {
      const from = firstMessage.author?.email || firstMessage.recipients?.find(r => r.role === 'from')?.handle || null;
      let text = firstMessage.text || firstMessage.blurb || null;

      // Build body with "From:" header and truncated content
      let body = null;
      if (from || text) {
        const parts = [];
        if (from) {
          parts.push(`From: ${from}`);
        }
        if (text) {
          // Truncate to first 500 chars, cut at word boundary
          const maxLen = 500;
          if (text.length > maxLen) {
            const truncated = text.substring(0, maxLen);
            const lastSpace = truncated.lastIndexOf(' ');
            text = (lastSpace > 0 ? truncated.substring(0, lastSpace) : truncated) + '...';
          }
          parts.push(text);
        }
        body = parts.join('\n\n');
      }

      return { body, from };
    }
  } catch (e) {
    // Ignore errors fetching messages
  }
  return { body: null, from: null };
}

async function transformConversation(conv, bodies) {
  // Build metadata object
  const metadata = {};

  if (conv.assignee) {
    metadata.assignee = conv.assignee.email || conv.assignee.username;
  }

  if (conv.tags && conv.tags.length > 0) {
    metadata.tags = conv.tags.map(t => t.name);
  }

  if (conv.recipient) {
    metadata.recipient = conv.recipient.handle;
  }

  if (conv.status_category) {
    metadata.status_category = conv.status_category;
  }

  if (conv.last_message) {
    metadata.last_message_at = conv.last_message.created_at;
  }

  // The first message is the body
  const body = bodies.get(conv.id) ?? (await fetchFirstMessage(conv.id)).body;

  // Map Front status to open/closed
  // Front statuses: open, archived, deleted, spam
  // status_category: resolved, open, etc.
  let state = 'open';
  if (['archived', 'deleted', 'spam'].includes(conv.status) || conv.status_category === 'resolved') {
    state = 'closed';
  }

  // Build URL from conversation ID
  const url = `https://app.frontapp.com/open/${conv.id}`;

  // Convert Unix timestamp to ISO string
  const openedAt = conv.created_at
    ? new Date(conv.created_at * 1000).toISOString()
    : new Date().toISOString();

  return {
    id: conv.id,
    title: conv.subject || '(No subject)',
    state,
    opened_at: openedAt,
    url,
    body,
    metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
  };
}

// Main execution
try {
  const { conversations, truncated } = await fetchConversations();
  const bodies = storedBodies();
  const entries = await Promise.all(conversations.map(conv => transformConversation(conv, bodies)));

  console.log(JSON.stringify({
    entries,
    total: entries.length,
    metadata: truncated
      ? { warnings: [`Front has more matching conversations than the ${entries.length} synced (limit: ${limit})`] }
      : {}
  }));
} catch (error) {
  console.error(JSON.stringify({
    error: `Failed to fetch conversations: ${error.message}`
  }));
  process.exit(1);
}
