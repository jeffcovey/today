import crypto from 'crypto';
import {
  INBOX, JUNK, gatherMoves, junkProtection, learnFromJunk, junkAliases, alreadyRuled, planInboxTags, collectProtectedAddresses, folderKeyword, isFilingKeyword, parseFolders, parseRules, serializeRules,
  lookupRule, learnFromFolders, planInbox, planJunk, findJunkMailbox, setRule, mergeRuleChanges, buildClassificationPrompt,
  parseClassification, resolveMailboxPath,
} from '../plugins/email-filing/filing.js';

const FOLDERS = ['Newsletters', 'Receipts'];

describe('folderKeyword', () => {
  test('is a stable, IMAP-safe keyword per folder', () => {
    const kw = folderKeyword('Receipts');
    expect(kw).toMatch(/^\$TodayIn_[0-9a-f]{10}$/);
    expect(folderKeyword('Receipts')).toBe(kw);
    expect(folderKeyword('Newsletters')).not.toBe(kw);
    expect(isFilingKeyword(kw)).toBe(true);
    expect(isFilingKeyword('\\Seen')).toBe(false);
  });

  test('treats inbox case-insensitively', () => {
    expect(folderKeyword('inbox')).toBe(folderKeyword(INBOX));
  });
});

describe('parseFolders', () => {
  test('keeps named folders and drops INBOX and blanks', () => {
    expect(parseFolders({ Receipts: 'Orders', INBOX: 'x', ' ': 'y' })).toEqual([
      { name: 'Receipts', description: 'Orders' },
    ]);
    expect(parseFolders(undefined)).toEqual([]);
    expect(parseFolders(['Receipts'])).toEqual([]);
  });
});

describe('rules file', () => {
  test('round-trips through serialize and parse', () => {
    const rules = {
      personal: {
        'news@example.com': { folder: 'Newsletters', source: 'learned' },
        'shop.example': { folder: 'Receipts', source: 'ai' },
      },
    };
    const text = serializeRules(rules);
    expect(text).toContain('# Email filing rules');
    expect(parseRules(text)).toEqual(rules);
  });

  test('accepts hand-written shorthand and normalizes addresses', () => {
    const rules = parseRules(`
[personal.senders]
"Friend@Example.org" = "INBOX"
"x@example.com" = { folder = "Receipts", source = "bogus" }
"y@example.com" = { source = "ai" }
`);
    expect(rules.personal).toEqual({
      'friend@example.org': { folder: 'INBOX', source: 'manual' },
      'x@example.com': { folder: 'Receipts', source: 'manual' },
    });
  });

  test('empty text means no rules', () => {
    expect(parseRules('')).toEqual({});
  });
});

describe('lookupRule', () => {
  const senders = {
    'boss@work.example': { folder: INBOX, source: 'learned' },
    'work.example': { folder: 'Newsletters', source: 'manual' },
    'gone@example.com': { folder: 'Deleted Folder', source: 'ai' },
  };

  test('prefers the address, then the domain and parent domains', () => {
    expect(lookupRule(senders, 'Boss@Work.Example', FOLDERS).folder).toBe(INBOX);
    expect(lookupRule(senders, 'list@work.example', FOLDERS).folder).toBe('Newsletters');
    expect(lookupRule(senders, 'a@mail.work.example', FOLDERS).folder).toBe('Newsletters');
    expect(lookupRule(senders, 'a@other.example', FOLDERS)).toBeNull();
  });

  test('ignores rules for folders no longer configured', () => {
    expect(lookupRule(senders, 'gone@example.com', FOLDERS)).toBeNull();
  });
});

describe('setRule', () => {
  test('a learned rule overrides; an AI rule only fills a gap', () => {
    const senders = {};
    expect(setRule(senders, 'a@x.com', 'Receipts', 'ai', FOLDERS)).toBe(true);
    expect(setRule(senders, 'a@x.com', 'Newsletters', 'ai', FOLDERS)).toBe(false);
    expect(setRule(senders, 'A@x.com', 'Newsletters', 'learned', FOLDERS)).toBe(true);
    expect(senders['a@x.com']).toEqual({ folder: 'Newsletters', source: 'learned' });
    expect(setRule(senders, 'a@x.com', 'Newsletters', 'learned', FOLDERS)).toBe(false);
  });

  test('an AI rule for a removed folder can be replaced, but user rules stay protected', () => {
    const senders = {
      'obsolete@x.com': { folder: 'Old Folder', source: 'ai' },
      'obsolete-inbox@x.com': { folder: 'Old Folder', source: 'ai' },
      'learned@x.com': { folder: 'Old Folder', source: 'learned' },
      'manual@x.com': { folder: 'Old Folder', source: 'manual' },
    };
    expect(setRule(senders, 'obsolete@x.com', 'Receipts', 'ai', FOLDERS)).toBe(true);
    expect(setRule(senders, 'obsolete-inbox@x.com', INBOX, 'ai', FOLDERS)).toBe(true);
    expect(setRule(senders, 'learned@x.com', 'Receipts', 'ai', FOLDERS)).toBe(false);
    expect(setRule(senders, 'manual@x.com', 'Receipts', 'ai', FOLDERS)).toBe(false);
    expect(senders['obsolete@x.com']).toEqual({ folder: 'Receipts', source: 'ai' });
    expect(senders['obsolete-inbox@x.com']).toEqual({ folder: INBOX, source: 'ai' });
  });
});

describe('mergeRuleChanges', () => {
  test('advances the snapshot after each persisted update to the same sender', () => {
    const snapshot = {};
    const senders = {};
    const learnedFolder = mergeRuleChanges(senders, [
      { address: 'shop@x.com', folder: 'Receipts', source: 'learned' },
    ], snapshot, FOLDERS);
    expect(learnedFolder.changed).toBe(true);
    Object.assign(snapshot, learnedFolder.nextSnapshot);

    const movedBack = mergeRuleChanges(senders, [
      { address: 'shop@x.com', folder: INBOX, source: 'learned' },
    ], snapshot, FOLDERS);
    expect(movedBack.changed).toBe(true);
    expect(senders['shop@x.com']).toEqual({ folder: INBOX, source: 'learned' });
  });

  test('preserves a concurrent edit while merging an unrelated sender', () => {
    const snapshot = {
      'shop@x.com': { folder: 'Receipts', source: 'ai' },
    };
    const senders = {
      'shop@x.com': { folder: 'Newsletters', source: 'manual' },
    };
    const result = mergeRuleChanges(senders, [
      { address: 'shop@x.com', folder: INBOX, source: 'learned' },
      { address: 'friend@x.com', folder: INBOX, source: 'learned' },
    ], snapshot, FOLDERS);
    expect(senders['shop@x.com']).toEqual({ folder: 'Newsletters', source: 'manual' });
    expect(senders['friend@x.com']).toEqual({ folder: INBOX, source: 'learned' });
    expect(result.nextSnapshot['friend@x.com']).toEqual({ folder: INBOX, source: 'learned' });
  });
});

describe('learnFromFolders', () => {
  test('learns from untagged messages, newest move winning', () => {
    const learned = learnFromFolders([
      { folder: 'Receipts', address: 'a@x.com', date: '2026-01-02', flags: [] },
      { folder: 'Newsletters', address: 'A@x.com', date: '2026-01-01', flags: [] },
      { folder: 'Receipts', address: 'b@x.com', date: '2026-01-03', flags: [folderKeyword('Receipts')] },
    ]);
    expect(learned).toEqual([
      { address: 'a@x.com', folder: 'Newsletters' },
      { address: 'a@x.com', folder: 'Receipts' },
    ]);
  });

  test('a message filed elsewhere and moved here is learned', () => {
    expect(learnFromFolders([
      { folder: 'Receipts', address: 'a@x.com', date: '2026-01-01', flags: [folderKeyword('Newsletters')] },
    ])).toEqual([{ address: 'a@x.com', folder: 'Receipts' }]);
  });
});

describe('planInbox', () => {
  const senders = {
    'shop@x.com': { folder: 'Receipts', source: 'ai' },
    'friend@x.com': { folder: INBOX, source: 'learned' },
  };

  test('files by rule, keeps inbox rules, and collects unknowns', () => {
    const plan = planInbox([
      { uid: 1, address: 'shop@x.com', flags: [] },
      { uid: 2, address: 'friend@x.com', flags: [] },
      { uid: 3, address: 'new@x.com', flags: [] },
      { uid: 4, address: 'shop@x.com', flags: ['\\Deleted'] },
      { uid: 5, address: '', flags: [] },
    ], senders, FOLDERS);
    expect(plan.moves).toEqual([{ uid: 1, address: 'shop@x.com', folder: 'Receipts', flags: [] }]);
    expect(plan.unknown.map(m => m.uid)).toEqual([3]);
    expect(plan.movedBack).toEqual([]);
  });

  test('a filed message back in the inbox was moved back by the user', () => {
    const kw = folderKeyword('Receipts');
    const plan = planInbox([{ uid: 7, address: 'Shop@x.com', flags: ['\\Seen', kw] }], senders, FOLDERS);
    expect(plan.movedBack).toEqual([{ uid: 7, address: 'shop@x.com', staleKeywords: [kw] }]);
    expect(plan.moves).toEqual([]);
  });

  test('without keyword support, filing keywords are not read as moves', () => {
    const kw = folderKeyword('Receipts');
    const plan = planInbox([{ uid: 7, address: 'shop@x.com', flags: [kw] }], senders, FOLDERS, { keywordsSupported: false });
    expect(plan.movedBack).toEqual([]);
    expect(plan.moves).toHaveLength(1);
  });
});

describe('AI classification', () => {
  const folders = [{ name: 'Newsletters', description: 'Bulk mail' }, { name: 'Receipts', description: 'Orders' }];

  test('the prompt names every folder and message', () => {
    const prompt = buildClassificationPrompt(folders, [
      { address: 'news@x.com', fromName: 'X News', subject: 'Weekly', listId: '<news.x.com>', listUnsubscribe: true },
    ]);
    expect(prompt).toContain('"Newsletters": Bulk mail');
    expect(prompt).toContain('"INBOX"');
    expect(prompt).toContain('X News <news@x.com>');
    expect(prompt).toContain('List-Id: <news.x.com>; has List-Unsubscribe');
  });

  test('parses a reply, mapping unknown folders to INBOX', () => {
    const reply = 'Sure:\n[{"n":1,"folder":"newsletters"},{"n":2,"folder":"Spam"},{"n":9,"folder":"Receipts"},{"n":3,"folder":"INBOX"}]';
    expect(parseClassification(reply, ['Newsletters', 'Receipts'], 3)).toEqual({ 0: 'Newsletters', 1: INBOX, 2: INBOX });
  });

  test('an unparseable reply decides nothing', () => {
    expect(parseClassification('no idea', ['Receipts'], 2)).toEqual({});
    expect(parseClassification('[oops', ['Receipts'], 2)).toEqual({});
  });
});

describe('resolveMailboxPath', () => {
  test('matches an existing mailbox with or without the namespace prefix', () => {
    const existing = ['INBOX', 'INBOX.Receipts', 'Archive'];
    const ns = { prefix: 'INBOX.', delimiter: '.' };
    expect(resolveMailboxPath('Receipts', existing, ns)).toEqual({ path: 'INBOX.Receipts', exists: true });
    expect(resolveMailboxPath('archive', existing, ns)).toEqual({ path: 'Archive', exists: true });
  });

  test('builds a new path with the prefix and delimiter', () => {
    expect(resolveMailboxPath('Mail/Receipts', [], { prefix: 'INBOX.', delimiter: '.' }))
      .toEqual({ path: 'INBOX.Mail.Receipts', exists: false });
    expect(resolveMailboxPath('Receipts', ['INBOX'], {})).toEqual({ path: 'Receipts', exists: false });
  });
});

describe('planJunk', () => {
  const senders = {
    'shop@x.com': { folder: 'Receipts', source: 'learned' },
    'friend@x.com': { folder: 'inbox', source: 'manual' },
    'ai@x.com': { folder: 'Newsletters', source: 'ai' },
  };

  test('rescues only senders with rules the user made', () => {
    const rescues = planJunk([
      { uid: 1, address: 'Shop@x.com', flags: ['$Junk'] },
      { uid: 2, address: 'friend@x.com', flags: [] },
      { uid: 3, address: 'ai@x.com', flags: [] },
      { uid: 4, address: 'spammer@y.com', flags: [] },
      { uid: 5, address: 'shop@x.com', flags: ['\\Deleted'] },
    ], senders, FOLDERS);
    expect(rescues).toEqual([
      { uid: 1, address: 'shop@x.com', folder: 'Receipts', flags: ['$Junk'] },
      { uid: 2, address: 'friend@x.com', folder: INBOX, flags: [] },
    ]);
  });
});

describe('findJunkMailbox', () => {
  const boxes = [
    { path: 'INBOX' },
    { path: 'INBOX.Spam' },
    { path: 'Bulk', specialUse: '\\Junk' },
  ];

  test('prefers the \\Junk special-use mailbox', () => {
    expect(findJunkMailbox(boxes)).toBe('Bulk');
  });

  test('falls back to Junk or Spam, under the namespace prefix too', () => {
    expect(findJunkMailbox([{ path: 'INBOX' }, { path: 'INBOX.Spam' }], { prefix: 'INBOX.' })).toBe('INBOX.Spam');
    expect(findJunkMailbox([{ path: 'Junk' }])).toBe('Junk');
    expect(findJunkMailbox([{ path: 'INBOX' }])).toBeNull();
  });

  test('uses a configured path, with or without the prefix', () => {
    expect(findJunkMailbox(boxes, { configured: 'Spam', prefix: 'INBOX.' })).toBe('INBOX.Spam');
    expect(findJunkMailbox(boxes, { configured: 'Nope', prefix: 'INBOX.' })).toBeNull();
  });
});

describe('junk learning', () => {
  const inboxTag = folderKeyword(INBOX);
  const junkTag = folderKeyword(JUNK);

  test('learns only mail last seen outside junk, skipping protected senders', () => {
    const learned = learnFromJunk([
      { uid: 1, address: 'Pest@x.com', flags: [inboxTag] },
      { uid: 2, address: 'filed@x.com', flags: [folderKeyword('Receipts')] },
      { uid: 3, address: 'server@x.com', flags: ['$Junk'] },
      { uid: 4, address: 'known@x.com', flags: [junkTag] },
      { uid: 5, address: 'Me@x.com', flags: [inboxTag] },
      { uid: 6, address: 'gone@x.com', flags: [inboxTag, '\\Deleted'] },
    ], new Set(['me@x.com']));
    expect(learned.map(m => m.uid)).toEqual([1, 2]);
  });

  test('JUNK rules apply in any case and are never rescued', () => {
    const senders = { 'x.com': { folder: 'junk', source: 'manual' } };
    const message = { uid: 1, address: 'a@x.com', flags: [] };
    expect(planInbox([message], senders, FOLDERS).moves[0].folder).toBe(JUNK);
    expect(planJunk([message], senders, FOLDERS)).toEqual([]);
  });

  test('a junked message back in the inbox was moved back', () => {
    const senders = { 'a@x.com': { folder: JUNK, source: 'learned' } };
    const plan = planInbox([{ uid: 1, address: 'a@x.com', flags: [junkTag] }], senders, FOLDERS);
    expect(plan.movedBack).toHaveLength(1);
    expect(plan.moves).toEqual([]);
  });

  test('keepMoved leaves a protected sender where the user put it', () => {
    const senders = { 'a@x.com': { folder: INBOX, source: 'learned' } };
    const message = { uid: 1, address: 'a@x.com', flags: [inboxTag] };
    expect(planJunk([message], senders, FOLDERS, { keepMoved: true })).toEqual([]);
    expect(planJunk([message], senders, FOLDERS)).toHaveLength(1);
  });

  test('tags inbox mail that is staying and not yet tagged', () => {
    expect(planInboxTags([
      { uid: 1, flags: [] }, { uid: 2, flags: [] }, { uid: 3, flags: [inboxTag] }, { uid: 4, flags: ['\\Deleted'] },
    ], new Set([2]))).toEqual([1]);
  });

  test('the AI cannot choose junk, and the name is reserved', () => {
    expect(parseClassification('[{"n":1,"folder":"JUNK"}]', FOLDERS, 1)).toEqual({ 0: INBOX });
    expect(parseFolders({ Junk: 'x' })).toEqual([]);
  });

  test('collects own and contact addresses', () => {
    const set = collectProtectedAddresses(['Me@x.com', undefined], [
      { primary_email: 'A@x.com', metadata: '{"emails":["b@x.com",{"value":"C@x.com"}]}' },
      { primary_email: null, metadata: 'not json' },
    ]);
    expect([...set].sort()).toEqual(['a@x.com', 'b@x.com', 'c@x.com', 'me@x.com']);
  });

  test('mail filed under a former name of the junk mailbox teaches nothing', () => {
    const nsOpts = { prefix: 'INBOX.', delimiter: '.' };
    const isJunk = (name) => resolveMailboxPath(name, ['INBOX', 'INBOX.Spam'], nsOpts).path === 'INBOX.Spam';
    const message = { address: 'a@x.com', flags: [folderKeyword('Spam')] };
    expect(learnFromJunk([message], new Set(), junkAliases('INBOX.Spam', '.', [], isJunk))).toEqual([]);
    const other = { address: 'a@x.com', flags: [folderKeyword('Bin')] };
    expect(learnFromJunk([other], new Set(), junkAliases('INBOX.Spam', '.', ['Bin'], isJunk))).toEqual([]);
  });

  test('an AI rule naming JUNK is ignored and replaceable', () => {
    const senders = { 'a@x.com': { folder: 'Junk', source: 'ai' } };
    expect(lookupRule(senders, 'a@x.com', FOLDERS)).toBeNull();
    expect(setRule(senders, 'a@x.com', 'Receipts', 'ai', FOLDERS)).toBe(true);
  });

  test('the newest message wins between junk and a folder', () => {
    const older = { uid: 1, address: 'a@x.com', date: '2026-01-01', flags: [inboxTag] };
    const newer = { uid: 2, folder: 'Receipts', address: 'a@x.com', date: '2026-01-02', flags: [] };
    expect(gatherMoves([newer], [older], new Set()).learned.at(-1).folder).toBe('Receipts');
    const { candidates, learned } = gatherMoves([{ ...newer, date: '2025-12-31' }], [older], new Set());
    expect(learned.at(-1).folder).toBe(JUNK);
    expect(candidates.map(c => c.folder).sort()).toEqual([JUNK, 'Receipts']);
    expect(gatherMoves([newer], [older], null).learned).toEqual([{ address: 'a@x.com', folder: 'Receipts' }]);
  });

  test('mail filed in a "Junk" folder before the name was reserved teaches nothing', () => {
    // Keywords were then the hash of the name as written.
    const legacy = (name) => '$TodayIn_' + crypto.createHash('sha1').update(name).digest('hex').slice(0, 10);
    const message = { address: 'a@x.com', flags: [legacy('Junk')] };
    expect(learnFromJunk([message], new Set(), junkAliases('Junk', '/', []))).toEqual([]);
    const nsOpts = { prefix: 'INBOX.', delimiter: '.' };
    const isJunk = (name) => resolveMailboxPath(name, ['INBOX', 'INBOX.Junk'], nsOpts).path === 'INBOX.Junk';
    expect(learnFromJunk([message], new Set(), junkAliases('INBOX.Junk', '.', [], isJunk))).toEqual([]);
    const lower = { address: 'a@x.com', flags: [legacy('junk')] };
    expect(learnFromJunk([lower], new Set(), junkAliases('Junk', '/', ['junk']))).toEqual([]);
    expect(learnFromJunk([message], new Set(), junkAliases('Bulk Mail', '/', []))).toHaveLength(1);
  });

  test('a "Spam" folder that is not the junk mailbox is an ordinary folder', () => {
    const message = { uid: 1, address: 'a@x.com', flags: [folderKeyword('Spam')] };
    const aliases = junkAliases('Bulk Mail', '/', []);
    expect(aliases).not.toContain('Spam');
    expect(learnFromJunk([message], new Set(), aliases)).toHaveLength(1);
    const senders = { 'a@x.com': { folder: 'Spam', source: 'learned' } };
    expect(planJunk([message], senders, ['Spam'], { keepMoved: true, aliases })).toEqual([]);
    const isJunk = (name) => name.toLowerCase() === 'spam';
    expect(learnFromJunk([message], new Set(), junkAliases('Spam', '/', [], isJunk))).toEqual([]);
    expect(junkAliases('INBOX.Spam', '.', [], isJunk)).toEqual(expect.arrayContaining(['Spam', 'spam', 'SPAM']));
  });

  test('a folder sharing only its last path part with the junk mailbox is ordinary', () => {
    const existing = ['INBOX', 'Spam', 'Filters/Spam'];
    const isJunk = (name) => resolveMailboxPath(name, existing).path === 'Filters/Spam';
    const aliases = junkAliases('Filters/Spam', '/', [], isJunk);
    expect(aliases).not.toContain('Spam');
    const message = { uid: 1, address: 'a@x.com', flags: [folderKeyword('Spam')] };
    expect(learnFromJunk([message], new Set(), aliases)).toHaveLength(1);
    const senders = { 'a@x.com': { folder: 'Spam', source: 'learned' } };
    expect(planJunk([message], senders, ['Spam'], { keepMoved: true, aliases })).toEqual([]);
  });

  test('junk learning waits only until enabled contacts have synced', () => {
    const own = ['me@x.com'];
    const contacts = [{ primary_email: 'friend@x.com', metadata: null }];
    expect(junkProtection(own, [], { contactSources: 1, contactsSynced: false })).toBeNull();
    expect(junkProtection(own, contacts, { contactSources: 1, contactsSynced: false })).toBeNull();
    expect([...junkProtection(own, [], { contactSources: 1, contactsSynced: true })]).toEqual(['me@x.com']);
    expect([...junkProtection(own, contacts, { contactSources: 1, contactsSynced: true })].sort()).toEqual(['friend@x.com', 'me@x.com']);
    expect([...junkProtection(own, [])]).toEqual(['me@x.com']);
  });

  test('a user rule, but not an AI rule, already covers its folder', () => {
    const senders = { 'x.com': { folder: 'Receipts', source: 'manual' }, 'y.com': { folder: 'Receipts', source: 'ai' } };
    expect(alreadyRuled(senders, 'a@x.com', 'Receipts', FOLDERS)).toBe(true);
    expect(alreadyRuled(senders, 'a@x.com', 'Newsletters', FOLDERS)).toBe(false);
    expect(alreadyRuled(senders, 'a@y.com', 'Receipts', FOLDERS)).toBe(false);
  });
});
