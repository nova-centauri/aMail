import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {
  attachmentLookupMailboxes,
  buildImapOptions,
  buildSmtpOptions,
  classifyMailConnectionError,
  compileRfc822Message,
  createMailService,
  discoverSearchMailboxes,
  discoverSyncMailboxes,
  runInYieldingChunks,
  sqliteConstraintReason,
  SYNC_WRITE_YIELD_BATCH,
  yieldEventLoop,
} from './mail-service.js';
import { encryptJson } from './crypto.js';
import { parseMailboxQuery } from '../mail/search-query.js';
import { createFakeImapServer } from './fake-imap.test-support.js';

const config = {
  allowInsecureTls: false,
  syncTimeoutMs: 12_345,
  syncMaxMessageBytes: 1024 * 1024,
  credentialKey: Buffer.alloc(32, 11),
};

test('non-implicit TLS ports require STARTTLS before authentication', () => {
  const account = {
    email: 'person@example.test',
    imap_host: 'mail.example.test',
    imap_port: 143,
    imap_secure: 0,
    smtp_host: 'mail.example.test',
    smtp_port: 587,
    smtp_secure: 0,
  };
  const credentials = { username: account.email, password: 'test-password' };
  const imap = buildImapOptions(account, credentials, config);
  const smtp = buildSmtpOptions(account, credentials, config);
  assert.equal(imap.secure, false);
  assert.equal(imap.doSTARTTLS, true);
  assert.equal(imap.tls.rejectUnauthorized, true);
  assert.equal(imap.disableAutoIdle, true);
  assert.equal(imap.connectionTimeout, 12_345);
  assert.equal(imap.greetingTimeout, 12_345);
  assert.equal(imap.proxy, undefined);
  assert.equal(imap.proxyUrl, undefined);
  assert.equal(Object.hasOwn(imap, 'proxy'), false);
  const pooled = buildImapOptions(account, credentials, {
    ...config,
    remoteContentProxyUrl: 'http://tor-proxy:8118',
  }, { pooled: true });
  assert.equal(pooled.disableAutoIdle, false);
  assert.equal(pooled.connectionTimeout, 12_345);
  assert.equal(pooled.proxy, undefined);
  assert.equal(Object.hasOwn(pooled, 'proxy'), false);
  assert.equal(smtp.proxy, undefined);
  assert.equal(smtp.secure, false);
  assert.equal(smtp.requireTLS, true);
  assert.equal(smtp.tls.rejectUnauthorized, true);
});

test('implicit TLS ports do not also request STARTTLS', () => {
  const account = {
    email: 'person@example.test',
    imap_host: 'mail.example.test',
    imap_port: 993,
    imap_secure: 1,
    smtp_host: 'mail.example.test',
    smtp_port: 465,
    smtp_secure: 1,
  };
  const credentials = { password: 'test-password' };
  assert.equal(buildImapOptions(account, credentials, config).doSTARTTLS, undefined);
  assert.equal(buildSmtpOptions(account, credentials, config).requireTLS, false);
});

test('IMAP write batches yield so a health probe can run between sqlite chunks', async () => {
  assert.equal(SYNC_WRITE_YIELD_BATCH, 8);
  const order = [];
  const health = new Promise((resolve) => {
    setImmediate(() => {
      order.push('health');
      resolve();
    });
  });
  await runInYieldingChunks([1, 2, 3, 4, 5], (chunk) => {
    order.push(`write:${chunk.join(',')}`);
  }, { chunkSize: 2 });
  await health;
  assert.deepEqual(order, ['write:1,2', 'health', 'write:3,4', 'write:5']);
  await yieldEventLoop();
});

test('IMAP sync yields the event loop between parse and write batches', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./mail-service.js', import.meta.url), 'utf8');
  assert.match(source, /await runInYieldingChunks\(payloads, persistChunk/);
  assert.match(source, /await yieldEventLoop\(\)/);
  assert.match(source, /SYNC_SCAN_YIELD_EVERY/);
  assert.match(source, /SYNC_WRITE_YIELD_BATCH/);
  assert.match(source, /planMailboxSync/);
  assert.match(source, /createSyncIngest/);
});

test('unsaved settings test verifies IMAP and SMTP without reading repositories', async () => {
  let imapOptions;
  let smtpOptions;
  let imapLogout = false;
  let smtpClosed = false;
  class FakeImapClient {
    constructor(options) { imapOptions = options; }
    async connect() {}
    async logout() { imapLogout = true; }
  }
  const service = createMailService({
    config,
    repos: {
      accounts: {
        getRaw() { throw new Error('unsaved tests must not read accounts'); },
      },
    },
    logger: { info() {}, warn() {} },
    ImapClient: FakeImapClient,
    createSmtpTransport(options) {
      smtpOptions = options;
      return {
        async verify() {},
        close() { smtpClosed = true; },
      };
    },
  });
  const result = await service.testSettings({
    email: 'person@example.test',
    provider: 'mailinabox',
    serverHost: 'box.example.test',
    credentials: { username: 'person@example.test', password: 'test-password' },
  });
  assert.deepEqual(result, { imap: true, smtp: true });
  assert.equal(imapOptions.host, 'box.example.test');
  assert.equal(imapOptions.port, 993);
  assert.equal(smtpOptions.host, 'box.example.test');
  assert.equal(smtpOptions.port, 587);
  assert.equal(smtpOptions.requireTLS, true);
  assert.equal(imapLogout, true);
  assert.equal(smtpClosed, true);
});

test('connection failures are actionable and never expose raw upstream text', async () => {
  class RejectingImapClient {
    async connect() {
      const error = new Error('AUTHENTICATIONFAILED upstream-secret-detail');
      error.authenticationFailed = true;
      throw error;
    }
    async logout() {}
  }
  const service = createMailService({
    config,
    repos: {},
    logger: { info() {}, warn() {} },
    ImapClient: RejectingImapClient,
    createSmtpTransport() {
      return { async verify() {}, close() {} };
    },
  });
  await assert.rejects(
    () => service.testSettings({
      email: 'person@gmail.com',
      provider: 'gmail',
      credentials: { username: 'person@gmail.com', password: 'test-password' },
    }),
    (error) => {
      assert.equal(error.code, 'IMAP_AUTH_FAILED');
      assert.match(error.message, /Google email address/);
      assert.doesNotMatch(error.message, /upstream-secret-detail/);
      assert.deepEqual(error.details.protocols.smtp, { ok: true });
      assert.equal(error.details.protocols.imap.code, 'IMAP_AUTH_FAILED');
      return true;
    },
  );
});

test('TLS failures point to certificate hostnames without returning raw errors', () => {
  const failure = classifyMailConnectionError(
    Object.assign(new Error('certificate is valid for box.example.test; raw-detail'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
    { protocol: 'smtp', provider: 'mailinabox' },
  );
  assert.deepEqual(failure, {
    code: 'SMTP_TLS_FAILED',
    message: 'SMTP TLS verification failed. Use the hostname on the server certificate and confirm its certificate chain is valid.',
  });
});

function syncHarness({
  maxMessageBytes = 512, messages, sources, previousSync = null, uidValidity = 41, rejectUpsert = () => false, connectDelayMs = 0,
  imapPoolIdleMs, syncMinIntervalMs, connectFailure = false, fetchHangs = false, syncPassBudgetMs, syncAccountTimeoutMs,
  threadsBySubject = new Map(), folders = null, messagesByMailbox = null,
  extraAccounts = [], hangHosts = null, scheduleTimeout, syncMailboxTimeoutMs, syncMaxMessagesPerAccount,
  highestModseq = undefined, knownRows = [], parts = new Map(),
}) {
  const account = {
    id: 'sync-account',
    email: 'sync@example.test',
    display_name: 'Sync Account',
    provider: 'custom',
    imap_host: 'mail.example.test',
    imap_port: 993,
    imap_secure: 1,
    smtp_host: 'mail.example.test',
    smtp_port: 465,
    smtp_secure: 1,
    signature: '',
    sync_enabled: 1,
    credential_ciphertext: encryptJson({ username: 'sync@example.test', password: 'test-password' }, config.credentialKey),
  };
  const state = {
    clients: [],
    connects: 0,
    openSessions: 0,
    maxOpenSessions: 0,
    listCalls: 0,
    fetchCalls: [],
    fetchOneCalls: [],
    savedMessages: [],
    savedSync: null,
    skips: [],
    checkpoints: 0,
    logs: [],
    markedSynced: [],
  };
  state.messages = messages;
  state.sources = sources;
  class FakeImapClient extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.host = options.host;
      state.clients.push(this);
    }
    async connect() {
      state.connects += 1;
      state.openSessions += 1;
      state.maxOpenSessions = Math.max(state.maxOpenSessions, state.openSessions);
      if (connectDelayMs) await new Promise((resolve) => setTimeout(resolve, connectDelayMs));
      if (connectFailure) {
        const error = new Error('Socket timeout during connect');
        this.emit('error', error);
        throw error;
      }
    }
    async list() {
      state.listCalls += 1;
      return folders || [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' }];
    }
    // ImapFlow's fetch() holds the connection while the caller's loop body
    // runs; any command issued from inside that loop waits forever. Fail
    // loudly instead so a regression cannot hang the suite.
    assertIdle(command) {
      if (this.fetching) throw new Error(`${command} issued while a FETCH is being iterated (deadlock)`);
    }
    async mailboxOpen() { this.assertIdle('SELECT'); }
    async getMailboxLock(path) {
      this.assertIdle('SELECT');
      this.lockedMailbox = path;
      const pool = messagesByMailbox ? (messagesByMailbox[path] || []) : state.messages;
      const maxUid = pool.reduce((max, message) => Math.max(max, Number(message.uid) || 0), 0);
      this.mailbox = { uidValidity, uidNext: maxUid + 1, highestModseq };
      state.onLock?.(this, path);
      return { release() {} };
    }
    async status(path) {
      this.assertIdle('STATUS');
      const pool = messagesByMailbox ? (messagesByMailbox[path] || []) : state.messages;
      const maxUid = (pool || []).reduce((max, message) => Math.max(max, Number(message.uid) || 0), 0);
      return { uidNext: maxUid + 1, uidValidity, highestModseq };
    }
    async *fetch(range, query, options) {
      this.assertIdle('FETCH');
      state.fetchCalls.push({ range, query, options, mailbox: this.lockedMailbox });
      const wanted = String(range).split(',').map((part) => {
        const [start, end = start] = part.split(':').map(Number);
        return [start, end];
      });
      const pool = messagesByMailbox
        ? (messagesByMailbox[this.lockedMailbox] || [])
        : state.messages;
      let matches = pool.filter((message) => wanted.some(([start, end]) => message.uid >= start && message.uid <= end)
        || String(range) === '1:*');
      if (options?.changedSince != null) {
        matches = matches.filter((message) => BigInt(message.modseq || 0) > BigInt(options.changedSince));
      }
      const shouldHang = hangHosts ? hangHosts.has(this.host) : fetchHangs;
      if (shouldHang) {
        this.fetching = true;
        state.hanging = (state.hanging || 0) + 1;
        if (this.closed) {
          this.fetching = false;
          throw new Error('Connection closed');
        }
        // A real stuck socket is a live handle; without one the event loop
        // would drain before the (unref'd) deadline could fire.
        const socket = setInterval(() => {}, 1_000);
        try {
          await new Promise((_, reject) => this.once('close', () => {
            clearInterval(socket);
            reject(new Error('Connection closed'));
          }));
        } finally {
          this.fetching = false;
          state.hanging = Math.max(0, (state.hanging || 1) - 1);
        }
      }
      this.fetching = true;
      try {
        for (const message of matches) {
          const row = { uid: message.uid };
          if (query.size && message.size !== undefined) row.size = message.size;
          if (query.envelope) Object.assign(row, message);
          if (query.flags) row.flags = new Set(message.flags || []);
          if (query.source) {
            const source = sources.get(message.uid);
            if (source !== undefined) row.source = source.subarray(0, query.source.maxLength);
          }
          yield row;
        }
      } finally {
        this.fetching = false;
      }
    }
    async fetchOne(uid, query, options) {
      this.assertIdle('FETCH');
      state.fetchOneCalls.push({ uid, query, options });
      if (query.bodyStructure) {
        const message = state.messages.find((item) => item.uid === uid);
        if (!message?.bodyStructure) return null;
        return {
          uid,
          envelope: message.envelope,
          bodyStructure: message.bodyStructure,
          headers: message.headers,
          internalDate: message.internalDate,
          size: message.size,
          flags: new Set(message.flags || []),
        };
      }
      const source = sources.get(uid);
      return source === undefined ? null : { uid, source };
    }
    async download(uid, part, options) {
      this.assertIdle('FETCH');
      (state.downloads ||= []).push({ uid, part, options });
      const body = parts.get(`${uid}:${part}`);
      if (body === undefined) return {};
      return { meta: {}, content: Readable.from([body.subarray(0, options?.maxBytes ?? body.length)]) };
    }
    async logout() {
      if (this.closed) return;
      this.closed = true;
      state.openSessions -= 1;
      this.emit('close');
    }
    close() { void this.logout(); }
  }
  const repos = {
    accounts: {
      getRaw: (id) => [account, ...extraAccounts].find((item) => item.id === id) || null,
      list: () => [account, ...extraAccounts].map((item) => ({ id: item.id, syncEnabled: true })),
      markSynced(id) { state.markedSynced.push({ id, at: Date.now() }); },
    },
    sync: {
      get: () => state.savedSync || previousSync,
      save(value) { state.savedSync = value; },
      recordSkip(value) { state.skips.push(value); },
      clearSkips() { state.skips.length = 0; },
    },
    threads: {
      get: () => null,
      findBySubject: (accountId, subject) => threadsBySubject.get(subject) || null,
      create: () => ({ id: `thread-${state.savedMessages.length + 1}`, accountId: account.id }),
    },
    messages: {
      findByRfcId: () => null,
      findByUid: (accountId, mailbox, uid) => [...knownRows, ...state.savedMessages].find((row) => (
        row.account_id === accountId && row.mailbox === mailbox && row.uid === uid
      )) || null,
      setState(id, value) { (state.flagUpdates ||= []).push({ id, ...value }); return { id }; },
      upsert(value) {
        if (rejectUpsert(value)) throw new Error('UNIQUE constraint failed: messages.account_id, mailbox, uid');
        state.savedMessages.push(value);
        return { id: `message-${state.savedMessages.length}` };
      },
    },
    checkpointWal() { state.checkpoints += 1; },
  };
  const logger = {
    info(fields, message) { state.logs.push({ level: 'info', fields, message }); },
    warn(fields, message) { state.logs.push({ level: 'warn', fields, message }); },
  };
  const service = createMailService({
    config: {
      ...config,
      syncBatchSize: 20,
      syncMaxMessageBytes: maxMessageBytes,
      imapPoolIdleMs: imapPoolIdleMs ?? 60_000,
      syncMinIntervalMs: syncMinIntervalMs ?? 0,
      syncPassBudgetMs: syncPassBudgetMs ?? 60_000,
      syncAccountTimeoutMs: syncAccountTimeoutMs ?? 60_000,
      syncMailboxTimeoutMs: syncMailboxTimeoutMs ?? 0,
      syncMaxMessagesPerAccount: syncMaxMessagesPerAccount ?? 10_000,
    },
    repos,
    logger,
    ImapClient: FakeImapClient,
    ...(scheduleTimeout ? { scheduleTimeout } : {}),
  });
  return { service, state };
}

test('IMAP sync imports oversized messages in parts without downloading their full source', async () => {
  const smallSource = Buffer.from([
    'From: Sender <sender@example.test>',
    'To: Sync Account <sync@example.test>',
    'Subject: Small message',
    'Message-ID: <small@example.test>',
    'Date: Sat, 18 Jul 2026 12:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'A small, safe message body.',
  ].join('\r\n'));
  const maxMessageBytes = smallSource.length + 32;
  const unknownOversize = Buffer.concat([
    Buffer.from('TOP SECRET OVERSIZED CONTENT'),
    Buffer.alloc(maxMessageBytes + 1),
  ]).subarray(0, maxMessageBytes + 1);
  const newsletterHeaders = Buffer.from([
    'From: School Office <office@school.example.test>',
    'To: Sync Account <sync@example.test>',
    'Subject: Weekly Newsletter',
    'Message-ID: <newsletter@school.example.test>',
    'Date: Sat, 14 Nov 2026 18:54:38 +0000',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
  ].join('\r\n'));
  const { service, state } = syncHarness({
    maxMessageBytes,
    messages: [
      {
        uid: 1,
        size: maxMessageBytes + 100,
        internalDate: new Date('2026-07-18T12:00:00Z'),
        envelope: { messageId: '<newsletter@school.example.test>', subject: 'Weekly Newsletter', date: new Date('2026-11-14T18:54:38Z') },
        headers: newsletterHeaders,
        bodyStructure: {
          type: 'multipart/mixed',
          childNodes: [
            { part: '1', type: 'text/plain', parameters: { charset: 'utf-8' }, size: 40 },
            {
              part: '2', type: 'application/pdf', encoding: 'base64', size: 15_600_000,
              disposition: 'attachment', dispositionParameters: { filename: 'newsletter.pdf' },
            },
          ],
        },
      },
      { uid: 2, size: smallSource.length, internalDate: new Date('2026-07-18T12:01:00Z') },
      { uid: 3, internalDate: new Date('2026-07-18T12:02:00Z') },
    ],
    sources: new Map([[2, smallSource], [3, unknownOversize]]),
    parts: new Map([['1:1', Buffer.from('See this week\'s newsletter attached.')]]),
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(result.status, 'partial');
  assert.equal(result.imported, 2);
  assert.equal(result.mailboxes[0].importedPartial, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.mailboxes[0].skipReasons, [{
    code: 'IMAP_MESSAGE_TOO_LARGE',
    count: 1,
    maxBytes: maxMessageBytes,
  }]);
  assert.equal(result.mailboxes[0].lastUid, 3);
  assert.deepEqual(state.savedMessages.map((row) => row.rfc_message_id).sort(), [
    '<newsletter@school.example.test>',
    '<small@example.test>',
  ]);
  const newsletter = state.savedMessages.find((row) => row.rfc_message_id === '<newsletter@school.example.test>');
  assert.equal(newsletter.source_imported, 1);
  assert.equal(newsletter.subject, 'Weekly Newsletter');
  assert.equal(newsletter.from_email, 'office@school.example.test');
  assert.match(newsletter.text_body, /newsletter attached/);
  const [attachment] = JSON.parse(newsletter.attachments_json);
  assert.equal(attachment.filename, 'newsletter.pdf');
  assert.equal(attachment.contentType, 'application/pdf');
  assert.equal(attachment.part, '2');
  assert.ok(attachment.size > 11_000_000 && attachment.size < 11_700_000, 'decoded size is estimated from the base64 size');

  // One size-only scan, then one capped source FETCH for everything that is
  // not already known to be too large. Never a command per message.
  assert.equal(state.fetchCalls.length, 2);
  assert.equal(state.fetchCalls[0].range, '1:3');
  assert.equal(state.fetchCalls[0].query.size, true);
  assert.equal(state.fetchCalls[0].query.source, undefined);
  assert.equal(state.fetchCalls[1].range, '2,3');
  assert.deepEqual(state.fetchCalls[1].query.source, { start: 0, maxLength: maxMessageBytes + 1 });
  // Large messages: structure and headers only, then the text part alone.
  assert.deepEqual(state.fetchOneCalls.map((call) => call.uid).sort(), [1, 3]);
  assert.ok(state.fetchOneCalls.every((call) => call.query.source === undefined && call.query.bodyStructure === true));
  assert.deepEqual(state.downloads.map(({ uid, part }) => `${uid}:${part}`), ['1:1']);
  assert.equal(state.savedSync.last_uid, 3);
  assert.doesNotMatch(JSON.stringify(state.logs), /TOP SECRET OVERSIZED CONTENT/);
  await service.close();
});

function largeNewsletter(uid, { textPart = true } = {}) {
  return {
    uid,
    size: 50_000,
    internalDate: new Date('2026-11-14T18:54:38Z'),
    envelope: { messageId: `<newsletter-${uid}@school.example.test>`, subject: `Newsletter ${uid}` },
    headers: Buffer.from([
      'From: School Office <office@school.example.test>',
      `Subject: Newsletter ${uid}`,
      `Message-ID: <newsletter-${uid}@school.example.test>`,
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
    ].join('\r\n')),
    bodyStructure: {
      type: 'multipart/mixed',
      childNodes: [
        ...(textPart ? [{ part: '1', type: 'text/plain', parameters: { charset: 'utf-8' }, size: 40 }] : []),
        {
          part: textPart ? '2' : '1', type: 'application/pdf', encoding: 'base64', size: 40_000,
          disposition: 'attachment', dispositionParameters: { filename: 'newsletter.pdf' },
        },
      ],
    },
  };
}

test('a large message whose body part does not download stays incomplete so it is tried again', async () => {
  const { service, state } = syncHarness({
    maxMessageBytes: 1_000,
    messages: [largeNewsletter(1)],
    sources: new Map(),
    // No entry for 1:1, so the server returns no content for the text part.
    parts: new Map(),
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(result.mailboxes[0].importedPartial, 1);
  const [row] = state.savedMessages;
  assert.equal(row.rfc_message_id, '<newsletter-1@school.example.test>');
  assert.equal(row.source_imported, 0, 'kept out of the analysis queue and eligible for repair');
  assert.equal(JSON.parse(row.attachments_json)[0].part, '2');
  await service.close();
});

test('large messages imported in parts count against the per-account message budget', async () => {
  const { service, state } = syncHarness({
    maxMessageBytes: 1_000,
    syncMaxMessagesPerAccount: 1,
    messages: [largeNewsletter(1, { textPart: false }), largeNewsletter(2, { textPart: false })],
    sources: new Map(),
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(result.mailboxes[0].importedPartial, 1);
  assert.deepEqual(state.savedMessages.map((row) => row.uid), [1]);
  // Progress stops at the last message this pass took, so the next pass
  // imports UID 2 instead of skipping it.
  assert.equal(state.savedSync.last_uid, 1);
  await service.close();
});

test('a message the database rejects is skipped and reported instead of pinning the mailbox', async () => {
  const source = (id, body) => Buffer.from([
    'From: Sender <sender@example.test>',
    'To: Sync Account <sync@example.test>',
    `Subject: ${id}`,
    `Message-ID: <${id}@example.test>`,
    'Date: Sat, 18 Jul 2026 12:00:00 +0000',
    '',
    body,
  ].join('\r\n'));
  const sources = new Map([[1, source('first', 'ok')], [2, source('poison', 'PRIVATE POISON BODY')], [3, source('third', 'ok')]]);
  const { service, state } = syncHarness({
    maxMessageBytes: 4096,
    messages: [1, 2, 3].map((uid) => ({ uid, size: sources.get(uid).length })),
    sources,
    rejectUpsert: (value) => value.rfc_message_id === '<poison@example.test>',
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(result.status, 'partial');
  assert.equal(result.imported, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.mailboxes[0].skipReasons, [{ code: 'IMAP_MESSAGE_IMPORT_FAILED', count: 1 }]);
  // The window moves past the rejected message so the next cycle does not
  // fetch, parse, and reject it again.
  assert.equal(result.mailboxes[0].lastUid, 3);
  assert.equal(state.savedSync.last_uid, 3);
  assert.equal(state.savedSync.last_error, null);
  assert.deepEqual(state.savedMessages.map((message) => message.rfc_message_id), ['<first@example.test>', '<third@example.test>']);
  const warnings = state.logs.filter((entry) => entry.level === 'warn');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields.mailbox, 'INBOX');
  assert.equal(warnings[0].fields.uid, 2);
  assert.equal(warnings[0].fields.err, 'UNIQUE messages.account_id, mailbox, uid');
  assert.equal(state.skips.length, 1);
  assert.equal(state.skips[0].uid, 2);
  assert.equal(state.skips[0].reason, 'UNIQUE messages.account_id, mailbox, uid');
  assert.doesNotMatch(JSON.stringify(state.logs), /PRIVATE POISON BODY/);
  await service.close();
});

function plainSource(uid) {
  return Buffer.from([
    'From: Sender <sender@example.test>',
    'To: Sync Account <sync@example.test>',
    `Subject: Message ${uid}`,
    `Message-ID: <message-${uid}@example.test>`,
    'Date: Sat, 18 Jul 2026 12:00:00 +0000',
    '',
    `Body ${uid}`,
  ].join('\r\n'));
}

test('a pass that imports new mail still applies read and star changes made elsewhere', async () => {
  const { messages, sources } = mailboxOf([1, 2, 3]);
  messages[0].modseq = 120;
  messages[0].flags = ['\\Seen', '\\Flagged'];
  messages[2].modseq = 130;
  const { service, state } = syncHarness({
    messages,
    sources,
    maxMessageBytes: 4096,
    highestModseq: '130',
    previousSync: { last_uid: 2, uid_validity: 41, highest_modseq: '100' },
    knownRows: [{ id: 'known-1', account_id: 'sync-account', mailbox: 'INBOX', uid: 1 }],
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(result.imported, 1);
  assert.deepEqual(state.flagUpdates, [{ id: 'known-1', isRead: true, isStarred: true }]);
  assert.equal(state.savedSync.highest_modseq, '130');
  assert.ok(state.fetchCalls.some((call) => call.options?.changedSince === '100'));
  await service.close();
});

test('a pass with no stored modseq does not ask for flag changes', async () => {
  const { service, state } = syncHarness({
    ...mailboxOf([1, 2]),
    maxMessageBytes: 4096,
    highestModseq: '50',
    previousSync: { last_uid: 1, uid_validity: 41 },
  });

  await service.syncAccount('sync-account');

  assert.equal(state.fetchCalls.some((call) => call.options?.changedSince != null), false);
  assert.equal(state.flagUpdates, undefined);
  await service.close();
});

function mailboxOf(uids) {
  const sources = new Map(uids.map((uid) => [uid, plainSource(uid)]));
  return { messages: uids.map((uid) => ({ uid, size: sources.get(uid).length })), sources };
}

test('sources arrive in chunked FETCHes and never a command inside a FETCH loop', async () => {
  const uids = Array.from({ length: 60 }, (_, index) => index + 1);
  const { service, state } = syncHarness({ ...mailboxOf(uids), maxMessageBytes: 4096 });

  const result = await service.syncAccount('sync-account', { limit: 100 });

  assert.equal(result.status, 'ok');
  assert.equal(result.imported, 60);
  // One size scan plus ceil(60 / 25) source chunks.
  assert.deepEqual(state.fetchCalls.map((call) => Boolean(call.query.source)), [false, true, true, true]);
  assert.equal(state.fetchOneCalls.length, 0);
  assert.equal(state.savedSync.last_uid, 60);
  await service.close();
});

test('a source whose length differs from the reported size is still imported', async () => {
  const source = plainSource(7);
  // Gmail's RFC822.SIZE is often a few percent off the bytes it returns.
  const { service, state } = syncHarness({
    maxMessageBytes: 4096,
    messages: [{ uid: 7, size: source.length - 40 }, { uid: 8, size: source.length + 40 }],
    sources: new Map([[7, source], [8, plainSource(8)]]),
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(result.status, 'ok');
  assert.equal(result.imported, 2);
  assert.equal(result.skipped, 0);
  await service.close();
});

test('a burst larger than one page is imported oldest first instead of skipped', async () => {
  const uids = Array.from({ length: 12 }, (_, index) => index + 11);
  const { service, state } = syncHarness({
    ...mailboxOf(uids),
    maxMessageBytes: 4096,
    previousSync: { last_uid: 10, uid_validity: 41 },
    syncPassBudgetMs: 0,
  });

  // A zero budget stops after one page per pass, so the backlog drains over
  // passes; every message still arrives exactly once.
  const first = await service.syncAccount('sync-account', { limit: 5, force: true });
  assert.equal(first.imported, 5);
  assert.equal(first.remaining, 7);
  assert.equal(state.savedSync.last_uid, 15);
  assert.equal(state.fetchCalls[0].range, '11:15');

  const second = await service.syncAccount('sync-account', { limit: 5, force: true });
  assert.equal(second.imported, 5);
  assert.equal(second.remaining, 2);
  const third = await service.syncAccount('sync-account', { limit: 5, force: true });
  assert.equal(third.imported, 2);
  assert.equal(third.remaining, 0);

  assert.deepEqual(
    state.savedMessages.map((message) => message.uid),
    uids,
  );
  await service.close();
});

test('a pass with budget left keeps paging until the backlog is drained', async () => {
  const uids = Array.from({ length: 12 }, (_, index) => index + 11);
  const { service, state } = syncHarness({
    ...mailboxOf(uids),
    maxMessageBytes: 4096,
    previousSync: { last_uid: 10, uid_validity: 41 },
  });

  const result = await service.syncAccount('sync-account', { limit: 5 });

  assert.equal(result.imported, 12);
  assert.equal(result.remaining, 0);
  assert.equal(state.savedSync.last_uid, 22);
  await service.close();
});

test('the first sync of a mailbox still imports only its newest window', async () => {
  const uids = Array.from({ length: 12 }, (_, index) => index + 1);
  const { service, state } = syncHarness({ ...mailboxOf(uids), maxMessageBytes: 4096 });

  const result = await service.syncAccount('sync-account', { limit: 5 });

  assert.equal(state.fetchCalls[0].range, '8:12');
  assert.equal(result.imported, 5);
  assert.equal(result.remaining, 0);
  await service.close();
});

test('a hung IMAP session is closed at the deadline and does not block later syncs', async () => {
  const { service, state } = syncHarness({
    ...mailboxOf([1]),
    maxMessageBytes: 4096,
    fetchHangs: true,
    syncAccountTimeoutMs: 50,
  });

  const accepted = service.enqueueSyncAll({ force: true });
  const [result] = await service.syncAll({ force: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'IMAP_SYNC_TIMEOUT');
  assert.equal(state.clients[0].closed, true);
  assert.ok(state.logs.some((entry) => entry.message === 'IMAP synchronization exceeded its deadline; connection closed'));
  const started = state.logs.find((entry) => entry.fields?.event === 'sync_job_started');
  const finished = state.logs.find((entry) => entry.fields?.event === 'sync_job_finished');
  assert.equal(started?.fields.jobId, accepted.jobId);
  assert.equal(finished?.fields.jobId, accepted.jobId);
  assert.equal(finished?.fields.accounts, 1);
  assert.equal(finished?.fields.ok, 0);
  assert.equal(finished?.fields.failed, 1);
  assert.equal(finished?.fields.timedOut, 1);

  // The next pass opens a fresh session instead of waiting on the dead one.
  const [again] = await service.syncAll({ force: true });
  assert.equal(again.error, 'IMAP_SYNC_TIMEOUT');
  assert.equal(state.connects, 2);
  await service.close();
});

test('periodic sync does not refetch already-synced UIDs', async () => {
  const uids = [1, 2, 3];
  const { service, state } = syncHarness({
    ...mailboxOf(uids),
    maxMessageBytes: 4096,
    previousSync: { last_uid: 3, uid_validity: 41 },
  });

  const result = await service.syncAccount('sync-account');
  assert.equal(result.imported, 0);
  assert.equal(result.mailboxes[0].plan, 'unchanged');
  assert.equal(state.fetchCalls.length, 0);
  assert.equal(state.savedMessages.length, 0);

  const burst = await service.syncAccount('sync-account', { force: true });
  assert.equal(burst.imported, 0);
  assert.equal(state.fetchCalls.length, 0);
  await service.close();
});

test('an unchanged inbox probe checks UIDNEXT and does not download bodies', async () => {
  const { service, state } = syncHarness({
    ...mailboxOf([1]),
    maxMessageBytes: 4096,
    syncMinIntervalMs: 60_000,
    previousSync: { last_uid: 1, uid_validity: 41 },
  });

  const result = await service.probeInboxes();

  assert.equal(result.length, 1);
  assert.equal(result[0].probed, true);
  assert.equal(result[0].changed, false);
  assert.equal(result[0].imported, 0);
  assert.equal(state.fetchCalls.length, 0);
  assert.equal(state.fetchOneCalls.length, 0);
  assert.equal(state.savedMessages.length, 0);
  assert.equal(state.savedSync, null);
  await service.close();
});

test('an inbox probe downloads bodies only for UIDs above the high-water mark', async () => {
  const { service, state } = syncHarness({
    ...mailboxOf([1, 2, 3]),
    maxMessageBytes: 4096,
    syncMinIntervalMs: 60_000,
    previousSync: { last_uid: 1, uid_validity: 41 },
  });

  const [result] = await service.probeInboxes();

  assert.equal(result.changed, true);
  assert.equal(result.imported, 2);
  assert.deepEqual(state.savedMessages.map((message) => message.uid), [2, 3]);
  assert.equal(state.fetchCalls.some((call) => call.query.source && call.range === '1'), false);
  assert.ok(state.fetchCalls.some((call) => call.query.source && String(call.range).includes('2')));
  await service.close();
});

test('IMAP IDLE wake imports mail that arrived inside the full-sync floor', async () => {
  const box = mailboxOf([1]);
  const { service, state } = syncHarness({
    ...box,
    maxMessageBytes: 4096,
    syncMinIntervalMs: 60_000,
  });
  await service.syncAccount('sync-account');
  assert.equal(state.savedMessages.length, 1);
  const fetchesBeforeWake = state.fetchCalls.length;

  state.messages.push({ uid: 2, size: plainSource(2).length });
  state.sources.set(2, plainSource(2));
  state.clients[0].emit('exists', { count: 2 });
  await new Promise((resolve) => setTimeout(resolve, 500));

  assert.deepEqual(state.savedMessages.map((message) => message.uid), [1, 2]);
  assert.ok(state.fetchCalls.length > fetchesBeforeWake);
  assert.ok(state.fetchCalls.slice(fetchesBeforeWake).some((call) => call.query.source));
  await service.close();
});

test('an IDLE wake during a sync is not dropped', async () => {
  const box = mailboxOf([1]);
  const { service, state } = syncHarness({
    ...box,
    maxMessageBytes: 4096,
    syncMinIntervalMs: 60_000,
  });
  state.onLock = (client) => {
    if (state.messages.some((message) => message.uid === 2)) return;
    state.messages.push({ uid: 2, size: plainSource(2).length });
    state.sources.set(2, plainSource(2));
    client.emit('exists', { count: 2 });
  };

  await service.syncAccount('sync-account');
  await new Promise((resolve) => setTimeout(resolve, 500));

  assert.deepEqual(state.savedMessages.map((message) => message.uid), [1, 2]);
  await service.close();
});

test('changing or removing an account closes its pooled socket and invalidates recent sync results', async () => {
  const { service, state } = syncHarness({ ...mailboxOf([1]), maxMessageBytes: 4096, syncMinIntervalMs: 60_000 });
  await service.syncAccount('sync-account');
  assert.equal(state.connects, 1);
  service.invalidateAccount('sync-account');
  assert.equal(state.clients[0].closed, true);
  await service.syncAccount('sync-account');
  assert.equal(state.connects, 2);
  await service.close();
});

test('account invalidation stops an active fetch without writing deleted account sync state', async () => {
  const { service, state } = syncHarness({ ...mailboxOf([1]), maxMessageBytes: 4096, fetchHangs: true });
  const syncing = service.syncAccount('sync-account');
  while (!state.clients[0]?.fetching) await new Promise((resolve) => setImmediate(resolve));
  service.invalidateAccount('sync-account');
  await assert.rejects(syncing, (error) => error.code === 'ACCOUNT_SETTINGS_CHANGED');
  assert.equal(state.clients[0].closed, true);
  assert.equal(state.savedSync, null);
  assert.deepEqual(state.savedMessages, []);
  assert.deepEqual(state.skips, []);
  await service.close();
});

test('an account connection that finishes after invalidation cannot re-enter the pool', async () => {
  const { service, state } = syncHarness({ ...mailboxOf([1]), maxMessageBytes: 4096, connectDelayMs: 15 });
  const first = service.syncAccount('sync-account');
  service.invalidateAccount('sync-account');
  await assert.rejects(first);
  assert.equal(state.clients[0].closed, true);
  assert.deepEqual(state.savedMessages, []);
  await service.syncAccount('sync-account');
  assert.equal(state.connects, 2);
  assert.equal(state.savedMessages.length, 1);
  await service.close();
});

test('only replies fall back to subject threading', async () => {
  const header = (uid, subject, extra = []) => Buffer.from([
    'From: Sender <sender@example.test>',
    'To: Sync Account <sync@example.test>',
    `Subject: ${subject}`,
    `Message-ID: <thread-${uid}@example.test>`,
    ...extra,
    '',
    'Body',
  ].join('\r\n'));
  const sources = new Map([
    [1, header(1, 'Quote Request')],
    [2, header(2, 'RE: Quote Request')],
    [3, header(3, 'Quote Request', ['In-Reply-To: <not-stored@example.test>'])],
  ]);
  const existing = { id: 'existing-thread', accountId: 'sync-account' };
  const { service, state } = syncHarness({
    maxMessageBytes: 4096,
    messages: [1, 2, 3].map((uid) => ({ uid, size: sources.get(uid).length })),
    sources,
    threadsBySubject: new Map([['quote request', existing]]),
  });

  await service.syncAccount('sync-account');

  const threadOf = Object.fromEntries(state.savedMessages.map((message) => [message.uid, message.thread_id]));
  // A new message that merely shares a subject starts its own conversation.
  assert.notEqual(threadOf[1], 'existing-thread');
  // A reply prefix or reply header whose parent is not stored still joins it.
  assert.equal(threadOf[2], 'existing-thread');
  assert.equal(threadOf[3], 'existing-thread');
  await service.close();
});

test('concurrent and recent full syncs share one IMAP pass', async () => {
  const { service, state } = syncHarness({ messages: [], sources: new Map(), connectDelayMs: 20 });

  // The web client, a second tab, and the background poller all ask at once:
  // one IMAP session, one shared result.
  const [a, b, c] = await Promise.all([
    service.syncAll({ mailbox: 'INBOX' }),
    service.syncAll({ mailbox: 'INBOX', maxAgeMs: 20_000 }),
    service.syncAll(),
  ]);
  assert.equal(state.connects, 1);
  assert.equal(a, b);
  assert.equal(a, c);
  assert.equal(a[0].accountId, 'sync-account');

  // A poll that accepts a recent result gets the last one without IMAP.
  const recent = await service.syncAll({ mailbox: 'INBOX', maxAgeMs: 20_000 });
  assert.equal(recent, a);
  assert.equal(state.connects, 1);

  // A manual refresh reuses the pooled IMAP session instead of reconnecting.
  await service.syncAll({ mailbox: 'INBOX', force: true });
  assert.equal(state.connects, 1);
  assert.equal(state.listCalls, 1);
  await service.syncAll({ mailbox: 'Archive', force: true });
  assert.equal(state.connects, 1);
  assert.equal(state.listCalls, 1);

  // A request with a different target waits for the running one instead of
  // opening a second session to the same server, then runs on the same pool.
  const first = service.syncAll({ mailbox: 'INBOX', force: true });
  const second = service.syncAll({ mailbox: 'Archive', force: true });
  await Promise.all([first, second]);
  assert.equal(state.connects, 1);
  assert.equal(state.maxOpenSessions, 1);
  assert.ok(state.checkpoints >= 1);
  await service.close();
  assert.equal(state.openSessions, 0);
});

test('an unchanged IMAP pass still advances lastSyncedAt; recent skip uses that pass', async () => {
  const { service, state } = syncHarness({
    ...mailboxOf([10]),
    previousSync: { last_uid: 10, uid_validity: 41 },
    syncMinIntervalMs: 60_000,
  });

  const first = await service.syncAccount('sync-account');
  assert.equal(first.status, 'ok');
  assert.equal(first.imported, 0);
  assert.equal(state.savedMessages.length, 0);
  assert.equal(state.markedSynced.length, 1);
  assert.equal(state.markedSynced[0].id, 'sync-account');

  const queued = service.enqueueSyncAccount('sync-account');
  assert.equal(queued.state, 'recent');
  assert.equal(queued.status, 'already_running');
  assert.deepEqual(queued.job.result, { skipped: 'recent' });
  assert.equal(state.markedSynced.length, 1);
  assert.equal(state.connects, 1);
  await service.close();
});

test('the server enforces a minimum sync interval unless force is set', async () => {
  const { service, state } = syncHarness({ messages: [], sources: new Map(), syncMinIntervalMs: 60_000 });
  await service.syncAll({ mailbox: 'INBOX' });
  const checkpoints = state.checkpoints;
  await service.syncAll({ mailbox: 'INBOX' });
  assert.equal(state.checkpoints, checkpoints);
  await service.syncAll({ mailbox: 'INBOX', force: true });
  assert.ok(state.checkpoints > checkpoints);
  await service.close();
});

test('idle IMAP errors retire the connection without crashing or retiring its replacement', async () => {
  const { service, state } = syncHarness({ messages: [], sources: new Map() });
  try {
    await service.syncAll({ force: true });
    const first = state.clients[0];
    assert.doesNotThrow(() => first.emit('error', new Error('Socket timeout')));
    await service.syncAll({ force: true });
    assert.equal(state.connects, 2, 'a failed idle socket must not be reused');
    const replacement = state.clients[1];
    assert.doesNotThrow(() => first.emit('error', new Error('late old-socket error')));
    await service.syncAll({ force: true });
    assert.equal(state.connects, 2, 'late errors from the retired socket leave its replacement usable');
    replacement.emit('close');
    await service.syncAll({ force: true });
    assert.equal(state.connects, 3, 'a closed connection must also be replaced');
    assert.ok(state.logs.some((entry) => entry.message === 'IMAP connection became unavailable'));
    await service.close();
    assert.doesNotThrow(() => state.clients.at(-1).emit('error', new Error('late shutdown error')));
  } finally {
    await service.close();
  }
});

test('IMAP error handling is installed before connect and remains during teardown', async () => {
  let client;
  const logs = [];
  class FailingImapClient extends EventEmitter {
    constructor() { super(); client = this; }
    async connect() {
      assert.equal(this.listenerCount('error'), 1);
      this.emit('error', new Error('Socket timeout password=fixture-secret'));
      throw new Error('Socket timeout');
    }
    async logout() { this.emit('error', new Error('late teardown error')); }
  }
  const service = createMailService({
    config,
    repos: {},
    logger: { info() {}, warn(fields, message) { logs.push({ fields, message }); } },
    ImapClient: FailingImapClient,
    createSmtpTransport: () => ({ async verify() {}, close() {} }),
  });
  await assert.rejects(() => service.testSettings({
    email: 'person@example.test', provider: 'custom', serverHost: 'mail.example.test',
    credentials: { username: 'person@example.test', password: 'fixture-secret' },
  }), (error) => error.code === 'IMAP_TIMEOUT');
  assert.doesNotThrow(() => client.emit('error', new Error('after logout')));
  assert.ok(logs.some(({ fields }) => fields.code === 'IMAP_TIMEOUT'));
  assert.doesNotMatch(JSON.stringify(logs), /fixture-secret|person@example/);
});

test('failed pooled IMAP connects close their socket and never enter the reusable pool', async () => {
  const { service, state } = syncHarness({ messages: [], sources: new Map(), connectFailure: true });
  try {
    await assert.rejects(() => service.syncAccount('sync-account', { force: true }),
      (error) => error.code === 'IMAP_SYNC_FAILED');
    assert.equal(state.openSessions, 0);
    assert.doesNotThrow(() => state.clients[0].emit('error', new Error('late failed-connect error')));
    await assert.rejects(() => service.syncAccount('sync-account', { force: true }),
      (error) => error.code === 'IMAP_SYNC_FAILED');
    assert.equal(state.connects, 2);
    assert.equal(state.openSessions, 0);
  } finally {
    await service.close();
  }
});

test('a failed IMAP account cools down instead of reconnecting on every poll', async () => {
  const { service, state } = syncHarness({ messages: [], sources: new Map(), connectFailure: true });
  try {
    await assert.rejects(() => service.syncAccount('sync-account'), (error) => error.code === 'IMAP_SYNC_FAILED');
    assert.equal(state.connects, 1);
    const skipped = await service.syncAccount('sync-account');
    assert.equal(skipped.coolingDown, true);
    assert.equal(skipped.status, 'skipped');
    assert.equal(state.connects, 1);
    const [probed] = await service.probeInboxes();
    assert.equal(probed.coolingDown, true);
    assert.equal(state.connects, 1);
    const [all] = await service.syncAll({ force: true, retryFailed: false });
    assert.equal(all.coolingDown, true);
    assert.equal(state.connects, 1);
    await assert.rejects(() => service.syncAccount('sync-account', { force: true, retryFailed: true }),
      (error) => error.code === 'IMAP_SYNC_FAILED');
    assert.equal(state.connects, 2);
  } finally {
    await service.close();
  }
});

test('enqueueSyncAll returns before IMAP finishes and coalesces a second caller', async () => {
  const { service, state } = syncHarness({ messages: [], sources: new Map(), connectDelayMs: 40 });
  try {
    const first = service.enqueueSyncAll({ force: true });
    assert.equal(first.accepted, true);
    assert.equal(first.state, 'started');
    assert.equal(typeof first.jobId, 'string');
    assert.equal(first.status, 'queued');
    assert.equal(first.sync.inFlight, true);
    assert.equal(typeof first.sync.oldestStartedAt, 'string');
    assert.equal(typeof first.sync.oldestAgeMs, 'number');
    const second = service.enqueueSyncAll({ force: true });
    assert.equal(second.state, 'in-flight');
    assert.equal(second.status, 'already_running');
    assert.equal(second.jobId, first.jobId);
    const joined = await service.syncAll({ force: true });
    assert.equal(joined[0].accountId, 'sync-account');
    assert.equal(state.connects, 1);
    assert.equal(service.runtimeStatus().inFlight, false);
    assert.equal(service.runtimeStatus().oldestStartedAt, null);
    const started = state.logs.filter((entry) => entry.fields?.event === 'sync_job_started');
    const finished = state.logs.filter((entry) => entry.fields?.event === 'sync_job_finished');
    assert.equal(started.length, 1);
    assert.equal(started[0].message, 'Sync job started');
    assert.equal(started[0].fields.jobId, first.jobId);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].message, 'Sync job finished');
    assert.equal(finished[0].fields.jobId, first.jobId);
    assert.equal(finished[0].fields.accounts, 1);
    assert.equal(finished[0].fields.ok, 1);
    assert.equal(finished[0].fields.failed, 0);
    assert.equal(finished[0].fields.timedOut, 0);
    assert.equal(typeof finished[0].fields.durationMs, 'number');
    assert.ok(finished[0].fields.durationMs >= 0);
    assert.ok(state.logs.some((entry) => entry.message === 'IMAP full synchronization finished'));
    assert.ok(state.logs.some((entry) => entry.message === 'IMAP account synchronization finished'));
  } finally {
    await service.close();
  }
});

test('a hung account times out without blocking the other account', async () => {
  const hangAccount = {
    id: 'hang-account',
    email: 'hang@example.test',
    display_name: 'Hang',
    provider: 'custom',
    imap_host: 'hang.example.test',
    imap_port: 993,
    imap_secure: 1,
    smtp_host: 'hang.example.test',
    smtp_port: 465,
    smtp_secure: 1,
    signature: '',
    sync_enabled: 1,
    credential_ciphertext: encryptJson({ username: 'hang@example.test', password: 'test-password' }, config.credentialKey),
  };
  const pending = [];
  const { service, state } = syncHarness({
    ...mailboxOf([1]),
    extraAccounts: [hangAccount],
    hangHosts: new Set(['hang.example.test']),
    syncMailboxTimeoutMs: 45_000,
    scheduleTimeout(ms, fn) {
      if (ms === 45_000) {
        pending.push(fn);
        return () => {
          const index = pending.indexOf(fn);
          if (index >= 0) pending.splice(index, 1);
        };
      }
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
  });
  try {
    const running = service.syncAll({ force: true });
    await new Promise((resolve, reject) => {
      const tick = () => {
        // The healthy account cancels its mailbox deadline when it finishes,
        // leaving only the hung account's timeout in `pending`.
        if ((state.hanging || 0) > 0 && pending.length === 1) resolve();
        else setImmediate(tick);
      };
      tick();
      running.catch(reject);
    });
    for (const fire of [...pending]) fire();
    const results = await running;
    const hung = results.find((item) => item.accountId === 'hang-account');
    const ok = results.find((item) => item.accountId === 'sync-account');
    assert.equal(hung.status, 'failed');
    assert.ok(['IMAP_MAILBOX_TIMEOUT', 'IMAP_SYNC_TIMEOUT', 'IMAP_SYNC_FAILED'].includes(hung.error));
    assert.notEqual(ok.status, 'failed');
    assert.equal(ok.accountId, 'sync-account');
  } finally {
    await service.close();
  }
});

test('an account pass stops at the per-account message cap', async () => {
  const { service, state } = syncHarness({
    ...mailboxOf([1, 2, 3, 4, 5]),
    maxMessageBytes: 4096,
    syncMaxMessagesPerAccount: 2,
  });
  try {
    const result = await service.syncAccount('sync-account', { force: true, limit: 100 });
    assert.ok(result.imported <= 2);
    assert.ok((result.remaining || 0) > 0 || result.mailboxes.some((item) => item.capped));
    assert.ok(state.savedMessages.length <= 2);
  } finally {
    await service.close();
  }
});

test('sqlite constraint messages are named without retrying the fetch', () => {
  assert.equal(
    sqliteConstraintReason(new Error('UNIQUE constraint failed: messages.account_id, mailbox, uid')),
    'UNIQUE messages.account_id, mailbox, uid',
  );
  assert.equal(sqliteConstraintReason(new Error('FOREIGN KEY constraint failed')), 'FOREIGN KEY');
  assert.equal(sqliteConstraintReason(new Error('CHECK constraint failed: smart_category')), 'CHECK smart_category');
  assert.equal(sqliteConstraintReason(new Error('no such table: messages')), null);
});

test('UIDVALIDITY changes reset the incremental window and are reported', async () => {
  const source = Buffer.from([
    'From: Sender <sender@example.test>',
    'To: Sync Account <sync@example.test>',
    'Subject: New mailbox generation',
    'Message-ID: <new-generation@example.test>',
    '',
    'Mailbox identity changed safely.',
  ].join('\r\n'));
  const { service, state } = syncHarness({
    messages: [{ uid: 5, size: source.length }],
    sources: new Map([[5, source]]),
    previousSync: { last_uid: 99, uid_validity: 40 },
    uidValidity: 41,
  });

  const result = await service.syncAccount('sync-account');

  assert.equal(state.fetchCalls[0].range, '1:5');
  assert.equal(result.status, 'ok');
  assert.equal(result.mailboxes[0].uidValidityChanged, true);
  assert.equal(state.savedSync.uid_validity, 41);
  assert.equal(state.savedSync.last_uid, 5);
  assert.ok(state.logs.some((entry) => entry.message === 'IMAP UIDVALIDITY changed; resynchronizing mailbox window'));
  await service.close();
});

test('RFC822 compilation preserves the chosen Message-ID and keeps Bcc envelope-only', async () => {
  const raw = await compileRfc822Message({
    envelope: {
      from: 'sender@example.test',
      to: ['visible@example.test', 'hidden@example.test'],
    },
    messageId: '<stable-message@example.test>',
    date: new Date('2026-07-18T12:00:00.000Z'),
    from: { name: 'Sender Name', address: 'sender@example.test' },
    to: 'visible@example.test',
    subject: 'Stable message',
    text: 'Hello from aMail.',
  });
  const source = raw.toString('utf8');
  assert.match(source, /^Message-ID: <stable-message@example\.test>$/m);
  assert.match(source, /^Date: Sat, 18 Jul 2026 12:00:00 \+0000$/m);
  assert.match(source, /^To: visible@example\.test$/m);
  assert.doesNotMatch(source, /^Bcc:/mi);
  assert.doesNotMatch(source, /hidden@example\.test/i);
});

function sendHarness({ provider = 'custom', ImapClient, appendResult, appendError, smtpResult, smtpError } = {}) {
  const account = {
    id: 'account-1',
    email: 'sender@example.test',
    display_name: 'Sender Name',
    provider,
    imap_host: provider === 'gmail' ? 'imap.gmail.com' : 'box.example.test',
    imap_port: 993,
    imap_secure: 1,
    smtp_host: provider === 'gmail' ? 'smtp.gmail.com' : 'box.example.test',
    smtp_port: provider === 'gmail' ? 465 : 587,
    smtp_secure: provider === 'gmail' ? 1 : 0,
    signature: '',
    credential_ciphertext: encryptJson({ username: 'sender@example.test', password: 'test-password' }, config.credentialKey),
  };
  const state = {
    appended: null,
    savedInput: null,
    smtpPayload: null,
    smtpClosed: false,
    imapLogout: false,
    threadCreates: 0,
    logs: [],
  };
  class DefaultImapClient {
    async connect() {}
    async list() { return [{ path: 'Sent Items', name: 'Sent Items', specialUse: '\\Sent' }]; }
    async append(...args) {
      state.appended = args;
      if (appendError) throw appendError;
      return appendResult ?? { uid: 42 };
    }
    async logout() { state.imapLogout = true; }
  }
  const repos = {
    accounts: { getRaw: (id) => id === account.id ? account : null },
    threads: {
      get: () => null,
      findBySubject: () => null,
      create: () => {
        state.threadCreates += 1;
        return { id: 'thread-1', accountId: account.id };
      },
    },
    messages: {
      findByRfcId: () => null,
      upsert(input) {
        state.savedInput = input;
        return {
          id: 'message-1',
          accountId: input.account_id,
          threadId: input.thread_id,
          messageId: input.rfc_message_id,
          subject: input.subject,
        };
      },
    },
    drafts: { remove() {} },
  };
  const logger = {
    info(fields, message) { state.logs.push({ level: 'info', fields, message }); },
    warn(fields, message) { state.logs.push({ level: 'warn', fields, message }); },
  };
  const service = createMailService({
    config,
    repos,
    logger,
    ImapClient: ImapClient || DefaultImapClient,
    createSmtpTransport() {
      return {
        async sendMail(payload) {
          state.smtpPayload = payload;
          if (smtpError) throw smtpError;
          return smtpResult ?? { accepted: payload.envelope.to, rejected: [], messageId: '<transport-generated@example.test>' };
        },
        close() { state.smtpClosed = true; },
      };
    },
    createMessageId: () => '<stable-message@example.test>',
  });
  return { service, state };
}

test('compose attachments are compiled into the SMTP raw message and stored locally', async () => {
  const { service, state } = sendHarness();
  const content = Buffer.from('invoice-bytes').toString('base64');
  await service.sendMessage({
    accountId: 'account-1',
    to: ['visible@example.test'],
    subject: 'Invoice attached',
    textBody: 'See the PDF.',
    attachments: [{ filename: 'invoice.txt', contentType: 'text/plain', content }],
  });
  assert.match(state.smtpPayload.raw.toString(), /invoice\.txt/);
  assert.match(state.smtpPayload.raw.toString(), /aW52b2ljZS1ieXRlcw==/);
  const stored = JSON.parse(state.savedInput.attachments_json);
  assert.equal(stored[0].filename, 'invoice.txt');
  assert.equal(stored[0].content, content);
});

test('send bounds recipient, header, and body inputs before SMTP work', async () => {
  const recipients = Array.from({ length: 101 }, (_, index) => `person${index}@example.test`);
  await assert.rejects(
    () => sendHarness().service.sendMessage({ accountId: 'account-1', to: recipients, textBody: 'Hello' }),
    /at most 100 recipients/,
  );
  await assert.rejects(
    () => sendHarness().service.sendMessage({
      accountId: 'account-1', to: ['person@example.test'], subject: 'Hello\r\nBcc: hidden@example.test', textBody: 'Hello',
    }),
    /Subject must be a single line/,
  );
  await assert.rejects(
    () => sendHarness().service.sendMessage({
      accountId: 'account-1', to: ['person@example.test'], textBody: 'x'.repeat(1_000_001),
    }),
    /1,000,000 characters/,
  );
});

test('non-Gmail sends use identical RFC822 bytes for SMTP and Sent APPEND', async () => {
  const { service, state } = sendHarness();
  const result = await service.sendMessage({
    accountId: 'account-1',
    to: ['visible@example.test'],
    cc: ['copy@example.test'],
    bcc: ['hidden@example.test'],
    subject: 'Sent copy integration',
    textBody: 'Stable message body.',
  });

  assert.equal(state.smtpClosed, true);
  assert.deepEqual(state.smtpPayload.envelope, {
    from: 'sender@example.test',
    to: ['visible@example.test', 'copy@example.test', 'hidden@example.test'],
  });
  assert.ok(Buffer.isBuffer(state.smtpPayload.raw));
  assert.match(state.smtpPayload.raw.toString(), /^Message-ID: <stable-message@example\.test>$/m);
  assert.doesNotMatch(state.smtpPayload.raw.toString(), /^Bcc:/mi);
  assert.equal(state.appended[0], 'Sent Items');
  assert.strictEqual(state.appended[1], state.smtpPayload.raw);
  assert.deepEqual(state.appended[2], ['\\Seen']);
  assert.ok(state.appended[3] instanceof Date);
  assert.equal(state.savedInput.rfc_message_id, '<stable-message@example.test>');
  assert.equal(state.savedInput.sent_at, state.appended[3].toISOString());
  assert.equal(state.imapLogout, true);
  assert.deepEqual(result.delivery, {
    status: 'accepted',
    recipientCount: 3,
    acceptedCount: 3,
    rejectedCount: 0,
    unconfirmedCount: 0,
  });
  assert.deepEqual(result.sentCopy, { attempted: true, status: 'appended', mailbox: 'Sent Items' });
});

test('all-rejected SMTP results are not saved or APPENDed as successful sends', async () => {
  class ForbiddenImapClient {
    constructor() { throw new Error('an all-rejected send must not open IMAP'); }
  }
  const smtpError = new Error('550 raw-upstream-rejection-detail');
  smtpError.code = 'EENVELOPE';
  smtpError.rejected = ['visible@example.test', 'hidden@example.test'];
  smtpError.rejectedErrors = [new Error('recipient policy raw-upstream-rejection-detail')];
  const { service, state } = sendHarness({ smtpError, ImapClient: ForbiddenImapClient });

  await assert.rejects(
    () => service.sendMessage({
      accountId: 'account-1',
      to: ['visible@example.test'],
      bcc: ['hidden@example.test'],
      subject: 'Rejected delivery',
      textBody: 'No recipient accepted this message.',
    }),
    (error) => {
      assert.equal(error.code, 'SMTP_ALL_RECIPIENTS_REJECTED');
      assert.deepEqual(error.details.delivery, {
        status: 'rejected',
        recipientCount: 2,
        acceptedCount: 0,
        rejectedCount: 2,
        unconfirmedCount: 0,
      });
      assert.doesNotMatch(error.message, /raw-upstream-rejection-detail/);
      return true;
    },
  );

  assert.ok(state.smtpPayload, 'the SMTP attempt should still be observable');
  assert.equal(state.smtpClosed, true);
  assert.equal(state.savedInput, null);
  assert.equal(state.threadCreates, 0);
  assert.equal(state.appended, null);
  assert.doesNotMatch(JSON.stringify(state.logs), /raw-upstream-rejection-detail/);
});

test('partial SMTP delivery is saved, APPENDed, and returned as sanitized counts', async () => {
  const smtpResult = {
    accepted: ['visible@example.test'],
    rejected: ['copy@example.test', 'hidden@example.test'],
    rejectedErrors: [new Error('550 raw-partial-rejection-detail')],
  };
  const { service, state } = sendHarness({ smtpResult });
  const result = await service.sendMessage({
    accountId: 'account-1',
    to: ['visible@example.test'],
    cc: ['copy@example.test'],
    bcc: ['hidden@example.test'],
    subject: 'Partial delivery',
    textBody: 'At least one recipient accepted this message.',
  });

  assert.deepEqual(result.delivery, {
    status: 'partial',
    recipientCount: 3,
    acceptedCount: 1,
    rejectedCount: 2,
    unconfirmedCount: 0,
  });
  assert.equal(result.id, 'message-1');
  assert.ok(state.savedInput);
  assert.ok(state.appended);
  const warning = state.logs.find((entry) => entry.message === 'SMTP accepted the message for only some recipients');
  assert.ok(warning);
  assert.deepEqual(warning.fields.delivery, result.delivery);
  assert.doesNotMatch(JSON.stringify(state.logs), /raw-partial-rejection-detail/);
});

test('Sent APPEND failure stays non-fatal and returns only a sanitized status', async () => {
  const appendError = new Error('NO [OVERQUOTA] raw-upstream-secret-detail');
  const { service, state } = sendHarness({ appendError });
  const result = await service.sendMessage({
    accountId: 'account-1',
    to: ['visible@example.test'],
    subject: 'Accepted by SMTP',
    textBody: 'This remains sent even if APPEND fails.',
  });

  assert.equal(result.id, 'message-1');
  assert.deepEqual(result.sentCopy, {
    attempted: true,
    status: 'failed',
    reason: 'IMAP_APPEND_QUOTA_EXCEEDED',
  });
  assert.ok(state.smtpPayload, 'SMTP must have accepted the raw message');
  const warning = state.logs.find((entry) => entry.level === 'warn');
  assert.ok(warning);
  assert.doesNotMatch(JSON.stringify(warning), /raw-upstream-secret-detail/);
  assert.equal(state.imapLogout, true);
});

test('Gmail skips IMAP APPEND because Gmail automatically files SMTP sends', async () => {
  class ForbiddenImapClient {
    constructor() { throw new Error('Gmail send must not open IMAP for APPEND'); }
  }
  const { service, state } = sendHarness({ provider: 'gmail', ImapClient: ForbiddenImapClient });
  const result = await service.sendMessage({
    accountId: 'account-1',
    to: ['visible@example.test'],
    subject: 'Gmail managed Sent copy',
    textBody: 'Gmail stores this automatically.',
  });

  assert.ok(state.smtpPayload);
  assert.equal(state.appended, null);
  assert.deepEqual(result.sentCopy, {
    attempted: false,
    status: 'provider-managed',
    reason: 'gmail-auto-copies-sent',
  });
});

function mutationHarness({ connectFailure = false } = {}) {
  const account = {
    id: 'mutation-account',
    email: 'mutate@example.test',
    provider: 'custom',
    imap_host: 'mail.example.test',
    imap_port: 993,
    imap_secure: 1,
    credential_ciphertext: encryptJson({ username: 'mutate@example.test', password: 'test-password' }, config.credentialKey),
  };
  const state = { connects: 0, openSessions: 0, maxOpenSessions: 0, flagged: [] };
  class FakeImapClient extends EventEmitter {
    async connect() {
      state.connects += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (connectFailure) throw Object.assign(new Error('Invalid credentials'), { authenticationFailed: true });
      state.openSessions += 1;
      state.maxOpenSessions = Math.max(state.maxOpenSessions, state.openSessions);
    }
    async list() { return [{ path: 'INBOX', specialUse: '\\Inbox' }]; }
    async mailboxOpen() {}
    async getMailboxLock() { return { release() {} }; }
    async messageFlagsAdd(uid, flags) { state.flagged.push({ uid, flags }); return true; }
    async logout() {
      if (this.closed) return;
      this.closed = true;
      state.openSessions -= 1;
    }
    close() { void this.logout(); }
  }
  const messages = new Map(Array.from({ length: 50 }, (_, index) => {
    const id = `message-${index + 1}`;
    return [id, { id, accountId: account.id, mailbox: 'INBOX', uid: index + 1 }];
  }));
  const service = createMailService({
    config: { ...config, imapPoolIdleMs: 60_000 },
    repos: {
      accounts: { getRaw: (id) => (id === account.id ? account : null) },
      messages: {
        get: (id) => messages.get(id),
        setState: (id) => messages.get(id),
      },
    },
    logger: { info() {}, warn() {} },
    ImapClient: FakeImapClient,
  });
  return { service, state, ids: [...messages.keys()] };
}

test('a burst of message mutations shares one pooled IMAP session', async () => {
  const { service, state, ids } = mutationHarness();

  // A thread-wide "read" fans out one update per message, all at once.
  const results = await Promise.all(ids.map((id) => service.updateMessageState(id, { isRead: true })));

  assert.ok(results.every((result) => result.remoteSync.status === 'synced'));
  assert.equal(state.connects, 1);
  assert.equal(state.maxOpenSessions, 1);
  assert.equal(state.flagged.length, 50);
  await service.close();
  assert.equal(state.openSessions, 0);
});

test('concurrent mutations share one failed login instead of retrying it per message', async () => {
  const { service, state, ids } = mutationHarness({ connectFailure: true });

  const results = await Promise.all(ids.map((id) => service.updateMessageState(id, { isRead: true })));

  assert.ok(results.every((result) => result.remoteSync.status === 'failed'));
  assert.equal(state.connects, 1);
  await service.close();
});

test('attachment download re-fetches the original IMAP source and returns one part', async () => {
  const pdf = Buffer.from('%PDF-1.4 attachment-bytes');
  const source = Buffer.from([
    'From: Billing <billing@example.test>',
    'To: Owner <owner@example.test>',
    'Subject: Invoice',
    'Message-ID: <invoice@example.test>',
    'Date: Thu, 13 Aug 2026 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="bound"',
    '',
    '--bound',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Invoice attached.',
    '--bound',
    'Content-Type: application/pdf',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    pdf.toString('base64'),
    '--bound--',
    '',
  ].join('\r\n'));
  let fetchOneUid = null;
  class FakeImapClient {
    async connect() {}
    async getMailboxLock(mailbox) {
      assert.equal(mailbox, 'INBOX');
      return { release() {} };
    }
    async fetchOne(uid, query) {
      fetchOneUid = uid;
      assert.equal(query.source.maxLength, config.syncMaxMessageBytes + 1);
      return { uid, source };
    }
    async logout() {}
  }
  const account = {
    id: 'account-1',
    email: 'owner@example.test',
    credential_ciphertext: encryptJson({ username: 'owner@example.test', password: 'app-password' }, config.credentialKey),
    imap_host: 'imap.example.test',
    imap_port: 993,
    imap_secure: 1,
    provider: 'custom',
  };
  const service = createMailService({
    config,
    repos: {
      accounts: { getRaw: (id) => id === account.id ? account : null },
      messages: {
        get: (id) => id === 'msg-1' ? {
          id: 'msg-1',
          accountId: account.id,
          mailbox: 'INBOX',
          uid: 42,
          attachments: [{ index: 0, filename: 'invoice.pdf', contentType: 'application/pdf', size: pdf.length }],
        } : null,
      },
    },
    logger: { info() {}, warn() {} },
    ImapClient: FakeImapClient,
  });

  const first = await service.fetchAttachment('msg-1', 0);
  assert.equal(fetchOneUid, 42);
  assert.equal(first.filename, 'invoice.pdf');
  assert.equal(first.contentType, 'application/pdf');
  assert.equal(first.body.includes(pdf), true);

  fetchOneUid = null;
  const cached = await service.fetchAttachment('msg-1', 0);
  assert.equal(fetchOneUid, null);
  assert.equal(cached.body.equals(first.body), true);
});

test('concurrent attachment downloads share one IMAP fetch', async () => {
  const pdf = Buffer.from('%PDF-1.4 attachment-bytes');
  const source = Buffer.from([
    'From: Billing <billing@example.test>',
    'To: Owner <owner@example.test>',
    'Subject: Invoice',
    'Message-ID: <invoice@example.test>',
    'Date: Thu, 13 Aug 2026 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="bound"',
    '',
    '--bound',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Invoice attached.',
    '--bound',
    'Content-Type: application/pdf',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    pdf.toString('base64'),
    '--bound--',
    '',
  ].join('\r\n'));
  let connects = 0;
  let fetches = 0;
  let releaseFetch;
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
  class FakeImapClient {
    async connect() { connects += 1; }
    async getMailboxLock() { return { release() {} }; }
    async fetchOne() {
      fetches += 1;
      await fetchGate;
      return { uid: 42, source };
    }
    async logout() {}
  }
  const account = {
    id: 'account-1',
    email: 'owner@example.test',
    credential_ciphertext: encryptJson({ username: 'owner@example.test', password: 'app-password' }, config.credentialKey),
    imap_host: 'imap.example.test',
    imap_port: 993,
    imap_secure: 1,
    provider: 'custom',
  };
  const service = createMailService({
    config,
    repos: {
      accounts: { getRaw: (id) => id === account.id ? account : null },
      messages: {
        get: () => ({
          id: 'msg-1',
          accountId: account.id,
          mailbox: 'INBOX',
          uid: 42,
          attachments: [{ index: 0, filename: 'invoice.pdf', contentType: 'application/pdf', size: pdf.length }],
        }),
      },
    },
    logger: { info() {}, warn() {} },
    ImapClient: FakeImapClient,
  });
  const pending = Promise.all([
    service.fetchAttachment('msg-1', 0),
    service.fetchAttachment('msg-1', 0),
    service.fetchAttachment('msg-1', 0),
  ]);
  releaseFetch();
  const results = await pending;
  assert.equal(connects, 1);
  assert.equal(fetches, 1);
  assert.equal(results[0].body.equals(results[1].body), true);
  assert.equal(results[1].body.equals(results[2].body), true);
});

function strictAttachmentHarness({ messageOverrides = {}, metadataOverrides = {}, sourceParts, sourceId = '<strict@example.test>', sourceUid = 42, uidValidity = 7, syncUidValidity = 7, sourceLimit = 64 * 1024 * 1024, rawAttachments, failureAt, failure } = {}) {
  const content = Buffer.from([0, 255, 1, 128, 13, 10]);
  const metadata = { index: 0, filename: 'sample.bin', contentType: 'application/octet-stream', size: content.length, contentId: 'part-0', ...metadataOverrides };
  const message = {
    id: 'strict-message', accountId: 'strict-account', mailbox: 'INBOX', uid: 42,
    messageId: '<strict@example.test>', attachments: [metadata], ...messageOverrides,
  };
  const parts = sourceParts || [{ ...metadata, content }];
  const lines = [
    'From: Synthetic <sender@example.test>', 'To: Owner <owner@example.test>', 'Subject: Synthetic attachment',
    `Message-ID: ${sourceId}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="strict-bound"', '',
    '--strict-bound', 'Content-Type: text/plain', '', 'Synthetic fixture.',
    ...parts.flatMap((part) => [
      '--strict-bound', `Content-Type: ${part.contentType}`, `Content-Disposition: attachment; filename="${part.filename}"`,
      `Content-ID: <${part.contentId || 'part-0'}>`, 'Content-Transfer-Encoding: base64', '', part.content.toString('base64'),
    ]),
    '--strict-bound--', '',
  ];
  const state = { source: Buffer.from(lines.join('\r\n')), connects: 0, fetches: 0, logouts: 0, releases: 0, mutations: [], warnings: [] };
  class FakeImapClient {
    mailbox = { path: 'INBOX', uidValidity };
    async connect() { state.connects += 1; if (failureAt === 'connect') throw failure; }
    async getMailboxLock(mailbox, options) {
      assert.equal(mailbox, 'INBOX');
      assert.deepEqual(options, { readOnly: true });
      if (failureAt === 'open_mailbox') throw failure;
      return { release() { state.releases += 1; } };
    }
    async fetchOne(uid, query, options) {
      state.fetches += 1;
      if (failureAt === 'fetch_source') throw failure;
      assert.equal(uid, 42);
      assert.deepEqual(options, { uid: true });
      state.sourceMaxLength = query.source.maxLength;
      return { uid: sourceUid, source: state.source };
    }
    async logout() { state.logouts += 1; }
    async messageFlagsAdd() { state.mutations.push('flags'); throw new Error('must not mark'); }
  }
  const account = {
    id: 'strict-account', email: 'owner@example.test', provider: 'custom',
    credential_ciphertext: encryptJson({ username: 'owner@example.test', password: 'synthetic-password' }, config.credentialKey),
    imap_host: 'imap.example.test', imap_port: 993, imap_secure: 1,
  };
  const service = createMailService({
    config: { ...config, syncMaxMessageBytes: sourceLimit },
    repos: {
      accounts: { getRaw(id) { assert.equal(id, account.id); return account; } },
      messages: {
        get: (id) => id === message.id ? message : null,
        getRaw: () => ({ attachments_json: JSON.stringify(rawAttachments || []) }),
        setState() { state.mutations.push('state'); throw new Error('must not mark'); },
      },
      sync: { get(accountId, mailbox) { assert.equal(accountId, account.id); assert.equal(mailbox, 'INBOX'); return { uid_validity: syncUidValidity }; } },
    },
    logger: { info() {}, warn(...args) { state.warnings.push(args); } }, ImapClient: FakeImapClient,
  });
  return { service, state, message, content };
}

test('strict attachment download verifies message and part and opens IMAP read-only', async () => {
  const { service, state, content } = strictAttachmentHarness();
  const attachment = await service.fetchAttachment('strict-message', 0, { strict: true });
  assert.deepEqual(attachment.body, content);
  assert.equal(state.sourceMaxLength, 12 * 1024 * 1024 + 1);
  assert.equal(state.fetches, 1);
  assert.equal(state.releases, 1);
  assert.equal(state.logouts, 1);
  assert.deepEqual(state.mutations, []);
});

test('attachment failure diagnostics expose only fixed operation, status, and code enums', async () => {
  for (const operation of ['connect', 'open_mailbox', 'fetch_source']) {
    const failure = Object.assign(new Error('secret parser or server content'), {
      responseStatus: 'NO', serverResponseCode: 'NOPERM',
      executedCommand: 'LOGIN private@example.test secret-password', responseText: 'private mail body',
    });
    const { service, state } = strictAttachmentHarness({ failureAt: operation, failure });
    await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_IMAP_FAILED' });
    assert.deepEqual(state.warnings, [[{
      messageId: 'strict-message', operation, responseStatus: 'NO', code: 'NOPERM',
    }, 'IMAP attachment download failed']]);
    assert.equal(state.logouts, 1);
  }
  for (const [errorFields, expected] of [
    [{ responseStatus: 'secret-response', code: 'secret-code', serverResponseCode: 'secret-server-code' }, { responseStatus: null, code: null }],
    [{ responseStatus: 'BAD', response: { attributes: [{ section: [{ value: 'NONEXISTENT' }] }] } }, { responseStatus: 'BAD', code: 'NONEXISTENT' }],
    [{ code: 'ECONNRESET' }, { responseStatus: null, code: 'ECONNRESET' }],
  ]) {
    const failure = Object.assign(new Error('secret'), errorFields);
    const { service, state } = strictAttachmentHarness({ failureAt: 'fetch_source', failure });
    await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_IMAP_FAILED' });
    assert.deepEqual(state.warnings[0][0], { messageId: 'strict-message', operation: 'fetch_source', ...expected });
    assert.equal(JSON.stringify(state.warnings).includes('secret'), false);
  }
});

test('strict attachment download refuses stale or unverified message identity', async () => {
  for (const options of [
    { sourceId: '<different@example.test>' }, { sourceUid: 99 }, { uidValidity: 8 },
    { messageOverrides: { messageId: null } }, { messageOverrides: { mailbox: '' } },
  ]) {
    const { service, state } = strictAttachmentHarness(options);
    await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_IDENTITY_UNVERIFIED' });
    assert.deepEqual(state.mutations, []);
    assert.equal(state.logouts, state.connects);
  }
});

test('strict attachment download does not fall back to a different indexed part', async () => {
  const { service } = strictAttachmentHarness({
    metadataOverrides: { index: 1 },
    sourceParts: [{ filename: 'sample.bin', contentType: 'application/octet-stream', contentId: 'part-0', content: Buffer.from([0, 255, 1, 128, 13, 10]) }],
  });
  await assert.rejects(service.fetchAttachment('strict-message', 1, { strict: true }), { code: 'ATTACHMENT_IDENTITY_UNVERIFIED' });
  await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'NOT_FOUND' });
});

test('strict attachment download verifies known metadata at the selected index', async () => {
  for (const mismatch of [
    { filename: 'wrong.bin' }, { contentType: 'image/png' }, { contentId: 'wrong-id' }, { content: Buffer.from('different-size') },
  ]) {
    const { service } = strictAttachmentHarness({ sourceParts: [{
      filename: 'sample.bin', contentType: 'application/octet-stream', contentId: 'part-0',
      content: Buffer.from([0, 255, 1, 128, 13, 10]), ...mismatch,
    }] });
    await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_IDENTITY_UNVERIFIED' });
  }
});

test('strict attachment download bypasses legacy cached content', async () => {
  const { service, state } = strictAttachmentHarness();
  await service.fetchAttachment('strict-message', 0);
  state.source = Buffer.from(state.source.toString().replace('<strict@example.test>', '<reused-uid@example.test>'));
  await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_IDENTITY_UNVERIFIED' });
  assert.equal(state.fetches, 2);
});

test('strict stored attachment bytes must match cached metadata and actual size', async () => {
  const content = Buffer.from([0, 255, 1, 128, 13, 10]);
  const raw = { index: 0, filename: 'sample.bin', contentType: 'application/octet-stream', size: content.length, contentId: 'part-0', content: content.toString('base64') };
  const valid = strictAttachmentHarness({ rawAttachments: [raw], messageOverrides: { messageId: null, uid: null } });
  assert.deepEqual((await valid.service.fetchAttachment('strict-message', 0, { strict: true })).body, content);
  assert.equal(valid.state.connects, 0);
  for (const options of [
    { metadataOverrides: { size: 99 }, rawAttachments: [{ ...raw, size: 99 }] },
    { rawAttachments: [{ ...raw, filename: 'different.bin' }] },
    { rawAttachments: [{ ...raw, contentType: 'text/plain' }] },
    { rawAttachments: [{ ...raw, contentId: 'different-part' }] },
  ]) {
    const { service, state } = strictAttachmentHarness(options);
    await assert.rejects(service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_IDENTITY_UNVERIFIED' });
    assert.equal(state.connects, 0);
  }
});

test('strict attachment download bounds metadata, stored bytes, decoded bytes, and original source', async () => {
  const maxBytes = 8 * 1024 * 1024;
  const knownOversize = strictAttachmentHarness({ metadataOverrides: { size: maxBytes + 1 } });
  await assert.rejects(knownOversize.service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'VALIDATION_ERROR' });
  assert.equal(knownOversize.state.connects, 0);

  const storedOversize = strictAttachmentHarness({ rawAttachments: [{ index: 0, content: Buffer.alloc(maxBytes + 1).toString('base64') }] });
  await assert.rejects(storedOversize.service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'VALIDATION_ERROR' });
  assert.equal(storedOversize.state.connects, 0);

  const decodedOversize = strictAttachmentHarness({ metadataOverrides: { size: undefined }, sourceParts: [{
    filename: 'sample.bin', contentType: 'application/octet-stream', contentId: 'part-0', content: Buffer.alloc(maxBytes + 1),
  }] });
  await assert.rejects(decodedOversize.service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'VALIDATION_ERROR' });
  assert.equal(decodedOversize.state.fetches, 1);

  const sourceOversize = strictAttachmentHarness({ sourceLimit: 32 });
  await assert.rejects(sourceOversize.service.fetchAttachment('strict-message', 0, { strict: true }), { code: 'ATTACHMENT_SOURCE_UNAVAILABLE' });
  assert.equal(sourceOversize.state.sourceMaxLength, 33);
  assert.equal(sourceOversize.state.releases, 1);
  assert.equal(sourceOversize.state.logouts, 1);
});

const relocateFolders = [
  { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
  { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
  { path: 'Drafts', name: 'Drafts', specialUse: '\\Drafts' },
  { path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All' },
  { path: '[Gmail]/Trash', name: 'Trash', specialUse: '\\Trash' },
  { path: 'Receipts', name: 'Receipts' },
];

function attachmentSource({ messageId = '<invoice@example.test>', filename = 'invoice.pdf', content = Buffer.from('%PDF-1.4 attachment-bytes') } = {}) {
  return {
    content,
    raw: Buffer.from([
      'From: Billing <billing@example.test>',
      'To: Owner <owner@example.test>',
      'Subject: Invoice',
      `Message-ID: ${messageId}`,
      'Date: Thu, 13 Aug 2026 12:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="bound"',
      '',
      '--bound',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Invoice attached.',
      '--bound',
      'Content-Type: application/pdf',
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      content.toString('base64'),
      '--bound--',
      '',
    ].join('\r\n')),
  };
}

function relocateHarness({
  folders = relocateFolders,
  storedMailbox = 'INBOX',
  storedUid = 99,
  placements = [],
  messageOverrides = {},
} = {}) {
  const pdf = Buffer.from('%PDF-1.4 attachment-bytes');
  const matching = attachmentSource({ content: pdf });
  const imap = createFakeImapServer({ folders });
  for (const item of placements) {
    imap.state.seed(item.mailbox, item.raw || matching.raw);
  }
  const state = {
    opened: [],
    searches: [],
    logs: [],
    mutations: [],
    flags: 0,
    row: {
      id: 'reloc-message',
      accountId: 'reloc-account',
      mailbox: storedMailbox,
      uid: storedUid,
      messageId: '<invoice@example.test>',
      attachments: [{ index: 0, filename: 'invoice.pdf', contentType: 'application/pdf', size: pdf.length }],
      ...messageOverrides,
    },
  };
  class TrackingClient extends imap.FakeImapClient {
    async getMailboxLock(path, options) {
      state.opened.push({ path, options });
      return super.getMailboxLock(path, options);
    }
    async search(query, options) {
      state.searches.push({ mailbox: this.mailbox?.path, query, options });
      return super.search(query, options);
    }
    async messageFlagsAdd() {
      state.flags += 1;
      throw new Error('must not mark');
    }
  }
  const account = {
    id: 'reloc-account',
    email: 'owner@example.test',
    credential_ciphertext: encryptJson({ username: 'owner@example.test', password: 'app-password' }, config.credentialKey),
    imap_host: 'imap.example.test',
    imap_port: 993,
    imap_secure: 1,
    provider: 'gmail',
  };
  const service = createMailService({
    config,
    repos: {
      accounts: { getRaw: (id) => id === account.id ? account : null },
      messages: {
        get: (id) => id === state.row.id ? state.row : null,
        getRaw: () => ({ attachments_json: '[]' }),
        setState() { state.mutations.push('state'); throw new Error('must not mark'); },
        relocate() { state.mutations.push('relocate'); throw new Error('must not relocate'); },
      },
      sync: { get() { return { uid_validity: 7 }; } },
    },
    logger: {
      info(...args) { state.logs.push(['info', ...args]); },
      warn() {},
    },
    ImapClient: TrackingClient,
  });
  return { service, state, pdf, matching, imap };
}

function relocateLog(state, message) {
  return state.logs.filter((entry) => entry[0] === 'info' && entry[2] === message);
}

test('attachment lookup skips Sent and Drafts and prefers All Mail after the stored mailbox', () => {
  assert.deepEqual(attachmentLookupMailboxes(relocateFolders, 'INBOX'), [
    'INBOX',
    '[Gmail]/All Mail',
    '[Gmail]/Trash',
    'Receipts',
  ]);
});

test('attachment fetch still uses the stored UID when that copy is present', async () => {
  const { service, state, pdf, matching, imap } = relocateHarness();
  const uid = imap.state.seed('INBOX', matching.raw);
  state.row.uid = uid;

  const fetched = await service.fetchAttachment(state.row.id, 0, { strict: true });

  assert.deepEqual(fetched.body, pdf);
  assert.deepEqual(state.searches, []);
  assert.deepEqual(state.opened.map((item) => item.path), ['INBOX']);
  assert.equal(relocateLog(state, 'Attachment fetch relocated a missing message').length, 0);
  assert.equal(relocateLog(state, 'Attachment fetch could not relocate a missing message').length, 0);
  assert.equal(state.row.uid, uid);
  assert.equal(state.row.mailbox, 'INBOX');
  assert.deepEqual(state.mutations, []);
  assert.equal(state.flags, 0);
  await service.close();
});

test('attachment fetch finds a message that moved to All Mail', async () => {
  const matching = attachmentSource();
  const { service, state, pdf } = relocateHarness({
    placements: [{ mailbox: '[Gmail]/All Mail', raw: matching.raw }],
  });

  const fetched = await service.fetchAttachment(state.row.id, 0, { strict: true });

  assert.deepEqual(fetched.body, pdf);
  assert.equal(fetched.filename, 'invoice.pdf');
  const [hit] = relocateLog(state, 'Attachment fetch relocated a missing message');
  assert.ok(hit);
  assert.deepEqual(hit[1], {
    accountId: 'reloc-account',
    messageId: 'reloc-message',
    fromMailbox: 'INBOX',
    toMailbox: '[Gmail]/All Mail',
    uid: 1,
  });
  assert.equal(JSON.stringify(state.logs).includes('Invoice attached'), false);
  assert.equal(state.row.mailbox, 'INBOX');
  assert.equal(state.row.uid, 99);
  assert.deepEqual(state.mutations, []);
  assert.equal(state.flags, 0);
  assert.equal(state.searches.some((item) => item.mailbox === 'Sent' || item.mailbox === 'Drafts'), false);
  assert.ok(state.opened.every((item) => item.options?.readOnly === true));
  await service.close();
});

test('attachment fetch finds a message filed in another folder', async () => {
  const matching = attachmentSource();
  const { service, state, pdf } = relocateHarness({
    placements: [{ mailbox: 'Receipts', raw: matching.raw }],
  });

  const fetched = await service.fetchAttachment(state.row.id, 0, { strict: true });

  assert.deepEqual(fetched.body, pdf);
  const [hit] = relocateLog(state, 'Attachment fetch relocated a missing message');
  assert.equal(hit[1].toMailbox, 'Receipts');
  assert.ok(state.searches.some((item) => item.mailbox === '[Gmail]/All Mail'));
  assert.equal(state.searches.some((item) => item.mailbox === 'Sent' || item.mailbox === 'Drafts'), false);
  assert.equal(state.row.mailbox, 'INBOX');
  assert.deepEqual(state.mutations, []);
  await service.close();
});

test('attachment fetch does not read a Message-ID hit in Sent or Drafts', async () => {
  const matching = attachmentSource();
  const { service, state } = relocateHarness({
    placements: [
      { mailbox: 'Sent', raw: matching.raw },
      { mailbox: 'Drafts', raw: matching.raw },
    ],
  });

  await assert.rejects(
    service.fetchAttachment(state.row.id, 0, { strict: true }),
    { code: 'ATTACHMENT_SOURCE_UNAVAILABLE' },
  );
  assert.equal(relocateLog(state, 'Attachment fetch could not relocate a missing message').length, 1);
  assert.equal(state.searches.some((item) => item.mailbox === 'Sent' || item.mailbox === 'Drafts'), false);
  assert.equal(state.opened.some((item) => item.path === 'Sent' || item.path === 'Drafts'), false);
  assert.deepEqual(state.mutations, []);
  await service.close();
});

test('attachment fetch rejects a Message-ID match whose file does not match', async () => {
  const other = attachmentSource({ filename: 'other.pdf', content: Buffer.from('%PDF-1.4 other-file') });
  const { service, state } = relocateHarness({
    placements: [{ mailbox: '[Gmail]/All Mail', raw: other.raw }],
  });

  await assert.rejects(
    service.fetchAttachment(state.row.id, 0, { strict: true }),
    { code: 'ATTACHMENT_IDENTITY_UNVERIFIED' },
  );
  assert.equal(relocateLog(state, 'Attachment fetch relocated a missing message').length, 1);
  assert.deepEqual(state.mutations, []);
  await service.close();
});

test('attachment fetch keeps ATTACHMENT_SOURCE_UNAVAILABLE when the message is gone', async () => {
  const { service, state } = relocateHarness();

  await assert.rejects(
    service.fetchAttachment(state.row.id, 0, { strict: true }),
    { code: 'ATTACHMENT_SOURCE_UNAVAILABLE', message: 'The original message could not be downloaded for this attachment.' },
  );
  const [miss] = relocateLog(state, 'Attachment fetch could not relocate a missing message');
  assert.deepEqual(miss[1], { accountId: 'reloc-account', messageId: 'reloc-message', mailbox: 'INBOX' });
  assert.equal(state.row.uid, 99);
  assert.deepEqual(state.mutations, []);
  await service.close();
});

test('attachment fetch finds the same mailbox copy under a new UID', async () => {
  const { service, state, pdf, matching, imap } = relocateHarness({ storedUid: 1 });
  const gone = imap.state.seed('INBOX', matching.raw);
  assert.equal(gone, 1);
  imap.state.expunge('INBOX', gone);
  const live = imap.state.seed('INBOX', matching.raw);
  assert.equal(live, 2);

  const fetched = await service.fetchAttachment(state.row.id, 0, { strict: true });

  assert.deepEqual(fetched.body, pdf);
  const [hit] = relocateLog(state, 'Attachment fetch relocated a missing message');
  assert.equal(hit[1].toMailbox, 'INBOX');
  assert.equal(hit[1].uid, 2);
  assert.equal(state.row.uid, 1, 'the local row is left on the old UID');
  assert.deepEqual(state.mutations, []);
  await service.close();
});

function searchHarness({
  provider = 'custom',
  messages = [],
  sources = new Map(),
  searchDelayMs = 0,
  gate = null,
  parts = new Map(),
  syncState = null,
  syncMaxMessageBytes = config.syncMaxMessageBytes,
} = {}) {
  const account = {
    id: 'search-account',
    email: 'sync@example.test',
    display_name: 'Search Account',
    provider,
    imap_host: 'mail.example.test',
    imap_port: 993,
    imap_secure: 1,
    smtp_host: 'mail.example.test',
    smtp_port: 465,
    smtp_secure: 1,
    signature: '',
    sync_enabled: 0,
    credential_ciphertext: encryptJson({ username: 'sync@example.test', password: 'test-password' }, config.credentialKey),
  };
  const state = {
    searchQueries: [],
    fetchCalls: [],
    fetchOneCalls: [],
    savedMessages: [],
    searchStarts: 0,
    downloads: [],
  };
  class FakeImapClient extends EventEmitter {
    constructor() {
      super();
      this.capabilities = provider === 'gmail' ? new Map([['X-GM-EXT-1', true]]) : new Map();
    }
    async connect() {}
    async list() {
      return [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
        { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
        { path: 'Receipts', name: 'Receipts' },
      ];
    }
    async mailboxOpen() {}
    async getMailboxLock() {
      return { release() {} };
    }
    async search(query) {
      state.searchStarts += 1;
      state.searchQueries.push(query);
      if (gate?.started) gate.started();
      if (gate?.hold) await gate.hold;
      if (searchDelayMs) await new Promise((resolve) => setTimeout(resolve, searchDelayMs));
      return messages.map((message) => message.uid);
    }
    async *fetch(range, query, options) {
      state.fetchCalls.push({ range, query, options });
      const wanted = new Set(String(range).split(',').map(Number));
      for (const message of messages.filter((item) => wanted.has(item.uid))) {
        yield { uid: message.uid, ...message };
      }
    }
    async fetchOne(uid, query, options) {
      state.fetchOneCalls.push({ uid, query, options });
      const message = messages.find((item) => item.uid === uid);
      const source = sources.get(uid);
      if (!message && source === undefined) return null;
      return { uid, ...message, source };
    }
    async download(uid, part, options) {
      state.downloads.push({ uid, part, options });
      const body = parts.get(`${uid}:${part}`);
      if (body === undefined) return {};
      return { meta: {}, content: Readable.from([body.subarray(0, options?.maxBytes ?? body.length)]) };
    }
    async logout() { this.emit('close'); }
    close() { void this.logout(); }
  }
  const repos = {
    accounts: {
      getRaw: (id) => id === account.id ? account : null,
      list: () => [{ id: account.id, syncEnabled: false }],
    },
    sync: {
      get: (accountId, mailbox) => (syncState ? syncState(accountId, mailbox) : null),
    },
    threads: {
      get: (id) => id ? { id, accountId: account.id } : null,
      findBySubject: () => null,
      create: () => ({ id: `thread-${state.savedMessages.length + 1}`, accountId: account.id }),
    },
    messages: {
      findByRfcId: (accountId, messageId) => state.savedMessages.find((row) => (
        row.account_id === accountId && row.rfc_message_id === messageId
      )) || null,
      findByUid: (accountId, mailbox, uid) => state.savedMessages.find((row) => (
        row.account_id === accountId && row.mailbox === mailbox && row.uid === uid
      )) || null,
      get: (id) => state.savedMessages.find((row) => row.id === id) || null,
      getRaw: (id) => state.savedMessages.find((row) => row.id === id) || null,
      incompleteSummary: () => {
        const rows = state.savedMessages.filter((row) => row.source_imported === 0);
        return rows.length ? [{
          accountId: account.id,
          messages: rows.length,
          withAttachments: rows.filter((row) => row.attachments_json !== '[]').length,
        }] : [];
      },
      incompleteIds: ({ limit, offset }) => state.savedMessages
        .filter((row) => row.source_imported === 0)
        .slice(offset, offset + limit)
        .map((row) => row.id),
      upsert(value) {
        const existing = state.savedMessages.find((row) => row.account_id === value.account_id && row.mailbox === value.mailbox && row.uid === value.uid);
        if (existing) {
          Object.assign(existing, value);
          existing.threadId = value.thread_id || existing.threadId;
          existing.sourceImported = value.source_imported !== 0;
          existing.htmlBody = value.html_body || '';
          existing.textBody = value.text_body || '';
          existing.messageId = value.rfc_message_id;
          existing.attachments = JSON.parse(value.attachments_json || '[]');
          return existing;
        }
        const saved = {
          ...value,
          id: `message-${state.savedMessages.length + 1}`,
          threadId: value.thread_id,
          sourceImported: value.source_imported !== 0,
          htmlBody: value.html_body || '',
          textBody: value.text_body || '',
          mailbox: value.mailbox,
          uid: value.uid,
          accountId: value.account_id,
          messageId: value.rfc_message_id,
          attachments: JSON.parse(value.attachments_json || '[]'),
        };
        state.savedMessages.push(saved);
        return saved;
      },
    },
    runWriteBatch(fn) { return fn(); },
  };
  const service = createMailService({
    config: { ...config, imapPoolIdleMs: 60_000, syncMaxMessageBytes },
    repos,
    logger: { info() {}, warn() {} },
    ImapClient: FakeImapClient,
  });
  return { service, state, account };
}

function historicalInvoice() {
  return {
    uid: 99,
    envelope: {
      messageId: '<old-invoice@example.test>',
      subject: 'Old invoice',
      from: [{ name: 'Vendor', address: 'accounts@vendor.test' }],
      to: [{ address: 'sync@example.test' }],
      date: new Date('2019-01-01T00:00:00Z'),
    },
    flags: new Set(),
    labels: [],
    internalDate: new Date('2019-01-01T00:00:00Z'),
    bodyStructure: {
      childNodes: [
        { type: 'text/plain', disposition: 'inline' },
        { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'invoice.pdf' } },
      ],
    },
  };
}

test('IMAP SEARCH materializes envelope rows and hydrates full source on open', async () => {
  const source = Buffer.from([
    'From: Vendor <accounts@vendor.test>',
    'To: Search Account <sync@example.test>',
    'Subject: Old invoice',
    'Message-ID: <old-invoice@example.test>',
    'Date: Tue, 01 Jan 2019 00:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Pay the historical invoice body.',
  ].join('\r\n'));
  const { service, state, account } = searchHarness({
    messages: [historicalInvoice()],
    sources: new Map([[99, source]]),
  });
  const parsed = parseMailboxQuery('invoice');
  const result = await service.searchAndMaterialize({
    accounts: [{ id: account.id, syncEnabled: false }],
    parsed,
    folder: 'inbox',
  });
  assert.equal(result.cancelled, false);
  assert.equal(state.searchQueries.length, 1);
  assert.equal(state.searchQueries[0].text, 'invoice');
  assert.equal(state.searchQueries[0].gmraw, undefined);
  assert.equal(state.fetchCalls.length, 1);
  assert.equal(state.savedMessages.length, 1);
  assert.equal(state.savedMessages[0].source_imported, 0);
  assert.equal(state.savedMessages[0].html_body, '');
  assert.deepEqual(result.threadIds, [state.savedMessages[0].threadId]);

  const hydrated = await service.hydrateMessageSource(state.savedMessages[0].id);
  assert.equal(state.fetchOneCalls.length, 1);
  assert.equal(hydrated.source_imported ?? (hydrated.sourceImported === false ? 0 : 1), 1);
  assert.match(hydrated.text_body || hydrated.textBody, /historical invoice body/);
  await service.close();
});

async function materializeInvoice(harness) {
  await harness.service.searchAndMaterialize({
    accounts: [{ id: harness.account.id, syncEnabled: false }],
    parsed: parseMailboxQuery('invoice'),
    folder: 'inbox',
  });
  const row = harness.state.savedMessages[0];
  assert.equal(row.source_imported, 0);
  assert.deepEqual(JSON.parse(row.attachments_json).map((item) => [item.filename, item.contentType, item.part]), [
    ['invoice.pdf', 'application/pdf', '2'],
  ]);
  return row;
}

test('a file on a search-only row downloads its own part, checked against the message', async () => {
  const pdf = Buffer.from('%PDF-1.7 the newsletter itself');
  const harness = searchHarness({ messages: [historicalInvoice()], parts: new Map([['99:2', pdf]]) });
  const row = await materializeInvoice(harness);
  const fetchedBefore = harness.state.fetchOneCalls.length;

  const fetched = await harness.service.fetchAttachment(row.id, 0, { strict: true, maxBytes: 25 * 1024 * 1024 });

  assert.deepEqual(fetched.body, pdf);
  assert.equal(fetched.filename, 'invoice.pdf');
  assert.equal(fetched.contentType, 'application/pdf');
  assert.deepEqual(harness.state.downloads.map(({ uid, part }) => `${uid}:${part}`), ['99:2']);
  const calls = harness.state.fetchOneCalls.slice(fetchedBefore);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.bodyStructure, true);
  assert.equal(calls[0].query.source, undefined, 'never the whole message');
  await harness.service.close();
});

test('a part download refuses another message at the same UID and files over the limit', async () => {
  const messages = [historicalInvoice()];
  const harness = searchHarness({ messages, parts: new Map([['99:2', Buffer.alloc(64, 1)]]) });
  const row = await materializeInvoice(harness);

  await assert.rejects(
    harness.service.fetchAttachment(row.id, 0, { strict: true, maxBytes: 32 }),
    (error) => error.details?.reason === 'ATTACHMENT_TOO_LARGE' && /exceeds/.test(error.message),
  );

  harness.state.downloads.length = 0;
  messages[0].envelope.messageId = '<someone-else@example.test>';
  await assert.rejects(
    harness.service.fetchAttachment(row.id, 0, { strict: true, maxBytes: 1024 }),
    (error) => error.code === 'ATTACHMENT_IDENTITY_UNVERIFIED',
  );
  assert.equal(harness.state.downloads.length, 0, 'nothing is downloaded for a message that does not match');
  await harness.service.close();
});

test('a quoted-printable file larger encoded than the limit still downloads when it fits decoded', async () => {
  const invoice = historicalInvoice();
  // Quoted-printable can take three bytes per decoded byte, so its encoded
  // size says little about the file a reader gets.
  invoice.bodyStructure.childNodes[1].encoding = 'quoted-printable';
  invoice.bodyStructure.childNodes[1].size = 150;
  const decoded = Buffer.alloc(50, 1);
  const harness = searchHarness({ messages: [invoice], parts: new Map([['99:2', decoded]]) });
  const row = await materializeInvoice(harness);

  const fetched = await harness.service.fetchAttachment(row.id, 0, { strict: true, maxBytes: 64 });
  assert.deepEqual(fetched.body, decoded);

  // Surely too large even at the best case: refused before any download.
  invoice.bodyStructure.childNodes[1].size = 300;
  harness.state.downloads.length = 0;
  await assert.rejects(
    harness.service.fetchAttachment(row.id, 0, { strict: true, maxBytes: 64 }),
    (error) => error.details?.reason === 'ATTACHMENT_TOO_LARGE',
  );
  assert.equal(harness.state.downloads.length, 0);
  await harness.service.close();
});

test('opening a search-only row too large to import whole keeps its text and file list', async () => {
  const invoice = historicalInvoice();
  invoice.headers = Buffer.from([
    'From: Vendor <accounts@vendor.test>',
    'To: Search Account <sync@example.test>',
    'Subject: Old invoice',
    'Message-ID: <old-invoice@example.test>',
    'Date: Tue, 01 Jan 2019 00:00:00 +0000',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
  ].join('\r\n'));
  invoice.bodyStructure.childNodes[1].size = 2_000_000;
  invoice.bodyStructure.childNodes[1].encoding = 'base64';
  const pdf = Buffer.from('%PDF-1.7 big invoice');
  const harness = searchHarness({
    messages: [invoice],
    sources: new Map([[99, Buffer.alloc(4096, 65)]]),
    parts: new Map([['99:1', Buffer.from('Invoice attached, due Friday.')], ['99:2', pdf]]),
    syncMaxMessageBytes: 1024,
  });
  const row = await materializeInvoice(harness);

  const hydrated = await harness.service.hydrateMessageSource(row.id);

  assert.equal(hydrated.sourceImported, true);
  assert.equal(hydrated.from_email, 'accounts@vendor.test');
  assert.match(hydrated.textBody, /due Friday/);
  const [meta] = JSON.parse(hydrated.attachments_json);
  assert.deepEqual(
    { filename: meta.filename, contentType: meta.contentType, part: meta.part },
    { filename: 'invoice.pdf', contentType: 'application/pdf', part: '2' },
  );
  assert.ok(meta.size > 1_400_000, 'size estimated from the server structure, not 0');
  assert.deepEqual(harness.state.downloads.map(({ uid, part }) => `${uid}:${part}`), ['99:1'], 'the PDF waits until it is opened');

  const fetched = await harness.service.fetchAttachment(row.id, 0, { strict: true, maxBytes: 25 * 1024 * 1024 });
  assert.deepEqual(fetched.body, pdf);
  await harness.service.close();
});

test('repair counts incomplete rows on a dry run and re-imports them when asked', async () => {
  const source = Buffer.from([
    'From: Vendor <accounts@vendor.test>',
    'To: Search Account <sync@example.test>',
    'Subject: Old invoice',
    'Message-ID: <old-invoice@example.test>',
    'Date: Tue, 01 Jan 2019 00:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Pay the historical invoice body.',
  ].join('\r\n'));
  const skipped = {
    uid: 120,
    envelope: { messageId: '<skipped-newsletter@example.test>', subject: 'Big newsletter', date: new Date('2026-10-23T18:18:00Z') },
    headers: Buffer.from('From: Office <office@school.example.test>\r\nSubject: Big newsletter\r\nMessage-ID: <skipped-newsletter@example.test>\r\n'),
    internalDate: new Date('2026-10-23T18:18:00Z'),
    bodyStructure: {
      childNodes: [
        { part: '1', type: 'text/plain' },
        { part: '2', type: 'application/pdf', encoding: 'base64', size: 14_000_000, disposition: 'attachment', dispositionParameters: { filename: 'newsletter.pdf' } },
      ],
    },
  };
  const messages = [historicalInvoice()];
  const harness = searchHarness({
    messages,
    sources: new Map([[99, source]]),
    parts: new Map([['120:1', Buffer.from('This week at school.')]]),
    syncState: (accountId, mailbox) => (mailbox === 'INBOX' ? { last_uid: 200, uid_validity: null } : null),
  });
  const row = await materializeInvoice(harness);
  messages.push(skipped);
  const callsBefore = harness.state.fetchOneCalls.length;

  const dry = await harness.service.repairIncompleteMessages({ accountId: harness.account.id });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.totalIncomplete, 1);
  assert.equal(dry.totalWithAttachments, 1);
  assert.equal(harness.state.fetchOneCalls.length, callsBefore, 'a dry run without includeSkipped never touches the server');

  const scan = await harness.service.repairIncompleteMessages({ accountId: harness.account.id, includeSkipped: true });
  assert.equal(scan.skippedLarge.found, 1, 'uid 120 is missing; uid 99 is already cached');
  assert.equal(scan.skippedLarge.imported, 0);
  assert.equal(harness.state.savedMessages.length, 1);

  const run = await harness.service.repairIncompleteMessages({
    accountId: harness.account.id, dryRun: false, includeSkipped: true, limit: 5,
  });
  assert.deepEqual(run.repaired, [{ id: row.id, import: 'full' }]);
  assert.deepEqual(run.failed, []);
  assert.equal(run.remaining, 0);
  assert.equal(run.skippedLarge.imported, 1);
  const newsletter = harness.state.savedMessages.find((item) => item.rfc_message_id === '<skipped-newsletter@example.test>');
  assert.ok(newsletter);
  assert.match(newsletter.text_body, /This week at school/);
  assert.equal(JSON.parse(newsletter.attachments_json)[0].part, '2');
  assert.ok(harness.state.searchQueries.some((query) => query.larger === config.syncMaxMessageBytes && query.since instanceof Date));
  await assert.rejects(harness.service.repairIncompleteMessages({ includeSkipped: true }), /needs an accountId/);
  await harness.service.close();
});

test('Gmail leftover-text search uses gmraw and skips already cached UIDs', async () => {
  const { service, state, account } = searchHarness({
    provider: 'gmail',
    messages: [historicalInvoice()],
  });
  state.savedMessages.push({
    id: 'already-local',
    account_id: account.id,
    mailbox: 'INBOX',
    uid: 99,
    threadId: 'thread-local',
    sourceImported: true,
  });
  const result = await service.searchAndMaterialize({
    accounts: [{ id: account.id }],
    parsed: parseMailboxQuery('invoice from:vendor'),
    folder: 'inbox',
  });
  assert.equal(state.searchQueries[0].gmraw, 'from:vendor invoice');
  assert.equal(state.fetchCalls.length, 0);
  assert.deepEqual(result.threadIds, ['thread-local']);
  await service.close();
});

test('a newer leftover-text search cancels the in-flight IMAP SEARCH', async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let started;
  const startedSearch = new Promise((resolve) => { started = resolve; });
  const { service, state, account } = searchHarness({
    messages: [historicalInvoice()],
    gate: { hold, started },
  });
  const first = service.searchAndMaterialize({
    accounts: [{ id: account.id }],
    parsed: parseMailboxQuery('firstquery'),
    folder: 'inbox',
  });
  await startedSearch;
  const second = service.searchAndMaterialize({
    accounts: [{ id: account.id }],
    parsed: parseMailboxQuery('secondquery'),
    folder: 'inbox',
  });
  release();
  const firstResult = await first;
  const secondResult = await second;
  assert.equal(firstResult.cancelled, true);
  assert.equal(secondResult.cancelled, false);
  assert.ok(state.searchQueries.some((query) => query.text === 'secondquery'));
  await service.close();
});

test('deep IMAP search walks extra folders in batches and reports progress', async () => {
  const { service, state, account } = searchHarness({
    messages: [historicalInvoice()],
  });
  const progress = [];
  const hits = [];
  const result = await service.searchAndMaterialize({
    accounts: [{ id: account.id }],
    parsed: parseMailboxQuery('invoice'),
    folder: 'inbox',
    mode: 'deep',
    paceMs: 0,
    onProgress: (event) => progress.push(event),
    onHits: (event) => hits.push(event),
  });
  assert.equal(result.cancelled, false);
  assert.ok(state.searchQueries.length >= 2);
  assert.ok(progress.some((item) => item.mailbox === 'INBOX'));
  assert.ok(progress.some((item) => item.mailbox === 'Sent' || item.mailbox === 'Receipts'));
  assert.ok(hits.length >= 1);
  assert.ok(result.threadIds.includes(state.savedMessages[0].threadId));
  await service.close();
});

test('discoverSearchMailboxes includes custom folders after special-use ones', () => {
  const descriptors = discoverSearchMailboxes([
    { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
    { path: 'Receipts', name: 'Receipts' },
    { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
    { path: 'Noselect', name: 'Noselect', flags: new Set(['\\Noselect']) },
  ]);
  assert.deepEqual(descriptors.map((item) => item.mailbox), ['INBOX', 'Sent', 'Receipts']);
});

test('discoverSyncMailboxes imports Drafts before All Mail', () => {
  const descriptors = discoverSyncMailboxes([
    { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
    { path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All' },
    { path: 'Brouillons', name: 'Brouillons', specialUse: '\\Drafts' },
  ]);
  assert.deepEqual(descriptors.map((item) => item.role), ['inbox', 'drafts', 'archive']);
  assert.equal(descriptors.find((item) => item.role === 'drafts').mailbox, 'Brouillons');
  assert.equal(descriptors.find((item) => item.role === 'archive').allMailMirror, true);

  const byName = discoverSyncMailboxes([
    { path: 'INBOX', name: 'INBOX' },
    { path: 'Drafts', name: 'Drafts' },
  ]);
  assert.equal(byName.find((item) => item.role === 'drafts').mailbox, 'Drafts');
});

test('IMAP sync stores provider Drafts as drafts and keeps them out of the inbox', async () => {
  const source = Buffer.from([
    'From: Finance Lab <finance@lab.example>',
    'To: Finance <finance@lab.example>',
    'Subject: Q3 budget notes',
    'Message-ID: <q3-budget@lab.example>',
    'Date: Thu, 01 Oct 2026 12:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hold the numbers.',
  ].join('\r\n'));
  const draft = {
    uid: 4,
    size: source.length,
    flags: new Set(['\\Seen', '\\Draft']),
    internalDate: new Date('2026-10-01T12:00:00Z'),
  };
  const { service, state } = syncHarness({
    maxMessageBytes: 4096,
    messages: [],
    sources: new Map([[4, source]]),
    folders: [
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Brouillons', name: 'Brouillons', specialUse: '\\Drafts' },
    ],
    messagesByMailbox: { Brouillons: [draft] },
  });

  const result = await service.syncAccount('sync-account');
  const draftsMailbox = result.mailboxes.find((item) => item.role === 'drafts');
  const inboxMailbox = result.mailboxes.find((item) => item.role === 'inbox');
  assert.equal(draftsMailbox.mailbox, 'Brouillons');
  assert.equal(draftsMailbox.imported, 1);
  assert.equal(inboxMailbox.imported, 0);
  assert.equal(state.savedMessages.length, 1);
  assert.equal(state.savedMessages[0].is_draft, 1);
  assert.equal(state.savedMessages[0].mailbox, 'Brouillons');
  assert.equal(state.savedMessages[0].subject, 'Q3 budget notes');
  await service.close();
});

test('periodic Drafts sync does not scan below a caught-up high-water mark', async () => {
  const source = Buffer.from([
    'From: Steven Barrett <steven@midstatelitho.com>',
    'To: Steven Barrett <steven@midstatelitho.com>',
    'Subject: Open quote',
    'Message-ID: <open-quote@midstatelitho.com>',
    'Date: Mon, 02 Mar 2026 12:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Still in Drafts.',
  ].join('\r\n'));
  const { service, state } = syncHarness({
    maxMessageBytes: 4096,
    messages: [{
      uid: 12,
      size: source.length,
      flags: new Set(['\\Draft']),
      internalDate: new Date('2026-03-02T12:00:00Z'),
    }],
    sources: new Map([[12, source]]),
    previousSync: { last_uid: 4048, uid_validity: 41 },
  });

  const result = await service.syncAccount('sync-account', { mailbox: '[Gmail]/Drafts' });
  assert.equal(result.imported, 0);
  assert.equal(result.mailboxes[0].plan, 'unchanged');
  assert.equal(state.fetchCalls.length, 0);
  assert.equal(state.savedMessages.length, 0);

  const full = await service.syncAccount('sync-account', { mailbox: '[Gmail]/Drafts', force: true, mode: 'full' });
  assert.equal(full.imported, 1);
  assert.equal(state.savedMessages[0].uid, 12);
  assert.equal(state.savedMessages[0].is_draft, 1);
  assert.equal(state.savedMessages[0].mailbox, '[Gmail]/Drafts');
  assert.equal(state.savedMessages[0].subject, 'Open quote');
  await service.close();
});

function placementHarness({ folders, message }) {
  const account = {
    id: 'placement-account',
    email: 'place@example.test',
    provider: 'custom',
    imap_host: 'mail.example.test',
    imap_port: 993,
    imap_secure: 1,
    credential_ciphertext: encryptJson({ username: 'place@example.test', password: 'test-password' }, config.credentialKey),
  };
  const state = { moves: [], copies: [], row: { id: 'm1', accountId: account.id, uid: 7, ...message } };
  class FakeImapClient extends EventEmitter {
    async connect() {}
    async list() { return folders; }
    async mailboxOpen() {}
    async getMailboxLock() { return { release() {} }; }
    async messageFlagsAdd() { return true; }
    async messageFlagsRemove() { return true; }
    async messageMove(uid, destination) { state.moves.push({ from: state.row.mailbox, uid, destination }); return { uidMap: new Map([[uid, 70]]) }; }
    async messageCopy(uid, destination) { state.copies.push({ from: state.row.mailbox, uid, destination }); return { uidMap: new Map([[uid, 71]]) }; }
    async logout() { this.closed = true; }
    close() { void this.logout(); }
  }
  const service = createMailService({
    config: { ...config, imapPoolIdleMs: 60_000 },
    repos: {
      accounts: { getRaw: (id) => (id === account.id ? account : null) },
      messages: {
        get: () => state.row,
        setState: (id, value) => {
          state.row = { ...state.row, ...Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) };
          return state.row;
        },
        relocate: (id, { mailbox, uid }) => { state.row = { ...state.row, mailbox, uid }; return state.row; },
      },
    },
    logger: { info() {}, warn() {} },
    ImapClient: FakeImapClient,
  });
  return { service, state };
}

const gmailFolders = [
  { path: 'INBOX', specialUse: '\\Inbox' },
  { path: '[Gmail]/All Mail', specialUse: '\\All' },
  { path: '[Gmail]/Trash', specialUse: '\\Trash' },
  { path: '[Gmail]/Spam', specialUse: '\\Junk' },
];

test('undoing an archive moves the message back to the inbox on the server', async () => {
  const { service, state } = placementHarness({
    folders: [{ path: 'INBOX', specialUse: '\\Inbox' }, { path: 'Archive', specialUse: '\\Archive' }],
    message: { mailbox: 'INBOX' },
  });

  const archived = await service.updateMessageState('m1', { isArchived: true });
  assert.equal(archived.remoteSync.status, 'moved');
  const restored = await service.updateMessageState('m1', { isArchived: false });

  assert.equal(restored.remoteSync.status, 'moved');
  assert.deepEqual(state.moves, [
    { from: 'INBOX', uid: 7, destination: 'Archive' },
    { from: 'Archive', uid: 70, destination: 'INBOX' },
  ]);
  assert.equal(state.row.mailbox, 'INBOX');
  await service.close();
});

test('restoring a Gmail message from All Mail copies it to the inbox instead of moving it', async () => {
  const { service, state } = placementHarness({ folders: gmailFolders, message: { mailbox: '[Gmail]/All Mail', isArchived: true } });

  const restored = await service.updateMessageState('m1', { isArchived: false });

  assert.equal(restored.remoteSync.status, 'moved');
  assert.deepEqual(state.moves, []);
  assert.deepEqual(state.copies, [{ from: '[Gmail]/All Mail', uid: 7, destination: 'INBOX' }]);
  await service.close();
});

test('restoring from trash puts an archived message back in the archive, not the inbox', async () => {
  const { service, state } = placementHarness({
    folders: gmailFolders,
    message: { mailbox: '[Gmail]/Trash', isTrashed: true, isArchived: true },
  });

  await service.updateMessageState('m1', { isTrashed: false });

  assert.deepEqual(state.moves, [{ from: '[Gmail]/Trash', uid: 7, destination: '[Gmail]/All Mail' }]);
  await service.close();
});

test('not spam moves the message out of the spam folder to the inbox', async () => {
  const { service, state } = placementHarness({ folders: gmailFolders, message: { mailbox: '[Gmail]/Spam', isSpam: true } });

  await service.updateMessageState('m1', { isSpam: false, isArchived: false });

  assert.deepEqual(state.moves, [{ from: '[Gmail]/Spam', uid: 7, destination: 'INBOX' }]);
  await service.close();
});

test('a read change alone never moves the message', async () => {
  const { service, state } = placementHarness({ folders: gmailFolders, message: { mailbox: '[Gmail]/All Mail', isArchived: true } });

  const result = await service.updateMessageState('m1', { isRead: true });

  assert.equal(result.remoteSync.action, 'flags');
  assert.deepEqual(state.moves, []);
  assert.deepEqual(state.copies, []);
  await service.close();
});
