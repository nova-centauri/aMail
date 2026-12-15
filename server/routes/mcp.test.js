import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createDatabase, createRepositories } from '../db.js';
import { errorHandler } from '../middleware/errors.js';
import { registerMcp } from './mcp.js';
import { registerApi } from './api.js';
import { ServiceUnavailableError } from '../errors.js';
import { encryptJson } from '../services/crypto.js';
import { createMailService } from '../services/mail-service.js';
import { createFakeImapServer } from '../services/fake-imap.test-support.js';

function messageInput({ accountId, threadId, uid, subject, fromEmail, timestamp }) {
  return {
    account_id: accountId,
    thread_id: threadId,
    mailbox: 'INBOX',
    uid,
    rfc_message_id: `<mcp-${uid}@example.test>`,
    in_reply_to: null,
    references_json: '[]',
    subject,
    from_name: '',
    from_email: fromEmail,
    to_json: '[]',
    cc_json: '[]',
    bcc_json: '[]',
    reply_to_json: null,
    sent_at: timestamp,
    received_at: timestamp,
    html_body: `<p>${subject}</p>`,
    text_body: subject,
    snippet: subject,
    attachments_json: '[]',
    labels_json: '[]',
    is_read: 0,
    is_starred: 0,
    is_archived: 0,
    is_trashed: 0,
    is_spam: 0,
    snoozed_until: null,
    is_sent: 0,
  };
}

function parseMcpResponse(text) {
  const payloads = [];
  for (const block of String(text).split(/\n\n+/)) {
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    payloads.push(JSON.parse(dataLine.slice(6)));
  }
  if (payloads.length) return payloads.at(-1);
  return JSON.parse(text);
}

async function mcpRpc(origin, { token, method, params, id = 1 }) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = parseMcpResponse(text);
    } catch {
      body = text;
    }
  }
  return { response, body, text };
}

async function lifecycleEndpoint(t) {
  const app = express();
  app.use(express.json());
  registerMcp(app, { config: {}, repos: {}, mailService: {}, remoteContent: {} });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function promptly(promise, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('MCP client disconnect aborts a pending tool and closes its server once', async (t) => {
  const entered = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const connect = McpServer.prototype.connect;
  const transportClose = t.mock.method(StreamableHTTPServerTransport.prototype, 'close');
  let closeCount = 0;
  t.mock.method(McpServer.prototype, 'connect', async function (transport) {
    this.registerTool('wait_for_disconnect', {}, async ({ signal }) => {
      entered.resolve(signal);
      await new Promise((resolve) => signal.addEventListener('abort', () => {
        aborted.resolve();
        resolve();
      }, { once: true }));
      return { content: [] };
    });
    this.server.onclose = () => {
      closeCount += 1;
      closed.resolve();
    };
    t.after(() => this.close());
    await connect.call(this, transport);
  });
  const origin = await lifecycleEndpoint(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const request = fetch(`${origin}/mcp`, {
    method: 'POST',
    signal: controller.signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_disconnect', arguments: {} } }),
  }).then((response) => response.text()).catch((error) => error);
  const signal = await promptly(entered.promise, 'pending tool did not start');
  assert.equal(signal.aborted, false);
  controller.abort();
  await promptly(Promise.all([aborted.promise, closed.promise, request]), 'disconnect did not abort the tool and close the server');
  assert.equal(signal.aborted, true);
  assert.equal(closeCount, 1);
  assert.equal(transportClose.mock.callCount(), 1);
});

test('MCP delayed successful response finishes before request resources close', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const connect = McpServer.prototype.connect;
  const transportClose = t.mock.method(StreamableHTTPServerTransport.prototype, 'close');
  t.mock.method(McpServer.prototype, 'connect', async function (transport) {
    this.registerTool('delayed_result', {}, async ({ signal }) => {
      entered.resolve(signal);
      await release.promise;
      return { content: [{ type: 'text', text: 'completed synthetic work' }] };
    });
    this.server.onclose = () => closed.resolve();
    t.after(() => this.close());
    await connect.call(this, transport);
  });
  t.after(() => release.resolve());
  const origin = await lifecycleEndpoint(t);
  const request = mcpRpc(origin, { method: 'tools/call', params: { name: 'delayed_result', arguments: {} } });
  const signal = await promptly(entered.promise, 'delayed tool did not start');
  assert.equal(signal.aborted, false);
  assert.equal(transportClose.mock.callCount(), 0);
  release.resolve();
  const result = await promptly(request, 'successful SSE response did not end');
  assert.equal(result.response.status, 200);
  assert.equal(result.body.result.content[0].text, 'completed synthetic work');
  await promptly(closed.promise, 'successful request did not close its server');
  assert.equal(transportClose.mock.callCount(), 1);
});

for (const phase of ['connect', 'handleRequest']) {
  test(`MCP ${phase} failure returns an error and closes request resources once`, async (t) => {
    const transportClose = t.mock.method(StreamableHTTPServerTransport.prototype, 'close');
    const serverClose = t.mock.method(McpServer.prototype, 'close');
    const target = phase === 'connect' ? McpServer.prototype : StreamableHTTPServerTransport.prototype;
    t.mock.method(target, phase, async () => {
      throw new Error('synthetic transport failure');
    });
    const origin = await lifecycleEndpoint(t);
    const result = await mcpRpc(origin, { method: 'tools/list', params: {} });
    assert.equal(result.response.status, 500);
    assert.deepEqual(result.body, {
      jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null,
    });
    assert.equal(transportClose.mock.callCount(), 1);
    assert.equal(serverClose.mock.callCount(), 1);
  });
}

test('MCP endpoint requires access token and exposes inbox tools', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-mcp-'));
  const accessToken = 'test-mcp-access-token';
  const config = {
    dataDir,
    dbPath: path.join(dataDir, 'mail.sqlite'),
    credentialKey: Buffer.alloc(32, 7),
    accessToken,
    syncBatchSize: 50,
    remoteContentProxyUrl: null,
    allowDirectRemoteContent: false,
    releaseSha: null,
  };
  const database = createDatabase(config);
  const repos = createRepositories(database);
  const mailService = {
    async testSettings() {
      return { imap: true, smtp: true };
    },
    async testAccount() {
      return { imap: true, smtp: true };
    },
    async syncAccount() {
      return { accountId: 'x', status: 'ok' };
    },
    async syncAll() {
      return [];
    },
    async sendMessage() {
      throw new Error('not used');
    },
    async updateMessageState(id, state) {
      assert.deepEqual(Object.keys(state).sort(), ['analyzedBy', 'isAnalyzed']);
      return { ...repos.messages.setState(id, state),
        remoteSync: { attempted: false, status: 'local-only', reason: 'analyzed-flag-is-local' } };
    },
  };
  const remoteContent = { canIssueTokens: false };
  const logger = { error() {} };
  const app = express();
  app.use(express.json());
  registerMcp(app, { config, repos, mailService, remoteContent });
  app.use(errorHandler(logger));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    repos.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const denied = await mcpRpc(origin, { method: 'tools/list', params: {} });
  assert.equal(denied.response.status, 401);
  assert.equal(denied.body.error?.code, 'AUTH_REQUIRED');

  const wrongToken = await mcpRpc(origin, {
    token: 'wrong-token',
    method: 'tools/list',
    params: {},
  });
  assert.equal(wrongToken.response.status, 401);

  const account = repos.accounts.create({
    email: 'owner@example.test',
    display_name: 'Owner',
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
    credential_ciphertext: 'secret-ciphertext-must-not-leak',
    signature: '',
    sync_enabled: 1,
  });
  const thread = repos.threads.create({
    account_id: account.id,
    subject: 'Hello from MCP',
    normalized_subject: 'hello from mcp',
    latest_at: '2026-03-01T00:00:00.000Z',
  });
  const firstMessage = repos.messages.upsert(messageInput({
    accountId: account.id,
    threadId: thread.id,
    uid: 1,
    subject: 'Hello from MCP',
    fromEmail: 'friend@example.test',
    timestamp: '2026-03-01T00:00:00.000Z',
  }));

  const listedTools = await mcpRpc(origin, {
    token: accessToken,
    method: 'tools/list',
    params: {},
  });
  assert.equal(listedTools.response.status, 200);
  const toolNames = listedTools.body.result.tools.map((tool) => tool.name).sort();
  for (const required of [
    'list_accounts',
    'list_providers',
    'list_messages',
    'start_deep_search',
    'get_deep_search',
    'cancel_deep_search',
    'list_unanalyzed_messages',
    'get_message',
    'get_analysis_status',
    'get_attachment',
    'get_thread',
    'send_message',
    'save_draft',
    'migrate_local_drafts',
    'message_action',
    'sync_mail',
    'get_sync_job',
    'test_account',
    'add_account',
    'update_account',
    'delete_account',
  ]) {
    assert.ok(toolNames.includes(required), `missing tool ${required}`);
  }

  const accountsCall = await mcpRpc(origin, {
    token: accessToken,
    method: 'tools/call',
    params: { name: 'list_accounts', arguments: {} },
    id: 2,
  });
  assert.equal(accountsCall.response.status, 200);
  assert.equal(accountsCall.body.result.isError, undefined);
  const accountsPayload = JSON.parse(accountsCall.body.result.content[0].text);
  assert.equal(accountsPayload.accounts.length, 1);
  assert.equal(accountsPayload.accounts[0].email, 'owner@example.test');
  assert.equal(accountsPayload.accounts[0].provider, 'custom');
  assert.equal(accountsPayload.accounts[0].syncEnabled, true);
  assert.equal(accountsCall.text.includes('secret-ciphertext'), false);
  assert.equal(Object.hasOwn(accountsPayload.accounts[0], 'credentials'), false);

  const messagesCall = await mcpRpc(origin, {
    token: accessToken,
    method: 'tools/call',
    params: {
      name: 'list_messages',
      arguments: { folder: 'inbox', page: 1, pageSize: 20 },
    },
    id: 3,
  });
  assert.equal(messagesCall.response.status, 200);
  const messagesPayload = JSON.parse(messagesCall.body.result.content[0].text);
  assert.equal(messagesPayload.total, 1);
  assert.equal(messagesPayload.messages[0].subject, 'Hello from MCP');
  assert.equal(messagesPayload.messages[0].from.email, 'friend@example.test');

  const deepStart = await mcpRpc(origin, {
    token: accessToken,
    method: 'tools/call',
    params: { name: 'start_deep_search', arguments: { q: 'Hello', pageSize: 20 } },
    id: 31,
  });
  assert.equal(deepStart.response.status, 200);
  const deepStarted = JSON.parse(deepStart.body.result.content[0].text);
  assert.ok(deepStarted.jobId);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const deepPoll = await mcpRpc(origin, {
    token: accessToken,
    method: 'tools/call',
    params: { name: 'get_deep_search', arguments: { jobId: deepStarted.jobId } },
    id: 32,
  });
  const deepSnapshot = JSON.parse(deepPoll.body.result.content[0].text);
  assert.ok(['running', 'complete'].includes(deepSnapshot.status));
  assert.ok(deepSnapshot.progress.total >= 1);
  const deepCancel = await mcpRpc(origin, {
    token: accessToken,
    method: 'tools/call',
    params: { name: 'cancel_deep_search', arguments: { jobId: deepStarted.jobId } },
    id: 33,
  });
  assert.ok(['cancelled', 'complete'].includes(JSON.parse(deepCancel.body.result.content[0].text).status));

  const secondMessage = repos.messages.upsert(messageInput({
    accountId: account.id, threadId: thread.id, uid: 2, subject: 'Another message in the thread',
    fromEmail: 'friend@example.test', timestamp: '2026-03-01T00:01:00.000Z',
  }));
  const thirdMessage = repos.messages.upsert(messageInput({
    accountId: account.id, threadId: thread.id, uid: 3, subject: 'Newest message in the thread',
    fromEmail: 'friend@example.test', timestamp: '2026-03-01T00:02:00.000Z',
  }));
  const queueCall = (args) => mcpRpc(origin, {
    token: accessToken, method: 'tools/call', params: { name: 'list_unanalyzed_messages', arguments: args },
  });
  const beforeReads = database.prepare('SELECT total_changes() AS count').get().count;
  const queued = await queueCall({ pageSize: 2 });
  assert.equal(queued.body.result.isError, undefined);
  const page = JSON.parse(queued.body.result.content[0].text);
  assert.equal(page.scope, 'all_cached_messages');
  assert.equal(page.accountId, null);
  assert.equal(page.total, 3);
  assert.equal(page.pageSize, 2);
  assert.equal(page.hasMore, true);
  assert.equal(typeof page.nextCursor, 'string');
  assert.deepEqual(page.messages.map((message) => message.id), [firstMessage.id, secondMessage.id]);
  assert.ok(page.messages.every((message) => message.threadId === thread.id));
  assert.ok(page.messages.every((message) => !Object.hasOwn(message, 'htmlBody') && !Object.hasOwn(message, 'textBody')));
  assert.equal(database.prepare('SELECT total_changes() AS count').get().count, beforeReads);

  // Leave the oldest blocked. Marking earlier messages must not shift cursor pages.
  repos.messages.setState(secondMessage.id, { isAnalyzed: true, analyzedBy: 'test' });
  const continued = await queueCall({ pageSize: 2, cursor: page.nextCursor });
  const next = JSON.parse(continued.body.result.content[0].text);
  assert.equal(next.total, 2, 'total still includes the blocked message before the cursor');
  assert.equal(next.hasMore, false);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(next.messages.map((message) => message.id), [thirdMessage.id]);
  const repeated = JSON.parse((await queueCall({})).body.result.content[0].text);
  assert.deepEqual(repeated.messages.map((message) => message.id), [firstMessage.id, thirdMessage.id]);
  assert.equal(repeated.pageSize, 50);
  const scoped = JSON.parse((await queueCall({ accountId: account.id, pageSize: 1 })).body.result.content[0].text);
  assert.equal(scoped.total, 2);
  assert.equal(scoped.accountId, account.id);
  for (const args of [
    { pageSize: 0 }, { pageSize: 201 }, { pageSize: 1.5 }, { cursor: 'not-json' },
    { accountId: account.id, cursor: page.nextCursor },
    { cursor: Buffer.from(JSON.stringify({ version: 1, accountId: null, timestamp: "' OR 1=1 --", id: 'x' })).toString('base64url') },
    { accountId: 'missing-account' },
  ]) {
    const invalid = await queueCall(args);
    assert.ok(invalid.body.result?.isError || invalid.body.error, `accepted invalid queue args: ${JSON.stringify(args)}`);
  }
  assert.equal(repos.messages.get(firstMessage.id).isRead, false);
  assert.equal(repos.messages.get(firstMessage.id).isAnalyzed, false);

  const statusCall = (ids, token = accessToken) => mcpRpc(origin, {
    token, method: 'tools/call', params: { name: 'get_analysis_status', arguments: { ids } },
  });
  const changesBeforeStatus = database.prepare('SELECT total_changes() AS count').get().count;
  const statuses = JSON.parse((await statusCall([thirdMessage.id, secondMessage.id])).body.result.content[0].text);
  assert.deepEqual(statuses.messages, [
    { id: thirdMessage.id, accountId: account.id, isAnalyzed: false, analyzedAt: null, analyzedBy: null },
    { id: secondMessage.id, accountId: account.id, isAnalyzed: true,
      analyzedAt: repos.messages.get(secondMessage.id).analyzedAt, analyzedBy: 'test' },
  ]);
  for (const ids of [[], Array(201).fill(firstMessage.id), [firstMessage.id, firstMessage.id],
    [firstMessage.id, thread.id], [firstMessage.id, 'missing'], [''], ['   ']]) {
    const rejected = await statusCall(ids);
    assert.ok(rejected.body.result?.isError || rejected.body.error);
  }
  assert.equal((await statusCall([firstMessage.id], 'wrong-token')).response.status, 401);
  assert.equal(database.prepare('SELECT total_changes() AS count').get().count, changesBeforeStatus,
    'status reads must not mutate state or trigger provider hydration');

  const cookieAuth = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Cookie: `amail_session=${encodeURIComponent(accessToken)}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_accounts', arguments: {} },
    }),
  });
  assert.equal(cookieAuth.status, 200);

  const mark = (ids) => mcpRpc(origin, {
    token: accessToken, method: 'tools/call',
    params: { name: 'mark_messages_analyzed', arguments: { ids, by: 'bounded-test' } },
  });
  for (const ids of [[firstMessage.id, firstMessage.id], [firstMessage.id, thread.id],
    [firstMessage.id, 'missing-message'], [], Array(201).fill(firstMessage.id)]) {
    const rejected = await mark(ids);
    assert.ok(rejected.body.result?.isError || rejected.body.error);
    assert.equal(repos.messages.get(firstMessage.id).isAnalyzed, false,
      'invalid batch must not partially mark its valid member');
  }
  const marked = JSON.parse((await mark([firstMessage.id, thirdMessage.id])).body.result.content[0].text);
  assert.deepEqual(marked.messages.map((m) => m.id), [firstMessage.id, thirdMessage.id]);
  assert.ok(marked.messages.every((m) => m.isAnalyzed === true &&
    m.remoteSync.attempted === false && m.remoteSync.status === 'local-only'));
  assert.equal(repos.messages.get(firstMessage.id).isRead, false);
  const repeatedMark = JSON.parse((await mark([firstMessage.id])).body.result.content[0].text);
  assert.equal(repeatedMark.messages[0].isAnalyzed, true);
});

test('drafts saved through MCP and REST land in the account server Drafts folder', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-drafts-'));
  const token = 'test-draft-access-token';
  const config = { dataDir, dbPath: path.join(dataDir, 'mail.sqlite'), credentialKey: Buffer.alloc(32, 7), accessToken: token, syncTimeoutMs: 5_000 };
  const repos = createRepositories(createDatabase(config));
  const account = repos.accounts.create({
    email: 'owner@example.test', display_name: 'Owner', color: '#1a73e8', provider: 'custom',
    avatar_blob: null, avatar_mime: null,
    imap_host: 'imap.example.test', imap_port: 993, imap_secure: 1,
    smtp_host: 'smtp.example.test', smtp_port: 465, smtp_secure: 1,
    credential_ciphertext: encryptJson({ username: 'owner@example.test', password: 'unused' }, config.credentialKey),
    signature: '', sync_enabled: 1,
  });
  const imap = createFakeImapServer();
  const real = createMailService({
    config, repos, logger: { info() {}, warn() {}, error() {}, debug() {} },
    ImapClient: imap.FakeImapClient,
    createSmtpTransport() { return { sendMail() { assert.fail('Saving a draft must never send mail'); }, close() {} }; },
  });
  const mailService = {
    saveDraft: real.saveDraft,
    migrateLocalDrafts: real.migrateLocalDrafts,
    sendMessage() { assert.fail('Saving a draft must never send mail'); },
    updateMessageState() { assert.fail('Saving a draft must never move mail'); },
  };
  const app = express();
  app.use(express.json());
  registerApi(app, { config, repos, mailService, remoteContent: { canIssueTokens: false } });
  registerMcp(app, { config, repos, mailService });
  app.use(errorHandler({ error() {} }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await real.close();
    repos.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const call = async (args, accessToken = token, name = 'save_draft') => mcpRpc(origin, {
    token: accessToken, method: 'tools/call', params: { name, arguments: args },
  });
  const rest = (route, options = {}) => fetch(`${origin}/api${route}`, {
    ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  const content = Buffer.from('working notes').toString('base64');
  assert.equal((await call({ accountId: account.id }, 'wrong-token')).response.status, 401);
  assert.equal(imap.state.appends.length, 0);
  const saved = await call({
    accountId: account.id,
    to: [{ name: 'Reviewer', email: 'reviewer@example.test' }],
    cc: ['copy@example.test'], bcc: ['private@example.test'],
    subject: 'Review before sending', textBody: 'First version',
    htmlBody: '<p>First <strong>version</strong></p><script>alert(1)</script>',
    attachments: [{ filename: 'notes.txt', contentType: 'text/plain', content }],
  });
  assert.notEqual(saved.body.result.isError, true);
  const { draft, server: stored } = JSON.parse(saved.body.result.content[0].text);
  assert.ok(draft.id);
  assert.equal(stored.mailbox, 'Drafts');
  assert.equal(draft.attachments[0].content, undefined, 'MCP save results omit file bytes');
  const [onServer] = imap.state.messages('Drafts');
  assert.deepEqual(onServer.flags, ['\\Draft', '\\Seen']);
  assert.match(onServer.raw, /<strong>version<\/strong>/);
  assert.doesNotMatch(onServer.raw, /<script|alert\(1\)/);
  assert.equal(repos.drafts.listAll().length, 0, 'no aMail-only working copy');
  const detail = (await (await rest(`/drafts/${draft.id}`)).json()).draft;
  assert.equal(detail.subject, 'Review before sending');
  assert.equal(detail.attachments[0].content, content);
  const listed = await (await rest('/messages?folder=drafts')).json();
  assert.equal(listed.total, 1);
  assert.equal(listed.messages[0].draftId, draft.id);
  assert.equal(listed.folderCounts.drafts, 1);

  const updated = await call({ draftId: draft.id, textBody: 'Second version' });
  const next = JSON.parse(updated.body.result.content[0].text).draft;
  assert.equal(next.id, draft.id);
  assert.equal(next.textBody, 'Second version');
  assert.deepEqual(next.to, draft.to);
  assert.deepEqual(next.bcc, draft.bcc);
  assert.equal(imap.state.messages('Drafts').length, 1, 'the previous server copy was replaced');
  const patched = await rest(`/drafts/${draft.id}`, { method: 'PATCH', body: JSON.stringify({ subject: 'Edited in the UI' }) });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).draft.textBody, 'Second version');
  const added = await call({
    draftId: draft.id,
    addAttachments: [{ filename: 'extra.txt', contentType: 'text/plain', content: Buffer.from('extra').toString('base64') }],
  });
  const withExtra = JSON.parse(added.body.result.content[0].text).draft;
  assert.deepEqual(withExtra.attachments.map((file) => file.filename), ['notes.txt', 'extra.txt'], 'addAttachments keeps the files already on the draft');
  assert.equal(withExtra.textBody, 'Second version');
  const byUrl = await call({ draftId: draft.id, addAttachments: [{ url: 'https://files.example.test/q.pdf' }] });
  assert.equal(byUrl.body.result.isError, true);
  assert.equal(JSON.parse(byUrl.body.result.content[0].text).error.code, 'ATTACHMENT_URLS_DISABLED', 'URL attachments are off without an allowlist');
  const cleared = await call({ draftId: draft.id, to: [], bcc: [], attachments: [], textBody: '', htmlBody: '' });
  const clearedDraft = JSON.parse(cleared.body.result.content[0].text).draft;
  assert.equal(clearedDraft.subject, 'Edited in the UI');
  assert.deepEqual(clearedDraft.to, []);
  assert.deepEqual(clearedDraft.attachments, []);
  assert.equal(clearedDraft.textBody, '');
  assert.equal(imap.state.messages('Drafts').length, 1);

  for (const [args, code] of [
    [{}, 'VALIDATION_ERROR'],
    [{ accountId: 'missing' }, 'NOT_FOUND'],
    [{ draftId: 'missing' }, 'NOT_FOUND'],
    [{ draftId: draft.id, accountId: 'different' }, 'VALIDATION_ERROR'],
    [{ accountId: account.id, threadId: 'missing' }, 'NOT_FOUND'],
    [{ accountId: account.id, replyToMessageId: '<nobody@example.test>' }, 'NOT_FOUND'],
    [{ accountId: account.id, attachments: [{ filename: 'no-bytes.txt' }] }, 'VALIDATION_ERROR'],
  ]) {
    const failed = await call(args);
    assert.equal(failed.body.result.isError, true);
    assert.equal(JSON.parse(failed.body.result.content[0].text).error.code, code);
  }
  const invalid = await rest('/drafts', { method: 'POST', body: JSON.stringify({ accountId: account.id, to: 'not-an-array' }) });
  assert.equal(invalid.status, 400);
  assert.equal(imap.state.messages('Drafts').length, 1);

  const local = repos.drafts.create({
    account_id: account.id, thread_id: null, to_json: '[]', cc_json: '[]', bcc_json: '[]',
    subject: 'Left behind locally', html_body: '', text_body: 'old', attachments_json: '[]',
  });
  const dry = JSON.parse((await call({}, token, 'migrate_local_drafts')).body.result.content[0].text);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.drafts.map((item) => item.id), [local.id]);
  assert.equal(imap.state.messages('Drafts').length, 1, 'dry run writes nothing');
  const restDry = await (await rest('/drafts/migrate-local', { method: 'POST', body: '{}' })).json();
  assert.equal(restDry.dryRun, true);
  const applied = JSON.parse((await call({ dryRun: false }, token, 'migrate_local_drafts')).body.result.content[0].text);
  assert.equal(applied.moved, 1);
  assert.equal(repos.drafts.listAll().length, 0);
  assert.equal(imap.state.messages('Drafts').length, 2);
});

test('get_attachment authenticates and returns bounded exact bytes for one verified attachment', async (t) => {
  const maxBytes = 8 * 1024 * 1024;
  const token = 'synthetic-attachment-test-token';
  const bytes = Buffer.from([0, 1, 255, 128, 13, 10, 0, 60, 115, 99, 114, 105, 112, 116, 62]);
  const message = { id: 'message-1', isRead: false, isAnalyzed: false, attachments: [
    { index: 4, filename: 'sample.bin', contentType: 'application/octet-stream', size: bytes.length },
  ] };
  const reads = [];
  const fetches = [];
  const mutations = [];
  let fetched = { filename: 'sample.bin', contentType: 'application/octet-stream', body: bytes };
  let failure;
  const repos = {
    messages: { get(id) { reads.push(id); return id === message.id ? message : null; } },
    threads: { get() { throw new Error('Must not resolve a thread.'); } },
  };
  const mailService = {
    async fetchAttachment(...args) { fetches.push(args); if (failure) throw failure; return fetched; },
    async updateMessageState() { mutations.push('mark'); throw new Error('Must not mark mail.'); },
    async syncAccount() { mutations.push('sync'); throw new Error('Must not sync.'); },
    async syncAll() { mutations.push('syncAll'); throw new Error('Must not sync.'); },
  };
  const app = express();
  app.use(express.json());
  registerMcp(app, { config: { accessToken: token }, repos, mailService });
  app.use(errorHandler({ error() {} }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = (args, accessToken = token) => mcpRpc(origin, {
    token: accessToken, method: 'tools/call', params: { name: 'get_attachment', arguments: args },
  });
  const payload = (result) => JSON.parse(result.body.result.content[0].text);
  const validArgs = { id: message.id, index: 4 };

  for (const accessToken of ['', 'wrong-token']) {
    const denied = await call(validArgs, accessToken);
    assert.equal(denied.response.status, 401);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(fetches, []);

  const listing = await mcpRpc(origin, { token, method: 'tools/list', params: {} });
  const tool = listing.body.result.tools.find((item) => item.name === 'get_attachment');
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['id', 'index']);

  for (const args of [
    {}, { id: message.id }, { index: 4 }, { id: '', index: 4 }, { id: '   ', index: 4 },
    { id: 'x'.repeat(129), index: 4 }, { id: 123, index: 4 },
    ...[-1, 0.5, 10001, '4', null, {}, []].map((index) => ({ id: message.id, index })),
  ]) {
    const invalid = await call(args);
    assert.ok(invalid.body.result?.isError || invalid.body.error, `accepted invalid input ${JSON.stringify(args)}`);
  }
  assert.deepEqual(reads, [], 'schema failures must not access mail');
  for (const args of [{ id: 'missing', index: 4 }, { id: 'thread-1', index: 4 }, { id: message.id, index: 0 }]) {
    assert.deepEqual(payload(await call(args)), { error: { code: 'NOT_FOUND', message: args.id === message.id ? 'Attachment not found.' : 'Message not found.' } });
  }
  message.attachments.push({ ...message.attachments[0] });
  assert.equal(payload(await call(validArgs)).error.code, 'NOT_FOUND', 'duplicate indexes are ambiguous');
  message.attachments.pop();
  message.attachments[0].size = maxBytes + 1;
  assert.deepEqual(payload(await call(validArgs)), { error: { code: 'VALIDATION_ERROR', message: 'Attachment exceeds the 8 MiB limit.' } });
  assert.deepEqual(fetches, [], 'missing or oversize metadata must fail before fetching');
  message.attachments[0].size = bytes.length;

  const result = await call(validArgs);
  assert.equal(result.body.result.isError, undefined);
  assert.deepEqual(payload(result), { attachment: {
    messageId: message.id, index: 4, filename: 'sample.bin', contentType: 'application/octet-stream',
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), encoding: 'base64', contentBase64: bytes.toString('base64'),
  } });
  assert.deepEqual(fetches, [[message.id, 4, { strict: true, maxBytes: 8 * 1024 * 1024 }]]);
  assert.deepEqual(Buffer.from(payload(result).attachment.contentBase64, 'base64'), bytes);

  fetched = { filename: '\u0000\r\n\u202e' + 'x'.repeat(400), contentType: 'y'.repeat(200), body: Buffer.alloc(0) };
  const labels = payload(await call(validArgs)).attachment;
  assert.equal(labels.filename, 'x'.repeat(256));
  assert.equal(labels.contentType, 'y'.repeat(128));
  assert.equal(labels.size, 0);
  assert.equal(labels.contentBase64, '');
  fetched = { filename: {}, contentType: ['text/html'], body: bytes };
  const fallback = payload(await call(validArgs)).attachment;
  assert.equal(fallback.filename, 'attachment');
  assert.equal(fallback.contentType, 'application/octet-stream');

  fetched = { body: Buffer.alloc(maxBytes, 0xa5) };
  const boundary = payload(await call(validArgs)).attachment;
  assert.equal(boundary.size, maxBytes);
  assert.equal(boundary.sha256, createHash('sha256').update(fetched.body).digest('hex'));
  assert.deepEqual(Buffer.from(boundary.contentBase64, 'base64'), fetched.body);
  fetched = { body: Buffer.alloc(maxBytes + 1) };
  const oversize = await call(validArgs);
  assert.equal(oversize.body.result.isError, true);
  assert.deepEqual(payload(oversize), { error: { code: 'VALIDATION_ERROR', message: 'Attachment exceeds the 8 MiB limit.' } });
  assert.equal(oversize.text.includes('contentBase64'), false);

  for (const error of [new Error('parser raw secret'), new ServiceUnavailableError('upstream raw secret', 'RAW_UPSTREAM_SECRET')]) {
    failure = error;
    const unavailable = await call(validArgs);
    assert.deepEqual(payload(unavailable), { error: { code: 'ATTACHMENT_UNAVAILABLE', message: 'Could not retrieve this attachment.' } });
    assert.equal(unavailable.text.includes('secret'), false);
  }
  failure = null;
  fetched = { body: 'not a byte buffer' };
  assert.equal(payload(await call(validArgs)).error.code, 'ATTACHMENT_UNAVAILABLE');
  assert.deepEqual(mutations, []);
  assert.equal(message.isRead, false);
  assert.equal(message.isAnalyzed, false);
});

test('MCP sync_mail returns queued before any IMAP work', async (t) => {
  let imapStarted = false;
  const jobs = new Map();
  const mailService = {
    enqueueSyncAll() {
      const job = { jobId: 'sync_1_test', status: 'running', kind: 'all' };
      jobs.set(job.jobId, job);
      return { accepted: true, state: 'started', status: 'queued', jobId: job.jobId, job, sync: { inFlight: true } };
    },
    async syncAll() { imapStarted = true; return []; },
    async syncAccount() { imapStarted = true; return {}; },
    getSyncJob(id) { return jobs.get(id) || null; },
    latestSyncJob() { return [...jobs.values()].at(-1) || null; },
  };
  const app = express();
  app.use(express.json());
  registerMcp(app, { config: { accessToken: 'token', syncBatchSize: 50 }, repos: { accounts: { list: () => [] } }, mailService });
  app.use(errorHandler({ error() {} }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = await mcpRpc(origin, {
    token: 'token',
    method: 'tools/call',
    params: { name: 'sync_mail', arguments: {} },
  });
  assert.equal(call.response.status, 200);
  const payload = JSON.parse(call.body.result.content[0].text);
  assert.equal(payload.status, 'queued');
  assert.equal(payload.jobId, 'sync_1_test');
  assert.equal(imapStarted, false);
  const poll = await mcpRpc(origin, {
    token: 'token',
    method: 'tools/call',
    params: { name: 'get_sync_job', arguments: { jobId: payload.jobId } },
    id: 2,
  });
  assert.equal(JSON.parse(poll.body.result.content[0].text).job.jobId, 'sync_1_test');
});

test('send_message passes a file\'s contentId through, so a cid: picture is sent inline', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-mcp-inline-'));
  const token = 'test-inline-access-token';
  const config = { dataDir, dbPath: path.join(dataDir, 'mail.sqlite'), credentialKey: Buffer.alloc(32, 7), accessToken: token, syncTimeoutMs: 5_000 };
  const repos = createRepositories(createDatabase(config));
  const received = [];
  const mailService = { async sendMessage(input) { received.push(input); return { id: 'sent-1' }; } };
  const app = express();
  app.use(express.json());
  registerMcp(app, { config, repos, mailService });
  app.use(errorHandler({ error() {} }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    repos.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const content = Buffer.from('png bytes').toString('base64');
  const result = await mcpRpc(origin, {
    token,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: {
        accountId: 'acc-1',
        to: ['reviewer@example.test'],
        subject: 'Proof',
        htmlBody: '<p>Proof</p><img src="cid:proof@inline.amail">',
        attachments: [{ filename: 'proof.png', contentType: 'image/png', content, contentId: 'proof@inline.amail' }],
      },
    },
  });
  assert.notEqual(result.body.result.isError, true);
  assert.deepEqual(received[0].attachments, [{ filename: 'proof.png', contentType: 'image/png', content, contentId: 'proof@inline.amail' }]);
});
