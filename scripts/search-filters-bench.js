/**
 * Opt-in benchmark for searches that filter on per-conversation state
 * (after:, before:, is:unanalyzed, is:unread, has:attachment), alone and with
 * text, subject: and from:. Not part of `npm test`.
 *
 *   node scripts/search-filters-bench.js
 *   node scripts/search-filters-bench.js --messages 20000 --others 20 --body-kb 16 --encrypted
 *
 * Unlike search-hits-bench.js, messages carry real-sized bodies, so reading a
 * message row means walking (and, when encrypted, decrypting) its overflow
 * pages, which is what production pays. Each query runs on a fresh read-only
 * connection, like the search worker after a deadline respawn. Pass
 * --full-scan to time searches without candidate-hit narrowing (forceFullScan).
 * Pass --db-dir with --keep to reuse a seeded database across code versions.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createDatabase, openDatabase } from '../server/db.js';
import { buildConversationSearch, executeConversationSearch } from '../server/services/conversation-search.js';
import { parseMailboxQuery } from '../server/mail/search-query.js';
import { toFtsMatchQuery } from '../server/services/fts.js';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] || fallback;
}

const MAIN_MESSAGES = Number(arg('messages', 20_000));
const OTHER_ACCOUNTS = Number(arg('others', 20));
const OTHER_MESSAGES = Number(arg('other-messages', 1_500));
const BODY_KB = Number(arg('body-kb', 16));
const ENCRYPTED = process.argv.includes('--encrypted');
const FULL_SCAN = process.argv.includes('--full-scan');
const KEEP = arg('keep', '');
const DB_DIR = arg('db-dir', '');
const NOW = '2026-12-19T13:00:00.000Z';
const DAY = 86_400_000;

function filler(bytes) {
  // Random base64 does not compress or dedupe, so page counts are realistic.
  return crypto.randomBytes(Math.ceil(bytes * 0.75)).toString('base64').slice(0, bytes);
}

function seed(db) {
  const insertAccount = db.prepare(`INSERT INTO accounts (
    id, email, display_name, avatar_blob, avatar_mime, color, provider,
    imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
    credential_ciphertext, signature, sync_enabled, created_at, updated_at
  ) VALUES (?, ?, ?, NULL, NULL, '#1a73e8', 'custom', 'imap.test', 993, 1, 'smtp.test', 465, 1, 'x', '', 0, ?, ?)`);
  const insertThread = db.prepare(`INSERT INTO threads (
    id, account_id, subject, normalized_subject, participants_json, snippet,
    latest_at, message_count, unread_count, unanalyzed_count, is_starred, labels_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, '[]', 'snippet', ?, 1, 0, 0, 0, '[]', ?, ?)`);
  const insertMessage = db.prepare(`INSERT INTO messages (
    id, account_id, thread_id, mailbox, uid, rfc_message_id, in_reply_to, references_json,
    subject, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
    sent_at, received_at, html_body, text_body, snippet, attachments_json, labels_json,
    is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent, is_draft,
    analyzed_at, analyzed_by, smart_category, smart_category_reason, smart_category_rule,
    smart_category_version, source_imported, created_at, updated_at
  ) VALUES (
    @id, @accountId, @threadId, @mailbox, @uid, @rfc, NULL, '[]',
    @subject, 'Sender', @fromEmail, @toJson, '[]', '[]', NULL,
    @sentAt, @sentAt, @html, @text, 'snippet', @attachments, '[]',
    @isRead, 0, @isArchived, 0, 0, NULL, @isSent, 0,
    @analyzedAt, '', 'primary', '', '',
    1, 1, @sentAt, @sentAt
  )`);
  const accounts = [{ id: 'acct-main', count: MAIN_MESSAGES }];
  for (let index = 0; index < OTHER_ACCOUNTS; index += 1) accounts.push({ id: `acct-${index}`, count: OTHER_MESSAGES });
  const created = '2020-01-01T00:00:00.000Z';
  const bodyBytes = BODY_KB * 1024;
  const attachmentBlob = JSON.stringify([{ filename: 'quote.pdf', contentType: 'application/pdf', size: 120000, data: filler(4096) }]);
  for (const account of accounts) {
    db.transaction(() => {
      insertAccount.run(account.id, `${account.id}@example.test`, account.id, created, created);
      let threadId = null;
      let threadIndex = 0;
      for (let index = 0; index < account.count; index += 1) {
        // Three years of mail, newest last; roughly 2 messages a thread.
        const ageDays = ((account.count - index) / account.count) * 1_095;
        const sentAt = new Date(Date.parse(NOW) - ageDays * DAY).toISOString();
        if (!threadId || index % 2 === 0) {
          threadIndex += 1;
          threadId = `${account.id}-thr-${threadIndex}`;
          insertThread.run(threadId, account.id, `Subject ${threadIndex}`, `subject ${threadIndex}`, sentAt, created, created);
        }
        const recent = ageDays < 3;
        const isCommon = index % 10 === 0;
        insertMessage.run({
          id: `${account.id}-msg-${index}`,
          accountId: account.id,
          threadId,
          mailbox: index % 7 === 0 ? 'Sent' : 'INBOX',
          uid: index + 1,
          rfc: `<${account.id}-${index}@example.test>`,
          subject: index % 97 === 0 ? `Cut Sticks order ${index}` : `Subject ${threadIndex}`,
          fromEmail: `friend${index % 400}@example.test`,
          toJson: JSON.stringify([{ email: `${account.id}@example.test` }]),
          sentAt,
          html: `<p>${isCommon ? 'invoice ' : ''}${filler(bodyBytes)}</p>`,
          text: `${isCommon ? 'invoice ' : ''}body ${index} ${filler(Math.min(2048, bodyBytes / 4))}`,
          attachments: index % 9 === 0 ? attachmentBlob : '[]',
          isRead: recent ? 0 : 1,
          isArchived: index % 3 === 0 && !recent ? 1 : 0,
          isSent: index % 7 === 0 ? 1 : 0,
          analyzedAt: recent || index % 211 === 0 ? null : sentAt,
        });
      }
    })();
  }
  db.exec(`INSERT INTO messages_fts(rowid, subject, snippet, from_name, from_email, recipients, text_body, attachments)
    SELECT rowid, subject, snippet, from_name, from_email, coalesce(to_json, ''), substr(text_body, 1, 400), '' FROM messages`);
  return accounts.map((account) => account.id);
}

function coldReader(dbPath, key) {
  const db = openDatabase(dbPath, { key, readonly: true });
  db.pragma('query_only = ON');
  db.pragma('cache_size = -16000');
  return db;
}

const dataDir = DB_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'amail-search-filters-bench-'));
const dbPath = path.join(dataDir, 'mail.sqlite');
const key = ENCRYPTED ? Buffer.alloc(32, 7) : null;
const config = { dataDir, dbPath, ...(key ? { databaseKey: key, encryptDatabase: true } : {}) };
const reuse = Boolean(DB_DIR) && fs.existsSync(dbPath);

const writer = createDatabase(config);
let accountIds;
if (reuse) {
  accountIds = writer.prepare('SELECT id FROM accounts ORDER BY id').all().map((row) => row.id);
} else {
  const started = Date.now();
  accountIds = seed(writer);
  console.error(`seeded ${accountIds.length} accounts in ${Date.now() - started} ms`);
}
writer.pragma('wal_checkpoint(TRUNCATE)');
writer.close();

const main = ['acct-main'];
const queries = [
  ['after:yesterday, inbox, one account', main, 'inbox', 'after:2026/12/18'],
  ['is:unanalyzed after:, inbox, all accounts', accountIds, 'inbox', 'is:unanalyzed after:2026/12/17'],
  ['is:unanalyzed, inbox, all accounts', accountIds, 'inbox', 'is:unanalyzed'],
  ['is:unanalyzed, all mail, one account', main, 'all', 'is:unanalyzed'],
  ['is:unread, inbox, all accounts', accountIds, 'inbox', 'is:unread'],
  ['has:attachment, all mail, all accounts', accountIds, 'all', 'has:attachment'],
  ['has:attachment, sent, all accounts', accountIds, 'sent', 'has:attachment'],
  ['before:2024/06/01, inbox, one account', main, 'inbox', 'before:2024/06/01'],
  ['after: + before:, all mail, one account', main, 'all', 'after:2026/11/01 before:2026/12/01'],
  ['subject: + after:, inbox, all accounts', accountIds, 'inbox', 'subject:"Cut Sticks" after:2026/06/01'],
  ['from: + after:, inbox, one account', main, 'inbox', 'from:friend10@example.test after:2026/01/01'],
  ['text + after:, all mail, all accounts', accountIds, 'all', 'invoice after:2026/12/01'],
  ['text + has:attachment, all mail, one account', main, 'all', 'invoice has:attachment'],
  ['common text, all mail, all accounts', accountIds, 'all', 'invoice'],
  ['-from: + after:, inbox, all accounts', accountIds, 'inbox', '-from:friend10@example.test after:2026/12/10'],
  ['older_than:2y, all mail, one account', main, 'all', 'older_than:2y'],
];

const rows = [];
for (const [name, ids, folder, q] of queries) {
  const parsed = parseMailboxQuery(q);
  const input = {
    accountIds: ids,
    folder,
    parsed,
    ftsQuery: parsed.text ? toFtsMatchQuery(parsed.text) : '',
    limit: 50,
    offset: 0,
    nowIso: NOW,
    forceFullScan: FULL_SCAN,
  };
  const db = coldReader(dbPath, key);
  try {
    const built = buildConversationSearch(input);
    const started = process.hrtime.bigint();
    const result = executeConversationSearch(db, built);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    rows.push({ query: `${q} [${name}]`, ms: Number(ms.toFixed(1)), total: result.total, page: result.threadIds.length });
  } finally {
    db.close();
  }
}

console.log(JSON.stringify({
  mainMessages: MAIN_MESSAGES,
  otherAccounts: OTHER_ACCOUNTS,
  otherMessages: OTHER_MESSAGES,
  bodyKb: BODY_KB,
  encrypted: ENCRYPTED,
  path: FULL_SCAN ? 'forceFullScan' : 'default',
  howMeasured: 'hrtime around executeConversationSearch on a fresh read-only connection per query (cold SQLite page cache, warm OS cache)',
  rows,
}, null, 2));

if (!KEEP && !DB_DIR) fs.rmSync(dataDir, { recursive: true, force: true });
