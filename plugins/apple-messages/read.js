#!/usr/bin/env node

// Apple Messages Plugin - Read Command
// Reads ~/Library/Messages/chat.db, mounted read-only into the container,
// and returns recent iMessage/SMS messages for the messages table.

import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const databasePath = config.database_path || '/host/messages/chat.db';
const daysToSync = Number(config.days_to_sync) || 7;
const sourceId = process.env.SOURCE_ID || 'apple-messages/default';

const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);

// Thrown for errors that should fail the sync with a message for the user.
class SyncError extends Error {}

// Messages stores dates as nanoseconds since 2001-01-01 (seconds before High Sierra).
function appleDateToIso(value) {
  if (!value) return null;
  const n = Number(value);
  const ms = n > 1e13 ? n / 1e6 : n * 1000;
  return new Date(APPLE_EPOCH_MS + ms).toISOString();
}

// Since Ventura, many messages leave `text` empty and keep it only in
// attributedBody, a typedstream-archived NSAttributedString.
function textFromAttributedBody(buf) {
  if (!buf) return null;
  const marker = buf.indexOf('NSString');
  if (marker < 0) return null;
  let i = marker + 'NSString'.length + 5;
  if (i >= buf.length) return null;
  let length = buf[i];
  i += 1;
  if (length === 0x81) {
    length = buf.readUInt16LE(i);
    i += 2;
  } else if (length === 0x82) {
    length = buf.readUIntLE(i, 3);
    i += 3;
  }
  if (i + length > buf.length) return null;
  return buf.subarray(i, i + length).toString('utf8');
}

function fileState(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

// Read from a private copy: the live database is in WAL mode and owned by
// Messages, so opening it in place over a read-only mount is unreliable.
// chat.db and its WAL are copied separately, so retry if Messages changed
// either one mid-copy. The -shm index is left out; SQLite rebuilds it from
// the WAL when the copy is opened.
function copyDatabase(dir) {
  const copy = path.join(dir, 'chat.db');
  const files = [databasePath, databasePath + '-wal'];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const before = files.map(fileState);
    fs.rmSync(copy + '-wal', { force: true });
    fs.copyFileSync(databasePath, copy);
    if (fs.existsSync(databasePath + '-wal')) {
      fs.copyFileSync(databasePath + '-wal', copy + '-wal');
    }
    if (files.map(fileState).join() === before.join()) return copy;
  }
  throw new SyncError(`${databasePath} kept changing while it was copied; the next sync will try again.`);
}

function readMessages(dbPath) {
  const db = new Database(dbPath);
  try {
    const cutoffMs = Date.now() - daysToSync * 24 * 60 * 60 * 1000;
    const cutoffNs = BigInt(cutoffMs - APPLE_EPOCH_MS) * 1000000n;

    const rows = db.prepare(`
      SELECT
        m.guid,
        m.text,
        m.attributedBody,
        m.date,
        m.is_from_me,
        m.service,
        m.cache_has_attachments,
        m.associated_message_type,
        m.associated_message_guid,
        h.id AS handle,
        c.chat_identifier,
        c.display_name,
        c.guid AS chat_guid
      FROM message m
      LEFT JOIN handle h ON m.handle_id = h.ROWID
      LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      LEFT JOIN chat c ON c.ROWID = cmj.chat_id
      WHERE m.date > ?
      ORDER BY m.date DESC
    `).safeIntegers(true).all(cutoffNs);

    const entries = [];
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.guid)) continue;
      const hasAttachments = Number(row.cache_has_attachments) === 1;
      // Messages puts U+FFFC (object replacement) where an attachment sits.
      const rawText = row.text || textFromAttributedBody(row.attributedBody);
      const text = rawText ? rawText.replace(/￼/g, '[attachment]').trim() : null;
      if (!text && !hasAttachments) continue;
      seen.add(row.guid);

      const metadata = {};
      const reactionType = Number(row.associated_message_type || 0);
      if (reactionType !== 0) {
        metadata.reaction_type = reactionType;
        if (row.associated_message_guid) metadata.reaction_target = row.associated_message_guid;
      }

      const isFromMe = Number(row.is_from_me) === 1;
      entries.push({
        id: `${sourceId}:${row.guid}`,
        chat_id: row.chat_identifier || row.chat_guid || row.handle || '',
        chat_name: row.display_name || null,
        sender: isFromMe ? 'me' : (row.handle || ''),
        is_from_me: isFromMe ? 1 : 0,
        text: text || null,
        date: appleDateToIso(row.date),
        service: row.service || 'iMessage',
        attachments: hasAttachments ? JSON.stringify([{ has_attachments: true }]) : null,
        metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
      });
    }
    return entries;
  } finally {
    db.close();
  }
}

function checkMount() {
  if (fs.existsSync(databasePath)) return;
  const dir = path.dirname(databasePath);
  if (fs.existsSync(dir)) {
    throw new SyncError(`${databasePath} is not visible. The folder is mounted but empty: give your Docker app Full Disk Access in System Settings → Privacy & Security, then restart it.`);
  }
  throw new SyncError(`${dir} is not mounted. Add messages=/Users/<you>/Library/Messages to .devcontainer/mounts.local, run .devcontainer/generate-compose-override.sh on the Mac, and recreate the containers.`);
}

let output;
let tmpDir;
try {
  checkMount();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-messages-'));
  const entries = readMessages(copyDatabase(tmpDir));
  output = {
    entries,
    metadata: { synced: entries.length, days: daysToSync, sync_time: new Date().toISOString() }
  };
} catch (error) {
  const message = error instanceof SyncError ? error.message : `Could not read ${databasePath}: ${error.message}`;
  output = { entries: [], error: message };
} finally {
  // Always remove the private copy of the Messages database.
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log(JSON.stringify(output));
