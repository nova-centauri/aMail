import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { createRemoteContentService, nextProxyCooldown } from './remote-content.js';

test('the privacy proxy cools down after repeated failures so mail is not delayed', () => {
  const first = nextProxyCooldown({ failures: 0, now: 1_000 });
  assert.equal(first.failures, 1);
  assert.equal(first.coolingUntil, 0);
  const third = nextProxyCooldown({ failures: 2, now: 1_000, cooldownMs: 60_000 });
  assert.equal(third.failures, 3);
  assert.equal(third.coolingUntil, 61_000);
});

function remoteService(overrides = {}) {
  const logs = [];
  const logger = { info: (...args) => logs.push(['info', ...args]), warn: (...args) => logs.push(['warn', ...args]) };
  const service = createRemoteContentService({
    config: {
      remoteTokenKey: crypto.createHash('sha256').update('test-remote-token-key').digest(),
      remoteContentTokenTtlSeconds: 300,
      remoteContentTimeoutMs: 1_000,
      remoteContentMaxBytes: 1024,
      remoteContentProxyUrl: null,
      remoteContentDirect: false,
      allowDirectRemoteContent: false,
      ...overrides,
    },
    repos: { messages: { getRaw: () => ({ id: 'm1' }) } },
    logger,
  });
  return { service, logs };
}

test('remote images fail closed when neither a proxy nor the direct opt-in is configured', async () => {
  const { service } = remoteService();
  const token = service.issueToken('m1', 'https://images.example.com/logo.png');
  await assert.rejects(service.fetchToken(token), { code: 'REMOTE_CONTENT_PROXY_REQUIRED' });
  await service.close();
});

test('the direct opt-in fetches from the server itself, skips a configured proxy, and still refuses private hosts', async () => {
  const { service, logs } = remoteService({
    remoteContentDirect: true,
    allowDirectRemoteContent: true,
    remoteContentProxyUrl: 'http://tor-proxy:8118',
  });
  assert.ok(logs.some(([level, message]) => level === 'warn' && /REMOTE_CONTENT_DIRECT/.test(String(message))));
  // Getting as far as the address check shows the proxy gate was passed; a
  // proxied fetch would have left DNS to the proxy and failed differently.
  await assert.rejects(service.fetchToken(service.issueToken('m1', 'http://127.0.0.1/logo.png')), { code: 'REMOTE_CONTENT_PRIVATE_HOST' });
  await assert.rejects(service.fetchToken(service.issueToken('m1', 'http://localhost/logo.png')), { code: 'REMOTE_CONTENT_PRIVATE_HOST' });
  await service.close();
});
