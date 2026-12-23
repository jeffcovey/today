/**
 * Web Server Task Toggle Tests
 *
 * Tests the /task/toggle, /task/edit and /task/postpone endpoints.
 * Requires the web server to be running on localhost:3001 with VAULT_PATH=test/fixtures.
 */

import { jest } from '@jest/globals';
import fs from 'fs/promises';
import path from 'path';

// Test configuration
const BASE_URL = 'http://localhost:3001';
const VAULT_PATH = 'test/fixtures'; // Tests expect server to use this as VAULT_PATH
const TEST_FILE = 'task-toggle-fixture.md';
const TEST_FILE_PATH = path.join(VAULT_PATH, TEST_FILE);
const TEST_LINE = 8; // "Test task for toggle testing" - stable fixture line
const RECUR_TAG_LINE = 10; // recurring task with a #tag between the 🔁 rule and the ⏳ date
const RECUR_START_LINE = 11; // recurring task with a 🛫 start date immediately after the rule
const RECUR_WHEN_DONE_DUE_LINE = 12; // recurring "when done" task with both ⏳ and 📅

// Original fixture content for reset
const FIXTURE_CONTENT = `# Test Tasks

This file is used by web-server-tasks.test.js for testing task toggle functionality.
Do not modify manually.

## Tasks

- [ ] Test task for toggle testing #test ⏳ 2099-12-31 ➕ 2025-01-01
- [ ] Another test task #test
- [ ] Recurring with tag before date 🔁 every 6 months when done #test ⏳ 2099-01-01 ➕ 2025-01-01
- [ ] Recurring with start date after rule 🔁 every week 🛫 2099-01-01 ⏳ 2099-01-08 ➕ 2025-01-01
- [ ] Recurring when done with due date 🔁 every 6 weeks when done ⏳ 2025-06-01 📅 2025-04-20 ➕ 2025-01-01
`;

// Reset fixture to clean state
async function resetFixture() {
  await fs.writeFile(TEST_FILE_PATH, FIXTURE_CONTENT, 'utf-8');
}

// Helper to get session cookie
let sessionCookie = null;

async function login() {
  if (sessionCookie) return sessionCookie;

  // Try to read existing cookie from file first (Netscape cookie format)
  try {
    const cookieContent = await fs.readFile('/tmp/cookies.txt', 'utf-8');
    // Netscape format: domain\tflag\tpath\tsecure\texpiration\tname\tvalue
    const match = cookieContent.match(/connect\.sid\t(\S+)$/m);
    if (match) {
      sessionCookie = `connect.sid=${match[1]}`;
      return sessionCookie;
    }
  } catch {
    // Fall through to login
  }

  // Read password from log file
  try {
    const logContent = await fs.readFile('/tmp/web-server.log', 'utf-8');
    const passwordMatch = logContent.match(/Password: (.+)/);
    if (!passwordMatch) throw new Error('Could not find password in log');

    const password = passwordMatch[1].trim();

    const response = await fetch(`${BASE_URL}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `username=admin&password=${encodeURIComponent(password)}`,
      redirect: 'manual'
    });

    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      sessionCookie = setCookie.split(';')[0];
    }
    return sessionCookie;
  } catch (error) {
    console.error('Login failed:', error.message);
    return null;
  }
}

async function fetchWithAuth(url, options = {}) {
  const cookie = await login();
  return fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      'Cookie': cookie
    }
  });
}

// Helper to read task line from file
async function readTaskLine(lineNumber) {
  const content = await fs.readFile(TEST_FILE_PATH, 'utf-8');
  const lines = content.split('\n');
  return lines[lineNumber - 1];
}

// Helper to check if server is running with correct VAULT_PATH
async function isServerConfiguredForTests() {
  try {
    const response = await fetch(BASE_URL, { method: 'HEAD' });
    if (response.status >= 500) return false;

    // Try to access test fixture - if server uses wrong VAULT_PATH, this will fail
    const cookie = await login();
    const testResponse = await fetch(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookie },
      body: JSON.stringify({ filePath: TEST_FILE, lineNumber: TEST_LINE, completed: false }),
      redirect: 'manual'
    });
    // A redirect means auth failed (sent to login page)
    if (testResponse.status >= 300 && testResponse.status < 400) return false;
    // Non-JSON response means we hit the login page or something unexpected
    const contentType = testResponse.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) return false;
    // 400 "Not a task line" or 200 means file was found; 400 "file not found" means wrong VAULT_PATH
    const result = await testResponse.json().catch(() => ({}));
    return testResponse.ok || (testResponse.status === 400 && result.error !== 'File not found');
  } catch {
    return false;
  }
}

describe('Task Toggle API', () => {
  beforeAll(async () => {
    await resetFixture();
    const configured = await isServerConfiguredForTests();
    if (!configured) {
      console.warn('Web server not running or not configured for tests - skipping');
      console.warn('Start server with: VAULT_PATH=test/fixtures bin/web-server');
    }
  });

  beforeEach(async () => {
    // Reset fixture to clean state before each test
    await resetFixture();
  });

  describe('POST /task/toggle', () => {
    test('should complete a task and update file', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      // First ensure task is unchecked
      await fetchWithAuth(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          completed: false
        })
      });

      // Now complete the task
      const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          completed: true
        })
      });

      expect(response.ok).toBe(true);

      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.updatedLine).toMatch(/- \[x\]/);
      expect(result.updatedLine).toContain('✅');

      // Verify file was updated
      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/- \[x\]/);
      expect(taskLine).toContain('✅');
    });

    test('should uncomplete a task and update file', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      // First ensure task is checked
      await fetchWithAuth(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          completed: true
        })
      });

      // Now uncomplete the task
      const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          completed: false
        })
      });

      expect(response.ok).toBe(true);

      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.updatedLine).toMatch(/- \[ \]/);
      expect(result.updatedLine).not.toContain('✅');

      // Verify file was updated
      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/- \[ \]/);
      expect(taskLine).not.toContain('✅');
    });

    test('should return 400 for missing parameters', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          completed: true
          // Missing filePath and lineNumber
        })
      });

      expect(response.status).toBe(400);
    });

    test('should return 400 for non-task line', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: 1, // Line 1 is a heading, not a task
          completed: true
        })
      });

      expect(response.status).toBe(400);
      const result = await response.json();
      expect(result.error).toBe('Not a task line');
    });

    test('should require authentication', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetch(`${BASE_URL}/task/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          completed: true
        }),
        redirect: 'manual' // Don't follow redirects
        // No auth cookie
      });

      // Should redirect to login or return 401/403
      // 302 = redirect to login, 401 = unauthorized, 403 = forbidden
      expect([302, 401, 403]).toContain(response.status);
    });
  });
});

describe('Task Toggle - Edge Cases', () => {
  beforeEach(async () => {
    await resetFixture();
  });

  test('should handle tasks with multiple spaces before completion date', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    // Complete the task (which adds completion date)
    await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        completed: true
      })
    });

    // Uncomplete it - should handle any whitespace before ✅
    const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        completed: false
      })
    });

    const result = await response.json();
    expect(result.success).toBe(true);
    expect(result.updatedLine).not.toContain('✅');
  });

  test('should preserve task metadata when toggling', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    // Get original line
    const originalLine = await readTaskLine(TEST_LINE);
    const hasScheduledDate = originalLine.includes('⏳');
    const hasCreatedDate = originalLine.includes('➕');
    const hasPriority = originalLine.includes('⏫') || originalLine.includes('🔼');

    // Toggle complete
    await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        completed: true
      })
    });

    // Toggle back
    const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        completed: false
      })
    });

    const result = await response.json();

    // Verify metadata was preserved
    if (hasScheduledDate) expect(result.updatedLine).toContain('⏳');
    if (hasCreatedDate) expect(result.updatedLine).toContain('➕');
    if (hasPriority) expect(result.updatedLine).toMatch(/⏫|🔼/);
  });

  // Regression: a #tag placed between the 🔁 rule and the date used to get
  // swept into the recurrence pattern, breaking parsing so no new occurrence
  // was created. See issue #358.
  test('should regenerate a recurring task with a #tag between the rule and the date', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    // Complete the recurring task
    const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: RECUR_TAG_LINE,
        completed: true
      })
    });

    expect(response.ok).toBe(true);
    const result = await response.json();
    expect(result.success).toBe(true);
    expect(result.updatedLine).toMatch(/- \[x\]/);

    // The file should now contain BOTH the completed occurrence and a freshly
    // generated, unchecked next occurrence.
    const content = await fs.readFile(TEST_FILE_PATH, 'utf-8');
    const lines = content.split('\n');
    const matching = lines.filter(l => l.includes('Recurring with tag before date'));
    const completed = matching.filter(l => /- \[x\]/.test(l));
    const regenerated = matching.filter(l => /- \[ \]/.test(l));

    expect(completed).toHaveLength(1);
    expect(regenerated).toHaveLength(1);
    expect(regenerated[0]).toContain('🔁 every 6 months');
    expect(regenerated[0]).toContain('⏳');
    expect(regenerated[0]).not.toContain('✅');
  });

  // Regression: a 🛫 start-date token immediately after the 🔁 rule used to be
  // swept into the recurrence pattern (🛫 is a date token but wasn't a stop),
  // breaking parsing so no new occurrence was created. See issue #358.
  test('should regenerate a recurring task with a 🛫 start date after the rule', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: RECUR_START_LINE,
        completed: true
      })
    });

    expect(response.ok).toBe(true);
    const result = await response.json();
    expect(result.success).toBe(true);
    expect(result.updatedLine).toMatch(/- \[x\]/);

    const content = await fs.readFile(TEST_FILE_PATH, 'utf-8');
    const lines = content.split('\n');
    const matching = lines.filter(l => l.includes('Recurring with start date after rule'));
    const regenerated = matching.filter(l => /- \[ \]/.test(l));

    expect(matching.filter(l => /- \[x\]/.test(l))).toHaveLength(1);
    expect(regenerated).toHaveLength(1);
    expect(regenerated[0]).toContain('🔁 every week');
    expect(regenerated[0]).not.toContain('✅');
  });

  // Regression: "when done" recurrences that have both ⏳ and 📅 were advancing
  // ⏳ correctly but leaving 📅 at the original (today's) date, causing the new
  // instance to surface immediately in today's task list. See issue #616.
  test('should advance 📅 on a "when done" recurring task that has both ⏳ and 📅', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    const response = await fetchWithAuth(`${BASE_URL}/task/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: RECUR_WHEN_DONE_DUE_LINE,
        completed: true
      })
    });

    expect(response.ok).toBe(true);
    const result = await response.json();
    expect(result.success).toBe(true);

    const content = await fs.readFile(TEST_FILE_PATH, 'utf-8');
    const lines = content.split('\n');
    const matching = lines.filter(l => l.includes('Recurring when done with due date'));
    const regenerated = matching.filter(l => /- \[ \]/.test(l));

    expect(matching.filter(l => /- \[x\]/.test(l))).toHaveLength(1);
    expect(regenerated).toHaveLength(1);

    // Both ⏳ and 📅 must be advanced — neither may be the old fixture date
    expect(regenerated[0]).not.toMatch(/📅 2025-04-20/);
    expect(regenerated[0]).not.toMatch(/⏳ 2025-06-01/);
    // 📅 and ⏳ should match each other (6 weeks from completion date)
    const scheduledMatch = regenerated[0].match(/⏳ (\d{4}-\d{2}-\d{2})/);
    const dueMatch = regenerated[0].match(/📅 (\d{4}-\d{2}-\d{2})/);
    expect(scheduledMatch).not.toBeNull();
    expect(dueMatch).not.toBeNull();
    expect(scheduledMatch[1]).toBe(dueMatch[1]);
  });
});

describe('Task Edit API', () => {
  beforeEach(async () => {
    await resetFixture();
  });

  describe('POST /task/edit', () => {
    test('should update task title', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Updated task title',
          completed: false
        })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.updatedLine).toContain('Updated task title');

      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toContain('Updated task title');
    });

    test('should set priority', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Test task for toggle testing',
          priority: 'high',
          completed: false
        })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result.updatedLine).toContain('⏫');

      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toContain('⏫');
    });

    test('should set due date', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Test task for toggle testing',
          dueDate: '2099-06-15',
          completed: false
        })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result.updatedLine).toContain('📅 2099-06-15');

      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toContain('📅 2099-06-15');
    });

    test('should mark task as completed', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Test task for toggle testing',
          completed: true
        })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result.updatedLine).toMatch(/- \[x\]/);
      expect(result.updatedLine).toContain('✅');

      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/- \[x\]/);
    });

    test('should preserve creation date when editing', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Updated title',
          completed: false
        })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      // Original fixture has ➕ 2025-01-01
      expect(result.updatedLine).toContain('➕ 2025-01-01');
    });

    test('should preserve recurrence without duplicating a tag when editing a recurring task with #tag before date', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: RECUR_TAG_LINE,
          title: 'Recurring with tag before date (edited)',
          scheduledDate: '2099-01-01',
          tags: ['#test'],
          completed: false
        })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.updatedLine).toContain('🔁 every 6 months when done');
      expect(result.updatedLine.match(/#test/g)).toHaveLength(1);

      const taskLine = await readTaskLine(RECUR_TAG_LINE);
      expect(taskLine).toContain('🔁 every 6 months when done');
      expect(taskLine.match(/#test/g)).toHaveLength(1);
    });

    test('should return 400 for missing title', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: '',
          completed: false
        })
      });

      expect(response.status).toBe(400);
      const result = await response.json();
      expect(result.error).toContain('title');
    });

    test('should return 400 for missing filePath', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lineNumber: TEST_LINE,
          title: 'Some title',
          completed: false
        })
      });

      expect(response.status).toBe(400);
    });

    test('should require authentication', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetch(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Some title',
          completed: false
        }),
        redirect: 'manual'
      });

      expect([302, 401, 403]).toContain(response.status);
    });

    // Issue #800: Todo, In Progress, Completed and Canceled
    async function editStatus(status, extra = {}) {
      return fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Test task for toggle testing',
          status,
          ...extra
        })
      });
    }

    test('should set In Progress with no closing date', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await editStatus('in_progress');
      expect(response.ok).toBe(true);

      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/^- \[\/\] Test task for toggle testing/);
      expect(taskLine).not.toContain('✅');
      expect(taskLine).not.toContain('❌');
    });

    test('should set Canceled with a cancelled date, then edit the canceled task', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      expect((await editStatus('cancelled')).ok).toBe(true);
      let taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/^- \[-\] Test task for toggle testing/);
      const cancelledDate = taskLine.match(/❌ (\d{4}-\d{2}-\d{2})/)[1];

      // Saving again keeps the canceled task's date (it used to be refused as "Not a task line")
      expect((await editStatus('cancelled', { priority: 'high' })).ok).toBe(true);
      taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toContain(`❌ ${cancelledDate}`);
      expect(taskLine.match(/❌/g)).toHaveLength(1);
      expect(taskLine).toContain('⏫');
    });

    test('should drop the done date when moving from Completed to Todo', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      expect((await editStatus('done')).ok).toBe(true);
      expect(await readTaskLine(TEST_LINE)).toMatch(/^- \[x\] .*✅ \d{4}-\d{2}-\d{2}$/);

      expect((await editStatus('todo')).ok).toBe(true);
      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/^- \[ \] /);
      expect(taskLine).not.toContain('✅');
    });

    test('should keep a canceled task canceled when an older tab sends only completed: false', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      expect((await editStatus('cancelled')).ok).toBe(true);
      const cancelledLine = await readTaskLine(TEST_LINE);

      const response = await fetchWithAuth(`${BASE_URL}/task/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: TEST_FILE,
          lineNumber: TEST_LINE,
          title: 'Test task for toggle testing',
          completed: false
        })
      });
      expect(response.ok).toBe(true);
      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toMatch(/^- \[-\] /);
      expect(taskLine).toContain(cancelledLine.match(/❌ \d{4}-\d{2}-\d{2}/)[0]);
    });

    test('should refuse an unknown status', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await editStatus('paused');
      expect(response.status).toBe(400);
      expect(await readTaskLine(TEST_LINE)).toMatch(/^- \[ \] Test task for toggle testing/);
    });
  });
});

describe('Task Postpone API', () => {
  const UNDATED_LINE = 9; // "Another test task" - no scheduled or due date

  beforeEach(async () => {
    await resetFixture();
  });

  describe('POST /task/postpone', () => {
    test('should push a future scheduled date out one day', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/postpone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: TEST_FILE, lineNumber: TEST_LINE })
      });

      expect(response.ok).toBe(true);
      const result = await response.json();
      expect(result.success).toBe(true);
      expect(result.scheduledDate).toBe('2100-01-01');

      const taskLine = await readTaskLine(TEST_LINE);
      expect(taskLine).toBe('- [ ] Test task for toggle testing #test ⏳ 2100-01-01 ➕ 2025-01-01');
    });

    test('should reject a task with no scheduled or due date', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const before = await readTaskLine(UNDATED_LINE);
      const response = await fetchWithAuth(`${BASE_URL}/task/postpone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: TEST_FILE, lineNumber: UNDATED_LINE })
      });

      expect(response.status).toBe(400);
      expect(await readTaskLine(UNDATED_LINE)).toBe(before);
    });

    test('should return 400 for missing parameters', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/postpone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: TEST_FILE })
      });

      expect(response.status).toBe(400);
    });

    test('should reject paths outside the vault, including sibling-prefix paths', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetchWithAuth(`${BASE_URL}/task/postpone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: '../fixtures-private/task.md', lineNumber: 1 })
      });

      expect(response.status).toBe(403);
    });

    test('should require authentication', async () => {
      const running = await isServerConfiguredForTests();
      if (!running) return;

      const response = await fetch(`${BASE_URL}/task/postpone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: TEST_FILE, lineNumber: TEST_LINE }),
        redirect: 'manual'
      });

      expect([302, 401, 403]).toContain(response.status);
    });
  });
});

describe('Task Detail Page - Date Display', () => {
  // Task ID for the fixture task (format: markdown-tasks/local:vault/relpath:lineNumber)
  const TASK_ID = `markdown-tasks/local:vault/${TEST_FILE}:${TEST_LINE}`;

  beforeEach(async () => {
    await resetFixture();
  });

  test('should show updated due date in edit form after saving', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    // Edit the task to set a new due date
    const editResp = await fetchWithAuth(`${BASE_URL}/task/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        title: 'Test task for toggle testing',
        dueDate: '2099-11-30',
        completed: false
      })
    });
    expect(editResp.ok).toBe(true);

    // Fetch the task detail page and verify it shows the new due date
    const detailResp = await fetchWithAuth(`${BASE_URL}/task/${encodeURIComponent(TASK_ID)}`);
    expect(detailResp.ok).toBe(true);
    const html = await detailResp.text();
    expect(html).toContain('2099-11-30');
  });

  test('should show updated scheduled date in edit form after saving', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    // Edit the task to set a new scheduled date
    const editResp = await fetchWithAuth(`${BASE_URL}/task/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        title: 'Test task for toggle testing',
        scheduledDate: '2099-10-15',
        completed: false
      })
    });
    expect(editResp.ok).toBe(true);

    // Fetch the task detail page and verify it shows the new scheduled date
    const detailResp = await fetchWithAuth(`${BASE_URL}/task/${encodeURIComponent(TASK_ID)}`);
    expect(detailResp.ok).toBe(true);
    const html = await detailResp.text();
    expect(html).toContain('2099-10-15');
  });

  test('should show updated start date in edit form after saving', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    // Edit the task to set a new start date
    const editResp = await fetchWithAuth(`${BASE_URL}/task/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        title: 'Test task for toggle testing',
        startDate: '2099-09-01',
        completed: false
      })
    });
    expect(editResp.ok).toBe(true);

    // Fetch the task detail page and verify it shows the new start date
    const detailResp = await fetchWithAuth(`${BASE_URL}/task/${encodeURIComponent(TASK_ID)}`);
    expect(detailResp.ok).toBe(true);
    const html = await detailResp.text();
    expect(html).toContain('2099-09-01');
  });

  test('should start the status picker on the task\'s state in the file', async () => {
    const running = await isServerConfiguredForTests();
    if (!running) return;

    const editResp = await fetchWithAuth(`${BASE_URL}/task/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filePath: TEST_FILE,
        lineNumber: TEST_LINE,
        title: 'Test task for toggle testing',
        status: 'in_progress'
      })
    });
    expect(editResp.ok).toBe(true);

    const detailResp = await fetchWithAuth(`${BASE_URL}/task/${encodeURIComponent(TASK_ID)}`);
    expect(detailResp.ok).toBe(true);
    const html = await detailResp.text();
    expect(html).toMatch(/id="taskStatus-in_progress" value="in_progress" autocomplete="off" checked/);
    expect(html).not.toMatch(/id="taskStatus-todo" value="todo" autocomplete="off" checked/);
  });
});
