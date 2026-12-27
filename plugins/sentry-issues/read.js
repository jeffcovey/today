#!/usr/bin/env node

// Read issues from Sentry using the Sentry API
// Input: Config via environment variables (PLUGIN_CONFIG as JSON)
// Output: JSON object with entries array
//
// Every read lists the matching issues, up to `limit` and at most 100, and the
// loader replaces the stored ones with them. Issues seen since the last sync wouldn't be enough: one that
// was resolved no longer matches, so it isn't among them.

const API_BASE = 'https://sentry.io/api/0';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const organization = config.organization;
const project = config.project || '';
const query = config.query || 'is:unresolved';
const limit = config.limit || 100;
const authToken = config.auth_token;  // Injected by plugin-loader from encrypted env var

if (!authToken) {
  console.error(JSON.stringify({
    error: 'Sentry auth token not configured. Use "bin/today configure" to set up credentials.'
  }));
  process.exit(1);
}

if (!organization) {
  console.error(JSON.stringify({
    error: 'organization setting is required'
  }));
  process.exit(1);
}

async function fetchFromSentry(endpoint) {
  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE}${endpoint}`;

  const response = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${authToken}`,
      'Accept': 'application/json'
    }
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Sentry API error ${response.status}: ${text}`);
  }

  return response.json();
}

async function fetchIssues() {
  const params = new URLSearchParams();
  params.set('query', project ? `project:${project} ${query}` : query);
  params.set('limit', String(Math.min(limit, 100))); // Sentry max is 100
  params.set('sort', 'date');

  // TODO: Parse the Link header for cursor-based pagination if needed
  const issues = await fetchFromSentry(`/organizations/${organization}/issues/?${params}`);
  if (!Array.isArray(issues)) throw new Error('Sentry did not return a list of issues');
  return issues;
}

function transformIssue(issue) {
  // Build metadata object
  const metadata = {};

  if (issue.level) {
    metadata.level = issue.level;
  }

  if (issue.culprit) {
    metadata.culprit = issue.culprit;
  }

  if (issue.count) {
    metadata.count = issue.count;
  }

  if (issue.userCount) {
    metadata.userCount = issue.userCount;
  }

  if (issue.platform) {
    metadata.platform = issue.platform;
  }

  if (issue.lastSeen) {
    metadata.lastSeen = issue.lastSeen;
  }

  if (issue.project) {
    metadata.project = issue.project.slug || issue.project.name;
  }

  if (issue.shortId) {
    metadata.shortId = issue.shortId;
  }

  // Map Sentry status to open/closed
  // Sentry statuses: unresolved, resolved, ignored
  let state = 'open';
  if (issue.status === 'resolved' || issue.status === 'ignored') {
    state = 'closed';
  }

  // Use permalink if available, otherwise construct URL
  const url = issue.permalink || `https://sentry.io/organizations/${organization}/issues/${issue.id}/`;

  return {
    id: issue.id,
    title: issue.title || issue.metadata?.value || '(No title)',
    state,
    opened_at: issue.firstSeen || new Date().toISOString(),
    url,
    body: issue.culprit ? `${issue.culprit}\n\nLevel: ${issue.level || 'unknown'}\nEvents: ${issue.count || 0}\nUsers: ${issue.userCount || 0}` : null,
    metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
  };
}

// Main execution
try {
  const entries = (await fetchIssues()).map(transformIssue);
  console.log(JSON.stringify({ entries, total: entries.length, incremental: false }));
} catch (error) {
  console.error(JSON.stringify({
    error: `Failed to fetch issues: ${error.message}`
  }));
  process.exit(1);
}
