import express from 'express';
import rateLimit from 'express-rate-limit';
import { readCapabilityToken } from '../services/crypto.js';
import { hydrateCidImages, hydrateRemoteContent } from '../services/message-html.js';
import {
  accountTestInput,
  accountLoginSettings,
  parseAvatar,
  serializeAccountInput,
} from '../services/account-input.js';
import { conversationListEtag, ifNoneMatchHits, listCacheToken, listConversations, listStoredDrafts, parseNumber, parsePageSize } from '../services/inbox.js';
import { createMailboxEventHub } from '../services/mailbox-events.js';
import { resolveTrustedAuthservIds } from '../services/auth-results.js';
import { unavailableWebhookService } from '../services/webhooks.js';
import { registerWebhookRoutes } from './webhooks.js';
import { createDeepSearchService, jobSnapshot } from '../services/deep-search.js';
import { MAX_READABLE_ATTACHMENT_BYTES, safeAttachmentFetchError } from '../mcp/attachments.js';
import { resolveSearchBackend } from '../services/search-engine.js';
import { HIDDEN_DEFAULT_CATEGORIES, configuredOpsSources } from '../services/smart-filter.js';
import { loadPersonFlags, publicPersonFlag, savePersonFlags } from '../services/person-flags.js';
import { threadActionTargets } from '../services/thread-targets.js';
import {
  DEFAULT_ACCOUNT_COLOR,
  discoverAccountProvider,
  mailProviderCatalog,
} from '../utils/mail.js';
import { draftForComposer, providerDraft } from '../services/drafts.js';
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../errors.js';
import { accessGate, createAuthenticator } from '../middleware/auth.js';
import { registerKeyslotManagement, registerKeyslotProvisioning } from './keyslots.js';
import { buildHealthExtras } from '../services/runtime-health.js';
import { createEventLoopWatchdog } from '../services/event-loop-watchdog.js';
import { createPhaseTimer, debugTimingEnabled } from '../services/debug-timing.js';
import {
  BARE_MESSAGES_PER_MINUTE,
  MESSAGES_PER_MINUTE,
  SYNC_PER_MINUTE,
  passthrough,
  pollerRateLimit,
  pollerRateLimitEnabled,
  requestHasIfNoneMatch,
} from '../middleware/poller-limit.js';

function initials(value) {
  return String(value || '?').split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || '?';
}

function initialAvatar(name, color = DEFAULT_ACCOUNT_COLOR) {
  const label = initials(name).replace(/[&<>"']/g, '');
  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_ACCOUNT_COLOR;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96" role="img" aria-label="${label}"><rect width="96" height="96" rx="48" fill="${safeColor}"/><text x="48" y="59" text-anchor="middle" font-family="Arial,sans-serif" font-size="36" font-weight="600" fill="#fff">${label}</text></svg>`);
}

const INLINE_IMAGE_TYPES = new Set([
  'image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp',
]);

function safeAttachmentType(type) {
  const normalized = String(type || 'application/octet-stream').split(';', 1)[0].trim().toLowerCase();
  if (['text/html', 'image/svg+xml', 'application/javascript', 'text/javascript', 'application/xhtml+xml'].includes(normalized)) {
    return 'application/octet-stream';
  }
  return normalized || 'application/octet-stream';
}

function asciiFilename(value) {
  const cleaned = String(value || 'attachment').replace(/[\r\n"]/g, '').replace(/[/\\]/g, '_').slice(0, 180);
  return cleaned || 'attachment';
}

function hydrateMessage(message, remoteContent) {
  if (!message) return message;
  const attachments = (message.attachments || []).map((attachment, index) => {
    const resolvedIndex = Number.isInteger(attachment.index) ? attachment.index : index;
    const token = remoteContent.canIssueTokens && remoteContent.issueAttachmentToken
      ? remoteContent.issueAttachmentToken(message.id, resolvedIndex)
      : null;
    return {
      ...attachment,
      index: resolvedIndex,
      url: token ? `/api/content/attachment?token=${encodeURIComponent(token)}` : null,
    };
  });
  if (!remoteContent.canIssueTokens) return { ...message, attachments };
  const hydrated = hydrateRemoteContent(message.htmlBody, {
    issueToken: (url) => remoteContent.issueToken(message.id, url),
  });
  const withCid = hydrateCidImages(hydrated.html, attachments);
  return {
    ...message,
    htmlBody: withCid.html,
    remoteImageCount: hydrated.remoteImageCount,
    attachments,
  };
}

function serveAvatar(response, account) {
  if (account?.avatar_blob) {
    response.set('Content-Type', account.avatar_mime || 'image/png');
    response.set('Cache-Control', 'private, max-age=86400');
    return response.send(account.avatar_blob);
  }
  response.set('Content-Type', 'image/svg+xml; charset=utf-8');
  response.set('Cache-Control', 'private, max-age=86400');
  return response.send(initialAvatar(account?.display_name || account?.email, account?.color));
}

function updateTargets(repos, mailService, id, state) {
  const message = repos.messages.get(id);
  if (message) return Promise.all([mailService.updateMessageState(message.id, state)]);
  const thread = repos.threads.get(id);
  if (!thread) throw new NotFoundError('Message or thread not found.');
  return Promise.all(threadActionTargets(repos.messages.forThread(thread.id), state)
    .map((item) => mailService.updateMessageState(item.id, state)));
}

function wantsEventStream(request) {
  return String(request.headers.accept || '').includes('text/event-stream');
}

function writeSse(response, event, data, id) {
  if (response.writableEnded || response.destroyed) return;
  if (id != null) response.write(`id: ${id}\n`);
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function writeSseComment(response, comment = '') {
  if (response.writableEnded || response.destroyed) return;
  response.write(`:${comment}\n\n`);
}

function attachMailboxEventStream(request, response, hub) {
  response.status(200);
  response.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders?.();
  request.socket?.setTimeout?.(0);
  request.socket?.setNoDelay?.(true);

  const lastEventId = request.get('last-event-id') || request.query.lastEventId;
  const replay = hub.replaySince(lastEventId);
  writeSse(response, 'hello', {
    heartbeatMs: hub.heartbeatMs,
    gap: replay.gap,
    changedAt: hub.changedAt?.() || null,
  }, hub.seq() || undefined);
  for (const item of replay.events) writeSse(response, item.event, item.data, item.id);

  const send = (payload) => writeSse(response, payload.event, payload.data, payload.id);
  const unsubscribe = hub.subscribe(send);
  const heartbeat = setInterval(() => writeSseComment(response, ' heartbeat'), hub.heartbeatMs);
  heartbeat.unref?.();

  const onClose = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  request.once('close', onClose);
  request.once('aborted', onClose);
}

function attachDeepSearchStream(request, response, deepSearch, job) {
  response.status(200);
  response.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders?.();
  const send = (event, data) => writeSse(response, event, data);
  const unsubscribe = deepSearch.subscribe(job.id, send);
  send('hello', jobSnapshot(job));
  if (job.status !== 'running') {
    unsubscribe();
    response.end();
    return;
  }
  const onClose = () => {
    unsubscribe();
  };
  request.once('close', onClose);
  deepSearch.whenSettled(job.id).finally(() => {
    request.off('close', onClose);
    unsubscribe();
    if (!response.writableEnded && !response.destroyed) response.end();
  });
}

export function registerApi(app, { config, repos, mailService, remoteContent, passkeys, auth = createAuthenticator({ config }), vault = null, deepSearch = null, mailboxEvents = null, eventLoopWatchdog = null, webhooks = null }) {
  const webhookService = webhooks || unavailableWebhookService();
  // In keyslot mode `config` is a proxy whose key material throws while the
  // harness is locked, so health reads only static settings plus vault status.
  const keyStatus = () => (vault ? vault.status() : { keyMode: 'env', locked: false, initialized: true });

  const watchdog = eventLoopWatchdog || createEventLoopWatchdog({
    lagThresholdMs: Number(config.eventLoopLagMs) || 1_500,
    stuckSyncMs: Number(config.syncAccountTimeoutMs) || 0,
    stallLogMs: Number(config.eventLoopStallLogMs) || 3_000,
    enable: false,
  });

  app.get('/api/health', (request, response) => {
    // Container probes. Must not query SQLite, take mailbox locks, or wait
    // on IMAP. File sizes are cached; extras are process memory and
    // in-memory mailService.runtimeStatus().
    const timing = createPhaseTimer({
      enabled: debugTimingEnabled(config),
      logger: request.log,
      label: 'api_health',
    });
    const status = keyStatus();
    timing.mark('keyStatus');
    const extras = buildHealthExtras({ config, mailService, locked: status.locked, watchdog, webhooks: webhookService });
    timing.mark('extras');
    timing.log();
    const healthy = extras.watchdog?.healthy !== false;
    const publicHealth = {
      status: healthy ? 'ok' : 'unhealthy',
      version: '0.1.0',
      releaseSha: config.releaseSha || null,
    };
    // Container and deploy probes need only liveness plus the serving commit.
    // Runtime sizing, encryption/search choices, proxy state, and WebAuthn
    // configuration are useful to an operator but unnecessary public
    // fingerprinting. Unprotected local-development installs still see the
    // full response because requestHasAccess() succeeds there.
    if (!auth.requestHasAccess(request)) {
      return response.status(healthy ? 200 : 503).json(publicHealth);
    }
    return response.status(healthy ? 200 : 503).json({
      ...publicHealth,
      authProtected: auth.protected,
      credentialsConfigured: vault ? true : Boolean(config.credentialKey),
      databaseEncrypted: vault ? true : Boolean(config.databaseKey),
      keyMode: status.keyMode,
      locked: status.locked,
      initialized: status.initialized,
      remoteContentProxyConfigured: Boolean(config.remoteContentProxyUrl) && !config.remoteContentDirect,
      remoteContentDirect: Boolean(config.remoteContentDirect),
      searchEngine: resolveSearchBackend(config).name,
      remoteContentDirectDevelopmentOnly: Boolean(config.allowDirectRemoteContent),
      webauthnRpId: config.webauthnRpId || null,
      webauthnOrigins: config.webauthnOrigins || [],
      ...extras,
    });
  });

  app.get('/api/session', (request, response) => {
    const status = keyStatus();
    response.json({
      protected: auth.protected,
      authenticated: auth.requestHasAccess(request),
      passkeys: passkeys?.count?.() || 0,
      keyMode: status.keyMode,
      locked: status.locked,
      initialized: status.initialized,
    });
  });

  app.post('/api/session', rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false }), (request, response) => {
    if (!auth.protected) return response.status(204).end();
    const body = request.body || {};
    // `accessToken` is the historical field; in keyslot mode any keyslot
    // credential (token, passphrase, recovery code) is accepted under any name.
    const secret = body.accessToken ?? body.credential ?? body.passphrase ?? body.recoveryCode;
    const { slot } = auth.credentialLogin(secret);
    auth.beginSession(response, { slotId: slot?.id || null });
    return response.status(204).end();
  });

  app.delete('/api/session', (request, response) => {
    auth.endSession(request, response);
    response.status(204).end();
  });

  const passkeyLimiter = rateLimit({
    windowMs: 60_000,
    limit: 15,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });

  app.post('/api/session/passkey/login/options', passkeyLimiter, async (request, response) => {
    if (!auth.protected || !passkeys) {
      throw new ServiceUnavailableError('Passkeys are unavailable on this server.');
    }
    response.json(await passkeys.loginOptions(request));
  });
  app.post('/api/session/passkey/login', passkeyLimiter, async (request, response) => {
    if (!auth.protected || !passkeys) {
      throw new ServiceUnavailableError('Passkeys are unavailable on this server.');
    }
    const result = await passkeys.login(request, request.body || {});
    if (vault) {
      const passkey = passkeys.list().find((item) => item.id === result.passkey.id);
      if (passkey && !passkey.canUnlock && vault.isUnlocked() && auth.requestHasAccess(request)) {
        // Second half of registration: an already-authenticated session links
        // the passkey's PRF secret to the DEK so it can unlock from now on.
        if (!result.prf) throw new AppError('This passkey did not return a PRF secret, so it cannot unlock the harness.', { status: 400, code: 'PASSKEY_PRF_REQUIRED', expose: true });
        vault.completePasskeySlot(result.passkey.id, result.prf);
      } else {
        // Verified assertion, but the DEK is only reachable through the PRF.
        if (!result.prf) throw new AppError('This passkey did not return a PRF secret, so it cannot unlock the harness.', { status: 401, code: 'PASSKEY_PRF_REQUIRED', expose: true });
        vault.unlockWithPasskey(result.passkey.id, result.prf);
      }
    }
    auth.beginSession(response, { slotId: null });
    return response.status(204).end();
  });

  if (vault) registerKeyslotProvisioning(app, { config, vault });

  // Account ids are random UUIDs and avatar bytes contain no mailbox data. This
  // is public solely so native <img> rendering works when the rest of the API
  // uses Bearer auth (which image requests cannot attach).
  app.get('/api/accounts/:id/avatar', (request, response) => {
    const account = repos.accounts.getRaw(request.params.id);
    if (!account) throw new NotFoundError('Mail account not found.');
    serveAvatar(response, account);
  });

  // This endpoint is deliberately outside the Bearer gate: browser <img> tags
  // cannot attach Authorization headers. The short-lived encrypted capability,
  // issued only for a persisted message's inert placeholder, is its authority.
  app.get('/api/content/remote', async (request, response) => {
    const result = await remoteContent.fetchToken(String(request.query.token || ''));
    response.set('Content-Type', result.contentType);
    response.set('Content-Length', String(result.body.length));
    response.set('Cache-Control', 'private, no-store');
    response.set('X-Content-Type-Options', 'nosniff');
    response.set('Cross-Origin-Resource-Policy', 'same-origin');
    response.send(result.body);
  });

  app.get('/api/content/attachment', async (request, response) => {
    const payload = readCapabilityToken(String(request.query.token || ''), config.remoteTokenKey);
    if (payload?.v !== 1 || payload.t !== 'a' || !payload.m || !Number.isInteger(payload.i) || !Number.isInteger(payload.e)) {
      throw new ValidationError('The attachment token is invalid.');
    }
    if (payload.e < Math.floor(Date.now() / 1000)) {
      throw new AppError('The attachment token has expired. Reload the message to create a new one.', {
        status: 410,
        code: 'ATTACHMENT_TOKEN_EXPIRED',
        expose: true,
      });
    }
    if (!repos.messages.getRaw(payload.m)) throw new NotFoundError('Message for this attachment token no longer exists.');
    // d: 1 marks a link an agent asked for (get_attachment_link). Re-verify
    // the exact part like the MCP tools do, and always serve it as a download.
    const agentLink = payload.d === 1;
    let result;
    try {
      result = await mailService.fetchAttachment(
        payload.m,
        payload.i,
        agentLink ? { strict: true, maxBytes: MAX_READABLE_ATTACHMENT_BYTES } : undefined,
      );
    } catch (error) {
      if (!agentLink) throw error;
      // Fixed codes and sentences only, as the MCP attachment tools give.
      throw safeAttachmentFetchError(error, MAX_READABLE_ATTACHMENT_BYTES);
    }
    const contentType = safeAttachmentType(result.contentType);
    const filename = asciiFilename(result.filename);
    const inline = !agentLink && INLINE_IMAGE_TYPES.has(contentType);
    response.set('Content-Type', contentType);
    response.set('Content-Length', String(result.body.length));
    response.set('Cache-Control', 'private, no-store');
    response.set('X-Content-Type-Options', 'nosniff');
    response.set('Cross-Origin-Resource-Policy', 'same-origin');
    response.set('Referrer-Policy', 'no-referrer');
    response.set(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    response.send(result.body);
  });

  const messagesLimiter = pollerRateLimitEnabled(config)
    ? pollerRateLimit({ limit: Number(config.messagesPerMinute) || MESSAGES_PER_MINUTE })
    : passthrough;
  const bareMessagesLimiter = pollerRateLimitEnabled(config)
    ? pollerRateLimit({
      limit: Number(config.bareMessagesPerMinute) || BARE_MESSAGES_PER_MINUTE,
      skip: requestHasIfNoneMatch,
    })
    : passthrough;
  const syncLimiter = pollerRateLimitEnabled(config)
    ? pollerRateLimit({ limit: Number(config.syncPerMinute) || SYNC_PER_MINUTE })
    : passthrough;
  const eventsHub = mailboxEvents || createMailboxEventHub({
    repos,
    mailService,
    // Resolved on subscribe, so a locked keyslot harness is never touched here.
    messageEvents: () => mailService?.events || null,
    pollMs: config.eventsPollMs,
    heartbeatMs: config.eventsHeartbeatMs,
  });
  const searchJobs = deepSearch || createDeepSearchService({ repos, mailService });
  const startDeepSearchJob = (input, owner = 'human') => searchJobs.start({
    query: input.q ?? input.query,
    folder: input.folder,
    accountId: input.accountId,
    category: input.category,
    personFlag: input.flag || input.personFlag,
    mailbox: input.mailbox,
    pageSize: input.pageSize || input.limit,
    paceMs: input.paceMs,
  }, { owner });

  const router = express.Router();
  router.use(accessGate(auth));

  router.post('/session/passkey/register/options', async (request, response) => {
    if (!passkeys) throw new ServiceUnavailableError('Passkeys are unavailable on this server.');
    response.json(await passkeys.registrationOptions(request));
  });
  router.post('/session/passkey/register', async (request, response) => {
    if (!passkeys) throw new ServiceUnavailableError('Passkeys are unavailable on this server.');
    const result = await passkeys.register(request, request.body || {});
    if (vault && result.prf) {
      // The authenticator evaluated PRF during registration: link immediately.
      vault.completePasskeySlot(result.passkey.id, result.prf);
      result.passkey = passkeys.list().find((item) => item.id === result.passkey.id) || result.passkey;
    }
    const { prf: _prf, ...publicResult } = result;
    response.status(201).json(publicResult);
  });

  if (vault) registerKeyslotManagement(router, { vault, auth });
  router.get('/session/passkeys', (_request, response) => {
    if (!passkeys) return response.json({ passkeys: [] });
    response.json({ passkeys: passkeys.list() });
  });
  router.delete('/session/passkeys/:id', (request, response) => {
    if (!passkeys?.remove(request.params.id)) throw new NotFoundError('Passkey not found.');
    response.status(204).end();
  });

  // Custom account probes can target operator-supplied hosts. Keep this behind
  // the access gate and tightly rate-limited so it cannot become a LAN scanner.
  const accountProbeLimiter = rateLimit({
    windowMs: 10 * 60_000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });

  router.get('/accounts', (_request, response) => response.json({ accounts: repos.accounts.list() }));
  router.get('/accounts/:id/settings', (request, response) => {
    const existing = repos.accounts.getRaw(request.params.id);
    if (!existing) throw new NotFoundError('Mail account not found.');
    response.set('Cache-Control', 'private, no-store');
    response.json({
      account: repos.accounts.get(existing.id),
      credentials: accountLoginSettings(existing, config),
      // The account's own list plus AMAIL_TRUSTED_AUTHSERV_IDS and the provider default.
      effectiveTrustedAuthservIds: resolveTrustedAuthservIds(existing, config),
    });
  });
  router.get('/accounts/providers', (request, response) => {
    const discoveryInput = {
      email: String(request.query.email || '').trim(),
      serverHost: String(request.query.serverHost || request.query.host || '').trim(),
    };
    response.json({
      providers: mailProviderCatalog(),
      discovery: discoverAccountProvider(discoveryInput),
    });
  });
  // This accepts the same connection/credential fields as POST /accounts, but
  // uses them only in memory and never encrypts or persists them.
  router.post('/accounts/test', accountProbeLimiter, async (request, response) => {
    response.json({ result: await mailService.testSettings(request.body || {}) });
  });
  router.post('/accounts', accountProbeLimiter, async (request, response) => {
    const body = request.body || {};
    const input = serializeAccountInput(body, null, config);
    if (repos.accounts.getByEmailRaw(input.email)) throw new ConflictError('An account with this email already exists.');
    // Creation is atomic from the API's perspective: bad credentials or an
    // unreachable receiving/sending server never leave a broken saved account.
    const connection = await mailService.testSettings(accountTestInput(input, config));
    const account = repos.accounts.create(input);
    response.status(201).json({ account, connection });
  });
  router.patch('/accounts/:id', accountProbeLimiter, async (request, response) => {
    const existing = repos.accounts.getRaw(request.params.id);
    if (!existing) throw new NotFoundError('Mail account not found.');
    const body = request.body || {};
    const input = serializeAccountInput(body, existing, config);
    const connectionChanged = ['credential_ciphertext', 'provider', 'imap_host', 'imap_port', 'imap_secure', 'smtp_host', 'smtp_port', 'smtp_secure']
      .some((field) => input[field] !== existing[field]);
    const connection = connectionChanged
      ? await mailService.testSettings(accountTestInput(input, config))
      : undefined;
    const latest = repos.accounts.getRaw(existing.id);
    if (!latest) throw new NotFoundError('Mail account not found.');
    if (Object.keys(input).some((field) => JSON.stringify(latest[field]) !== JSON.stringify(existing[field]))) {
      throw new ConflictError('This account changed while its connection was tested. Reload its settings and try again.');
    }
    const account = repos.accounts.update(existing.id, input);
    if (connectionChanged || input.sync_enabled !== existing.sync_enabled) mailService.invalidateAccount?.(existing.id);
    response.json({ account, ...(connection ? { connection } : {}) });
  });
  router.delete('/accounts/:id', (request, response) => {
    if (!repos.accounts.remove(request.params.id)) throw new NotFoundError('Mail account not found.');
    // This is a local database cascade, never an IMAP mailbox/message delete.
    mailService.invalidateAccount?.(request.params.id);
    response.status(204).end();
  });
  router.put('/accounts/:id/avatar', (request, response) => {
    const existing = repos.accounts.getRaw(request.params.id);
    if (!existing) throw new NotFoundError('Mail account not found.');
    const account = repos.accounts.update(existing.id, {
      ...existing,
      ...parseAvatar(request.body?.avatarDataUrl),
    });
    response.json({ account });
  });
  router.get('/profile/:email/avatar', (request, response) => {
    const account = repos.accounts.getByEmailRaw(decodeURIComponent(request.params.email));
    serveAvatar(response, account || { display_name: request.params.email, email: request.params.email });
  });
  router.post('/accounts/:id/test', async (request, response) => response.json({ result: await mailService.testAccount(request.params.id) }));
  router.post('/accounts/:id/sync', syncLimiter, (request, response) => {
    const force = Boolean(request.body?.force);
    const options = {
      mailbox: request.body?.mailbox ? String(request.body.mailbox) : undefined,
      limit: parseNumber(request.body?.limit, config.syncBatchSize, 1, 1000),
      maxAgeMs: parseNumber(request.body?.maxAgeSeconds, 0, 0, 3600) * 1000,
      force,
      // Manual refresh retries a failing account; background drain does not.
      retryFailed: force,
    };
    const accepted = typeof mailService.enqueueSyncAccount === 'function'
      ? mailService.enqueueSyncAccount(request.params.id, options)
      : { accepted: true, state: 'started', accountId: request.params.id, sync: null };
    response.status(202).json(accepted);
  });
  router.post('/sync', syncLimiter, (request, response) => {
    const force = Boolean(request.body?.force);
    const options = {
      mailbox: request.body?.mailbox ? String(request.body.mailbox) : undefined,
      limit: parseNumber(request.body?.limit, config.syncBatchSize, 1, 1000),
      // Pollers pass maxAgeSeconds to accept a run that finished this recently
      // instead of starting another; the manual refresh sends force.
      maxAgeMs: parseNumber(request.body?.maxAgeSeconds, 0, 0, 3600) * 1000,
      force,
      retryFailed: force,
    };
    const accepted = typeof mailService.enqueueSyncAll === 'function'
      ? mailService.enqueueSyncAll(options)
      : { accepted: true, state: 'started', sync: null };
    response.status(202).json(accepted);
  });
  router.get('/sync/jobs', (_request, response) => {
    response.json({ job: mailService.latestSyncJob?.() || null });
  });
  router.get('/sync/jobs/:jobId', (request, response) => {
    const job = mailService.getSyncJob?.(request.params.jobId);
    if (!job) throw new NotFoundError('Sync job not found.');
    response.json({ job });
  });
  // Server changes (read, star, folder moves) IMAP has not confirmed yet.
  // Pending ones retry after each sync; stuck ones ran out of attempts.
  router.get('/sync/remote-changes', (request, response) => {
    const status = ['pending', 'stuck'].includes(request.query.status) ? request.query.status : null;
    response.json({
      counts: repos.remoteOps?.counts?.() || { pending: 0, stuck: 0 },
      changes: repos.remoteOps?.list?.({ status, limit: parseNumber(request.query.limit, 100, 1, 500) }) || [],
    });
  });
  router.post('/sync/remote-changes/retry', (request, response) => {
    const messageId = typeof request.body?.messageId === 'string' && request.body.messageId ? request.body.messageId : null;
    const requeued = repos.remoteOps?.requeue?.(messageId) || 0;
    response.json({ requeued });
  });
  router.get('/events', (request, response) => {
    attachMailboxEventStream(request, response, eventsHub);
  });
  registerWebhookRoutes(router, { webhooks: webhookService });
  router.get('/changes', (request, response) => {
    const since = String(request.query.since || '');
    const stamp = repos.changes.stamp();
    const changedAt = stamp.changedAt;
    response.json({
      changedAt,
      changed: !since || !changedAt || changedAt > since,
    });
  });

  const flagsPayload = (flags) => ({
    flags: flags.map(publicPersonFlag),
    hiddenDefaultCategories: [...HIDDEN_DEFAULT_CATEGORIES],
    opsSources: configuredOpsSources(),
  });
  router.get('/flags', (_request, response) => {
    response.json(flagsPayload(loadPersonFlags(repos)));
  });
  // Replaces the whole list so the UI and agents share one canonical ordering.
  router.put('/flags', (request, response) => {
    const input = Array.isArray(request.body) ? request.body : request.body?.flags;
    response.json(flagsPayload(savePersonFlags(repos, input ?? [])));
  });

  router.get('/messages', bareMessagesLimiter, messagesLimiter, async (request, response) => {
    const listInput = {
      accountId: request.query.accountId ? String(request.query.accountId) : null,
      folder: request.query.folder,
      category: request.query.category,
      personFlag: request.query.flag || request.query.personFlag,
      page: request.query.page,
      pageSize: parsePageSize(request.query.pageSize || request.query.limit),
      query: request.query.q,
      mailbox: request.query.mailbox,
    };
    const timing = createPhaseTimer({
      enabled: debugTimingEnabled(config),
      logger: request.log,
      label: 'api_messages',
    });
    const change = repos.changes.stamp() || {};
    const stamp = listCacheToken(change);
    timing.mark('stamp');
    const etag = conversationListEtag(stamp, listInput);
    // The UI keeps the ETag in memory and sends it explicitly, so no-store
    // protects mailbox metadata from browser/proxy disk caches without losing
    // the fast 304 path.
    response.set({ ETag: etag, 'Cache-Control': 'private, no-store' });
    if (ifNoneMatchHits(request.headers['if-none-match'], etag)) {
      timing.mark('etag_hit');
      timing.log({ status: 304 });
      response.status(304).end();
      return;
    }
    const listing = await listConversations(repos, {
      ...listInput,
      changedAt: stamp,
      mailService,
      searchSource: 'human',
      signal: request.signal,
    });
    timing.mark('list');
    timing.log({ status: 200, total: listing?.total });
    response.json(listing);
  });
  router.post('/search/deep', (request, response) => {
    const job = startDeepSearchJob({ ...(request.body || {}), ...request.query }, 'human');
    if (wantsEventStream(request)) return attachDeepSearchStream(request, response, searchJobs, job);
    response.status(202).json(jobSnapshot(job));
  });
  router.get('/search/deep', (request, response) => {
    const job = startDeepSearchJob(request.query, 'human');
    if (wantsEventStream(request)) return attachDeepSearchStream(request, response, searchJobs, job);
    response.status(202).json(jobSnapshot(job));
  });
  router.get('/search/deep/:id', (request, response) => {
    const job = searchJobs.get(request.params.id);
    if (wantsEventStream(request)) return attachDeepSearchStream(request, response, searchJobs, job);
    response.json(jobSnapshot(job));
  });
  router.get('/search/deep/:id/events', (request, response) => {
    attachDeepSearchStream(request, response, searchJobs, searchJobs.get(request.params.id));
  });
  router.delete('/search/deep/:id', (request, response) => {
    response.json(searchJobs.cancel(request.params.id));
  });
  router.get('/messages/:id', async (request, response) => {
    let message = repos.messages.get(request.params.id);
    if (!message) throw new NotFoundError('Message not found.');
    if (mailService?.hydrateMessageSource) message = await mailService.hydrateMessageSource(message.id);
    response.json({ message: hydrateMessage(message, remoteContent) });
  });
  router.post('/messages', async (request, response) => {
    const message = await mailService.sendMessage(request.body || {});
    response.status(201).json({ message });
  });
  router.post('/messages/:id/read', async (request, response) => {
    const messages = await updateTargets(repos, mailService, request.params.id, { isRead: request.body?.read !== false });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/unread', async (request, response) => {
    const messages = await updateTargets(repos, mailService, request.params.id, { isRead: false });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/star', async (request, response) => {
    const existing = repos.messages.get(request.params.id);
    const requested = request.body?.star ?? request.body?.starred;
    const desired = requested ?? (existing ? !existing.isStarred : true);
    const messages = await updateTargets(repos, mailService, request.params.id, { isStarred: Boolean(desired) });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/archive', async (request, response) => {
    const messages = await updateTargets(repos, mailService, request.params.id, { isArchived: request.body?.archived !== false });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/trash', async (request, response) => {
    const messages = await updateTargets(repos, mailService, request.params.id, { isTrashed: request.body?.trashed !== false });
    response.json({ message: messages[0], messages });
  });
  // Agent-facing flag. `by` records which agent or person analyzed the message.
  router.post('/messages/:id/analyzed', async (request, response) => {
    const analyzed = request.body?.analyzed !== false;
    const messages = await updateTargets(repos, mailService, request.params.id, {
      isAnalyzed: analyzed,
      analyzedBy: analyzed ? String(request.body?.by || request.body?.analyzedBy || '') : '',
    });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/unanalyzed', async (request, response) => {
    const messages = await updateTargets(repos, mailService, request.params.id, { isAnalyzed: false });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/spam', async (request, response) => {
    // Spam lives in Junk, not Archive. Not-spam also clears the archive flag
    // older spam actions set, so the message goes back to the inbox.
    const spam = request.body?.spam !== false;
    const messages = await updateTargets(repos, mailService, request.params.id, spam ? { isSpam: true } : { isSpam: false, isArchived: false });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/snooze', async (request, response) => {
    const until = request.body?.until ? new Date(request.body.until) : new Date(Date.now() + 24 * 60 * 60 * 1000);
    if (Number.isNaN(until.valueOf()) || until <= new Date()) throw new ValidationError('Snooze time must be in the future.');
    // Snooze only hides the message until `until`; it is not archived, so it
    // comes back to the inbox on its own when the time passes.
    const messages = await updateTargets(repos, mailService, request.params.id, { snoozedUntil: until.toISOString() });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/unsnooze', async (request, response) => {
    const messages = await updateTargets(repos, mailService, request.params.id, { snoozedUntil: null });
    response.json({ message: messages[0], messages });
  });
  router.post('/messages/:id/remote-content', (request, response) => {
    const message = repos.messages.get(request.params.id);
    if (message) {
      const hydrated = hydrateMessage(message, remoteContent);
      return response.json({ message: hydrated, htmlBody: hydrated.htmlBody });
    }
    const thread = repos.threads.get(request.params.id);
    if (!thread) throw new NotFoundError('Message or thread not found.');
    const messages = repos.messages.forThread(thread.id).map((item) => hydrateMessage(item, remoteContent));
    return response.json({ thread: { ...thread, messages }, messages, htmlBody: messages.at(-1)?.htmlBody || '' });
  });

  router.get('/threads/:id', async (request, response) => {
    const thread = repos.threads.get(request.params.id);
    if (!thread) throw new NotFoundError('Thread not found.');
    // Cached envelopes and bodies only. A missing RFC822 source is filled
    // later, one message at a time, so the reader is not stuck behind the thread.
    const stored = repos.messages.forThread(thread.id);
    const messages = stored.map((item) => hydrateMessage(item, remoteContent));
    response.json({ thread: { ...thread, messages }, messages });
  });

  const storedDrafts = (accountId) => {
    const accounts = accountId
      ? [repos.accounts.get(accountId)].filter(Boolean)
      : repos.accounts.list();
    return listStoredDrafts(repos, accounts.map((account) => account.id))
      .map(({ draft }) => draft)
      .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
  };
  router.get('/drafts', (request, response) => {
    const accountId = String(request.query.accountId || '');
    response.json({ drafts: storedDrafts(accountId) });
  });
  const requireDraftService = () => {
    if (!mailService?.saveDraft) throw new ServiceUnavailableError('Drafts need the mail service.', 'DRAFTS_UNAVAILABLE');
    return mailService;
  };
  router.post('/drafts', async (request, response) => {
    const { draft, server } = await requireDraftService().saveDraft(request.body || {});
    response.status(201).json({ draft, server });
  });
  // Moves drafts that older aMail versions kept only in aMail to each
  // account's server Drafts. Lists only unless { "dryRun": false }.
  router.post('/drafts/migrate-local', async (request, response) => {
    const body = request.body || {};
    const result = await requireDraftService().migrateLocalDrafts({
      dryRun: body.dryRun !== false,
      accountId: body.accountId ? String(body.accountId) : null,
    });
    response.json(result);
  });
  router.get('/drafts/:id', (request, response) => {
    const legacy = repos.drafts.get(request.params.id);
    const draft = legacy || providerDraft(repos, request.params.id);
    if (!draft) throw new NotFoundError('Draft not found.');
    response.json({ draft: legacy ? draft : draftForComposer(draft, remoteContent) });
  });
  router.patch('/drafts/:id', async (request, response) => {
    const { draft, created, server } = await requireDraftService().saveDraft(request.body || {}, request.params.id);
    response.status(created ? 201 : 200).json({ draft, server });
  });
  router.delete('/drafts/:id', async (request, response) => {
    if (repos.drafts.remove(request.params.id)) {
      response.status(204).end();
      return;
    }
    const synced = providerDraft(repos, request.params.id);
    if (!synced) throw new NotFoundError('Draft not found.');
    if (mailService?.updateMessageState) await mailService.updateMessageState(synced.id, { isTrashed: true });
    else repos.messages.setState(synced.id, { isTrashed: true });
    response.status(204).end();
  });

  router.get('/settings', (_request, response) => response.json({ settings: repos.settings.list() }));
  router.put('/settings', (request, response) => {
    const settings = request.body?.settings ?? request.body;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new ValidationError('Settings must be an object.');
    for (const [key, value] of Object.entries(settings)) {
      if (!/^[a-z][a-z0-9_.-]{0,63}$/i.test(key)) throw new ValidationError('Settings key is invalid.');
      repos.settings.set(key, value);
    }
    response.json({ settings: repos.settings.list() });
  });

  app.use('/api', router);
}
