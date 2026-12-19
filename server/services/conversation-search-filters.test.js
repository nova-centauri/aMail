import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDatabase } from '../db.js';
import { parseMailboxQuery } from '../mail/search-query.js';
import {
  buildConversationSearch,
  executeConversationSearch,
  folderPredicate,
  THREAD_STATS_INDEX,
} from './conversation-search.js';

// Date and state filters (after:, before:, is:unread, is:unanalyzed,
// has:attachment) used to read every full message row of the selected
// accounts, bodies included, and timed out on real mailboxes. These tests pin
// the results to a plain reference and the plans to the compact index.

const NOW_ISO = '2026-06-15T12:00:00.000Z';

function tempConfig(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-search-filters-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, dbPath: path.join(dataDir, 'mail.sqlite') };
}

function seedMailbox(db) {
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
    @id, @account_id, @thread_id, @mailbox, @uid, @rfc, NULL, '[]',
    @subject, '', 'friend@example.test', '[]', '[]', '[]', NULL,
    @sent_at, @sent_at, @html_body, 'body', 'snippet', @attachments_json, '[]',
    @is_read, @is_starred, @is_archived, @is_trashed, @is_spam, @snoozed_until, @is_sent, @is_draft,
    @analyzed_at, '', @smart_category, '', '',
    1, @source_imported, @sent_at, @sent_at
  )`);

  // Deterministic pseudo-random mix so every filter has hits and misses.
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const categories = ['primary', 'primary', 'logs', 'ops_quiet', 'github_ci'];
  const accountIds = ['acct-a', 'acct-b', 'acct-c'];
  let uid = 1;
  db.transaction(() => {
    for (const accountId of accountIds) {
      const created = '2020-01-01T00:00:00.000Z';
      insertAccount.run(accountId, `${accountId}@example.test`, accountId, created, created);
      for (let threadIndex = 0; threadIndex < 60; threadIndex += 1) {
        const threadId = `${accountId}-t${threadIndex}`;
        const count = 1 + Math.floor(next() * 4);
        insertThread.run(threadId, accountId, `Subject ${threadIndex}`, `subject ${threadIndex}`, NOW_ISO, NOW_ISO, NOW_ISO);
        for (let messageIndex = 0; messageIndex < count; messageIndex += 1) {
          const sentAt = new Date(Date.UTC(2025, 0, 1) + Math.floor(next() * 530) * 86400000).toISOString();
          const isSent = next() < 0.2 ? 1 : 0;
          insertMessage.run({
            id: `${threadId}-m${messageIndex}`,
            account_id: accountId,
            thread_id: threadId,
            mailbox: isSent ? 'Sent' : 'INBOX',
            uid: uid++,
            rfc: `<${threadId}-${messageIndex}@example.test>`,
            subject: `Subject ${threadIndex}`,
            sent_at: sentAt,
            // Large bodies are what made the old plan slow; keep some here.
            html_body: next() < 0.3 ? 'x'.repeat(6000) : '',
            attachments_json: next() < 0.25 ? JSON.stringify([{ filename: 'a.pdf' }]) : (next() < 0.1 ? 'not json' : '[]'),
            is_read: next() < 0.6 ? 1 : 0,
            is_starred: next() < 0.1 ? 1 : 0,
            is_archived: next() < 0.15 ? 1 : 0,
            is_trashed: next() < 0.05 ? 1 : 0,
            is_spam: next() < 0.05 ? 1 : 0,
            snoozed_until: next() < 0.05 ? '2026-07-01T00:00:00.000Z' : null,
            is_sent: isSent,
            is_draft: next() < 0.05 ? 1 : 0,
            analyzed_at: next() < 0.5 ? sentAt : null,
            smart_category: categories[Math.floor(next() * categories.length)],
            source_imported: next() < 0.9 ? 1 : 0,
          });
        }
      }
    }
  })();
  return accountIds;
}

/**
 * Reference answer: let SQLite pick the folder's messages (no indexes), then
 * group and filter in plain JavaScript.
 */
function referenceSearch(db, input, built) {
  const { params } = built;
  const placeholders = input.accountIds.map(() => '?').join(', ');
  const rows = db.prepare(`SELECT
      m.id, m.account_id, m.thread_id, m.is_read, m.is_starred, m.analyzed_at,
      COALESCE(m.source_imported, 1) AS source_imported, m.smart_category,
      COALESCE(m.sent_at, m.received_at, m.created_at) AS ts,
      CASE WHEN json_valid(m.attachments_json) AND json_array_length(m.attachments_json) > 0 THEN 1 ELSE 0 END AS has_attachment
    FROM messages m NOT INDEXED
    WHERE m.account_id IN (${placeholders})
      AND ${folderPredicate('m').replaceAll('@folder', '$folder').replaceAll('@now', '$now').replaceAll('@mailbox', '$mailbox')}`)
    .all(...input.accountIds, { folder: params.folder, now: params.now, mailbox: params.mailbox });

  const threads = new Map();
  for (const row of rows) {
    const key = `${row.account_id}\u0000${row.thread_id}`;
    const stats = threads.get(key) || {
      threadId: row.thread_id,
      latestAt: '',
      latestId: '',
      latestCategory: null,
      hasUnread: 0,
      hasStarred: 0,
      hasUnanalyzed: 0,
      importedCount: 0,
      hasAttachment: 0,
    };
    if (row.ts > stats.latestAt || (row.ts === stats.latestAt && row.id > stats.latestId)) {
      stats.latestAt = row.ts;
      stats.latestId = row.id;
      stats.latestCategory = row.smart_category;
    }
    if (row.is_read === 0) stats.hasUnread = 1;
    if (row.is_starred) stats.hasStarred = 1;
    if (row.source_imported === 1 && row.analyzed_at === null) stats.hasUnanalyzed = 1;
    if (row.source_imported === 1) stats.importedCount += 1;
    if (row.has_attachment) stats.hasAttachment = 1;
    threads.set(key, stats);
  }

  const query = input.parsed;
  const matched = [...threads.values()].filter((stats) => {
    if (query.hasAttachment === true && !stats.hasAttachment) return false;
    if (query.hasAttachment === false && stats.hasAttachment) return false;
    if (params.after && !(stats.latestAt >= params.after)) return false;
    if (params.before && !(stats.latestAt < params.before)) return false;
    if (query.isUnread === true && !stats.hasUnread) return false;
    if (query.isUnread === false && stats.hasUnread) return false;
    if (query.isStarred === true && !stats.hasStarred) return false;
    if (query.isStarred === false && stats.hasStarred) return false;
    if (query.isAnalyzed === true && !(stats.hasUnanalyzed === 0 && stats.importedCount > 0)) return false;
    if (query.isAnalyzed === false && !stats.hasUnanalyzed) return false;
    return true;
  });
  const visible = input.hideQuiet ? matched.filter((stats) => stats.latestCategory !== 'ops_quiet') : matched;
  const paged = input.category ? visible.filter((stats) => stats.latestCategory === input.category) : visible;
  paged.sort((a, b) => (a.latestAt === b.latestAt
    ? (a.threadId < b.threadId ? 1 : -1)
    : (a.latestAt < b.latestAt ? 1 : -1)));
  const counts = new Map();
  for (const stats of visible) {
    if (stats.latestCategory === null || stats.latestCategory === 'ops_quiet') continue;
    counts.set(stats.latestCategory, (counts.get(stats.latestCategory) || 0) + 1);
  }
  return {
    threadIds: paged.slice(input.offset, input.offset + input.limit).map((stats) => stats.threadId),
    total: paged.length,
    categoryCounts: [...counts].map(([category, count]) => ({ category, count }))
      .sort((a, b) => a.category.localeCompare(b.category)),
  };
}

function snapshot(result) {
  return {
    threadIds: result.threadIds,
    total: result.total,
    categoryCounts: [...result.categoryCounts]
      .map((row) => ({ category: row.category, count: Number(row.count) }))
      .sort((a, b) => String(a.category).localeCompare(String(b.category))),
  };
}

function input(accountIds, raw, extra = {}) {
  return {
    accountIds,
    folder: 'inbox',
    parsed: parseMailboxQuery(raw),
    limit: 25,
    offset: 0,
    nowIso: NOW_ISO,
    ...extra,
  };
}

const FILTER_QUERIES = [
  'after:2026/03/01',
  'before:2025/09/01',
  'after:2025/06/01 before:2026/01/01',
  'is:unread',
  'is:read',
  'is:unanalyzed',
  'is:analyzed',
  'is:unanalyzed after:2026/02/01',
  'has:attachment',
  '-has:attachment',
  'has:attachment is:unread after:2025/10/01',
  'is:starred',
];

test('date and state filters match a plain reference in every folder, page and category', (t) => {
  const db = createDatabase(tempConfig(t));
  t.after(() => db.close());
  const accountIds = seedMailbox(db);
  const shapes = [
    { name: 'all accounts', accounts: accountIds },
    { name: 'one account', accounts: [accountIds[1]] },
  ];
  const folders = ['inbox', 'all', 'sent', 'archive', 'starred', 'snoozed', 'trash'];
  let checked = 0;
  for (const raw of FILTER_QUERIES) {
    for (const folder of folders) {
      for (const shape of shapes) {
        for (const extra of [{}, { hideQuiet: true }, { category: 'primary' }, { offset: 5, limit: 7 }]) {
          const searchInput = input(shape.accounts, raw, { folder, ...extra });
          const built = buildConversationSearch(searchInput);
          const actual = snapshot(executeConversationSearch(db, built));
          const expected = referenceSearch(db, searchInput, built);
          assert.deepEqual(actual, expected, `${raw} | ${folder} | ${shape.name} | ${JSON.stringify(extra)}`);
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked > 600);
});

test('date and state filters read only the thread-stats index, never message rows', (t) => {
  const db = createDatabase(tempConfig(t));
  t.after(() => db.close());
  const accountIds = seedMailbox(db);
  db.exec('ANALYZE');
  for (const raw of FILTER_QUERIES) {
    for (const folder of ['inbox', 'all', 'sent']) {
      const built = buildConversationSearch(input(accountIds, raw, { folder }));
      assert.ok(built.statsSql, `${raw} | ${folder} should use the one-pass stats statement`);
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${built.statsSql}`).all(built.params).map((row) => row.detail);
      const scans = plan.filter((detail) => /^(SCAN|SEARCH) m\b/.test(detail));
      assert.ok(scans.length > 0, `${raw} | ${folder}: ${plan.join(' / ')}`);
      for (const detail of scans) {
        assert.match(detail, new RegExp(`COVERING INDEX ${THREAD_STATS_INDEX}`), `${raw} | ${folder}: ${detail}`);
      }
      // The latest-category lookup touches one row per matching thread only.
      const head = plan.filter((detail) => /\bhead\b/.test(detail));
      for (const detail of head) assert.match(detail, new RegExp(THREAD_STATS_INDEX));
      assert.ok(!plan.some((detail) => /SCAN messages\b|SCAN m$/.test(detail)), plan.join(' / '));
    }
  }
});

test('the thread-stats index is created on startup and survives a restart unchanged', (t) => {
  const config = tempConfig(t);
  let db = createDatabase(config);
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(THREAD_STATS_INDEX)?.sql;
  assert.ok(sql, 'expected the thread-stats index');
  db.close();
  db = createDatabase(config);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(THREAD_STATS_INDEX)?.sql, sql);
});
