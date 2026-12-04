/**
 * Opt-in search candidate-hit benchmark. Not part of `npm test`.
 *
 *   node scripts/search-hits-bench.js
 *   node scripts/search-hits-bench.js --accounts 6 --messages 20000 --encrypted
 *
 * Prints before/after timings and EXPLAIN QUERY PLAN for the old full-scan
 * path vs candidate-hit SQL on a synthetic mailbox. Wall-clock numbers are
 * informational; CI uses conversation-search-hits.test.js.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase, createRepositories } from '../server/db.js';
import { buildConversationSearch, executeConversationSearch } from '../server/services/conversation-search.js';
import { parseMailboxQuery } from '../server/mail/search-query.js';
import { toFtsMatchQuery } from '../server/services/fts.js';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] || fallback;
}

const ACCOUNT_COUNT = Number(arg('accounts', 6));
const MESSAGES_PER_ACCOUNT = Number(arg('messages', 8_000));
const ENCRYPTED = process.argv.includes('--encrypted') || process.argv.includes('--encrypt');
const AFTER_ONLY = process.argv.includes('--after-only');
const BEFORE_TIMEOUT_MS = Number(arg('before-timeout-ms', 20_000));
const RARE_TO = 'karl@mitchellgraphics.com';
const RARE_TOKEN = 'valente-unique-needle';
const COMMON_TOKEN = 'invoice';

function seedMailbox(db, { accounts, messagesPerAccount }) {
  const insertAccount = db.prepare(`INSERT INTO accounts (
    id, email, display_name, avatar_blob, avatar_mime, color, provider,
    imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
    credential_ciphertext, signature, sync_enabled, created_at, updated_at
  ) VALUES (?, ?, ?, NULL, NULL, '#1a73e8', 'custom', 'imap.test', 993, 1, 'smtp.test', 465, 1, 'x', '', 0, ?, ?)`);
  const insertThread = db.prepare(`INSERT INTO threads (
    id, account_id, subject, normalized_subject, participants_json, snippet,
    latest_at, message_count, unread_count, unanalyzed_count, is_starred, labels_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, '[]', 'snippet', ?, 1, 1, 1, 0, '[]', ?, ?)`);
  const insertMessage = db.prepare(`INSERT INTO messages (
    id, account_id, thread_id, mailbox, uid, rfc_message_id, in_reply_to, references_json,
    subject, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
    sent_at, received_at, html_body, text_body, snippet, attachments_json, labels_json,
    is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent, is_draft,
    analyzed_at, analyzed_by, smart_category, smart_category_reason, smart_category_rule,
    smart_category_version, source_imported, created_at, updated_at
  ) VALUES (
    ?, ?, ?, ?, ?, ?, NULL, '[]',
    ?, '', ?, ?, '[]', '[]', NULL,
    ?, ?, '', ?, ?, '[]', '[]',
    0, 0, 0, 0, 0, NULL, ?, 0,
    NULL, '', 'primary', '', '',
    1, 1, ?, ?
  )`);
  const accountIds = [];
  db.transaction(() => {
    for (let accountIndex = 0; accountIndex < accounts; accountIndex += 1) {
      const accountId = `acct-${accountIndex}`;
      const created = '2020-01-01T00:00:00.000Z';
      insertAccount.run(accountId, `owner${accountIndex}@example.test`, `Owner ${accountIndex}`, created, created);
      accountIds.push(accountId);
      for (let messageIndex = 0; messageIndex < messagesPerAccount; messageIndex += 1) {
        const threadId = `thr-${accountIndex}-${messageIndex}`;
        const messageId = `msg-${accountIndex}-${messageIndex}`;
        const sentAt = new Date(Date.UTC(2026, 0, 1, 0, 0, messageIndex)).toISOString();
        const isRareTo = accountIndex === 0 && messageIndex === 11;
        const isRareKeyword = accountIndex === 1 && messageIndex === 17;
        const isCutSticks = accountIndex === 2 && messageIndex === 23;
        const isCommon = messageIndex % 10 === 0;
        const isSent = isRareTo || messageIndex % 7 === 0;
        const subject = isCutSticks ? 'Cut Sticks order' : (isCommon ? `Invoice ${messageIndex}` : `Subject ${messageIndex}`);
        const toEmail = isRareTo ? RARE_TO : `owner${accountIndex}@example.test`;
        const body = isRareKeyword ? `${RARE_TOKEN} body` : (isCommon ? `${COMMON_TOKEN} body ${messageIndex}` : `body ${messageIndex}`);
        insertThread.run(threadId, accountId, subject, subject.toLowerCase(), sentAt, sentAt, sentAt);
        insertMessage.run(
          messageId,
          accountId,
          threadId,
          isSent ? 'INBOX' : 'INBOX',
          messageIndex + 1,
          `<${messageId}@example.test>`,
          subject,
          `friend${messageIndex}@example.test`,
          JSON.stringify([{ email: toEmail }]),
          sentAt,
          sentAt,
          body,
          body,
          isSent ? 1 : 0,
          sentAt,
          sentAt,
        );
      }
    }
  })();
  db.exec(`INSERT INTO messages_fts(rowid, subject, snippet, from_name, from_email, recipients, text_body, attachments)
    SELECT rowid, subject, snippet, from_name, from_email, coalesce(to_json, ''), text_body, '' FROM messages`);
  return accountIds;
}

function timeMs(work) {
  const started = process.hrtime.bigint();
  const result = work();
  return { result, durationMs: Number(process.hrtime.bigint() - started) / 1e6 };
}

function planText(db, sql, params) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => row.detail).join('\n');
}

function measure(db, input) {
  const afterBuilt = buildConversationSearch({ ...input, nowIso: '2026-10-18T00:00:00.000Z' });
  const beforeBuilt = buildConversationSearch({ ...input, nowIso: '2026-10-18T00:00:00.000Z', forceFullScan: true });
  const afterPlan = planText(db, afterBuilt.pageSql, afterBuilt.params);
  const beforePlan = planText(db, beforeBuilt.pageSql, beforeBuilt.params);
  const after = timeMs(() => executeConversationSearch(db, afterBuilt));
  let before = { durationMs: null, result: null, timedOut: AFTER_ONLY };
  if (!AFTER_ONLY) {
    const started = Date.now();
    const timed = timeMs(() => executeConversationSearch(db, beforeBuilt));
    before = {
      ...timed,
      timedOut: Date.now() - started >= BEFORE_TIMEOUT_MS,
    };
  }
  return {
    afterMs: Number(after.durationMs.toFixed(2)),
    beforeMs: before.durationMs == null ? null : Number(Number(before.durationMs).toFixed(2)),
    beforeTimedOut: before.timedOut,
    afterTotal: after.result.total,
    beforeTotal: before.result?.total ?? null,
    afterPlan,
    beforePlan,
  };
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-search-hits-bench-'));
const config = {
  dataDir,
  dbPath: path.join(dataDir, 'mail.sqlite'),
  ...(ENCRYPTED ? { databaseKey: Buffer.alloc(32, 5), encryptDatabase: true } : {}),
};
const db = createDatabase(config);
const repos = createRepositories(db);

try {
  const accountIds = seedMailbox(db, { accounts: ACCOUNT_COUNT, messagesPerAccount: MESSAGES_PER_ACCOUNT });
  const queries = [
    {
      name: 'rareKeywordAll',
      input: {
        accountIds,
        folder: 'all',
        parsed: parseMailboxQuery(RARE_TOKEN),
        ftsQuery: toFtsMatchQuery(RARE_TOKEN),
        limit: 50,
        offset: 0,
      },
    },
    {
      name: 'toAddressSent',
      input: {
        accountIds,
        folder: 'sent',
        parsed: parseMailboxQuery(`to:${RARE_TO}`),
        limit: 50,
        offset: 0,
      },
    },
    {
      name: 'subjectInbox',
      input: {
        accountIds,
        folder: 'inbox',
        parsed: parseMailboxQuery('subject:"Cut Sticks"'),
        limit: 50,
        offset: 0,
      },
    },
    {
      name: 'commonKeywordAll',
      input: {
        accountIds,
        folder: 'all',
        parsed: parseMailboxQuery(COMMON_TOKEN),
        ftsQuery: toFtsMatchQuery(COMMON_TOKEN),
        limit: 50,
        offset: 0,
      },
    },
    {
      name: 'fromEmailInbox',
      input: {
        accountIds,
        folder: 'inbox',
        parsed: parseMailboxQuery('from:friend11@example.test'),
        limit: 50,
        offset: 0,
      },
    },
  ];

  const results = {};
  for (const query of queries) {
    results[query.name] = measure(db, query.input);
  }

  const report = {
    accounts: ACCOUNT_COUNT,
    messages: ACCOUNT_COUNT * MESSAGES_PER_ACCOUNT,
    encrypted: ENCRYPTED,
    howMeasured: 'hrtime around executeConversationSearch on a freshly seeded synthetic mailbox; before = forceFullScan (stats window + correlated EXISTS), after = candidate hit CTEs materialized once per search',
    queries: Object.fromEntries(Object.entries(results).map(([name, row]) => [name, {
      beforeMs: row.beforeMs,
      afterMs: row.afterMs,
      beforeTotal: row.beforeTotal,
      afterTotal: row.afterTotal,
      beforeTimedOut: row.beforeTimedOut,
    }])),
    plans: Object.fromEntries(Object.entries(results).map(([name, row]) => [name, {
      before: row.beforePlan,
      after: row.afterPlan,
    }])),
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  repos.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
