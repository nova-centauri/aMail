import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDatabase, createRepositories } from '../db.js';
import { parseMailboxQuery } from '../mail/search-query.js';
import { toFtsMatchQuery } from './fts.js';
import { createSearchRead } from './search-read.js';
import {
  buildConversationSearch,
  executeConversationSearch,
} from './conversation-search.js';

const NOW_ISO = '2026-06-15T12:00:00.000Z';

function tempConfig(t, extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-search-hits-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, dbPath: path.join(dataDir, 'mail.sqlite'), ...extra };
}

function seedAccount(repos, email) {
  return repos.accounts.create({
    email,
    display_name: email.split('@')[0],
    avatar_blob: null,
    avatar_mime: null,
    color: '#1a73e8',
    provider: 'custom',
    imap_host: 'imap.example.test',
    imap_port: 993,
    imap_secure: 1,
    smtp_host: 'smtp.example.test',
    smtp_port: 465,
    smtp_secure: 1,
    credential_ciphertext: 'x',
    signature: '',
    sync_enabled: 0,
  });
}

let uidSeq = 1;

function addMessage(repos, account, extra = {}) {
  const uid = extra.uid || uidSeq++;
  const sentAt = extra.sent_at || '2026-03-01T00:00:00.000Z';
  const subject = extra.subject || 'Hello';
  const threadId = extra.thread_id || repos.threads.create({
    account_id: account.id,
    subject,
    normalized_subject: subject.toLowerCase(),
    latest_at: sentAt,
  }).id;
  const message = repos.messages.upsert({
    account_id: account.id,
    thread_id: threadId,
    mailbox: extra.mailbox || 'INBOX',
    uid,
    rfc_message_id: extra.rfc_message_id || `<${account.id}-${uid}@example.test>`,
    in_reply_to: null,
    references_json: '[]',
    subject,
    from_name: extra.from_name || '',
    from_email: extra.from_email || 'friend@example.test',
    to_json: extra.to_json || JSON.stringify([{ email: account.email }]),
    cc_json: extra.cc_json || '[]',
    bcc_json: extra.bcc_json || '[]',
    reply_to_json: extra.reply_to_json || null,
    sent_at: sentAt,
    received_at: extra.received_at || sentAt,
    html_body: extra.html_body || '',
    text_body: extra.text_body || extra.snippet || subject,
    snippet: extra.snippet || extra.text_body || subject,
    attachments_json: extra.attachments_json || '[]',
    labels_json: '[]',
    is_read: extra.is_read ?? 1,
    is_starred: extra.is_starred ?? 0,
    is_archived: extra.is_archived ?? 0,
    is_trashed: extra.is_trashed ?? 0,
    is_spam: extra.is_spam ?? 0,
    snoozed_until: extra.snoozed_until || null,
    is_sent: extra.is_sent ?? 0,
    is_draft: extra.is_draft ?? 0,
    analyzed_at: extra.analyzed_at ?? null,
    smart_category: extra.smart_category || 'primary',
    source_imported: extra.source_imported ?? 1,
  });
  return { threadId, message };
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

function searchInput(accountIds, raw, extra = {}) {
  const parsed = parseMailboxQuery(raw);
  return {
    accountIds,
    folder: 'inbox',
    parsed,
    ftsQuery: parsed.text ? toFtsMatchQuery(parsed.text) : '',
    limit: 50,
    offset: 0,
    nowIso: NOW_ISO,
    ...extra,
  };
}

function runSearch(db, input) {
  return executeConversationSearch(db, buildConversationSearch(input));
}

function seedEquivalenceMailbox(repos) {
  const alpha = seedAccount(repos, 'owner-alpha@example.test');
  const beta = seedAccount(repos, 'owner-beta@example.test');
  const threads = {};

  threads.invoice = addMessage(repos, alpha, {
    subject: 'January invoice',
    from_email: 'ada@example.com',
    from_name: 'Ada Lovelace',
    to_json: JSON.stringify([{ email: 'owner-alpha@example.test' }]),
    text_body: 'please pay the invoice valente',
    sent_at: '2026-03-10T00:00:00.000Z',
    is_read: 0,
    attachments_json: JSON.stringify([{ filename: 'invoice.pdf' }]),
    analyzed_at: '2026-03-11T00:00:00.000Z',
  }).threadId;

  threads.quote = addMessage(repos, alpha, {
    subject: 'Quote for print',
    from_email: 'bob@vendor.test',
    to_json: JSON.stringify([{ email: 'ada@example.com' }]),
    text_body: 'quote attached',
    sent_at: '2026-04-01T00:00:00.000Z',
    is_starred: 1,
    analyzed_at: '2026-04-02T00:00:00.000Z',
  }).threadId;

  threads.localAda = addMessage(repos, alpha, {
    subject: 'Status update',
    from_email: 'ada@other.com',
    text_body: 'status only',
    sent_at: '2026-02-01T00:00:00.000Z',
  }).threadId;

  threads.cutSticks = addMessage(repos, alpha, {
    subject: 'Cut Sticks order',
    from_email: 'karl@mitchellgraphics.com',
    to_json: JSON.stringify([{ email: 'orders@example.test' }]),
    cc_json: JSON.stringify([{ email: 'owner-alpha@example.test' }]),
    text_body: 'Cut Sticks shipping',
    sent_at: '2026-05-20T00:00:00.000Z',
    is_read: 0,
    smart_category: 'ops_quiet',
  }).threadId;

  threads.sentKarl = addMessage(repos, alpha, {
    subject: 'Re: Cut Sticks',
    from_email: 'owner-alpha@example.test',
    to_json: JSON.stringify([{ email: 'karl@mitchellgraphics.com' }]),
    text_body: 'we can reprint',
    sent_at: '2026-05-21T00:00:00.000Z',
    is_sent: 1,
    mailbox: 'INBOX',
    analyzed_at: '2026-05-21T00:00:00.000Z',
  }).threadId;

  threads.unanalyzed = addMessage(repos, alpha, {
    subject: 'New lead',
    from_email: 'lead@valente.cl',
    text_body: 'valente wants a quote',
    sent_at: '2026-06-01T00:00:00.000Z',
    is_read: 0,
  }).threadId;

  threads.envelope = addMessage(repos, alpha, {
    subject: 'Envelope only',
    from_email: 'imap@example.test',
    text_body: '',
    snippet: 'Envelope only',
    sent_at: '2026-01-15T00:00:00.000Z',
    source_imported: 0,
  }).threadId;

  const threadReply = addMessage(repos, alpha, {
    subject: 'Thread with mixed recipients',
    from_email: 'first@example.test',
    to_json: JSON.stringify([{ email: 'nobody@example.test' }]),
    text_body: 'first message',
    sent_at: '2026-03-01T00:00:00.000Z',
  });
  addMessage(repos, alpha, {
    thread_id: threadReply.threadId,
    subject: 'Thread with mixed recipients',
    from_email: 'second@example.test',
    to_json: JSON.stringify([{ email: 'cotizador01@valente.cl' }]),
    text_body: 'second message',
    sent_at: '2026-03-02T00:00:00.000Z',
  });
  threads.mixed = threadReply.threadId;

  threads.betaHello = addMessage(repos, beta, {
    subject: 'Hello from beta',
    from_email: 'friend@example.test',
    to_json: JSON.stringify([{ email: 'owner-beta@example.test' }]),
    text_body: 'hello beta inbox',
    sent_at: '2026-05-01T00:00:00.000Z',
    analyzed_at: '2026-05-02T00:00:00.000Z',
  }).threadId;

  threads.betaSent = addMessage(repos, beta, {
    subject: 'Beta sent mail',
    from_email: 'owner-beta@example.test',
    to_json: JSON.stringify([{ email: 'karl@mitchellgraphics.com', name: 'Karl' }]),
    text_body: 'sent from beta',
    sent_at: '2026-05-22T00:00:00.000Z',
    is_sent: 1,
    analyzed_at: '2026-05-22T00:00:00.000Z',
  }).threadId;

  threads.archived = addMessage(repos, alpha, {
    subject: 'Old archive',
    from_email: 'archive@example.test',
    text_body: 'archived valente note',
    sent_at: '2025-12-01T00:00:00.000Z',
    is_archived: 1,
    analyzed_at: '2025-12-02T00:00:00.000Z',
  }).threadId;

  threads.github = addMessage(repos, alpha, {
    subject: 'CI failed',
    from_email: 'notifications@github.com',
    text_body: 'workflow failed',
    sent_at: '2026-04-15T00:00:00.000Z',
    smart_category: 'github_ci',
    analyzed_at: '2026-04-15T00:00:00.000Z',
  }).threadId;

  return { alpha, beta, threads, accountIds: [alpha.id, beta.id] };
}

function equivalenceCases({ accountIds, alpha, beta, threads }) {
  return [
    { name: 'rare keyword', input: searchInput(accountIds, 'valente') },
    { name: 'common keyword', input: searchInput(accountIds, 'quote') },
    { name: 'from email', input: searchInput(accountIds, 'from:ada@example.com') },
    { name: 'from local-part', input: searchInput(accountIds, 'from:ada') },
    { name: 'from domain', input: searchInput(accountIds, 'from:vendor.test') },
    { name: 'to address', input: searchInput(accountIds, 'to:karl@mitchellgraphics.com') },
    { name: 'to valente recipient', input: searchInput(accountIds, 'to:cotizador01@valente.cl') },
    { name: 'subject phrase', input: searchInput(accountIds, 'subject:"Cut Sticks"') },
    { name: 'subject word', input: searchInput(accountIds, 'subject:invoice') },
    { name: 'not from', input: searchInput(accountIds, '-from:bob@vendor.test') },
    { name: 'not to', input: searchInput(accountIds, '-to:ada@example.com') },
    { name: 'not subject', input: searchInput(accountIds, '-subject:quote') },
    { name: 'has attachment', input: searchInput(accountIds, 'has:attachment') },
    { name: 'no attachment', input: searchInput(accountIds, '-has:attachment') },
    { name: 'is unread', input: searchInput(accountIds, 'is:unread') },
    { name: 'is read', input: searchInput(accountIds, 'is:read') },
    { name: 'is starred', input: searchInput(accountIds, 'is:starred') },
    { name: 'is unstarred', input: searchInput(accountIds, 'is:unstarred') },
    { name: 'is analyzed', input: searchInput(accountIds, 'is:analyzed') },
    { name: 'is unanalyzed', input: searchInput(accountIds, 'is:unanalyzed') },
    { name: 'after date', input: searchInput(accountIds, 'after:2026-04-01') },
    { name: 'before date', input: searchInput(accountIds, 'before:2026-03-01') },
    { name: 'from plus text', input: searchInput(accountIds, 'from:ada@example.com invoice') },
    { name: 'to plus after', input: searchInput(accountIds, 'to:karl@mitchellgraphics.com after:2026-01-01') },
    { name: 'subject plus unread', input: searchInput(accountIds, 'subject:invoice is:unread') },
    { name: 'from plus to', input: searchInput(accountIds, 'from:ada@example.com to:owner-alpha@example.test') },
    { name: 'missing from domain', input: searchInput(accountIds, 'from:does-not-exist.invalid') },
    { name: 'person from ada', input: searchInput(accountIds, '', { personEmails: ['ada@example.com'] }) },
    { name: 'person karl', input: searchInput(accountIds, '', { personEmails: ['karl@mitchellgraphics.com'] }) },
    { name: 'fts plus extra thread', input: searchInput(accountIds, 'invoice', { extraThreadIds: [threads.envelope] }) },
    { name: 'restrict threads', input: searchInput(accountIds, 'is:unread', { restrictThreadIds: [threads.invoice, threads.cutSticks] }) },
    { name: 'hide quiet keyword', input: searchInput(accountIds, 'valente', { hideQuiet: true }) },
    { name: 'primary category page', input: searchInput(accountIds, 'is:read', { category: 'primary' }) },
    { name: 'sent folder to:', input: searchInput(accountIds, 'to:karl@mitchellgraphics.com', { folder: 'sent' }) },
    { name: 'all folder keyword', input: searchInput(accountIds, 'valente', { folder: 'all' }) },
    { name: 'single account', input: searchInput([beta.id], 'hello') },
    { name: 'alpha only from ada', input: searchInput([alpha.id], 'from:ada@example.com') },
    { name: 'paged invoice', input: searchInput(accountIds, 'is:unstarred', { limit: 2, offset: 1 }) },
  ];
}

function seedScanMailbox(db, { accounts = 3, messagesPerAccount = 800, rareTo = 'rare-recipient@example.test' } = {}) {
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
    ?, ?, ?, 'INBOX', ?, ?, NULL, '[]',
    ?, '', ?, ?, '[]', '[]', NULL,
    ?, ?, '', ?, ?, '[]', '[]',
    0, 0, 0, 0, 0, NULL, 0, 0,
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
        const isRare = accountIndex === 0 && messageIndex === 7;
        const isKeyword = messageIndex % 400 === 3;
        insertThread.run(threadId, accountId, isRare ? 'Rare recipient' : `Subject ${messageIndex}`, `subject ${messageIndex}`, sentAt, sentAt, sentAt);
        insertMessage.run(
          messageId,
          accountId,
          threadId,
          messageIndex + 1,
          `<${messageId}@example.test>`,
          isRare ? 'Rare recipient' : `Subject ${messageIndex}`,
          `friend${messageIndex}@example.test`,
          JSON.stringify([{ email: isRare ? rareTo : `owner${accountIndex}@example.test` }]),
          sentAt,
          sentAt,
          isKeyword ? 'unique-needle-token body' : `body ${messageIndex}`,
          isKeyword ? 'unique-needle-token body' : `body ${messageIndex}`,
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

test('candidate-hit search matches the old full-scan path for many query shapes', (t) => {
  const config = tempConfig(t);
  const db = createDatabase(config);
  const repos = createRepositories(db);
  t.after(() => repos.close());
  const seeded = seedEquivalenceMailbox(repos);
  const cases = equivalenceCases(seeded);
  assert.ok(cases.length >= 30, `expected at least 30 query shapes, got ${cases.length}`);

  for (const { name, input } of cases) {
    const expected = snapshot(runSearch(db, { ...input, forceFullScan: true }));
    const actual = snapshot(runSearch(db, input));
    assert.deepEqual(actual, expected, name);
  }
});

test('candidate-hit search matches through the worker on an encrypted database', async (t) => {
  const config = tempConfig(t, {
    databaseKey: Buffer.alloc(32, 11),
    encryptDatabase: true,
    env: 'test',
    searchReadWorker: true,
    searchQueryDeadlineMs: 8_000,
  });
  const db = createDatabase(config);
  const repos = createRepositories(db);
  t.after(() => repos.close());
  const seeded = seedEquivalenceMailbox(repos);
  const searchRead = createSearchRead({ config });
  t.after(() => searchRead.close());
  const cases = equivalenceCases(seeded);

  for (const { name, input } of cases) {
    const expected = snapshot(runSearch(db, { ...input, forceFullScan: true }));
    const direct = snapshot(runSearch(db, input));
    const worker = snapshot(await searchRead.searchConversations(input));
    assert.deepEqual(direct, expected, `${name} direct`);
    assert.deepEqual(worker, expected, `${name} worker`);
  }
});

test('to: and text plans seek candidate threads instead of scanning each thread by account', (t) => {
  const config = tempConfig(t);
  const db = createDatabase(config);
  t.after(() => db.close());
  seedScanMailbox(db, { accounts: 2, messagesPerAccount: 200 });
  const toInput = {
    accountIds: ['acct-0', 'acct-1'],
    folder: 'inbox',
    parsed: parseMailboxQuery('to:rare-recipient@example.test'),
    limit: 50,
    offset: 0,
    nowIso: NOW_ISO,
  };
  const after = buildConversationSearch(toInput);
  const before = buildConversationSearch({ ...toInput, forceFullScan: true });
  const afterPlan = planText(db, after.pageSql, after.params);
  const beforePlan = planText(db, before.pageSql, before.params);
  assert.match(afterPlan, /idx_messages_thread/);
  assert.doesNotMatch(afterPlan, /CORRELATED SCALAR SUBQUERY/);
  assert.doesNotMatch(after.pageSql, /EXISTS \(/);
  assert.match(beforePlan, /CORRELATED SCALAR SUBQUERY/);
  // The old per-thread EXISTS used to re-read every message of the account
  // (idx_messages_analyzed); the folder-state index now lets it seek the thread.
  assert.match(beforePlan, /idx_messages_folder_state \(account_id=\? AND thread_id=\?\)/);
  assert.match(before.pageSql, /EXISTS \(/);

  const textInput = {
    accountIds: ['acct-0', 'acct-1'],
    folder: 'all',
    parsed: parseMailboxQuery('unique-needle-token'),
    ftsQuery: toFtsMatchQuery('unique-needle-token'),
    limit: 50,
    offset: 0,
    nowIso: NOW_ISO,
  };
  const textAfter = buildConversationSearch(textInput);
  const textBefore = buildConversationSearch({ ...textInput, forceFullScan: true });
  const textAfterPlan = planText(db, textAfter.pageSql, textAfter.params);
  assert.match(textAfter.pageSql, /fts_hits AS MATERIALIZED/);
  assert.doesNotMatch(textAfter.pageSql, /EXISTS \(/);
  assert.match(textBefore.pageSql, /messages_fts MATCH/);
  assert.match(textAfterPlan, /idx_messages_thread|messages_fts/);
});

test('folder listings and state filters are answered from the folder-state index alone', (t) => {
  const config = tempConfig(t);
  const db = createDatabase(config);
  t.after(() => db.close());
  seedScanMailbox(db, { accounts: 2, messagesPerAccount: 200 });
  const base = { accountIds: ['acct-0', 'acct-1'], limit: 50, offset: 0, nowIso: NOW_ISO };
  const cases = [
    { folder: 'sent', hideQuiet: true },
    { folder: 'all', hideQuiet: true },
    { folder: 'archive', hideQuiet: true },
    { folder: 'starred', hideQuiet: true },
    { folder: 'inbox', parsed: parseMailboxQuery('is:unanalyzed') },
    { folder: 'inbox', parsed: parseMailboxQuery('is:unread has:attachment') },
    { folder: 'all', parsed: parseMailboxQuery('after:2026-01-01') },
  ];
  for (const input of cases) {
    const built = buildConversationSearch({ ...base, ...input });
    for (const sql of [built.pageSql, built.countSql, built.categorySql]) {
      const plan = planText(db, sql, built.params);
      // "COVERING" is the point: a plain "USING INDEX" opens each message row,
      // and on an encrypted mailbox that decrypts its body.
      assert.match(plan, /SEARCH m USING COVERING INDEX idx_messages_folder_state/, `${JSON.stringify(input)}\n${plan}`);
      assert.doesNotMatch(plan, /SCAN m\b/);
    }
  }
});

test('the drafts badge and the draft list seek draft rows instead of walking each account', (t) => {
  const config = tempConfig(t);
  const db = createDatabase(config);
  t.after(() => db.close());
  seedScanMailbox(db, { accounts: 2, messagesPerAccount: 200 });
  const listPlan = planText(db, `SELECT * FROM messages INDEXED BY idx_messages_drafts
    WHERE account_id = ? AND is_draft = 1 AND is_trashed = 0 AND is_spam = 0
    ORDER BY COALESCE(received_at, sent_at, created_at) DESC`, ['acct-0']);
  assert.match(listPlan, /idx_messages_drafts/);
  assert.doesNotMatch(listPlan, /TEMP B-TREE/);
  const badgePlan = planText(db, `SELECT COUNT(*) FROM messages INDEXED BY idx_messages_drafts
    WHERE account_id IN (?, ?) AND is_draft = 1 AND is_trashed = 0 AND is_spam = 0`, ['acct-0', 'acct-1']);
  assert.match(badgePlan, /SEARCH messages USING INDEX idx_messages_drafts \(account_id=\?\)/);
});

test('candidate hits beat a full-scan to: search on a few thousand messages', (t) => {
  const config = tempConfig(t);
  const db = createDatabase(config);
  t.after(() => db.close());
  const accountIds = seedScanMailbox(db, { accounts: 3, messagesPerAccount: 900 });
  const input = {
    accountIds,
    folder: 'inbox',
    parsed: parseMailboxQuery('to:rare-recipient@example.test'),
    limit: 50,
    offset: 0,
    nowIso: NOW_ISO,
  };
  const afterBuilt = buildConversationSearch(input);
  const beforeBuilt = buildConversationSearch({ ...input, forceFullScan: true });
  const run = (built) => executeConversationSearch(db, built);
  run(beforeBuilt);
  run(afterBuilt);
  const before = timeMs(() => run(beforeBuilt));
  const after = timeMs(() => run(afterBuilt));
  assert.equal(after.result.total, 1);
  assert.deepEqual(after.result.threadIds, before.result.threadIds);
  assert.ok(
    after.durationMs < before.durationMs || after.durationMs < 250,
    `expected candidate hits ${after.durationMs.toFixed(1)}ms to beat full scan ${before.durationMs.toFixed(1)}ms`,
  );
});
