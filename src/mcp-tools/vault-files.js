/**
 * read_vault_file, create_vault_file and edit_vault_file: the vault's Markdown
 * files, for what the narrower tools don't cover, such as a tasks/complex/
 * file for a task that needs more than one line.
 *
 * The vault's owner reviews changes when committing them, so the tools never
 * commit, delete, move or overwrite: a create needs a free path, and an edit
 * names the exact text it replaces. An edit's old text goes into the write log
 * whole (`logWhole`), so it can be put back.
 *
 * A client may pass on text from mail or web pages, so a write may not add
 * anything the web view would run (src/vault-text-risks.js), nor touch the
 * role blocks and reply lines that role agents take their orders from.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAbsoluteVaultPath } from '../config.js';
import { jsonResult, errorResult, DEFAULT_WRITE_LOG_DIR } from '../mcp-safeguards.js';
import { writeFileAtomicCAS } from '../fs-atomic.js';
import { withFileLocks } from '../file-lock.js';
import { addedRisk } from '../vault-text-risks.js';
import { clampInt } from './_shared.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const READ_MAX_BYTES = 100 * 1024;
export const WRITE_MAX_LENGTH = 100 * 1000;
// Letters, digits, emoji and plain punctuation: names that every synced
// machine can store, and that mean nothing to a shell or a plugin's file list.
// No straight quote: the web view puts paths in its pages' scripts.
const NEW_NAME_RE = /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}\u200d _.’&+()=@~–—-]+$/u;
const MAX_NAME_BYTES = 200;
const MAX_PATH_BYTES = 500;

const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const segmentsOf = rel => rel.split(path.sep);

/**
 * Turn a caller's path into a file in the vault, symlinks resolved.
 * @returns {{ok: true, rel, abs, exists} | {ok: false, error}}
 *   `abs` is the real path to read or write; `rel` is what to show.
 */
export function resolveVaultFile(given, { vaultPath, projectRoot = PROJECT_ROOT, writeLogDir = null, forWrite = false }) {
  const refuse = error => ({ ok: false, error });
  if (typeof given !== 'string' || !given.trim()) return refuse('path is required, relative to the vault, such as "tasks/complex/plan-the-trip.md"');
  let rel = given.trim();
  if (/[\p{Cc}\\]/u.test(rel)) return refuse('path may not contain backslashes or control characters');
  if (Buffer.byteLength(rel) > MAX_PATH_BYTES) return refuse('path is too long');
  if (path.isAbsolute(rel)) return refuse('path must be relative to the vault');
  // Other tools show files from the project root ("vault/tasks/..."); take that form too.
  const vaultPrefix = `${path.relative(projectRoot, vaultPath)}/`;
  if (rel.startsWith(vaultPrefix) && !fs.existsSync(path.join(vaultPath, vaultPrefix))) rel = rel.slice(vaultPrefix.length);
  if (rel.split('/').some(part => part === '' || part === '.' || part === '..')) return refuse('path may not contain empty, "." or ".." parts');
  if (!rel.endsWith('.md')) return refuse('Only Markdown files (.md) can be used');

  const realVault = fs.realpathSync(vaultPath);
  // Resolve the part that exists, so a symlinked folder can't lead outside.
  let existing = path.join(realVault, rel);
  const missing = [];
  while (!isPresent(existing)) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  let real;
  try {
    real = fs.realpathSync(existing);
  } catch {
    return refuse(`${rel} is behind a broken link`);
  }
  if (real !== realVault && !isInside(real, realVault)) return refuse(`${rel} is outside the vault`);
  const abs = path.join(real, ...missing);
  const realRel = path.relative(realVault, abs);

  for (const shown of [rel.split('/'), segmentsOf(realRel)]) {
    if (shown.some(part => part.startsWith('.'))) return refuse('Hidden files and folders can\'t be used');
  }
  if (!realRel.endsWith('.md')) return refuse(`${rel} is not a Markdown file`);
  if (forWrite && writeLogDir) {
    const log = path.resolve(realVault, writeLogDir);
    // Without case, as some disks take Logs/ and logs/ for one folder.
    const file = abs.toLowerCase();
    if ([log, realOr(log)].some(folder => isInside(file, folder.toLowerCase()))) return refuse('The log of MCP writes can\'t be changed here');
  }

  const exists = missing.length === 0;
  if (exists) {
    if (!fs.statSync(abs).isFile()) return refuse(`${rel} is not a file`);
  } else if (fs.statSync(real).isDirectory() === false) {
    return refuse(`${path.dirname(rel)} is not a folder`);
  }
  return { ok: true, rel, abs, exists, newNames: missing };
}

function isPresent(file) {
  // lstat, so a dangling symlink counts as present and is refused, not followed.
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    // Below something that is a file, so the walk up finds that file; or a
    // name no file can have, which newNameProblem explains.
    if (error.code === 'ENOTDIR' || error.code === 'ENAMETOOLONG') return false;
    throw error;
  }
}

function realOr(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function newNameProblem(names) {
  for (const name of names) {
    if (!NEW_NAME_RE.test(name) || /^[\s-]|\s$|[. ]$/.test(name)) {
      return `"${name}" can't be used as a new name: use letters, digits, spaces and simple punctuation such as - _ . ’ ( ), not a straight quote, and don't start with a dash or a space`;
    }
    if (Buffer.byteLength(name) > MAX_NAME_BYTES) return `"${name.slice(0, 40)}…" is too long for a file name`;
  }
  return null;
}

/** Read text, or null when the bytes are not UTF-8 and writing it back would change them. */
function readText(abs) {
  const buffer = fs.readFileSync(abs);
  const text = buffer.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buffer) ? text : null;
}

function locate(args, ctx, forWrite) {
  return resolveVaultFile(args.path, {
    vaultPath: ctx.vaultPath || getAbsoluteVaultPath(),
    projectRoot: ctx.projectRoot,
    writeLogDir: ctx.policy ? ctx.policy.writeLogDir : DEFAULT_WRITE_LOG_DIR,
    forWrite,
  });
}

/** Run a write under the file's lock; a lock that stays busy is an answer, not a crash. */
function locked(abs, write) {
  try {
    return withFileLocks([abs], write);
  } catch (error) {
    if (/Timed out acquiring file lock/.test(error.message)) {
      return errorResult('Another write to this file is in progress. Nothing was changed; try again.');
    }
    throw error;
  }
}

const NOTHING = 'Nothing was changed.';
const LATER = 'Lists such as tasks and projects show the change after the next sync.';

async function readVaultFile(args = {}, ctx = {}) {
  const file = locate(args, ctx, false);
  if (!file.ok) return errorResult(file.error);
  if (!file.exists) return errorResult(`There is no ${file.rel} in the vault`);
  const lines = fs.readFileSync(file.abs, 'utf8').split('\n');
  const from = clampInt(args.from_line, 1, 1, Number.MAX_SAFE_INTEGER);
  if (from > lines.length) return errorResult(`${file.rel} has ${lines.length} lines, so there is no line ${from}`);

  let end = from - 1;
  let bytes = 0;
  while (end < lines.length) {
    bytes += Buffer.byteLength(lines[end]) + 1;
    if (bytes > READ_MAX_BYTES && end >= from) break;
    end++;
  }
  let text = lines.slice(from - 1, end).join('\n');
  const notes = [];
  if (Buffer.byteLength(text) > READ_MAX_BYTES) {
    text = Buffer.from(text).subarray(0, READ_MAX_BYTES).toString('utf8').replace(/\uFFFD$/, '');
    notes.push(`Line ${from} is longer than ${READ_MAX_BYTES / 1024} KB and is cut.`);
  }
  if (end < lines.length) notes.push(`There is more: read on with from_line ${end + 1}.`);
  const lead = [`${file.rel}, lines ${from} to ${end} of ${lines.length}.`, ...notes].join(' ');
  return { content: [{ type: 'text', text: lead }, { type: 'text', text }] };
}

async function createVaultFile(args = {}, ctx = {}) {
  if (typeof args.content !== 'string' || !args.content.trim()) return errorResult('content is required');
  if (!args.content.isWellFormed()) return errorResult(`content has half a character in it. ${NOTHING}`);
  if (args.content.length > WRITE_MAX_LENGTH) return errorResult(`content is ${args.content.length} characters; the limit is ${WRITE_MAX_LENGTH}. ${NOTHING}`);
  const file = locate(args, ctx, true);
  if (!file.ok) return errorResult(`${file.error}. ${NOTHING}`);
  const content = args.content.endsWith('\n') ? args.content : `${args.content}\n`;

  const problem = newNameProblem(file.newNames) || addedRisk('', content);
  if (problem) return errorResult(`${problem}. ${NOTHING}`);
  return locked(file.abs, () => {
    const { conflict } = writeFileAtomicCAS(file.abs, content, null);
    if (!conflict) {
      return jsonResult({ path: file.rel, created: true, lines: content.split('\n').length - 1 }, `Created ${file.rel}. ${LATER}`);
    }
    if (readText(file.abs) === content) {
      return jsonResult({ path: file.rel, created: false }, `${file.rel} already exists with exactly this content, so nothing was changed.`);
    }
    return errorResult(`${file.rel} already exists. Read it with read_vault_file and change it with edit_vault_file. ${NOTHING}`);
  });
}

/**
 * Where `needle` is in `text`, overlapping matches included, up to two. Callers
 * send plain \n, so both are compared with every \r\n read as one.
 * @returns {Array<{at: number, end: number}>} Positions in `text` itself.
 */
function findUpToTwo(text, needle) {
  const plain = text.replace(/\r\n/g, '\n');
  const wanted = needle.replace(/\r\n/g, '\n');
  const original = position => {
    let index = 0;
    for (let passed = 0; passed < position; passed++) index += text.startsWith('\r\n', index) ? 2 : 1;
    return index;
  };
  const found = [];
  for (let from = plain.indexOf(wanted); from !== -1 && found.length < 2; from = plain.indexOf(wanted, from + 1)) {
    found.push({ at: original(from), end: original(from + wanted.length) });
  }
  return found;
}

async function editVaultFile(args = {}, ctx = {}) {
  const { old_text: oldText, new_text: newText } = args;
  if (typeof oldText !== 'string' || !oldText) return errorResult('old_text is required: the exact text to replace');
  if (typeof newText !== 'string') return errorResult('new_text is required; pass "" to delete old_text');
  if (oldText === newText) return errorResult(`new_text is the same as old_text. ${NOTHING}`);
  for (const [name, text] of [['old_text', oldText], ['new_text', newText]]) {
    if (!text.isWellFormed()) return errorResult(`${name} has half a character in it. ${NOTHING}`);
    if (text.length > WRITE_MAX_LENGTH) return errorResult(`${name} is ${text.length} characters; the limit is ${WRITE_MAX_LENGTH}. ${NOTHING}`);
  }
  const file = locate(args, ctx, true);
  if (!file.ok) return errorResult(`${file.error}. ${NOTHING}`);
  if (!file.exists) return errorResult(`There is no ${file.rel} in the vault. ${NOTHING}`);

  return locked(file.abs, () => {
    const before = readText(file.abs);
    if (before === null) return errorResult(`${file.rel} is not UTF-8 text, so an edit could damage it. ${NOTHING}`);

    const found = findUpToTwo(before, oldText);
    if (found.length === 0) return errorResult(`old_text is not in ${file.rel}. Read the file again and copy the text exactly, spaces and line breaks included. ${NOTHING}`);
    if (found.length > 1) return errorResult(`old_text is in ${file.rel} more than once. Include more of the text around it. ${NOTHING}`);

    const [{ at, end }] = found;
    // Line breaks as they are where the new text goes.
    const eol = (/\r?\n/.exec(before.slice(at)) || /\r?\n/.exec(before) || ['\n'])[0];
    const replacement = newText.replace(/\r?\n/g, () => eol);
    const after = before.slice(0, at) + replacement + before.slice(end);
    if (after === before) return errorResult(`new_text is the same as old_text. ${NOTHING}`);
    if (!after.trim()) return errorResult(`That would leave ${file.rel} empty. Files are deleted by hand. ${NOTHING}`);
    const problem = addedRisk(before, after);
    if (problem) return errorResult(`${problem}. ${NOTHING}`);

    const { conflict } = writeFileAtomicCAS(file.abs, after, before);
    if (conflict) return errorResult(`${file.rel} changed while it was being edited. ${NOTHING} Read it again.`);
    return jsonResult({
      path: file.rel,
      line: before.slice(0, at).split('\n').length,
      removed_characters: end - at,
      added_characters: replacement.length,
    }, `Edited ${file.rel}. ${LATER}`);
  });
}

const PATH_PROP = { type: 'string', description: 'The file\'s path from the top of the vault, ending in .md, e.g. "tasks/complex/plan-the-trip.md"' };
const ROLES = 'Files under roles/ are instructions that agents follow, so add or change one only when the user asked for exactly that. ';
const REFUSED = 'Text the web view would run (scripts, most HTML tags, addresses in <...>, dataviewjs, inline queries) can\'t be added, and role blocks in plans can\'t be changed.';

export const tools = [
  {
    name: 'read_vault_file',
    kind: 'read',
    description: 'Read one Markdown file from the user\'s vault. For a plan, a task, a project or a diary entry, the tools made for them are better. ' +
      `Long files come in parts of up to ${READ_MAX_BYTES / 1024} KB; the reply says where to read on.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_PROP,
        from_line: { type: 'integer', description: 'Start at this line (default: 1)' },
      },
      required: ['path'],
    },
    handler: readVaultFile,
  },
  {
    name: 'create_vault_file',
    kind: 'write',
    description: 'Create a Markdown file in the user\'s vault. It never overwrites a file. Use it when the user wants something kept that the other tools ' +
      'have no place for, such as a file in tasks/complex/ for a task that needs more than one line: start that file with its one task line ' +
      `("- [ ] ..."), then the details. An ordinary task goes in with create_task. ${ROLES}${REFUSED}`,
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_PROP,
        content: { type: 'string', description: 'The whole file, in Markdown, with front matter if the folder\'s other files have it' },
      },
      required: ['path', 'content'],
    },
    handler: createVaultFile,
  },
  {
    name: 'edit_vault_file',
    kind: 'write',
    logWhole: ['old_text'],
    description: 'Replace one piece of text in a Markdown file in the user\'s vault. old_text must be in the file exactly once; read the file first. ' +
      `Change only what the user asked for. ${ROLES}` +
      `To change a task's dates, title or tags use update_task. ${REFUSED}`,
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_PROP,
        old_text: { type: 'string', description: 'The exact text to replace, with enough around it to be unique' },
        new_text: { type: 'string', description: 'What to put in its place; "" deletes it' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
    handler: editVaultFile,
  },
];
