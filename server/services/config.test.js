import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, parseOpsSources, readEnv, resolveDbPath } from '../config.js';

const MIB = 1024 * 1024;

test('IMAP message download cap has a safe default and bounded configuration range', () => {
  assert.equal(loadConfig({}).syncMaxMessageBytes, 10 * MIB);
  assert.equal(loadConfig({ AMAIL_SYNC_MAX_MESSAGE_BYTES: String(64 * 1024) }).syncMaxMessageBytes, 64 * 1024);
  assert.equal(loadConfig({ AMAIL_SYNC_MAX_MESSAGE_BYTES: String(50 * MIB) }).syncMaxMessageBytes, 50 * MIB);

  for (const invalid of ['not-a-number', String(64 * 1024 - 1), String(50 * MIB + 1)]) {
    assert.equal(loadConfig({ AMAIL_SYNC_MAX_MESSAGE_BYTES: invalid }).syncMaxMessageBytes, 10 * MIB);
  }
});

test('release SHA is exposed only when it is a full commit identifier', () => {
  const release = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
  const missing = path.join(os.tmpdir(), 'amail-no-release-sha');
  assert.equal(loadConfig({}, { bakedReleaseShaPath: missing }).releaseSha, null);
  assert.equal(loadConfig({ AMAIL_RELEASE_SHA: 'abc123' }, { bakedReleaseShaPath: missing }).releaseSha, null);
  assert.equal(loadConfig({ AMAIL_RELEASE_SHA: release }, { bakedReleaseShaPath: missing }).releaseSha, release.toLowerCase());
});

test('a baked image SHA is used when the runtime env is missing or invalid', () => {
  const baked = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const envSha = 'cccccccccccccccccccccccccccccccccccccccc';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amail-release-sha-'));
  const file = path.join(dir, 'RELEASE_SHA');
  try {
    fs.writeFileSync(file, `${baked}\n`);
    assert.equal(loadConfig({}, { bakedReleaseShaPath: file }).releaseSha, baked);
    assert.equal(loadConfig({ AMAIL_RELEASE_SHA: '' }, { bakedReleaseShaPath: file }).releaseSha, baked);
    assert.equal(loadConfig({ AMAIL_RELEASE_SHA: '8515035' }, { bakedReleaseShaPath: file }).releaseSha, baked);
    assert.equal(loadConfig({ AMAIL_RELEASE_SHA: envSha }, { bakedReleaseShaPath: file }).releaseSha, envSha);
    fs.writeFileSync(file, '8515035\n');
    assert.equal(loadConfig({}, { bakedReleaseShaPath: file }).releaseSha, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GigaMail-era GIGAMAIL_* variables keep working as a fallback', () => {
  assert.equal(readEnv({ GIGAMAIL_ACCESS_TOKEN: 'legacy' }, 'ACCESS_TOKEN'), 'legacy');
  assert.equal(readEnv({ GIGAMAIL_ACCESS_TOKEN: 'legacy', AMAIL_ACCESS_TOKEN: 'modern' }, 'ACCESS_TOKEN'), 'modern');
  assert.equal(readEnv({ AMAIL_ACCESS_TOKEN: '' }, 'ACCESS_TOKEN', 'fallback'), 'fallback');
  assert.equal(loadConfig({ GIGAMAIL_ACCESS_TOKEN: 'legacy-token' }).accessToken, 'legacy-token');
  assert.equal(loadConfig({ GIGAMAIL_TRUST_PROXY: 'true' }).trustProxy, true);
  assert.equal(loadConfig({ SYNC_INTERVAL_MINUTES: '7' }).syncIntervalMinutes, 7);
  assert.equal(loadConfig({ AMAIL_SYNC_INTERVAL_MINUTES: '3', SYNC_INTERVAL_MINUTES: '7' }).syncIntervalMinutes, 3);
});

test('the database path prefers amail.sqlite but keeps using an existing GigaMail database', () => {
  const dataDir = '/data';
  const files = new Set();
  const exists = (file) => files.has(file);
  assert.equal(resolveDbPath(dataDir, { exists }), path.join(dataDir, 'amail.sqlite'));
  files.add(path.join(dataDir, 'gigamail.sqlite'));
  assert.equal(resolveDbPath(dataDir, { exists }), path.join(dataDir, 'gigamail.sqlite'));
  files.add(path.join(dataDir, 'amail.sqlite'));
  assert.equal(resolveDbPath(dataDir, { exists }), path.join(dataDir, 'amail.sqlite'));
});

test('WebAuthn origin and RP ID come only from explicit configuration', () => {
  assert.equal(loadConfig({}).webauthnRpId, '');
  assert.deepEqual(loadConfig({}).webauthnOrigins, []);
  assert.equal(loadConfig({ NODE_ENV: 'production' }).webauthnRpId, '');
  assert.deepEqual(loadConfig({ NODE_ENV: 'production' }).webauthnOrigins, []);
  assert.equal(
    loadConfig({ NODE_ENV: 'production', AMAIL_RP_ID: 'mail.example.test', AMAIL_ORIGIN: 'https://mail.example.test' }).webauthnRpId,
    'mail.example.test',
  );
  assert.equal(loadConfig({ GIGAMAIL_RP_ID: 'mail.example.test' }).webauthnRpId, 'mail.example.test');
  assert.deepEqual(
    loadConfig({ AMAIL_ORIGIN: 'https://mail.example.test,http://localhost:5173' }).webauthnOrigins,
    ['https://mail.example.test', 'http://localhost:5173'],
  );
  assert.equal(
    loadConfig({ AMAIL_ORIGIN: 'https://mail.example.test,http://localhost:5173' }).publicOrigin,
    'https://mail.example.test',
  );
  assert.equal(loadConfig({}).publicOrigin, null);
  assert.equal(loadConfig({}).webauthnRpName, 'aMail');
});

test('ops-digest sources default to common homelab tools and can be replaced or disabled', () => {
  assert.deepEqual(loadConfig({}).opsSources, ['proxmox', 'watchtower']);
  assert.deepEqual(parseOpsSources('Proxmox, nightly-backup ,proxmox'), ['proxmox', 'nightly-backup']);
  assert.deepEqual(parseOpsSources(''), []);
  assert.deepEqual(loadConfig({ AMAIL_OPS_SOURCES: '' }).opsSources, []);
  assert.deepEqual(loadConfig({ AMAIL_OPS_SOURCES: 'uptime kuma' }).opsSources, ['uptime kuma']);
});

test('density controls default to a 60s sync floor, an 8-minute IMAP pool, and no body retention', () => {
  assert.equal(loadConfig({}).syncMinIntervalMs, 60_000);
  assert.equal(loadConfig({}).imapPoolIdleMs, 8 * 60_000);
  assert.equal(loadConfig({}).retainDays, 0);
  assert.equal(loadConfig({}).syncBatchSize, 200);
  assert.equal(loadConfig({}).syncMaxMessageBytes, 10 * MIB);
  assert.equal(loadConfig({}).syncIntervalMinutes, 0);
  assert.equal(loadConfig({ AMAIL_SYNC_MIN_INTERVAL_MS: '0' }).syncMinIntervalMs, 0);
  assert.equal(loadConfig({ AMAIL_IMAP_POOL_IDLE_MS: '120000' }).imapPoolIdleMs, 120_000);
  assert.equal(loadConfig({ AMAIL_RETAIN_DAYS: '30' }).retainDays, 30);
});

test('sync throughput controls default to a 60s page budget, 3 accounts at once, and a 2-minute deadline', () => {
  assert.equal(loadConfig({}).syncPassBudgetMs, 60_000);
  assert.equal(loadConfig({}).syncConcurrency, 3);
  assert.equal(loadConfig({}).syncAccountTimeoutMs, 120_000);
  assert.equal(loadConfig({}).imapConnectTimeoutMs, 20_000);
  assert.equal(loadConfig({}).syncMailboxTimeoutMs, 45_000);
  assert.equal(loadConfig({}).syncMaxMessagesPerAccount, 500);
  assert.equal(loadConfig({}).eventLoopLagMs, 1_500);
  assert.equal(loadConfig({}).eventLoopStallLogMs, 3_000);
  assert.equal(loadConfig({ AMAIL_KEY_MODE: 'keyslot' }).syncConcurrency, 1);
  assert.equal(loadConfig({ AMAIL_SYNC_PASS_BUDGET_MS: '0' }).syncPassBudgetMs, 0);
  assert.equal(loadConfig({ AMAIL_SYNC_CONCURRENCY: '6' }).syncConcurrency, 6);
  assert.equal(loadConfig({ GIGAMAIL_SYNC_ACCOUNT_TIMEOUT_MS: '0' }).syncAccountTimeoutMs, 0);
});

test('keyslot mode uses the hosted density profile unless explicit env overrides it', () => {
  const hosted = loadConfig({ AMAIL_KEY_MODE: 'keyslot' });
  assert.equal(hosted.syncBatchSize, 100);
  assert.equal(hosted.syncMaxMessageBytes, 5 * MIB);
  assert.equal(hosted.syncIntervalMinutes, 15);
  assert.equal(hosted.logLevel, 'error');
  assert.equal(hosted.syncMinIntervalMs, 60_000);
  assert.equal(hosted.imapPoolIdleMs, 8 * 60_000);
  assert.equal(hosted.retainDays, 0);
  assert.equal(loadConfig({ AMAIL_KEY_MODE: 'keyslot', AMAIL_SYNC_BATCH_SIZE: '200' }).syncBatchSize, 200);
  assert.equal(loadConfig({ AMAIL_KEY_MODE: 'keyslot', AMAIL_SYNC_MAX_MESSAGE_BYTES: String(10 * MIB) }).syncMaxMessageBytes, 10 * MIB);
  assert.equal(loadConfig({ AMAIL_KEY_MODE: 'keyslot', SYNC_INTERVAL_MINUTES: '5' }).syncIntervalMinutes, 5);
  assert.equal(loadConfig({ AMAIL_KEY_MODE: 'keyslot', LOG_LEVEL: 'info' }).logLevel, 'info');
});

test('search reads default to a 10s worker deadline outside tests', () => {
  assert.equal(loadConfig({}).searchReadWorker, true);
  assert.equal(loadConfig({}).searchQueryDeadlineMs, 10_000);
  assert.equal(loadConfig({ NODE_ENV: 'test' }).searchReadWorker, false);
  assert.equal(loadConfig({ AMAIL_SEARCH_READ_WORKER: 'true' }).searchReadWorker, true);
  assert.equal(loadConfig({ AMAIL_SEARCH_QUERY_DEADLINE_MS: '250' }).searchQueryDeadlineMs, 250);
});

test('draft attachment URLs are off by default and read their allowlist, auth and timeout', () => {
  const defaults = loadConfig({});
  assert.deepEqual(defaults.draftAttachmentUrlHosts, []);
  assert.deepEqual(defaults.draftAttachmentUrlAuth, {});
  assert.equal(defaults.draftAttachmentFetchTimeoutMs, 20_000);
  const set = loadConfig({
    AMAIL_DRAFT_ATTACHMENT_URL_HOSTS: 'workboard.example.test, *.files.example.test',
    AMAIL_DRAFT_ATTACHMENT_URL_AUTH: '{"workboard.example.test":{"Authorization":"Bearer t"}}',
    AMAIL_DRAFT_ATTACHMENT_FETCH_TIMEOUT_MS: '5000',
  });
  assert.deepEqual(set.draftAttachmentUrlHosts, ['workboard.example.test', '*.files.example.test']);
  assert.deepEqual(set.draftAttachmentUrlAuth, { 'workboard.example.test': { authorization: 'Bearer t' } });
  assert.equal(set.draftAttachmentFetchTimeoutMs, 5000);
  assert.equal(loadConfig({ AMAIL_DRAFT_ATTACHMENT_URL_AUTH: '{oops' }).draftAttachmentUrlAuth, null);
});

test('direct remote images need an explicit opt-in, and the development switch stays off in production', () => {
  const base = loadConfig({ NODE_ENV: 'production' });
  assert.equal(base.remoteContentDirect, false);
  assert.equal(base.allowDirectRemoteContent, false);
  const devOnly = loadConfig({ NODE_ENV: 'production', AMAIL_ALLOW_DIRECT_REMOTE_CONTENT: 'true' });
  assert.equal(devOnly.allowDirectRemoteContent, false);
  const optedIn = loadConfig({ NODE_ENV: 'production', AMAIL_REMOTE_CONTENT_DIRECT: 'true' });
  assert.equal(optedIn.remoteContentDirect, true);
  assert.equal(optedIn.allowDirectRemoteContent, true);
  assert.equal(loadConfig({ NODE_ENV: 'development', AMAIL_ALLOW_DIRECT_REMOTE_CONTENT: 'true' }).remoteContentDirect, false);
});
