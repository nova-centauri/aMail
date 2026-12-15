import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { simpleParser } from 'mailparser';
import { createDatabase, createRepositories } from '../db.js';
import { createMailService } from './mail-service.js';
import { encryptJson } from './crypto.js';
import { createFakeImapServer } from './fake-imap.test-support.js';

const credentialKey = Buffer.alloc(32, 9);

function harness(t, { imap = {}, config = {}, provider = 'custom', email = 'owner@example.test', attachmentFetcher = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-server-drafts-'));
  const fullConfig = {
    dataDir,
    dbPath: path.join(dataDir, 'mail.sqlite'),
    credentialKey,
    syncTimeoutMs: 5_000,
    syncBatchSize: 50,
    imapPoolIdleMs: 0,
    ...config,
  };
  const repos = createRepositories(createDatabase(fullConfig));
  const server = createFakeImapServer(imap);
  const logs = [];
  const sent = [];
  let counter = 0;
  const service = createMailService({
    config: fullConfig,
    repos,
    logger: {
      info(fields, message) { logs.push({ level: 'info', fields, message }); },
      warn(fields, message) { logs.push({ level: 'warn', fields, message }); },
      error() {},
      debug() {},
    },
    ImapClient: server.FakeImapClient,
    createSmtpTransport: () => ({
      async sendMail(payload) {
        sent.push(payload);
        return { accepted: payload.envelope.to, rejected: [] };
      },
      close() {},
    }),
    createMessageId: () => `<draft-${++counter}@example.test>`,
    attachmentFetcher,
  });
  const account = repos.accounts.create({
    email, display_name: 'Owner', color: '#1a73e8', provider,
    avatar_blob: null, avatar_mime: null,
    imap_host: 'imap.example.test', imap_port: 993, imap_secure: 1,
    smtp_host: 'smtp.example.test', smtp_port: 465, smtp_secure: 1,
    credential_ciphertext: encryptJson({ username: email, password: 'test-only' }, credentialKey),
    signature: '', sync_enabled: 1,
  });
  t.after(async () => {
    await service.close?.().catch(() => {});
    repos.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { repos, service, server: server.state, account, logs, sent };
}

function seedReceived(repos, account, { messageId = '<original@example.test>', references = [] } = {}) {
  const thread = repos.threads.create({
    account_id: account.id, subject: 'Dialing for dollars', normalized_subject: 'dialing for dollars',
    latest_at: '2026-10-28T12:00:00.000Z',
  });
  const message = repos.messages.upsert({
    account_id: account.id, thread_id: thread.id, mailbox: 'INBOX', uid: 5,
    rfc_message_id: messageId, in_reply_to: null, references_json: JSON.stringify(references),
    subject: 'Dialing for dollars', from_name: 'Jim', from_email: 'jim@example.test',
    to_json: JSON.stringify([{ name: 'Owner', email: account.email }]), cc_json: '[]', bcc_json: '[]',
    reply_to_json: null, sent_at: '2026-10-28T12:00:00.000Z', received_at: '2026-10-28T12:00:00.000Z',
    html_body: '<p>Call me</p>', text_body: 'Call me', snippet: 'Call me',
    attachments_json: '[]', labels_json: '[]', is_read: 1, is_starred: 0, is_archived: 0,
    is_trashed: 0, is_spam: 0, snoozed_until: null, is_sent: 0,
  });
  return { thread, message };
}

test('a new draft is appended to the server Drafts mailbox with \\Draft and reply headers', async (t) => {
  const { repos, service, server, account } = harness(t);
  const { thread } = seedReceived(repos, account, { references: ['<earlier@example.test>'] });

  const saved = await service.saveDraft({
    accountId: account.id,
    threadId: thread.id,
    to: [{ name: 'Jim', email: 'jim@example.test' }],
    bcc: ['hidden@example.test'],
    subject: 'Re: Dialing for dollars',
    textBody: 'Happy to talk Friday.',
  });

  assert.equal(server.appends.length, 1);
  const [append] = server.appends;
  assert.equal(append.path, 'Drafts');
  assert.deepEqual(append.flags, ['\\Draft', '\\Seen']);
  assert.match(append.raw, /^In-Reply-To: <original@example\.test>$/m);
  assert.match(append.raw, /^References: <earlier@example\.test> <original@example\.test>$/m);
  assert.match(append.raw, /^Bcc: hidden@example\.test$/m, 'a draft keeps Bcc for whoever sends it');
  assert.match(append.raw, /^Message-ID: <draft-1@example\.test>$/m);
  assert.match(append.raw, /Happy to talk Friday\./);

  assert.equal(saved.created, true);
  assert.deepEqual(
    { mailbox: saved.server.mailbox, uid: saved.server.uid, replaced: saved.server.replaced },
    { mailbox: 'Drafts', uid: append.uid, replaced: 'none' },
  );
  const row = repos.messages.get(saved.draft.id);
  assert.equal(row.isDraft, true);
  assert.equal(row.mailbox, 'Drafts');
  assert.equal(row.uid, append.uid);
  assert.equal(row.threadId, thread.id, 'the draft joins the conversation it answers');
  assert.equal(row.inReplyTo, '<original@example.test>');
  assert.equal(repos.drafts.listAll().length, 0, 'nothing is kept as an aMail-only draft');
});

test('saving again replaces the server copy and keeps the same draft id', async (t) => {
  const { repos, service, server, account } = harness(t);
  const content = Buffer.from('quote bytes').toString('base64');
  const first = await service.saveDraft({
    accountId: account.id,
    to: ['buyer@example.test'],
    subject: 'Quote',
    textBody: 'v1',
    attachments: [{ filename: 'quote.pdf', contentType: 'application/pdf', content }],
  });
  const second = await service.saveDraft({ textBody: 'v2' }, first.draft.id);

  assert.equal(second.draft.id, first.draft.id);
  assert.equal(second.created, false);
  assert.equal(second.server.replaced, 'deleted');
  const live = server.messages('Drafts');
  assert.equal(live.length, 1, 'only the newest version stays on the server');
  assert.equal(live[0].messageId, '<draft-2@example.test>');
  assert.match(live[0].raw, /v2/);
  assert.match(live[0].raw, /quote\.pdf/, 'stored attachment bytes carry over');
  assert.match(live[0].raw, /^To: buyer@example\.test$/m, 'omitted fields are preserved');
  assert.deepEqual(server.deletes, [{ path: 'Drafts', uid: first.server.uid }]);
  const row = repos.messages.get(first.draft.id);
  assert.equal(row.uid, live[0].uid);
  assert.equal(row.messageId, '<draft-2@example.test>');
  assert.equal(repos.messages.listDrafts(account.id).length, 1);
});

test('a draft already imported from the server is updated in place on the server', async (t) => {
  const { repos, service, server, account } = harness(t);
  const raw = [
    'Message-ID: <gmail-draft@example.test>',
    'From: owner@example.test',
    'To: jim@example.test',
    'Subject: Re: Dialing for dollars',
    'In-Reply-To: <original@example.test>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
    '--b',
    'Content-Type: text/plain',
    '',
    'Typed in Gmail',
    '--b',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    '',
    'server-only bytes',
    '--b--',
    '',
  ].join('\r\n');
  const uid = server.seed('Drafts', raw, ['\\Draft']);
  const thread = repos.threads.create({ account_id: account.id, subject: 'Re: Dialing for dollars', normalized_subject: 'dialing for dollars', latest_at: '2026-10-28T00:00:00.000Z' });
  const imported = repos.messages.upsert({
    account_id: account.id, thread_id: thread.id, mailbox: 'Drafts', uid,
    rfc_message_id: '<gmail-draft@example.test>', in_reply_to: '<original@example.test>', references_json: '["<original@example.test>"]',
    subject: 'Re: Dialing for dollars', from_name: '', from_email: account.email,
    to_json: JSON.stringify([{ name: '', email: 'jim@example.test' }]), cc_json: '[]', bcc_json: '[]', reply_to_json: null,
    sent_at: '2026-10-28T00:00:00.000Z', received_at: '2026-10-28T00:00:00.000Z',
    html_body: '', text_body: 'Typed in Gmail', snippet: 'Typed in Gmail',
    attachments_json: JSON.stringify([{ index: 0, filename: 'notes.txt', contentType: 'text/plain', size: 17 }]),
    labels_json: '[]', is_read: 1, is_starred: 0, is_archived: 0, is_trashed: 0, is_spam: 0,
    snoozed_until: null, is_sent: 0, is_draft: 1,
  });

  const saved = await service.saveDraft({ textBody: 'Edited by aMail' }, imported.id);

  assert.equal(saved.draft.id, imported.id);
  const live = server.messages('Drafts');
  assert.equal(live.length, 1);
  assert.notEqual(live[0].uid, uid);
  assert.match(live[0].raw, /Edited by aMail/);
  assert.match(live[0].raw, /^In-Reply-To: <original@example\.test>$/m, 'reply headers survive the rewrite');
  assert.match(live[0].raw, /notes\.txt/);
  assert.match(live[0].raw, new RegExp(Buffer.from('server-only bytes').toString('base64')), 'attachment bytes are fetched from the server copy');
});

test('formatting and remote images survive reopening and saving a draft', async (t) => {
  const { repos, service, server, account } = harness(t);
  const htmlBody = '<p style="color: #cc0000">Rush order</p><img src="https://cdn.example.test/logo.png" alt="Logo">';
  const first = await service.saveDraft({ accountId: account.id, subject: 'Rush', htmlBody });

  const reopened = first.draft;
  assert.match(reopened.htmlBody, /style="color: ?#cc0000"/, 'the composer gets the editable HTML back');
  assert.match(reopened.htmlBody, /src="https:\/\/cdn\.example\.test\/logo\.png"/);
  assert.doesNotMatch(repos.messages.get(reopened.id).htmlBody, /style=|src="https/, 'the display copy stays sanitized');

  // The composer sends back what it was given, plus the edit.
  const second = await service.saveDraft({ subject: 'Rush order', htmlBody: reopened.htmlBody }, reopened.id);
  const [live] = server.messages('Drafts');
  const { html } = await simpleParser(live.raw);
  assert.match(html, /color: ?#cc0000/);
  assert.match(html, /src="https:\/\/cdn\.example\.test\/logo\.png"/);
  assert.match(second.draft.htmlBody, /style="color: ?#cc0000"/);

  // A text-only save drops the stale editable HTML.
  await service.saveDraft({ htmlBody: '', textBody: 'plain now' }, reopened.id);
  assert.equal(repos.messages.composeHtml(reopened.id), null);
});

test('attachments are not copied from a different message at a reused UID', async (t) => {
  const { repos, service, server, account } = harness(t);
  const raw = [
    'Message-ID: <someone-else@example.test>',
    'From: other@example.test',
    'Subject: Not the draft',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
    '--b',
    'Content-Type: text/plain',
    '',
    'Unrelated',
    '--b',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    '',
    'someone elses file',
    '--b--',
    '',
  ].join('\r\n');
  // The cached draft row points at a UID that now holds another message.
  const uid = server.seed('Drafts', raw, ['\\Draft']);
  const thread = repos.threads.create({ account_id: account.id, subject: 'Mine', normalized_subject: 'mine', latest_at: '2026-10-28T00:00:00.000Z' });
  const cached = repos.messages.upsert({
    account_id: account.id, thread_id: thread.id, mailbox: 'Drafts', uid,
    rfc_message_id: '<my-draft@example.test>', in_reply_to: null, references_json: '[]',
    subject: 'Mine', from_name: '', from_email: account.email,
    to_json: '[]', cc_json: '[]', bcc_json: '[]', reply_to_json: null,
    sent_at: '2026-10-28T00:00:00.000Z', received_at: '2026-10-28T00:00:00.000Z',
    html_body: '', text_body: 'mine', snippet: 'mine',
    attachments_json: JSON.stringify([{ index: 0, filename: 'notes.txt', contentType: 'text/plain', size: 18 }]),
    labels_json: '[]', is_read: 1, is_starred: 0, is_archived: 0, is_trashed: 0, is_spam: 0,
    snoozed_until: null, is_sent: 0, is_draft: 1,
  });

  await assert.rejects(
    service.saveDraft({ textBody: 'edited' }, cached.id),
    (error) => error.code === 'VALIDATION_ERROR' && /notes\.txt could not be read/.test(error.message),
  );
  assert.equal(server.appends.length, 0, 'nothing is written to the server');
  assert.equal(server.deletes.length, 0);
});

test('a stale UID is never deleted when it holds a different message', async (t) => {
  const { repos, service, server, account } = harness(t);
  const first = await service.saveDraft({ accountId: account.id, subject: 'Mine', textBody: 'v1' });
  // Another client replaced the message at that UID (e.g. after UIDVALIDITY reset).
  const mailbox = server.mailboxes.get('Drafts');
  mailbox.messages.get(first.server.uid).messageId = '<someone-else@example.test>';

  const second = await service.saveDraft({ textBody: 'v2' }, first.draft.id);

  assert.equal(second.server.replaced, 'kept');
  assert.equal(second.server.replacedReason, 'message-id-mismatch');
  assert.equal(server.deletes.length, 0);
  assert.equal(server.messages('Drafts').length, 2);
  assert.equal(repos.messages.get(first.draft.id).messageId, '<draft-2@example.test>');
});

test('servers without UIDPLUS: the UID is found by Message-ID', async (t) => {
  const { repos, service, server, account } = harness(t, { imap: { uidplus: false } });
  const first = await service.saveDraft({ accountId: account.id, subject: 'No UIDPLUS', textBody: 'v1' });
  assert.equal(first.server.uid, server.appends[0].uid);
  const second = await service.saveDraft({ textBody: 'v2' }, first.draft.id);
  assert.equal(second.server.replaced, 'deleted');
  assert.equal(server.messages('Drafts').length, 1);
  assert.equal(repos.messages.get(first.draft.id).uid, server.appends[1].uid);
});

test('Gmail drafts go to [Gmail]/Drafts by special-use; a missing Drafts mailbox is created', async (t) => {
  const gmail = harness(t, {
    provider: 'gmail',
    imap: {
      folders: [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
        { path: '[Gmail]/Drafts', name: 'Drafts', specialUse: '\\Drafts' },
        { path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All' },
      ],
    },
  });
  const saved = await gmail.service.saveDraft({ accountId: gmail.account.id, subject: 'Gmail', textBody: 'x' });
  assert.equal(saved.server.mailbox, '[Gmail]/Drafts');
  assert.equal(gmail.server.created.length, 0);

  const bare = harness(t, { imap: { folders: [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' }] } });
  const created = await bare.service.saveDraft({ accountId: bare.account.id, subject: 'Bare', textBody: 'x' });
  assert.deepEqual(bare.server.created, ['Drafts']);
  assert.equal(created.server.mailbox, 'Drafts');
  assert.equal(created.server.createdMailbox, true);
});

test('a server failure saves nothing locally and write-protected accounts are refused', async (t) => {
  const failing = harness(t, { imap: { failAppend: Object.assign(new Error('NO [OVERQUOTA] secret upstream text'), { responseStatus: 'NO' }) } });
  await assert.rejects(
    failing.service.saveDraft({ accountId: failing.account.id, subject: 'Lost?', textBody: 'x' }),
    (error) => error.code === 'DRAFT_SAVE_FAILED' && !/secret/.test(error.message),
  );
  assert.equal(failing.repos.messages.listDrafts(failing.account.id).length, 0);
  assert.equal(failing.repos.drafts.listAll().length, 0);

  const guarded = harness(t, { config: { imapWriteProtectedAccounts: ['owner@example.test'] } });
  await assert.rejects(
    guarded.service.saveDraft({ accountId: guarded.account.id, subject: 'No', textBody: 'x' }),
    /IMAP writes are disabled/,
  );
  assert.equal(guarded.server.connects, 0);
});

test('local-only drafts migrate to the server: dry run lists, apply moves and removes the local copy', async (t) => {
  const { repos, service, server, account } = harness(t);
  const { thread } = seedReceived(repos, account);
  const content = Buffer.from('local bytes').toString('base64');
  const local = repos.drafts.create({
    account_id: account.id, thread_id: thread.id,
    to_json: JSON.stringify([{ name: 'Jim', email: 'jim@example.test' }]), cc_json: '[]', bcc_json: '[]',
    subject: 'Re: Dialing for dollars', html_body: '', text_body: 'Old local draft',
    attachments_json: JSON.stringify([{ index: 0, filename: 'a.txt', contentType: 'text/plain', size: 11, content }]),
  });

  const dry = await service.migrateLocalDrafts();
  assert.equal(dry.dryRun, true);
  assert.equal(dry.total, 1);
  assert.deepEqual(
    { id: dry.drafts[0].id, accountEmail: dry.drafts[0].accountEmail, subject: dry.drafts[0].subject, recipients: dry.drafts[0].recipients, attachments: dry.drafts[0].attachments },
    { id: local.id, accountEmail: 'owner@example.test', subject: 'Re: Dialing for dollars', recipients: 1, attachments: 1 },
  );
  assert.equal(server.connects, 0, 'a dry run never touches the mail server');
  assert.equal(repos.drafts.listAll().length, 1);

  const applied = await service.migrateLocalDrafts({ dryRun: false });
  assert.equal(applied.moved, 1);
  assert.equal(applied.failed, 0);
  assert.equal(repos.drafts.listAll().length, 0);
  const [live] = server.messages('Drafts');
  assert.match(live.raw, /Old local draft/);
  assert.match(live.raw, /^In-Reply-To: <original@example\.test>$/m, 'the migrated reply threads with its conversation');
  assert.match(live.raw, /a\.txt/);
  const row = repos.messages.get(applied.drafts[0].draftId);
  assert.equal(row.isDraft, true);
  assert.equal(row.threadId, thread.id);
});

test('sending a saved draft removes it from the server Drafts mailbox', async (t) => {
  const { repos, service, server, account, sent } = harness(t);
  const saved = await service.saveDraft({ accountId: account.id, to: ['jim@example.test'], subject: 'Send me', textBody: 'Ready' });
  const result = await service.sendMessage({
    accountId: account.id, draftId: saved.draft.id, to: ['jim@example.test'], subject: 'Send me', textBody: 'Ready',
  });
  assert.equal(sent.length, 1);
  assert.equal(result.draftCleanup.status, 'deleted');
  assert.equal(server.messages('Drafts').length, 0);
  assert.equal(repos.messages.get(saved.draft.id), null);
  assert.equal(repos.messages.listDrafts(account.id).length, 0);
});

test('a Drafts sync drops local copies of drafts that left the server', async (t) => {
  const { repos, service, server, account } = harness(t);
  const keep = await service.saveDraft({ accountId: account.id, subject: 'Keep', textBody: 'k' });
  const gone = await service.saveDraft({ accountId: account.id, subject: 'Sent from Gmail', textBody: 'g' });
  // Another client sends or discards the second draft.
  server.mailboxes.get('Drafts').messages.delete(gone.server.uid);
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: gone.server.uid, uid_validity: server.uidValidity, last_error: null, synced_at: new Date().toISOString() });

  await service.syncAccount(account.id, { mailbox: 'Drafts' });

  assert.ok(repos.messages.get(keep.draft.id));
  assert.equal(repos.messages.get(gone.draft.id), null);
  assert.equal(repos.messages.listDrafts(account.id).length, 1);
});

test('a draft Gmail renumbers keeps its local copy at the new UID', async (t) => {
  const { repos, service, server, account } = harness(t);
  const saved = await service.saveDraft({ accountId: account.id, subject: 'Renumbered', htmlBody: '<p style="color: #cc0000">Hi</p>' });
  const [copy] = server.messages('Drafts');
  // Gmail moves the draft to a new UID after the APPEND.
  server.mailboxes.get('Drafts').messages.delete(copy.uid);
  const moved = server.seedAt('Drafts', copy.uid + 3, copy.raw, ['\\Draft', '\\Seen']);
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: copy.uid, uid_validity: server.uidValidity, last_error: null, synced_at: new Date().toISOString() });

  await service.syncAccount(account.id, { mailbox: 'Drafts' });

  const row = repos.messages.get(saved.draft.id);
  assert.ok(row, 'the draft keeps its id');
  assert.equal(row.uid, moved);
  assert.equal(repos.messages.listDrafts(account.id).length, 1);
  assert.match(repos.messages.composeHtml(saved.draft.id), /color/);
});

test('a draft that reappears below the sync cursor is imported again', async (t) => {
  const { repos, service, server, account } = harness(t);
  await service.saveDraft({ accountId: account.id, subject: 'Other', textBody: 'o' });
  const saved = await service.saveDraft({ accountId: account.id, subject: 'Re: Dialing for dollars', textBody: 'Lead time?' });
  const copy = server.messages('Drafts').find((message) => message.uid === saved.server.uid);
  const drafts = server.mailboxes.get('Drafts');
  // Gmail takes the draft off its UID and reserves the next one before the
  // draft shows up there, so the first sync moves its cursor past it.
  drafts.messages.delete(copy.uid);
  drafts.nextUid = copy.uid + 2;
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: copy.uid, uid_validity: server.uidValidity, last_error: null, synced_at: new Date().toISOString() });
  await service.syncAccount(account.id, { mailbox: 'Drafts' });
  assert.equal(repos.messages.get(saved.draft.id), null);
  assert.equal(repos.sync.get(account.id, 'Drafts').last_uid, copy.uid + 1);

  server.seedAt('Drafts', copy.uid + 1, copy.raw, ['\\Draft', '\\Seen']);
  await service.syncAccount(account.id, { mailbox: 'Drafts' });

  const subjects = repos.messages.listDrafts(account.id).map((draft) => draft.subject).sort();
  assert.deepEqual(subjects, ['Other', 'Re: Dialing for dollars']);
});

test('a late draft that cannot be imported is downloaded once, not on every sync', async (t) => {
  const { repos, service, server, account } = harness(t, { config: { syncMaxMessageBytes: 2048 } });
  await service.saveDraft({ accountId: account.id, subject: 'Small', textBody: 's' });
  const big = server.seedAt('Drafts', 5, `Message-ID: <big@example.test>\r\nSubject: Big\r\n\r\n${'x'.repeat(4096)}`, ['\\Draft']);
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: big, uid_validity: server.uidValidity, last_error: null, synced_at: new Date().toISOString() });

  await service.syncAccount(account.id, { mailbox: 'Drafts' });
  await service.syncAccount(account.id, { mailbox: 'Drafts' });

  const downloads = server.fetches.filter((fetch) => fetch.source && fetch.range.split(',').includes(String(big)));
  assert.equal(downloads.length, 1);
  assert.equal(repos.messages.listDrafts(account.id).length, 1);
});

test('a followed draft another client changed drops the stale editable HTML', async (t) => {
  const { repos, service, server, account } = harness(t);
  const saved = await service.saveDraft({ accountId: account.id, subject: 'Edited elsewhere', htmlBody: '<p style="color: #cc0000">Original</p>' });
  const [copy] = server.messages('Drafts');
  // Another client rewrites the draft and keeps its Message-ID.
  server.mailboxes.get('Drafts').messages.delete(copy.uid);
  const edited = [
    `Message-ID: ${copy.messageId}`,
    'Subject: Edited elsewhere',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Changed in Gmail</p>',
  ].join('\r\n');
  const moved = server.seedAt('Drafts', copy.uid + 3, edited, ['\\Draft', '\\Seen']);
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: copy.uid, uid_validity: server.uidValidity, last_error: null, synced_at: new Date().toISOString() });

  await service.syncAccount(account.id, { mailbox: 'Drafts' });

  const row = repos.messages.get(saved.draft.id);
  assert.equal(row.uid, moved);
  assert.match(row.htmlBody, /Changed in Gmail/);
  assert.equal(repos.messages.composeHtml(saved.draft.id), null);
});

test('late drafts stay within the per-account message budget', async (t) => {
  const { repos, service, server, account } = harness(t, { config: { syncMaxMessagesPerAccount: 1 } });
  await service.saveDraft({ accountId: account.id, subject: 'Known', textBody: 'k' });
  for (const uid of [5, 6, 7]) {
    server.seedAt('Drafts', uid, `Message-ID: <late-${uid}@example.test>\r\nSubject: Late ${uid}\r\n\r\nbody`, ['\\Draft']);
  }
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: 7, uid_validity: server.uidValidity, last_error: null, synced_at: new Date().toISOString() });

  await service.syncAccount(account.id, { mailbox: 'Drafts' });
  assert.equal(repos.messages.listDrafts(account.id).length, 2);
  assert.deepEqual(repos.sync.skippedUids(account.id, 'Drafts'), []);

  await service.syncAccount(account.id, { mailbox: 'Drafts' });
  await service.syncAccount(account.id, { mailbox: 'Drafts' });
  assert.equal(repos.messages.listDrafts(account.id).length, 4);
});

test('a draft renumbered below the cursor is followed when CONDSTORE shows a change', async (t) => {
  const { repos, service, server, account } = harness(t, { imap: { condstore: true } });
  const saved = await service.saveDraft({ accountId: account.id, subject: 'Quietly renumbered', textBody: 'q' });
  const [copy] = server.messages('Drafts');
  const modseqBefore = String(server.modseq);
  // Gmail moves the draft to a UID a sync already passed; the count is unchanged.
  server.mailboxes.get('Drafts').messages.delete(copy.uid);
  const moved = server.seedAt('Drafts', copy.uid + 1, copy.raw, ['\\Draft', '\\Seen']);
  repos.sync.save({ account_id: account.id, mailbox: 'Drafts', last_uid: moved, uid_validity: server.uidValidity, highest_modseq: modseqBefore, last_error: null, synced_at: new Date().toISOString() });

  await service.syncAccount(account.id, { mailbox: 'Drafts' });

  assert.equal(repos.messages.get(saved.draft.id).uid, moved);
  assert.equal(repos.messages.listDrafts(account.id).length, 1);
});

test('two saves of one draft at once leave one copy on the server', async (t) => {
  const { repos, service, server, account } = harness(t);
  const first = await service.saveDraft({ accountId: account.id, subject: 'Race', textBody: 'v1' });

  const [a, b] = await Promise.all([
    service.saveDraft({ textBody: 'v2' }, first.draft.id),
    service.saveDraft({ textBody: 'v3' }, first.draft.id),
  ]);

  assert.equal(a.draft.id, first.draft.id);
  assert.equal(b.draft.id, first.draft.id);
  const live = server.messages('Drafts');
  assert.equal(live.length, 1, 'the second save replaced the first save\'s copy');
  assert.match(live[0].raw, /v3/);
  assert.equal(repos.messages.listDrafts(account.id).length, 1);
});

test('a draft saved while a Drafts sync runs keeps its id and is not duplicated', async (t) => {
  const { repos, service, server, account } = harness(t);
  const first = await service.saveDraft({ accountId: account.id, subject: 'During sync', textBody: 'v1' });

  const [, saved] = await Promise.all([
    service.syncAccount(account.id, { mailbox: 'Drafts', force: true }),
    service.saveDraft({ textBody: 'v2' }, first.draft.id),
  ]);
  await service.syncAccount(account.id, { mailbox: 'Drafts', force: true });

  assert.equal(saved.draft.id, first.draft.id);
  assert.equal(server.messages('Drafts').length, 1);
  const drafts = repos.messages.listDrafts(account.id);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, first.draft.id);
});

// A stand-in for the URL fetcher (its network rules are tested in
// attachment-fetch.test.js). Records each URL it was asked for.
function fakeFetcher(files = {}) {
  const calls = [];
  return {
    calls,
    enabled: true,
    async fetchAttachment({ url, filename, contentType }) {
      calls.push(url);
      const file = files[url];
      if (!file) {
        const error = new Error('not reachable');
        error.code = 'ATTACHMENT_URL_HTTP_ERROR';
        error.status = 502;
        error.expose = true;
        throw error;
      }
      return {
        filename: filename || file.filename,
        contentType: contentType || file.contentType || 'application/pdf',
        content: Buffer.from(file.body).toString('base64'),
      };
    },
  };
}

test('a file named by URL is downloaded by the server and attached to a new draft', async (t) => {
  const pdf = '%PDF-1.7 red hen quote';
  const fetcher = fakeFetcher({ 'https://files.example.test/quotes/77.pdf': { filename: 'Quote 77.pdf', body: pdf } });
  const { service, server, account } = harness(t, { attachmentFetcher: fetcher });

  const saved = await service.saveDraft({
    accountId: account.id,
    to: ['buyer@example.test'],
    subject: 'Your quote',
    textBody: 'Quote attached.',
    attachments: [{ url: 'https://files.example.test/quotes/77.pdf' }],
  });

  assert.deepEqual(fetcher.calls, ['https://files.example.test/quotes/77.pdf']);
  assert.deepEqual(saved.draft.attachments.map((file) => [file.filename, file.contentType, file.size]), [
    ['Quote 77.pdf', 'application/pdf', Buffer.byteLength(pdf)],
  ]);
  const [live] = server.messages('Drafts');
  const parsed = await simpleParser(live.raw);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, 'Quote 77.pdf');
  assert.equal(parsed.attachments[0].content.toString(), pdf);
});

test('addAttachments adds a file and keeps the draft\'s files, body and recipients', async (t) => {
  const fetcher = fakeFetcher({ 'https://files.example.test/terms.pdf': { filename: 'terms.pdf', body: '%PDF-1.7 terms' } });
  const { service, server, account } = harness(t, { attachmentFetcher: fetcher });
  const first = await service.saveDraft({
    accountId: account.id,
    to: ['buyer@example.test'],
    cc: ['sales@example.test'],
    subject: 'Quote',
    htmlBody: '<p>Edited <b>by Steve</b></p>',
    attachments: [{ filename: 'quote.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.7 quote').toString('base64') }],
  });

  const second = await service.saveDraft({
    addAttachments: [
      { url: 'https://files.example.test/terms.pdf' },
      { filename: 'note.txt', contentType: 'text/plain', content: Buffer.from('small note').toString('base64') },
    ],
  }, first.draft.id);

  assert.equal(second.draft.id, first.draft.id);
  assert.deepEqual(second.draft.attachments.map((file) => file.filename), ['quote.pdf', 'terms.pdf', 'note.txt']);
  const live = server.messages('Drafts');
  assert.equal(live.length, 1);
  const parsed = await simpleParser(live[0].raw);
  assert.deepEqual(
    parsed.attachments.map((file) => [file.filename, file.content.toString()]),
    [['quote.pdf', '%PDF-1.7 quote'], ['terms.pdf', '%PDF-1.7 terms'], ['note.txt', 'small note']],
  );
  assert.match(parsed.html, /Edited <b>by Steve<\/b>/);
  assert.equal(parsed.to.text, 'buyer@example.test');
  assert.equal(parsed.cc.text, 'sales@example.test');
  assert.equal(parsed.subject, 'Quote');
});

test('addAttachments on a draft written in another client keeps its server-only file', async (t) => {
  const fetcher = fakeFetcher({ 'https://files.example.test/q.pdf': { filename: 'q.pdf', body: '%PDF-1.7 q' } });
  const { repos, service, server, account } = harness(t, { attachmentFetcher: fetcher });
  const raw = [
    'Message-ID: <gmail-draft@example.test>',
    'From: owner@example.test',
    'To: jim@example.test',
    'Subject: Quote for Jim',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
    '--b',
    'Content-Type: text/plain',
    '',
    'Typed in Gmail',
    '--b',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    '',
    'server-only bytes',
    '--b--',
    '',
  ].join('\r\n');
  const uid = server.seed('Drafts', raw, ['\\Draft']);
  const thread = repos.threads.create({ account_id: account.id, subject: 'Quote for Jim', normalized_subject: 'quote for jim', latest_at: '2026-10-28T00:00:00.000Z' });
  const imported = repos.messages.upsert({
    account_id: account.id, thread_id: thread.id, mailbox: 'Drafts', uid,
    rfc_message_id: '<gmail-draft@example.test>', in_reply_to: null, references_json: '[]',
    subject: 'Quote for Jim', from_name: '', from_email: account.email,
    to_json: JSON.stringify([{ name: '', email: 'jim@example.test' }]), cc_json: '[]', bcc_json: '[]', reply_to_json: null,
    sent_at: '2026-10-28T00:00:00.000Z', received_at: '2026-10-28T00:00:00.000Z',
    html_body: '', text_body: 'Typed in Gmail', snippet: 'Typed in Gmail',
    attachments_json: JSON.stringify([{ index: 0, filename: 'notes.txt', contentType: 'text/plain', size: 17 }]),
    labels_json: '[]', is_read: 1, is_starred: 0, is_archived: 0, is_trashed: 0, is_spam: 0,
    snoozed_until: null, is_sent: 0, is_draft: 1,
  });

  await service.saveDraft({ addAttachments: [{ url: 'https://files.example.test/q.pdf' }] }, imported.id);

  const live = server.messages('Drafts');
  assert.equal(live.length, 1);
  const parsed = await simpleParser(live[0].raw);
  assert.deepEqual(
    parsed.attachments.map((file) => [file.filename, file.content.toString()]),
    [['notes.txt', 'server-only bytes'], ['q.pdf', '%PDF-1.7 q']],
  );
  assert.match(parsed.text, /Typed in Gmail/);
});

test('a URL that cannot be downloaded saves nothing; a bad draft id fails before any download', async (t) => {
  const fetcher = fakeFetcher({});
  const { service, server, account } = harness(t, { attachmentFetcher: fetcher });
  const first = await service.saveDraft({ accountId: account.id, subject: 'Quote', textBody: 'v1' });

  await assert.rejects(
    service.saveDraft({ addAttachments: [{ url: 'https://files.example.test/missing.pdf' }] }, first.draft.id),
    (error) => error.code === 'ATTACHMENT_URL_HTTP_ERROR',
  );
  assert.equal(server.appends.length, 1, 'only the first save reached the server');

  fetcher.calls.length = 0;
  await assert.rejects(
    service.saveDraft({ addAttachments: [{ url: 'https://files.example.test/q.pdf' }] }, 'no-such-draft'),
    (error) => error.code === 'NOT_FOUND',
  );
  await assert.rejects(
    service.saveDraft({ addAttachments: [{ filename: 'empty.txt' }] }, first.draft.id),
    (error) => error.code === 'VALIDATION_ERROR' && /needs content/.test(error.message),
  );
  assert.deepEqual(fetcher.calls, [], 'nothing is downloaded for a draft that does not exist');
});

test('URL attachments are refused with a clear error when the server has no allowlist', async (t) => {
  const { service, server, account } = harness(t);
  await assert.rejects(
    service.saveDraft({ accountId: account.id, subject: 'Quote', attachments: [{ url: 'https://files.example.test/q.pdf' }] }),
    (error) => error.code === 'ATTACHMENT_URLS_DISABLED' && /AMAIL_DRAFT_ATTACHMENT_URL_HOSTS/.test(error.message),
  );
  assert.equal(server.appends.length, 0);
});

test('too many files are refused before any URL is downloaded', async (t) => {
  const fetcher = fakeFetcher({});
  const { service, server, account } = harness(t, { attachmentFetcher: fetcher });
  const first = await service.saveDraft({
    accountId: account.id,
    subject: 'Quote',
    attachments: [{ filename: 'a.txt', content: Buffer.from('a').toString('base64') }],
  });
  const urls = Array.from({ length: 8 }, (_, i) => ({ url: `https://files.example.test/${i}.pdf` }));
  await assert.rejects(
    service.saveDraft({ addAttachments: urls }, first.draft.id),
    (error) => error.code === 'VALIDATION_ERROR' && /at most 8 files/.test(error.message),
  );
  await assert.rejects(
    service.saveDraft({ accountId: account.id, attachments: [...urls, { url: 'https://files.example.test/9.pdf' }] }),
    (error) => error.code === 'VALIDATION_ERROR',
  );
  assert.deepEqual(fetcher.calls, []);
  assert.equal(server.appends.length, 1);
});

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const PNG_B64 = PNG_BYTES.toString('base64');

test('a picture pasted into a draft is stored inline, reopens with its bytes, and is sent inline', async (t) => {
  const { repos, service, server, account, sent } = harness(t);
  const first = await service.saveDraft({
    accountId: account.id,
    to: ['jim@example.test'],
    subject: 'Proof',
    htmlBody: `<p>Here it is:</p><img src="data:image/png;base64,${PNG_B64}" alt="Proof">`,
    attachments: [{ filename: 'quote.txt', contentType: 'text/plain', content: Buffer.from('quote').toString('base64') }],
  });

  const draft = first.draft;
  const image = draft.attachments.find((item) => item.contentId);
  assert.ok(image, 'the picture became a file of the draft');
  assert.equal(image.content, PNG_B64);
  assert.match(draft.htmlBody, new RegExp(`<img src="cid:${image.contentId}" alt="Proof"`));
  assert.doesNotMatch(draft.htmlBody, /data:image/, 'the editable HTML stays small');

  const onServer = await simpleParser(server.messages('Drafts')[0].raw, { skipImageLinks: true });
  const inlinePart = onServer.attachments.find((item) => item.cid === image.contentId);
  assert.equal(inlinePart.contentDisposition, 'inline');
  assert.equal(inlinePart.related, true, 'the picture sits in multipart/related with the body');
  assert.deepEqual(inlinePart.content, PNG_BYTES);
  assert.equal(onServer.attachments.find((item) => item.filename === 'quote.txt').contentDisposition, 'attachment');

  // The reader copy points at the same part.
  const row = repos.messages.get(draft.id);
  assert.match(row.htmlBody, new RegExp(`data-cid="${image.contentId}"`));
  assert.equal(row.attachments.find((item) => item.contentId === image.contentId).contentType, 'image/png');

  // The composer sends back what it was given: cid: in the body, the files by name.
  const second = await service.saveDraft({
    htmlBody: draft.htmlBody.replace('Here it is', 'Here it is again'),
    attachments: draft.attachments.map(({ content, ...meta }) => meta),
  }, draft.id);
  assert.equal(second.draft.attachments.find((item) => item.contentId === image.contentId).content, PNG_B64, 'bytes are kept across saves');

  await service.sendMessage({
    accountId: account.id,
    draftId: draft.id,
    to: ['jim@example.test'],
    subject: 'Proof',
    htmlBody: second.draft.htmlBody,
    attachments: second.draft.attachments,
  });
  const delivered = await simpleParser(sent[0].raw, { skipImageLinks: true });
  assert.match(delivered.html, new RegExp(`src="cid:${image.contentId}"`));
  const deliveredImage = delivered.attachments.find((item) => item.cid === image.contentId);
  assert.equal(deliveredImage.contentDisposition, 'inline');
  assert.deepEqual(deliveredImage.content, PNG_BYTES);
  assert.equal(delivered.attachments.length, 2);
});

test('a logo embedded in the signature is sent as an inline part, not a data: URL', async (t) => {
  const { repos, service, account, sent } = harness(t);
  repos.accounts.update(account.id, { signature: `<p>Owner</p><img src="data:image/png;base64,${PNG_B64}" alt="Logo">` });
  await service.sendMessage({ accountId: account.id, to: ['jim@example.test'], subject: 'Hello', htmlBody: '<p>Hi Jim</p>' });
  const delivered = await simpleParser(sent[0].raw, { skipImageLinks: true });
  assert.doesNotMatch(delivered.html, /data:image/);
  assert.equal(delivered.attachments.length, 1);
  assert.match(delivered.html, new RegExp(`src="cid:${delivered.attachments[0].cid}"`));
  assert.deepEqual(delivered.attachments[0].content, PNG_BYTES);
});

test('a draft from another client keeps its inline picture when it is opened and saved here', async (t) => {
  const { repos, service, server, account } = harness(t);
  const raw = [
    'Message-ID: <gmail-inline@example.test>',
    'From: owner@example.test',
    'To: jim@example.test',
    'Subject: With a picture',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="r"',
    '',
    '--r',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Typed in Gmail</p><img src="cid:ii_abc123" alt="Photo">',
    '--r',
    'Content-Type: image/png; name="photo.png"',
    'Content-Disposition: inline; filename="photo.png"',
    'Content-ID: <ii_abc123>',
    'Content-Transfer-Encoding: base64',
    '',
    PNG_B64,
    '--r--',
    '',
  ].join('\r\n');
  const uid = server.seed('Drafts', raw, ['\\Draft']);
  const thread = repos.threads.create({ account_id: account.id, subject: 'With a picture', normalized_subject: 'with a picture', latest_at: '2026-10-28T00:00:00.000Z' });
  const imported = repos.messages.upsert({
    account_id: account.id, thread_id: thread.id, mailbox: 'Drafts', uid,
    rfc_message_id: '<gmail-inline@example.test>', in_reply_to: null, references_json: '[]',
    subject: 'With a picture', from_name: '', from_email: account.email,
    to_json: JSON.stringify([{ name: '', email: 'jim@example.test' }]), cc_json: '[]', bcc_json: '[]', reply_to_json: null,
    sent_at: '2026-10-28T00:00:00.000Z', received_at: '2026-10-28T00:00:00.000Z',
    // What sync stores: the display copy, with the picture made inert.
    html_body: '<p>Typed in Gmail</p><img alt="Photo" data-cid="ii_abc123">', text_body: 'Typed in Gmail', snippet: 'Typed in Gmail',
    attachments_json: JSON.stringify([{ index: 0, filename: 'photo.png', contentType: 'image/png', size: PNG_BYTES.length, contentId: 'ii_abc123' }]),
    labels_json: '[]', is_read: 1, is_starred: 0, is_archived: 0, is_trashed: 0, is_spam: 0,
    snoozed_until: null, is_sent: 0, is_draft: 1,
  });

  const { providerDraft } = await import('./drafts.js');
  const opened = providerDraft(repos, imported.id);
  assert.match(opened.htmlBody, /<img alt="Photo" src="cid:ii_abc123">/, 'the composer gets a body that still names the picture');

  await service.saveDraft({
    htmlBody: opened.htmlBody.replace('Typed in Gmail', 'Edited in aMail'),
    attachments: opened.attachments,
  }, imported.id);
  const [live] = server.messages('Drafts');
  const parsed = await simpleParser(live.raw, { skipImageLinks: true });
  assert.match(parsed.html, /Edited in aMail/);
  assert.match(parsed.html, /src="cid:ii_abc123"/);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].cid, 'ii_abc123');
  assert.equal(parsed.attachments[0].contentDisposition, 'inline');
  assert.deepEqual(parsed.attachments[0].content, PNG_BYTES, 'the bytes were fetched from the server copy');
});

test('the composer is given short-lived URLs for a draft\'s server-only files and remote images', async () => {
  const { draftForComposer } = await import('./drafts.js');
  const draft = {
    id: 'draft-1',
    htmlBody: '<img src="cid:ii_abc123"><img src="https://cdn.example.test/a.png"><img src="https://cdn.example.test/a.png"><img src="https://cdn.example.test/b%20c.png">',
    attachments: [
      { index: 0, filename: 'photo.png', contentId: 'ii_abc123' },
      { index: 1, filename: 'mine.png', contentId: 'x@inline.amail', content: PNG_B64 },
    ],
  };
  const issuer = {
    canIssueTokens: true,
    issueToken: (messageId, url) => `r:${messageId}:${url}`,
    issueAttachmentToken: (messageId, index) => `a:${messageId}:${index}`,
  };
  const ready = draftForComposer(draft, issuer);
  assert.equal(ready.htmlBody, draft.htmlBody, 'the body that gets saved and sent is not rewritten');
  assert.equal(ready.attachments[0].displayUrl, `/api/content/attachment?token=${encodeURIComponent('a:draft-1:0')}`);
  assert.equal(ready.attachments[1].displayUrl, undefined, 'bytes aMail already holds need no URL');
  assert.deepEqual(ready.remoteImages, {
    'https://cdn.example.test/a.png': `/api/content/remote?token=${encodeURIComponent('r:draft-1:https://cdn.example.test/a.png')}`,
    'https://cdn.example.test/b%20c.png': `/api/content/remote?token=${encodeURIComponent('r:draft-1:https://cdn.example.test/b%20c.png')}`,
  });
  assert.equal(draftForComposer(draft, { canIssueTokens: false }), draft);
});
