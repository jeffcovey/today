import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  shouldNotify,
  reportHeadline,
  roleDisplayName,
  pushoverUnconfigured,
  notifyStatusesProblem,
  HEADLINE_LIMIT,
  loadPushoverKeys,
  planUrl,
  notifyRoleReport,
  DEFAULT_NOTIFY_STATUSES
} from '../plugins/roles/notify.js';

// plans_directory is absolute so that rolePlanDirectory never falls back to
// VAULT_PATH from the environment: these tests must pass however it is set.
function makeConfig(roles = {}, plansDirectory = '/vault/plans') {
  return {
    plugins: {
      roles: { default: { enabled: true, ...roles } },
      'markdown-plans': { default: { enabled: true, plans_directory: plansDirectory } }
    }
  };
}

const config = makeConfig();
const urlOptions = { base: 'https://today.example.com', vaultPath: '/vault' };

describe('shouldNotify', () => {
  it('notifies for the chief when it needs attention or is blocked', () => {
    expect(DEFAULT_NOTIFY_STATUSES).toEqual(['needs-attention', 'blocked']);
    expect(shouldNotify('chief-of-staff', 'needs-attention', config)).toBe(true);
    expect(shouldNotify('chief-of-staff', 'blocked', config)).toBe(true);
  });

  it('stays quiet for OK, quiet and unstated statuses', () => {
    expect(shouldNotify('chief-of-staff', 'ok', config)).toBe(false);
    expect(shouldNotify('chief-of-staff', 'quiet', config)).toBe(false);
    expect(shouldNotify('chief-of-staff', undefined, config)).toBe(false);
  });

  it('never notifies for other roles', () => {
    expect(shouldNotify('innkeeper', 'needs-attention', config)).toBe(false);
  });

  it('follows the configured chief and statuses', () => {
    const custom = makeConfig({ chief_role: 'boss', notify_statuses: ['ok'] });
    expect(shouldNotify('boss', 'ok', custom)).toBe(true);
    expect(shouldNotify('boss', 'needs-attention', custom)).toBe(false);
    expect(shouldNotify('chief-of-staff', 'ok', custom)).toBe(false);
  });

  it('can be turned off with an empty list', () => {
    expect(shouldNotify('chief-of-staff', 'needs-attention', makeConfig({ notify_statuses: [] }))).toBe(false);
  });

  it('reads settings from the enabled source, not one without enabled = true', () => {
    const twoSources = {
      plugins: {
        roles: {
          stale: { notify_statuses: ['needs-attention'] },
          default: { enabled: true, notify_statuses: [] }
        }
      }
    };
    expect(shouldNotify('chief-of-staff', 'needs-attention', twoSources)).toBe(false);
  });
});

describe('reportHeadline', () => {
  it('uses the bold headline without its markdown', () => {
    const text = '**Reply to [Sam](https://example.com/booking) and cancel `R-0000`.**\n\n1. Reply to Sam\n\n> [!info]- Details';
    expect(reportHeadline(text)).toBe('Reply to Sam and cancel R-0000.');
  });

  it('falls back to the first line when there is no bold headline', () => {
    expect(reportHeadline('\nPlain first line\nsecond')).toBe('Plain first line');
  });

  it('strips line prefixes and single emphasis from a fallback line', () => {
    expect(reportHeadline('> [!warning]- Pay the *water* bill')).toBe('Pay the water bill');
    expect(reportHeadline('## Heading line')).toBe('Heading line');
    expect(reportHeadline('- [ ] Water the _ferns_')).toBe('Water the ferns');
    expect(reportHeadline('1. First item')).toBe('1. First item');
    expect(reportHeadline('2026. A year in review')).toBe('2026. A year in review');
  });

  it('takes the first line even when only part of it is bold', () => {
    expect(reportHeadline('**Reply to Sam** by noon.\n\n**Innkeeper**\n1. x')).toBe('Reply to Sam by noon.');
  });

  it('skips a line of nothing but markup', () => {
    expect(reportHeadline('> [!warning]-\n> Pay the bill today')).toBe('Pay the bill today');
  });

  it('skips rules and comments before the headline, and trims indented lines', () => {
    expect(reportHeadline('---\n**Head**')).toBe('Head');
    expect(reportHeadline('* * *\n**Head**')).toBe('Head');
    expect(reportHeadline('<!-- c -->\n**Head**')).toBe('Head');
    expect(reportHeadline('<!--\nnote\n-->\n**Head**')).toBe('Head');
    // A line that starts with <!-- is a raw HTML block, which never supplies the headline.
    expect(reportHeadline('<!-- a --> Pay the bill <!-- b -->\nsecond')).toBe('second');
    expect(reportHeadline('Head <!-- a --> Pay the bill <!-- b -->')).toBe('Head  Pay the bill');
    // The whole line is a raw HTML block, which never supplies the headline.
    expect(reportHeadline('<!-- c --> **Head**')).toBe('');
    expect(reportHeadline('**Head**\n<!-- unclosed\nnote')).toBe('Head');
  });

  it('keeps an unclosed comment marker that does not start a line as text', () => {
    expect(reportHeadline('Escalate: R-0000 <!-- see below\nPay the bill')).toBe('Escalate: R-0000 <!-- see below');
    expect(reportHeadline('Fix the `<!--` parser today\nmore')).toBe('Fix the <!-- parser today');
    expect(reportHeadline('`<!--` is bad')).toBe('<!-- is bad');
  });

  it('never pairs a stray marker with a later comment', () => {
    expect(reportHeadline('Fix the `<!--` parser today\n\n<!-- note -->\nmore')).toBe('Fix the <!-- parser today');
    expect(reportHeadline('Escalate: R-0000 <!-- see below\n\nPay the bill\n<!-- x -->')).toBe('Escalate: R-0000 <!-- see below');
    expect(reportHeadline('`<!--` is bad\n<!-- x -->')).toBe('<!-- is bad');
    expect(reportHeadline('**Fix the `<!--` parser before guests arrive.**\n\n1. Strip `-->` too'))
      .toBe('Fix the <!-- parser before guests arrive.');
  });

  it('reads comments, code spans and fences as the page does', () => {
    expect(reportHeadline('<!-- status: `ok` -->\n**Head**\n1. item')).toBe('Head');
    // The first block ends at its "-->" line, so "b" starts a paragraph, as on the page.
    expect(reportHeadline('<!--\na\n--> <!--\nb\n-->\n**Head**')).toBe('b');
    expect(reportHeadline('**Head** <!-- note\nspans -->\nmore')).toBe('Head');
    // The plan stores the entry trimmed: this opens an unclosed fence there, so the page shows
    // the rest as a code block, which never supplies a headline.
    expect(reportHeadline('    ```\n\n**Head**')).toBe('');
    expect(reportHeadline('    Pay the bill\nmore')).toBe('Pay the bill');
    expect(reportHeadline('Pay the bill<br>today')).toBe('Pay the bill');
    expect(reportHeadline('a<br class="x">b')).toBe('a');
    expect(reportHeadline('0. Check in')).toBe('0. Check in');
    expect(reportHeadline('R&amp;D &lt;now&gt; `a&amp;b`')).toBe('R&D <now> a&amp;b');
    expect(reportHeadline('Wait &mdash; &Lt;no&gt; &frac12; &Foo;')).toBe('Wait \u2014 \u226Ano> \u00bd &Foo;');
    expect(reportHeadline('R&AMP;D &LT;x&GT;')).toBe('R&D <x>');
    expect(reportHeadline('a<br-x>b')).toBe('ab');
    expect(reportHeadline('c<br title="x>y">d')).toBe('c');
    expect(reportHeadline('a</div>b')).toBe('ab');
    expect(reportHeadline('</div>Alert\n\nNext')).toBe('Next');
    expect(reportHeadline('a <textarea>b')).toBe('a b');
    expect(reportHeadline('x <script>y</script> z')).toBe('x  z');
    expect(reportHeadline('<details><summary>Open me</summary>body</details>\n\nNext')).toBe('Next');
    expect(reportHeadline('Head<div>tail</div>')).toBe('Head');
    expect(reportHeadline('Pay<p>today')).toBe('Pay');
    expect(reportHeadline('a <span hidden>x</span>b <span style="display: none">y</span>c')).toBe('a b c');
    expect(reportHeadline('a <noscript>x</noscript>b')).toBe('a b');
  });

  it('ignores fenced code and treats <!--> as a whole comment', () => {
    expect(reportHeadline('```\n<!--\n```\n**Head**')).toBe('Head');
    expect(reportHeadline('<!-->\n**Head**')).toBe('Head');
    expect(reportHeadline('  - [ ] indented ask')).toBe('indented ask');
  });

  it('shows wikilinks and embeds as the page does', () => {
    expect(reportHeadline('**Review [[projects/Garden]] today**')).toBe('Review Garden today');
    expect(reportHeadline('[[Taxes#Q4]] due')).toBe('Taxes due');
    expect(reportHeadline('![[chart.png]] Pay it')).toBe('Pay it');
  });

  it('strips a callout marker only on a blockquote\'s first line', () => {
    expect(reportHeadline('[!] Pay the water bill')).toBe('[!] Pay the water bill');
    expect(reportHeadline('[!note] literal text')).toBe('[!note] literal text');
    expect(reportHeadline('> [!note]- Title\n> body')).toBe('Title');
    // A callout with no title shows its type; a collapsed one hides its body.
    expect(reportHeadline('> [!warning]-\n>\n> secret body')).toBe('Warning');
    // An unknown type is not a callout, so the page shows it as written.
    expect(reportHeadline('> [!nope] text')).toBe('[!nope] text');
  });

  it('shows tags as the page does', () => {
    expect(reportHeadline('Mow the lawn #topic/foo')).toBe('Mow the lawn');
    expect(reportHeadline('Mow #topic/lawn today')).toBe('Mow 🌾 today');
  });

  it('never splits an emoji when cutting, and marks the cut', () => {
    const family = '👨‍👩‍👧';
    expect(reportHeadline('a'.repeat(997) + family + 'bbb')).toBe('a'.repeat(997) + '…');
    expect(reportHeadline('a'.repeat(990) + family + 'b'.repeat(10))).toBe('a'.repeat(990) + family + 'bbbb…');
  });

  it('holds a long headline to the limit in code points', () => {
    for (const text of ['e\u0301'.repeat(1000), 'a'.repeat(970) + '🇺🇸'.repeat(30), 'x'.repeat(1990)]) {
      const headline = reportHeadline(text);
      expect(Array.from(headline).length).toBeLessThanOrEqual(HEADLINE_LIMIT);
      expect(headline.endsWith('…')).toBe(true);
    }
    expect(reportHeadline('a'.repeat(HEADLINE_LIMIT))).toBe('a'.repeat(HEADLINE_LIMIT));
  });

  it('reads a callout marker only at the start of a paragraph', () => {
    expect(reportHeadline('> ## [!note] Title')).toBe('[!note] Title');
  });

  it('keeps the text of wikilinks', () => {
    expect(reportHeadline('**Prep [[Guest Room|the guest room]] and [[Garden]] today.**'))
      .toBe('Prep the guest room and Garden today.');
  });

  it('cuts before an emoji that would pass the limit', () => {
    const headline = reportHeadline('a'.repeat(999) + '😀😀');
    expect(headline).toBe('a'.repeat(999) + '…');
    expect(Array.from(headline)).toHaveLength(1000);
  });
});

describe('loadPushoverKeys', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-keys-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function envFile(lines) {
    const file = path.join(root, '.env');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
  }

  it('takes only the two Pushover keys from the file', async () => {
    const envPath = envFile(['TODAY_PUSHOVER_USER_KEY=u1', 'TODAY_PUSHOVER_API_TOKEN=t1', 'VAULT_PATH=elsewhere']);
    const env = {};
    expect(await loadPushoverKeys({ envPath, env })).toBeNull();
    expect(env).toEqual({ TODAY_PUSHOVER_USER_KEY: 'u1', TODAY_PUSHOVER_API_TOKEN: 't1' });
  });

  it('leaves the environment alone when either key is already there, even empty', async () => {
    const envPath = envFile(['TODAY_PUSHOVER_USER_KEY=u1', 'TODAY_PUSHOVER_API_TOKEN=t1']);
    const env = { TODAY_PUSHOVER_USER_KEY: '' };
    expect(await loadPushoverKeys({ envPath, env })).toBeNull();
    expect(env).toEqual({ TODAY_PUSHOVER_USER_KEY: '' });
  });

  // A real encrypted .env. The keys file is named outright, inside the temp
  // directory: by default dotenvx writes it to the working directory.
  async function encryptedEnv() {
    const { default: dotenvx } = await import('@dotenvx/dotenvx');
    const envPath = path.join(root, '.env');
    const envKeysFile = path.join(root, '.env.keys');
    for (const [key, value] of [['TODAY_PUSHOVER_USER_KEY', 'u1'], ['TODAY_PUSHOVER_API_TOKEN', 't1']]) {
      await dotenvx.set(key, value, { path: envPath, envKeysFile, encrypt: true, quiet: true, noNative: true, no1Password: true, noBitwarden: true });
    }
    const privateKey = fs.readFileSync(envKeysFile, 'utf8').match(/^DOTENV_PRIVATE_KEY="?([0-9a-f]+)"?/m)[1];
    return { envPath, envKeysFile, privateKey };
  }

  it('decrypts with the .env.keys beside .env', async () => {
    const { envPath } = await encryptedEnv();
    const env = {};
    expect(await loadPushoverKeys({ envPath, env })).toBeNull();
    expect(env).toEqual({ TODAY_PUSHOVER_USER_KEY: 'u1', TODAY_PUSHOVER_API_TOKEN: 't1' });
  });

  it('decrypts with a DOTENV_PRIVATE_KEY from the environment', async () => {
    const { envPath, envKeysFile, privateKey } = await encryptedEnv();
    fs.rmSync(envKeysFile);
    const env = { DOTENV_PRIVATE_KEY: privateKey };
    expect(await loadPushoverKeys({ envPath, env })).toBeNull();
    expect(env.TODAY_PUSHOVER_USER_KEY).toBe('u1');
    expect(env.TODAY_PUSHOVER_API_TOKEN).toBe('t1');
  });

  it('removes ciphertext left in the environment, and says so', async () => {
    const env = { TODAY_PUSHOVER_USER_KEY: 'encrypted:BAbc', TODAY_PUSHOVER_API_TOKEN: 'encrypted:BDef' };
    expect(await loadPushoverKeys({ envPath: path.join(root, 'missing.env'), env })).toMatch(/environment could not be decrypted/);
    expect(env).toEqual({});
  });

  it('never copies a key it cannot decrypt, and says so', async () => {
    const envPath = envFile(['TODAY_PUSHOVER_USER_KEY="encrypted:BAbc"', 'TODAY_PUSHOVER_API_TOKEN="encrypted:BDef"']);
    const env = {};
    expect(await loadPushoverKeys({ envPath, env })).toMatch(/could not be decrypted/);
    expect(env).toEqual({});
  });

  it('does nothing without a .env', async () => {
    const env = {};
    expect(await loadPushoverKeys({ envPath: path.join(root, 'missing.env'), env })).toBeNull();
    expect(env).toEqual({});
  });
});

describe('pushoverUnconfigured', () => {
  const full = { enabled: true, userKey: 'u', apiToken: 't' };
  it('is quiet when Pushover is off or never set up', () => {
    expect(pushoverUnconfigured({ ...full, enabled: false })).toBe(true);
    expect(pushoverUnconfigured({ ...full, userKey: '', apiToken: '' })).toBe(true);
  });

  it('warns when only one key is set, or both are', () => {
    expect(pushoverUnconfigured({ ...full, apiToken: '' })).toBe(false);
    expect(pushoverUnconfigured({ ...full, userKey: '' })).toBe(false);
    expect(pushoverUnconfigured(full)).toBe(false);
  });
});

describe('notifyStatusesProblem', () => {
  it('is quiet for the default and for known statuses', () => {
    expect(notifyStatusesProblem(makeConfig())).toBeNull();
    expect(notifyStatusesProblem(makeConfig({ notify_statuses: [] }))).toBeNull();
    expect(notifyStatusesProblem(makeConfig({ notify_statuses: ['blocked', 'ok'] }))).toBeNull();
  });

  it('names unknown statuses and a value that is not a list', () => {
    expect(notifyStatusesProblem(makeConfig({ notify_statuses: ['needs_attention'] }))).toMatch(/unknown statuses: needs_attention/);
    expect(notifyStatusesProblem(makeConfig({ notify_statuses: 'blocked' }))).toMatch(/not a list/);
  });
});

describe('roleDisplayName', () => {
  it('title-cases the role name, keeping small words lower case', () => {
    expect(roleDisplayName('chief-of-staff')).toBe('Chief of Staff');
    expect(roleDisplayName('boss')).toBe('Boss');
  });
});

describe('planUrl', () => {
  it('links to the day plan under the vault plans directory', () => {
    expect(planUrl('2026-12-08', { ...urlOptions, config })).toBe('https://today.example.com/plans/2026_Q4_12_W50_08.md');
  });

  it('gives no link without a public base URL', () => {
    expect(planUrl('2026-12-08', { base: null, vaultPath: '/vault', config })).toBeNull();
  });

});

describe('planUrl on real directories', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'roles-notify-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('gives no link where the web view refuses the path, as for a "..plans" folder', () => {
    fs.mkdirSync(path.join(root, 'vault', '..plans'), { recursive: true });
    const options = { base: 'https://today.example.com', vaultPath: path.join(root, 'vault') };
    expect(planUrl('2026-12-08', { ...options, config: makeConfig({}, path.join(root, 'vault', '..plans')) })).toBeNull();
  });

  it('gives no link when the plans directory is outside the vault', () => {
    fs.mkdirSync(path.join(root, 'vault'), { recursive: true });
    fs.mkdirSync(path.join(root, 'elsewhere', 'plans'), { recursive: true });
    const options = { base: 'https://today.example.com', vaultPath: path.join(root, 'vault') };
    expect(planUrl('2026-12-08', { ...options, config: makeConfig({}, path.join(root, 'elsewhere', 'plans')) })).toBeNull();
  });

  it('links a plans directory inside a real vault', () => {
    fs.mkdirSync(path.join(root, 'vault', 'plans'), { recursive: true });
    const options = { base: 'https://today.example.com', vaultPath: path.join(root, 'vault') };
    expect(planUrl('2026-12-08', { ...options, config: makeConfig({}, path.join(root, 'vault', 'plans')) }))
      .toBe('https://today.example.com/plans/2026_Q4_12_W50_08.md');
  });

  it('links when the vault is a symlink and plans_directory is the real path', () => {
    fs.mkdirSync(path.join(root, 'real', 'plans'), { recursive: true });
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'vault'));
    const url = planUrl('2026-12-08', {
      base: 'https://today.example.com',
      vaultPath: path.join(root, 'vault'),
      config: makeConfig({}, path.join(root, 'real', 'plans'))
    });
    expect(url).toBe('https://today.example.com/plans/2026_Q4_12_W50_08.md');
  });

  it('links when the plans directory is a symlink inside the vault', () => {
    fs.mkdirSync(path.join(root, 'vault'), { recursive: true });
    fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'vault', 'plans'));
    const url = planUrl('2026-12-08', {
      base: 'https://today.example.com',
      vaultPath: path.join(root, 'vault'),
      config: makeConfig({}, path.join(root, 'vault', 'plans'))
    });
    expect(url).toBe('https://today.example.com/plans/2026_Q4_12_W50_08.md');
  });
});

describe('notifyRoleReport', () => {
  it('sends the headline with a link to the plan', async () => {
    const send = jest.fn(() => Promise.resolve({ sent: true }));
    const result = await notifyRoleReport(
      { role: 'chief-of-staff', status: 'needs-attention', text: '**Reply to Sam.**\n\n1. Reply', date: '2026-12-08' },
      { config, send, urlOptions }
    );
    expect(result.sent).toBe(true);
    expect(send).toHaveBeenCalledWith({
      title: 'Chief of Staff: Needs attention',
      message: 'Reply to Sam.',
      url: 'https://today.example.com/plans/2026_Q4_12_W50_08.md',
      urlTitle: 'Open the plan for 2026-12-08'
    });
  });

  it('titles the notification after the configured chief', async () => {
    const send = jest.fn(() => Promise.resolve({ sent: true }));
    await notifyRoleReport(
      { role: 'boss', status: 'blocked', text: '**Stuck.**', date: '2026-12-08' },
      { config: makeConfig({ chief_role: 'boss' }), send, urlOptions }
    );
    expect(send.mock.calls[0][0].title).toBe('Boss: Blocked');
  });

  it('still notifies when the page shows no text for the report', async () => {
    const send = jest.fn(() => Promise.resolve({ sent: true }));
    const result = await notifyRoleReport(
      { role: 'chief-of-staff', status: 'blocked', text: '<!-- only a comment -->', date: '2026-12-08' },
      { config, send, urlOptions }
    );
    expect(result.sent).toBe(true);
    expect(send.mock.calls[0][0].message).toBe('New report: open the plan to read it.');
  });

  it('sends nothing for an OK report', async () => {
    const send = jest.fn();
    const result = await notifyRoleReport(
      { role: 'chief-of-staff', status: 'ok', text: '**All quiet.**', date: '2026-12-08' },
      { config, send, urlOptions }
    );
    expect(result.sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws when sending fails', async () => {
    const send = jest.fn(() => Promise.reject(new Error('boom')));
    const result = await notifyRoleReport(
      { role: 'chief-of-staff', status: 'blocked', text: '**Stuck.**', date: '2026-12-08' },
      { config, send, urlOptions }
    );
    expect(result).toEqual({ sent: false, reason: 'boom' });
  });
});
