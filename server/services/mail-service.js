import { randomUUID } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';
import { decryptJson } from './crypto.js';
import { sanitizeEmailHtml, textSnippet, toSafeHtmlFromText } from './message-html.js';
import {
  addressList,
  accountConnection,
  appendSignature,
  buildAuth,
  folderForMailbox,
  hasReplyPrefix,
  isEmail,
  MAX_MESSAGE_RECIPIENTS,
  normalizeMessageIds,
  normalizeSubject,
  recipientList,
  recipientsToHeader,
} from '../utils/mail.js';
import { NotFoundError, ServiceUnavailableError, ValidationError } from '../errors.js';
import { sanitizeComposeHtml } from '../utils/signature.js';
import { stringify } from '../db.js';
import { legacyDraftSummary, prepareDraft, providerDraft } from './drafts.js';
import { createDraftAttachmentFetcher, resolveAttachmentReferences } from './attachment-fetch.js';
import { inlineDataImages, referencedContentIds } from './inline-images.js';
import { scrubLogText } from '../logging.js';
import {
  attachmentContentBuffer,
  MAX_COMPOSE_ATTACHMENT_BYTES,
  MAX_COMPOSE_ATTACHMENT_COUNT,
  mailerAttachments,
  mergeDraftAttachments,
  normalizeComposeAttachments,
  publicAttachmentMeta,
  storedAttachmentRecords,
} from './compose-attachments.js';
import {
  IDLE_WAKE_COALESCE_MS,
  INBOX_BACKLOG_DELAY_MS,
  imapAutoIdleEnabled,
} from '../mail/receipt-path.js';
import {
  IMAP_DEEP_ACCOUNT_GAP_MS,
  IMAP_DEEP_BATCH_GAP_MS,
  IMAP_DEEP_ENVELOPE_BATCH,
  IMAP_DEEP_MAILBOX_CAP,
  IMAP_DEEP_MAILBOX_GAP_MS,
  IMAP_DEEP_SEARCH_UID_CAP,
  IMAP_ENVELOPE_FETCH_CAP,
  IMAP_SEARCH_MAILBOX_CAP,
  IMAP_SEARCH_UID_CAP,
  bodyStructureAttachments,
  minDecodedSize,
  bodyStructureFilenames,
  bodyStructureTextParts,
  canUseGmraw,
  imapSearchIsSelective,
  mailboxesForDeepSearch,
  mailboxesForSearch,
  newestUids,
  toGmailRawQuery,
  toImapSearchQuery,
} from '../mail/imap-search.js';
import { emptyRuntimeStatus } from './runtime-health.js';
import { createPhaseTimer, debugTimingEnabled } from './debug-timing.js';
import { compareModseq, planMailboxSync, uidPages } from './mailbox-sync-plan.js';
import { createSyncIngest } from './sync-ingest.js';
import { createSyncJobBoard, mcpEnqueueStatus, publicSyncJob } from './sync-jobs.js';
import { authenticationColumns, resolveTrustedAuthservIds } from './auth-results.js';
import { createMessageEvents } from './message-events.js';

const DEFAULT_SYNC_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const MAX_STRICT_ATTACHMENT_BYTES = 8 * 1024 * 1024;
// Largest single attachment an agent may read, view or download through a
// part download. Gmail caps a whole message at 25 MB, so this covers any
// attachment a mailbox can hold without loading the rest of the message.
export const MAX_AGENT_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// Body text kept for a message too large to import whole.
const PARTIAL_TEXT_MAX_BYTES = 1024 * 1024;
const MAX_STRICT_ATTACHMENT_SOURCE_BYTES = 12 * 1024 * 1024;
const ATTACHMENT_FAILURE_CODES = new Set([
  'AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED', 'UNAVAILABLE', 'NONEXISTENT', 'NOPERM', 'INUSE',
  'LIMIT', 'OVERQUOTA', 'CLIENTBUG', 'SERVERBUG', 'CANNOT', 'CORRUPTION', 'EXPIRED', 'PRIVACYREQUIRED',
  'CONTACTADMIN', 'ALREADYEXISTS', 'TOOBIG', 'UNKNOWN-CTE', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'ENOTFOUND', 'EAI_AGAIN', 'ETHROTTLE', 'NOCONNECTION',
]);
const SYNC_WRITE_CHUNK = 50;
// better-sqlite3 upserts are synchronous. Cap a write burst so /api/health
// can run between chunks instead of waiting for a whole IMAP page.
export const SYNC_WRITE_YIELD_BATCH = 8;
export const SYNC_SCAN_YIELD_EVERY = 32;
// Sources per UID FETCH. Bounds the bytes in flight to this many capped
// messages while replacing one round trip per message with one per chunk.
const SYNC_SOURCE_CHUNK = 25;
// Unknown live UIDs a Drafts reconcile looks at; Drafts folders are small.
const DRAFT_RECONCILE_MAX_UNKNOWN = 500;
// A draft save waits this long for a Drafts sync (or another save) on the
// same account before going ahead anyway, so a stuck sync can't block saving.
const DRAFT_LOCK_WAIT_MS = 30_000;

export function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function runInYieldingChunks(items, handleChunk, {
  chunkSize = SYNC_WRITE_YIELD_BATCH,
  yieldFn = yieldEventLoop,
} = {}) {
  if (!Array.isArray(items) || items.length === 0) return;
  const size = Math.max(1, Number(chunkSize) || SYNC_WRITE_YIELD_BATCH);
  for (let index = 0; index < items.length; index += size) {
    await handleChunk(items.slice(index, index + size), index);
    await yieldFn();
  }
}
const DEFAULT_SYNC_PASS_BUDGET_MS = 60_000;
const DEFAULT_SYNC_ACCOUNT_TIMEOUT_MS = 120_000;
const DEFAULT_SYNC_MAILBOX_TIMEOUT_MS = 45_000;
const DEFAULT_SYNC_MAX_MESSAGES_PER_ACCOUNT = 500;
const DEFAULT_SYNC_CONCURRENCY = 3;
const BACKLOG_DRAIN_DELAY_MS = 5_000;
const IMAP_LIST_TTL_MS = 10 * 60 * 1000;
const DEFAULT_IMAP_POOL_IDLE_MS = 8 * 60_000;
// After IMAP_SYNC_FAILED / connect failure, skip that account until this
// backoff elapses. Manual force+retryFailed bypasses it; background drain does not.
export const SYNC_FAILURE_BACKOFF_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];

const asIso = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.valueOf()) ? date.toISOString() : new Date().toISOString();
};

const cleanupError = (error) => scrubLogText(String(error?.message || error || 'Unknown mail error')).slice(0, 500);

/** Name the SQLite constraint so a skip log is enough to diagnose without a retry. */
export function sqliteConstraintReason(error) {
  const message = String(error?.message || '');
  if (/UNIQUE constraint failed: messages\.account_id, mailbox, uid/i.test(message)) {
    return 'UNIQUE messages.account_id, mailbox, uid';
  }
  if (/FOREIGN KEY constraint failed/i.test(message)) return 'FOREIGN KEY';
  if (/CHECK constraint failed: smart_category|CHECK constraint failed: messages/i.test(message)) {
    return 'CHECK smart_category';
  }
  if (/constraint failed/i.test(message)) return cleanupError(error);
  return null;
}

function skipReason(error) {
  return sqliteConstraintReason(error) || cleanupError(error);
}

function setValues(value) {
  return value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
}

function serializeAddresses(value) {
  return stringify(addressList(value));
}

function sender(value) {
  return addressList(value)[0] || { name: '', email: '' };
}

function attachmentMetadata(attachments = []) {
  return attachments.map((attachment, index) => ({
    index,
    filename: attachment.filename || 'attachment',
    contentType: attachment.contentType || 'application/octet-stream',
    size: Number(attachment.size || attachment.content?.length || 0),
    contentId: attachment.cid || attachment.contentId || null,
  }));
}

function normalizeCid(value) {
  return String(value || '').replace(/^<|>$/g, '').toLowerCase();
}

function pickParsedAttachment(parsedAttachments, index, meta) {
  const list = Array.isArray(parsedAttachments) ? parsedAttachments : [];
  const wantedCid = normalizeCid(meta?.contentId);
  if (wantedCid) {
    const byCid = list.find((item) => normalizeCid(item.cid || item.contentId) === wantedCid);
    if (byCid) return byCid;
  }
  if (Number.isInteger(index) && list[index]) return list[index];
  if (meta?.filename) {
    return list.find((item) => item.filename === meta.filename) || null;
  }
  return null;
}

function strictParsedAttachment(parsedAttachments, index, meta) {
  const picked = Array.isArray(parsedAttachments) ? parsedAttachments[index] : null;
  if (!picked) return null;
  const actual = attachmentMetadata([picked])[0];
  if (['filename', 'contentType', 'contentId'].some((key) => meta[key] != null && meta[key] !== actual[key])) return null;
  if (Number.isFinite(meta.size) && meta.size >= 0 && meta.size !== actual.size) return null;
  return picked;
}

function attachmentIdentityError() {
  return new ServiceUnavailableError('Attachment identity could not be verified against the cached message.', 'ATTACHMENT_IDENTITY_UNVERIFIED');
}

function attachmentFailureDiagnostic(error, operation) {
  const candidates = [error?.serverResponseCode, error?.code, error?.response?.attributes?.[0]?.section?.[0]?.value];
  const code = candidates.filter((value) => typeof value === 'string')
    .map((value) => value.toUpperCase().trim()).find((value) => ATTACHMENT_FAILURE_CODES.has(value)) || null;
  return {
    operation,
    responseStatus: ['NO', 'BAD'].includes(error?.responseStatus) ? error.responseStatus : null,
    code,
  };
}

export function buildImapOptions(account, credentials, config, { pooled = false } = {}) {
  const secure = Boolean(account.imap_secure);
  const poolIdleMs = Number.isSafeInteger(config.imapPoolIdleMs) ? config.imapPoolIdleMs : DEFAULT_IMAP_POOL_IDLE_MS;
  return {
    host: account.imap_host,
    port: account.imap_port,
    secure,
    // For explicit TLS, the socket is encrypted from byte one. For a cleartext
    // IMAP port, require STARTTLS before ImapFlow is allowed to authenticate.
    doSTARTTLS: secure ? undefined : true,
    auth: buildAuth(credentials, account.email, 'imap'),
    logger: false,
    // ImapFlow defaults connectionTimeout to 90s. A dead host then occupies a
    // sync worker (and, before HTTP 202, the Nginx upstream) for that long on
    // every retry. Bound handshake + greeting to the same budget as SMTP.
    connectionTimeout: Number(config.imapConnectTimeoutMs) || config.syncTimeoutMs,
    greetingTimeout: Math.min(Number(config.imapConnectTimeoutMs) || config.syncTimeoutMs, 20_000),
    socketTimeout: pooled ? Math.max(config.syncTimeoutMs, poolIdleMs + 60_000) : config.syncTimeoutMs,
    tls: { rejectUnauthorized: !config.allowInsecureTls },
    // One-shot connections log out immediately. Pooled ones keep INBOX selected
    // so ImapFlow can IDLE. Never copy REMOTE_CONTENT_PROXY_URL onto this
    // session: mailbox sync and send stay on the provider network.
    disableAutoIdle: !pooled,
  };
}

export function buildSmtpOptions(account, credentials, config) {
  const secure = Boolean(account.smtp_secure);
  return {
    host: account.smtp_host,
    port: account.smtp_port,
    secure,
    // Nodemailer can otherwise continue without STARTTLS when a server on 587
    // does not advertise it. Requiring the upgrade keeps credentials off a
    // plaintext connection for every non-implicit-TLS account.
    requireTLS: !secure,
    auth: buildAuth(credentials, account.email, 'smtp'),
    tls: { rejectUnauthorized: !config.allowInsecureTls },
    connectionTimeout: config.syncTimeoutMs,
    greetingTimeout: config.syncTimeoutMs,
    socketTimeout: config.syncTimeoutMs,
  };
}

/**
 * Compile mail through Nodemailer's documented stream transport. This avoids
 * depending on private MailComposer modules and gives SMTP and IMAP APPEND the
 * exact same RFC822 bytes.
 */
export async function compileRfc822Message(message) {
  const compiler = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
  });
  const result = await compiler.sendMail({
    ...message,
    // Mail bodies and attachment contents are values, never instructions to
    // load server-side paths or URLs.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  if (!Buffer.isBuffer(result.message)) {
    throw new Error('RFC822 compiler did not return a message buffer.');
  }
  return result.message;
}

function upstreamErrorText(error) {
  return [
    error?.code,
    error?.responseCode,
    error?.response,
    error?.serverResponseCode,
    error?.message,
  ].filter(Boolean).join(' ').toLowerCase();
}

function authenticationHelp(provider, protocol) {
  const protocolLabel = protocol.toUpperCase();
  if (provider === 'gmail') {
    return `Gmail rejected the ${protocolLabel} credentials. Use the full Google email address and a 16-character app password created after enabling 2-Step Verification.`;
  }
  if (provider === 'icloud') {
    return `iCloud rejected the ${protocolLabel} credentials. Generate an Apple app-specific password; for SMTP, use the full iCloud email address as the username.`;
  }
  if (provider === 'mailinabox') {
    return `Mail-in-a-Box rejected the ${protocolLabel} credentials. Use the full mailbox address and its mailbox or app password.`;
  }
  return `${protocolLabel} authentication was rejected. Check the username and use an app password when the provider offers one.`;
}

export function classifyMailConnectionError(error, { protocol, provider = 'custom' }) {
  const name = String(protocol || '').toLowerCase() === 'smtp' ? 'smtp' : 'imap';
  const label = name.toUpperCase();
  const text = upstreamErrorText(error);
  const authFailure = error?.authenticationFailed
    || error?.code === 'EAUTH'
    || [530, 534, 535].includes(Number(error?.responseCode))
    || /auth(?:entication)?(?:failed| error| rejected)|invalid credentials|username and password not accepted|login failed/.test(text);
  if (authFailure) {
    return { code: `${label}_AUTH_FAILED`, message: authenticationHelp(provider, name) };
  }
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code) || /getaddrinfo|name or service not known/.test(text)) {
    return { code: `${label}_DNS_FAILED`, message: `${label} server hostname could not be resolved. Check the server hostname and DNS.` };
  }
  if (error?.code === 'ECONNREFUSED' || /connection refused/.test(text)) {
    return { code: `${label}_CONNECTION_REFUSED`, message: `${label} server refused the connection. Check the hostname, port, and firewall.` };
  }
  if (['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(error?.code) || /timed?\s*out|timeout/.test(text)) {
    return { code: `${label}_TIMEOUT`, message: `${label} server did not respond in time. Check the hostname, port, firewall, and server availability.` };
  }
  if (
    ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(error?.code)
    || /certificate|self[- ]signed|tls|ssl/.test(text)
  ) {
    return { code: `${label}_TLS_FAILED`, message: `${label} TLS verification failed. Use the hostname on the server certificate and confirm its certificate chain is valid.` };
  }
  return { code: `${label}_CONNECTION_FAILED`, message: `${label} connection failed. Check the server settings and try again.` };
}

function connectionTestError(results) {
  const failures = Object.values(results).filter((result) => !result.ok);
  const code = failures.length === 1 ? failures[0].code : 'MAIL_CONNECTION_TEST_FAILED';
  const error = new ServiceUnavailableError(failures.map((failure) => failure.message).join(' '), code);
  // These sanitized details are safe for a setup UI. Raw upstream strings can
  // contain server banners or authentication context and are never returned.
  error.details = {
    protocols: Object.fromEntries(Object.entries(results).map(([protocol, result]) => [
      protocol,
      result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message },
    ])),
  };
  return error;
}

function sentAppendFailureCode(error, account) {
  if (error?.code === 'IMAP_APPEND_REJECTED') return error.code;
  const text = upstreamErrorText(error);
  if (/overquota|quota exceeded/.test(text)) return 'IMAP_APPEND_QUOTA_EXCEEDED';
  if (/toobig|too large|appendlimit/.test(text)) return 'IMAP_APPEND_TOO_LARGE';
  const classified = classifyMailConnectionError(error, { protocol: 'imap', provider: account.provider });
  return classified.code === 'IMAP_CONNECTION_FAILED' ? 'IMAP_APPEND_FAILED' : classified.code;
}

function smtpDeliverySummary(value, recipientCount, { resolved = false } = {}) {
  const total = Math.max(0, Number(recipientCount) || 0);
  const hasAccepted = Array.isArray(value?.accepted);
  const hasRejected = Array.isArray(value?.rejected);
  let acceptedCount = hasAccepted ? Math.min(total, value.accepted.length) : null;
  let rejectedCount = hasRejected ? Math.min(total, value.rejected.length) : null;

  if (acceptedCount === null && rejectedCount !== null) acceptedCount = Math.max(0, total - rejectedCount);
  if (rejectedCount === null && acceptedCount !== null) rejectedCount = Math.max(0, total - acceptedCount);
  // Some injected/custom transports do not expose SMTP recipient arrays. A
  // resolved send remains the compatibility signal that all were accepted.
  if (acceptedCount === null && rejectedCount === null) {
    acceptedCount = resolved ? total : 0;
    rejectedCount = 0;
  }

  const unconfirmedCount = Math.max(0, total - acceptedCount - rejectedCount);
  let status = 'failed';
  if (acceptedCount === 0 && rejectedCount >= total && total > 0) status = 'rejected';
  else if (acceptedCount > 0 && rejectedCount === 0 && unconfirmedCount === 0) status = 'accepted';
  else if (acceptedCount > 0) status = 'partial';
  else if (resolved) status = 'unconfirmed';

  return { status, recipientCount: total, acceptedCount, rejectedCount, unconfirmedCount };
}

function rejectedDeliveryError(delivery) {
  const allRejected = delivery.status === 'rejected';
  const error = new ServiceUnavailableError(
    allRejected
      ? 'The SMTP server rejected every recipient. Check the recipient addresses and try again.'
      : 'The SMTP server did not confirm any recipient. The message was not saved as sent.',
    allRejected ? 'SMTP_ALL_RECIPIENTS_REJECTED' : 'SMTP_DELIVERY_UNCONFIRMED',
  );
  error.details = { delivery };
  return error;
}

const MOVE_SPECIAL_USE = {
  archive: ['\\Archive', '\\All'],
  trash: ['\\Trash'],
  spam: ['\\Junk'],
  sent: ['\\Sent'],
  drafts: ['\\Drafts'],
};

const PLACEMENT_KEYS = ['isArchived', 'isTrashed', 'isSpam'];

// Retry schedule for server changes IMAP did not confirm. Retries run after an
// account's sync has already logged in, so a bad password never turns into a
// login storm; past the last attempt a change is "stuck" and waits for the
// owner (or an agent) to requeue it.
export const REMOTE_OP_MAX_ATTEMPTS = 8;
const REMOTE_OP_BASE_DELAY_MS = 60_000;
const REMOTE_OP_MAX_DELAY_MS = 60 * 60_000;
const REMOTE_OP_RETRY_BATCH = 25;

// Noticing mail moved or deleted by other clients. A UID missing from its
// mailbox is first only marked; the row changes on a later pass, after it is
// still missing at least RECONCILE_CONFIRM_MS later, so a glitchy listing can
// never empty the inbox. Each pass is bounded so it fits a sync deadline.
const RECONCILE_ROLES = new Set(['inbox', 'archive', 'trash', 'spam']);
const RECONCILE_INTERVAL_MS = 10 * 60_000;
const RECONCILE_CONFIRM_MS = 5 * 60_000;
const RECONCILE_MAX_RESOLVE = 50;
const RECONCILE_SEARCH_BATCH = 25;
const RECONCILE_MAX_FOLDERS = 12;
const RECONCILE_BUDGET_MS = 20_000;
// Most of a big mailbox vanishing at once looks like a provider problem, not
// a person tidying up: hold off and log instead of acting.
const RECONCILE_MASS_MIN = 200;
const RECONCILE_MASS_SHARE = 0.9;

/** The folder role a found message takes on, or null to leave it alone. */
const SPECIAL_USE_ROLES = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Drafts': 'drafts',
  '\\Trash': 'trash',
  '\\Junk': 'spam',
  '\\Archive': 'archive',
  '\\All': 'archive',
};

export function reconcileRole(path, folders, descriptors) {
  const known = descriptors.find((descriptor) => descriptor.mailbox === path);
  const special = String(folders.find((folder) => folder.path === path)?.specialUse || '');
  const role = known?.role
    || SPECIAL_USE_ROLES[special]
    || (path.toUpperCase() === 'INBOX' ? 'inbox' : folderForMailbox(path));
  if (role === 'sent' || role === 'drafts') return null;
  // A custom folder (Receipts, a Gmail label) is "filed away": Archive.
  if (role === 'inbox' && path.toUpperCase() !== 'INBOX' && !known) return 'archive';
  return role;
}

export function remoteOpDelayMs(attempt) {
  const step = Math.max(0, Number(attempt) || 0);
  return Math.min(REMOTE_OP_MAX_DELAY_MS, REMOTE_OP_BASE_DELAY_MS * (2 ** step));
}

/** Which server-visible parts of a message a state change touches. */
export function remoteOpFields(state) {
  const fields = [];
  if (state?.isRead !== undefined) fields.push('read');
  if (state?.isStarred !== undefined) fields.push('starred');
  if (PLACEMENT_KEYS.some((key) => state?.[key] !== undefined)) fields.push('placement');
  return fields;
}

/**
 * Rebuild the state change for a retry from the message as it is now. A retry
 * pushes the latest local state (archive then unarchive retries as "inbox"),
 * so replaying a change is idempotent.
 */
export function remoteOpState(fields, message) {
  const state = {};
  if (fields.includes('read')) state.isRead = Boolean(message.isRead);
  if (fields.includes('starred')) state.isStarred = Boolean(message.isStarred);
  if (fields.includes('placement')) state.isArchived = Boolean(message.isArchived);
  return state;
}

/**
 * Where the server copy should live after a placement change. The server
 * follows the message's resulting local placement, so undoing an archive,
 * trash or spam (a `false` value) moves the message back instead of only
 * clearing a local flag. Trash and Junk win over Archive because older spam
 * actions also set the archive flag.
 */
export function remotePlacement(state, message) {
  if (!PLACEMENT_KEYS.some((key) => state[key] !== undefined)) return null;
  if (message?.isTrashed) return 'trash';
  if (message?.isSpam) return 'spam';
  if (message?.isArchived) return 'archive';
  if (message?.isDraft) return 'drafts';
  if (message?.isSent) return 'sent';
  return 'inbox';
}

export function specialUseDestination(folders, action) {
  // RFC 3501 makes INBOX mandatory, so restoring never depends on SPECIAL-USE.
  if (action === 'inbox') {
    return folders.find((folder) => String(folder.specialUse || '') === '\\Inbox')?.path || 'INBOX';
  }
  const choices = MOVE_SPECIAL_USE[action] || [];
  return folders.find((folder) => choices.includes(String(folder.specialUse || '')))?.path || null;
}

function isAllMailFolder(folders, path) {
  return folders.some((folder) => folder.path === path && String(folder.specialUse || '') === '\\All');
}

function mappedUid(moveResult, sourceUid) {
  const value = moveResult?.uidMap instanceof Map ? moveResult.uidMap.get(sourceUid) : null;
  const uid = Number(value);
  return Number.isSafeInteger(uid) && uid > 0 ? uid : null;
}

const SYNC_FOLDER_FALLBACKS = {
  inbox: ['inbox'],
  sent: ['sent', 'sent mail', 'sent items', 'sent messages'],
  drafts: ['drafts', 'draft'],
  archive: ['archive', 'archives'],
  all: ['all mail', 'all messages'],
  trash: ['trash', 'bin', 'deleted items', 'deleted messages'],
  spam: ['spam', 'junk', 'junk email', 'bulk mail'],
};

function normalizedFolderName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function hasSpecialUse(folder, values) {
  return values.includes(String(folder?.specialUse || ''));
}

function conventionalFolder(folders, names) {
  return folders.find((folder) => {
    const name = normalizedFolderName(folder.name);
    const path = normalizedFolderName(folder.path);
    return names.includes(name) || names.includes(path);
  }) || null;
}

/**
 * Pick only portable/special-use folders. The `\\All` fallback lets Gmail
 * installations surface archived mail when no separate `\\Archive` exists.
 */
export function discoverSyncMailboxes(folders) {
  const inbox = folders.find((folder) => hasSpecialUse(folder, ['\\Inbox']))
    || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.inbox);
  const sent = folders.find((folder) => hasSpecialUse(folder, ['\\Sent']))
    || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.sent);
  let archive = folders.find((folder) => hasSpecialUse(folder, ['\\Archive']))
    || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.archive);
  let allMailMirror = false;
  if (!archive) {
    archive = folders.find((folder) => hasSpecialUse(folder, ['\\All']))
      || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.all);
    allMailMirror = Boolean(archive);
  }
  const trash = folders.find((folder) => hasSpecialUse(folder, ['\\Trash']))
    || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.trash);
  const spam = folders.find((folder) => hasSpecialUse(folder, ['\\Junk']))
    || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.spam);
  const drafts = folders.find((folder) => hasSpecialUse(folder, ['\\Drafts']))
    || conventionalFolder(folders, SYNC_FOLDER_FALLBACKS.drafts);

  const candidates = [
    { role: 'inbox', mailbox: inbox?.path || 'INBOX', allMailMirror: false },
    sent && { role: 'sent', mailbox: sent.path, allMailMirror: false },
    // Drafts are imported before All Mail so a Gmail mirror copy does not
    // become the canonical row and hide the real Drafts mailbox.
    drafts && { role: 'drafts', mailbox: drafts.path, allMailMirror: false },
    archive && { role: 'archive', mailbox: archive.path, allMailMirror },
    trash && { role: 'trash', mailbox: trash.path, allMailMirror: false },
    spam && { role: 'spam', mailbox: spam.path, allMailMirror: false },
  ].filter(Boolean);

  const seen = new Set();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.mailbox)) return false;
    seen.add(candidate.mailbox);
    return true;
  });
}

function folderIsNoSelect(folder) {
  const flags = folder?.flags;
  if (flags && typeof flags.has === 'function' && (flags.has('\\Noselect') || flags.has('\\NonExistent'))) return true;
  return ['\\Noselect', '\\NonExistent'].includes(String(folder?.specialUse || ''));
}

/**
 * Special-use folders first, then every selectable mailbox the provider lists.
 * Deep search uses this so custom folders (Receipts, Lists) are not skipped.
 */
export function discoverSearchMailboxes(folders) {
  const list = Array.isArray(folders) ? folders.filter(Boolean) : [];
  const special = discoverSyncMailboxes(list);
  const seen = new Set(special.map((item) => item.mailbox));
  const extra = [];
  for (const folder of list) {
    const mailbox = folder.path || folder.name;
    if (!mailbox || seen.has(mailbox) || folderIsNoSelect(folder)) continue;
    extra.push({
      role: folderForMailbox(mailbox),
      mailbox,
      allMailMirror: false,
    });
    seen.add(mailbox);
  }
  return [...special, ...extra];
}

const ATTACHMENT_LOOKUP_SKIP_ROLES = new Set(['sent', 'drafts']);

/**
 * Folders to search when a stored UID is gone: the same mailbox first, then
 * All Mail (`\\All`), then every other selectable folder. Never Sent or Drafts.
 */
export function attachmentLookupMailboxes(folders, storedMailbox) {
  const list = Array.isArray(folders) ? folders.filter(Boolean) : [];
  const descriptors = discoverSearchMailboxes(list)
    .filter((item) => !ATTACHMENT_LOOKUP_SKIP_ROLES.has(item.role));
  const allMail = list.find((folder) => hasSpecialUse(folder, ['\\All']))?.path
    || descriptors.find((item) => item.allMailMirror)?.mailbox
    || null;
  const ordered = [];
  const seen = new Set();
  const add = (mailbox) => {
    if (!mailbox || seen.has(mailbox)) return;
    seen.add(mailbox);
    ordered.push(mailbox);
  };
  add(storedMailbox);
  add(allMail);
  for (const item of descriptors) add(item.mailbox);
  return ordered.slice(0, RECONCILE_MAX_FOLDERS);
}

/**
 * The stored UID is gone (archived or filed). Find the same RFC Message-ID in
 * another folder. Read-only: the caller fetches from the new location without
 * changing local rows, flags, or the analyzed queue.
 */
async function locateMovedAttachment(client, message) {
  const rfcId = normalizeMessageIds(message.messageId)[0];
  if (!rfcId || typeof client?.list !== 'function' || typeof client?.search !== 'function') return null;
  let folders;
  try {
    folders = await client.list();
  } catch {
    return null;
  }
  for (const mailbox of attachmentLookupMailboxes(folders, message.mailbox || 'INBOX')) {
    let folderLock;
    try {
      folderLock = await client.getMailboxLock(mailbox, { readOnly: true });
      const uids = await client.search({ header: { 'message-id': rfcId } }, { uid: true });
      const live = Array.isArray(uids)
        ? [...new Set(uids.map(Number).filter((uid) => Number.isSafeInteger(uid) && uid > 0))]
        : [];
      if (!live.length) {
        folderLock.release();
        continue;
      }
      const byId = new Map();
      const record = (id, uid) => {
        if (!id) return;
        byId.set(id, byId.has(id) ? null : uid);
      };
      if (typeof client.fetch === 'function') {
        for await (const item of client.fetch(live.join(','), { uid: true, envelope: true }, { uid: true })) {
          record(normalizeMessageIds(item.envelope?.messageId)[0], Number(item.uid));
        }
      } else {
        for (const uid of live) {
          const item = await client.fetchOne(uid, { uid: true, envelope: true }, { uid: true });
          record(normalizeMessageIds(item?.envelope?.messageId)[0], uid);
        }
      }
      const uid = byId.get(rfcId);
      if (Number.isSafeInteger(uid) && uid > 0) return { mailbox, uid, lock: folderLock };
      folderLock.release();
    } catch {
      folderLock?.release();
    }
  }
  return null;
}

export function delay(ms, abort) {
  const wait = Math.max(0, Number(ms) || 0);
  if (!wait) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, wait);
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    if (abort?.aborted) {
      finish();
      return;
    }
    abort?.addEventListener?.('abort', finish, { once: true });
  });
}

function defaultScheduleTimeout(ms, fn) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

const SYNC_TIMEOUT_CODES = new Set(['IMAP_SYNC_TIMEOUT', 'IMAP_MAILBOX_TIMEOUT']);

function isFailedSyncResult(item) {
  return item?.status === 'failed' && !item?.coolingDown;
}

function summarizeSyncResults(results) {
  const list = Array.isArray(results) ? results : results ? [results] : [];
  const failed = list.filter(isFailedSyncResult).length;
  return {
    accounts: list.length,
    imported: list.reduce((sum, item) => sum + (Number(item?.imported) || 0), 0),
    ok: list.filter((item) => !isFailedSyncResult(item) && !item?.coolingDown).length,
    failed,
    timedOut: list.filter((item) => isFailedSyncResult(item) && SYNC_TIMEOUT_CODES.has(item?.error)).length,
    remaining: list.reduce((sum, item) => sum + (Number(item?.remaining) || 0), 0),
    status: list.some((item) => item?.status === 'failed')
      ? (list.some((item) => item?.status !== 'failed') ? 'partial' : 'failed')
      : (list.some((item) => item?.status === 'partial') ? 'partial' : 'ok'),
  };
}

function syncJobDurationMs(job) {
  const started = Date.parse(job?.startedAt);
  return Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
}

export function createMailService({
  config,
  repos,
  logger,
  metering = null,
  ImapClient = ImapFlow,
  createSmtpTransport = (options) => nodemailer.createTransport(options),
  compileMessage = compileRfc822Message,
  createMessageId = () => `<${randomUUID()}@amail.local>`,
  scheduleTimeout = defaultScheduleTimeout,
  attachmentFetcher = null,
  events = null,
}) {
  if (config.draftAttachmentUrlAuth === null) {
    logger.warn('AMAIL_DRAFT_ATTACHMENT_URL_AUTH is not valid JSON; no auth headers will be sent for attachment URLs');
  }
  const draftAttachmentFetcher = attachmentFetcher || createDraftAttachmentFetcher({
    allowHosts: config.draftAttachmentUrlHosts || [],
    authHeaders: config.draftAttachmentUrlAuth || {},
    timeoutMs: config.draftAttachmentFetchTimeoutMs,
    logger,
  });
  // Lifecycle events (message.received / .sent / .analyzed). The harness passes
  // one emitter per runtime; a mail service built on its own makes its own.
  const messageEvents = events || createMessageEvents({ repos, config, logger });
  const ingest = createSyncIngest({
    config,
    logger,
    onStamp: (stamp) => repos.changes?.applyRemote?.(stamp),
    // The worker has its own database connection, so rows it creates are
    // announced here, on the thread the event subscribers live on.
    onWrites: (writes) => {
      for (const write of writes) repos.messageWrites?.publish?.(write);
    },
  });
  const failedImapClients = new WeakSet();
  const newImapClient = (account, credentials, { pooled = false } = {}) => {
    const client = new ImapClient(buildImapOptions(account, credentials, config, { pooled }));
    const invalidate = () => {
      failedImapClients.add(client);
      const entry = imapPool.get(account.id);
      // A late event from an evicted socket must not invalidate its replacement.
      if (entry?.client === client) {
        entry.usable = false;
        clearPoolTimer(entry);
      }
    };
    // IMAP can emit errors while idle or after a command promise has settled.
    // Keep this listener for the socket's entire lifetime, including logout:
    // an unhandled EventEmitter error terminates the whole HTTP/MCP process.
    client.on?.('error', (error) => {
      invalidate();
      logger.warn({
        accountId: account.id,
        code: classifyMailConnectionError(error, { protocol: 'imap', provider: account.provider }).code,
      }, 'IMAP connection became unavailable');
    });
    client.on?.('close', invalidate);
    return client;
  };
  const newSmtpTransport = (account, credentials) => createSmtpTransport(buildSmtpOptions(account, credentials, config));
  const attachmentCache = new Map();
  const attachmentFetches = new Map();
  const imapPool = new Map();
  // Draft saves and Drafts-mailbox syncs on one account take turns. Without
  // this a sync can delete a draft row mid-save, or import the new copy as a
  // second draft, and two saves of one draft both APPEND and leave a duplicate.
  const draftLocks = new Map();
  async function withDraftLock(accountId, fn) {
    const previous = draftLocks.get(accountId) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    draftLocks.set(accountId, tail);
    let timer;
    const waited = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), DRAFT_LOCK_WAIT_MS);
      timer.unref?.();
    });
    const outcome = await Promise.race([previous.then(() => 'ready'), waited]);
    clearTimeout(timer);
    if (outcome === 'timeout') logger.warn({ accountId }, 'Draft lock wait timed out; continuing');
    try {
      return await fn();
    } finally {
      release();
      if (draftLocks.get(accountId) === tail) draftLocks.delete(accountId);
    }
  }
  const accountGenerations = new Map();
  let searchGeneration = 0;
  let activeSearchAbort = null;
  let searchChain = Promise.resolve();
  const accountGeneration = (accountId) => accountGenerations.get(accountId) || 0;
  const assertAccountGeneration = (accountId, generation) => {
    if (accountGeneration(accountId) !== generation) {
      throw new ServiceUnavailableError('Mail account settings changed; start a new connection.', 'ACCOUNT_SETTINGS_CHANGED');
    }
  };
  const poolIdleMs = Number.isSafeInteger(config.imapPoolIdleMs) ? config.imapPoolIdleMs : DEFAULT_IMAP_POOL_IDLE_MS;
  // Once a mailbox has spent this long importing, it stops after the current
  // page and reports `remaining`; the rest drains on following passes.
  const passBudgetMs = Number.isSafeInteger(config.syncPassBudgetMs) ? config.syncPassBudgetMs : DEFAULT_SYNC_PASS_BUDGET_MS;
  const syncConcurrency = Number.isSafeInteger(config.syncConcurrency) && config.syncConcurrency > 0
    ? config.syncConcurrency
    : DEFAULT_SYNC_CONCURRENCY;
  const inboxProbeTimers = new Map();
  const inboxProbeInFlight = new Map();
  const inboxFollowUp = new Set();
  const probeWaiters = [];
  let probeSlots = 0;
  let closed = false;
  let drainTimer = null;
  const accountCooldown = new Map();
  const jobBoard = createSyncJobBoard();
  const mailboxTimeoutMs = Number.isSafeInteger(config.syncMailboxTimeoutMs)
    ? config.syncMailboxTimeoutMs
    : DEFAULT_SYNC_MAILBOX_TIMEOUT_MS;
  const maxMessagesPerAccount = Number.isSafeInteger(config.syncMaxMessagesPerAccount)
    ? config.syncMaxMessagesPerAccount
    : DEFAULT_SYNC_MAX_MESSAGES_PER_ACCOUNT;

  function cooldownEntry(accountId) {
    return accountCooldown.get(accountId) || null;
  }

  function accountIsCoolingDown(accountId) {
    const entry = cooldownEntry(accountId);
    return Boolean(entry && Date.now() < entry.until);
  }

  function noteSyncSuccess(accountId) {
    accountCooldown.delete(accountId);
  }

  function noteSyncFailure(accountId, error) {
    if (error?.code === 'ACCOUNT_SETTINGS_CHANGED') return;
    const prev = cooldownEntry(accountId);
    const failures = (prev?.failures || 0) + 1;
    const delay = SYNC_FAILURE_BACKOFF_MS[Math.min(failures - 1, SYNC_FAILURE_BACKOFF_MS.length - 1)];
    const jitter = Math.floor(delay * 0.2 * Math.random());
    accountCooldown.set(accountId, {
      until: Date.now() + delay + jitter,
      failures,
      lastError: error?.code || 'IMAP_SYNC_FAILED',
    });
  }

  function cooldownSkipResult(accountId, { mailbox } = {}) {
    const entry = cooldownEntry(accountId);
    const singleMailbox = typeof mailbox === 'string' && mailbox.trim() && mailbox.trim().toLowerCase() !== 'inbox';
    return {
      accountId,
      ...(singleMailbox ? { mailbox: mailbox.trim() } : {}),
      skipped: true,
      coolingDown: true,
      coolingDownUntil: entry ? new Date(entry.until).toISOString() : null,
      reason: 'IMAP recently failed; waiting to retry.',
      error: entry?.lastError || 'IMAP_SYNC_FAILED',
      status: 'skipped',
      mailboxes: [],
    };
  }

  function clearPoolTimer(entry) {
    if (entry?.closeTimer) {
      clearTimeout(entry.closeTimer);
      entry.closeTimer = null;
    }
  }

  // LOGOUT queues behind a stuck FETCH/IDLE. Destroy the socket so the
  // abandoned command rejects and the mailbox lock's finally can run.
  function abortPooledImap(accountId, generation = null) {
    const entry = imapPool.get(accountId);
    if (!entry) return false;
    if (generation != null && entry.generation !== generation) return false;
    imapPool.delete(accountId);
    clearPoolTimer(entry);
    entry.usable = false;
    try { entry.client.close?.(); } catch { /* Already closed. */ }
    return true;
  }

  function withImapDeadline(ms, promise, onTimeout, { code, message }) {
    if (!(Number(ms) > 0)) return promise;
    let cancel = () => {};
    const deadline = new Promise((_, reject) => {
      cancel = scheduleTimeout(ms, () => {
        try { onTimeout?.(); } catch { /* Best-effort abort. */ }
        reject(new ServiceUnavailableError(message, code));
      });
    });
    promise.catch(() => {});
    return Promise.race([promise, deadline]).finally(() => {
      try { cancel?.(); } catch { /* ignore */ }
    });
  }

  async function evictPoolEntry(accountId) {
    const entry = imapPool.get(accountId);
    if (!entry) return;
    imapPool.delete(accountId);
    clearPoolTimer(entry);
    entry.usable = false;
    try {
      entry.client.off?.('exists', entry.onExists);
    } catch {
      // EventEmitter.off is best-effort on fakes.
    }
    await entry.client.logout().catch(() => {});
  }

  const poolConnecting = new Map();

  async function acquirePooledClient(account, credentials) {
    const generation = accountGeneration(account.id);
    // Callers that arrive while the session is still connecting (a thread-wide
    // action fans out one call per message) share that one attempt, including
    // its failure: retrying a rejected login once per waiter is how accounts
    // get locked out.
    const pending = poolConnecting.get(account.id);
    if (pending) await pending;
    assertAccountGeneration(account.id, generation);
    const existing = imapPool.get(account.id);
    if (existing?.usable) {
      existing.refs += 1;
      existing.lastUsed = Date.now();
      clearPoolTimer(existing);
      return existing;
    }
    const connecting = openPooledClient(account, credentials, existing, generation);
    poolConnecting.set(account.id, connecting);
    notifySyncFlight();
    try {
      return await connecting;
    } finally {
      if (poolConnecting.get(account.id) === connecting) poolConnecting.delete(account.id);
      notifySyncFlight();
    }
  }

  async function openPooledClient(account, credentials, existing, generation) {
    if (existing) await evictPoolEntry(account.id);
    assertAccountGeneration(account.id, generation);
    const client = newImapClient(account, credentials, { pooled: true });
    try {
      await client.connect();
      assertAccountGeneration(account.id, generation);
      if (failedImapClients.has(client)) throw new Error('IMAP connection closed during setup');
      // Unknown capabilities still try IDLE. A server that lists its
      // capabilities and omits IDLE stays on the UIDNEXT probe.
      if (!imapAutoIdleEnabled({ pooled: true, capabilities: client.capabilities })) {
        // ImapFlow reads this off the options object, not a later own-property.
        if (client.options) client.options.disableAutoIdle = true;
      }
    } catch (error) {
      // A failed connection never enters the pool; close any partially opened
      // socket while retaining its error listener for late teardown events.
      try { client.close?.(); } catch { /* Already closed. */ }
      throw error;
    }
    const entry = {
      client,
      account,
      credentials,
      generation,
      refs: 1,
      usable: true,
      folders: null,
      foldersAt: 0,
      lastUsed: Date.now(),
      closeTimer: null,
      onExists: null,
    };
    entry.onExists = () => {
      if (!entry.usable) return;
      // A wake during a command must not be dropped: EXISTS is not repeated
      // for the same count, and the sync floor must not swallow it.
      entry.idlePending = true;
      if (entry.refs > 0) return;
      scheduleInboxProbe(account.id);
    };
    client.on?.('exists', entry.onExists);
    imapPool.set(account.id, entry);
    return entry;
  }

  function releasePooledClient(accountId) {
    const entry = imapPool.get(accountId);
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0) return;
    entry.lastUsed = Date.now();
    if (entry.idlePending) {
      entry.idlePending = false;
      scheduleInboxProbe(accountId);
    }
    if (poolIdleMs <= 0) {
      void evictPoolEntry(accountId);
      return;
    }
    const inbox = entry.folders?.find((folder) => String(folder.specialUse || '') === '\\Inbox')?.path
      || entry.folders?.find((folder) => String(folder.path || '').toLowerCase() === 'inbox')?.path
      || 'INBOX';
    if (typeof entry.client.mailboxOpen === 'function') {
      entry.client.mailboxOpen(inbox).catch(() => {});
    }
    clearPoolTimer(entry);
    entry.closeTimer = setTimeout(() => {
      void evictPoolEntry(accountId);
    }, poolIdleMs);
    entry.closeTimer.unref?.();
  }

  async function pooledList(entry) {
    if (entry.folders && Date.now() - entry.foldersAt < IMAP_LIST_TTL_MS) return entry.folders;
    entry.folders = await entry.client.list();
    entry.foldersAt = Date.now();
    return entry.folders;
  }

  function cachedAttachment(key) {
    const entry = attachmentCache.get(key);
    if (!entry) return null;
    if (entry.expires < Date.now()) {
      attachmentCache.delete(key);
      return null;
    }
    return entry.value;
  }

  function rememberAttachment(key, value) {
    if (attachmentCache.size >= 24) {
      const oldest = attachmentCache.keys().next().value;
      attachmentCache.delete(oldest);
    }
    attachmentCache.set(key, { value, expires: Date.now() + 60_000 });
  }

  function accountAndCredentials(accountId) {
    const account = repos.accounts.getRaw(accountId);
    if (!account) throw new NotFoundError('Mail account not found.');
    return { account, credentials: decryptJson(account.credential_ciphertext, config.credentialKey) };
  }

  function assertImapWritesAllowed(accountId) {
    const account = repos.accounts.getRaw(accountId);
    if (!account) throw new NotFoundError('Mail account not found.');
    const email = String(account.email || '').trim().toLowerCase();
    if (!email) throw new ValidationError('Cannot verify the account identity for an IMAP write.');
    if ((config.imapWriteProtectedAccounts || []).includes(email)) {
      throw new ValidationError('IMAP writes are disabled for this protected mail account.');
    }
  }

  function resolveThread({ accountId, subject, inReplyTo, references, threadId }) {
    if (threadId) {
      const direct = repos.threads.get(threadId);
      if (direct?.accountId === accountId) return direct;
    }
    const candidates = [inReplyTo, ...[...references].reverse()].filter(Boolean);
    for (const messageId of candidates) {
      const parent = repos.messages.findByRfcId(accountId, messageId);
      if (parent?.threadId) return repos.threads.get(parent.threadId);
    }
    const normalizedSubject = normalizeSubject(subject);
    // Subject matching is only a fallback for replies whose parent is not
    // stored locally. Applied to every message it merges unrelated mail that
    // shares a subject (form notifications, alerts, "Quote request") into one
    // ever-growing conversation.
    const looksLikeReply = hasReplyPrefix(subject) || Boolean(inReplyTo) || candidates.length > 0;
    if (normalizedSubject && looksLikeReply) {
      const existing = repos.threads.findBySubject(accountId, normalizedSubject);
      if (existing) return existing;
    }
    return repos.threads.create({
      account_id: accountId,
      subject: subject || '(no subject)',
      normalized_subject: normalizedSubject,
      latest_at: new Date().toISOString(),
    });
  }

  async function ingestImapMessage({ account, mailbox, role, allMailMirror = false, message, generation }) {
    if (!message.source) return null;
    const parsed = await simpleParser(message.source);
    assertAccountGeneration(account.id, generation);
    return importPayload({ account, mailbox, role, allMailMirror, message, parsed });
  }

  /**
   * Row for a parsed message. parsed is mailparser's shape. attachmentsJson
   * overrides the attachment list (a partial import lists BODYSTRUCTURE
   * parts, since the files themselves were never downloaded).
   */
  function importPayload({ account, mailbox, role, allMailMirror = false, message, parsed, attachmentsJson = null }) {
    const envelope = message.envelope || {};
    const messageId = parsed.messageId || envelope.messageId || null;
    const references = normalizeMessageIds(parsed.references || envelope.references);
    const inReplyTo = normalizeMessageIds(parsed.inReplyTo || envelope.inReplyTo)[0] || null;
    const subject = parsed.subject || envelope.subject || '(no subject)';
    const parsedFrom = parsed.from || envelope.from;
    const parsedTo = parsed.to || envelope.to;
    const parsedCc = parsed.cc || envelope.cc;
    const parsedBcc = parsed.bcc || envelope.bcc;
    const flags = new Set(setValues(message.flags));
    const labels = setValues(message.labels).map(String);
    const mailboxRole = role || folderForMailbox(mailbox);
    const isSent = mailboxRole === 'sent';
    const isDraft = mailboxRole === 'drafts';
    const sanitized = parsed.html
      ? sanitizeEmailHtml(parsed.html)
      : sanitizeEmailHtml(toSafeHtmlFromText(parsed.text || ''));
    const plainText = parsed.text || textSnippet(parsed.html || '');
    // Gmail's \All mirror contains copies of inbox/sent messages. Inbox and Sent
    // are synchronized first, so retain their canonical local placement instead
    // of turning those copies into duplicate archived conversations.
    if (allMailMirror && messageId) {
      const existing = repos.messages.findByRfcId(account.id, messageId);
      if (existing && existing.mailbox !== mailbox) return null;
    }
    const thread = resolveThread({ accountId: account.id, subject, inReplyTo, references });
    const receivedAt = asIso(message.internalDate || parsed.date || envelope.date);
    // What the receiving server concluded about the sender. Sent mail and
    // drafts never passed through it, so they carry no verdict.
    const authentication = isSent || isDraft ? {} : authenticationColumns({
      headerLines: parsed.headerLines,
      fromEmail: sender(parsedFrom).email,
      trustedIds: resolveTrustedAuthservIds(account, config),
    });

    return {
      ...authentication,
      account_id: account.id,
      thread_id: thread.id,
      mailbox,
      uid: Number.isInteger(message.uid) ? message.uid : null,
      rfc_message_id: messageId,
      in_reply_to: inReplyTo,
      references_json: stringify(references),
      subject,
      from_name: sender(parsedFrom).name,
      from_email: sender(parsedFrom).email,
      to_json: serializeAddresses(parsedTo),
      cc_json: serializeAddresses(parsedCc),
      bcc_json: serializeAddresses(parsedBcc),
      reply_to_json: stringify(addressList(parsed.replyTo || envelope.replyTo), null),
      sent_at: asIso(parsed.date || envelope.date || message.internalDate),
      received_at: receivedAt,
      html_body: sanitized.html,
      text_body: plainText,
      snippet: textSnippet(plainText || parsed.html),
      attachments_json: attachmentsJson ?? stringify(attachmentMetadata(parsed.attachments)),
      labels_json: stringify(labels),
      is_read: flags.has('\\Seen') ? 1 : 0,
      is_starred: flags.has('\\Flagged') ? 1 : 0,
      is_archived: mailboxRole === 'archive' ? 1 : 0,
      is_trashed: mailboxRole === 'trash' ? 1 : 0,
      is_spam: mailboxRole === 'spam' ? 1 : 0,
      snoozed_until: null,
      is_sent: isSent ? 1 : 0,
      is_draft: isDraft ? 1 : 0,
      source_imported: 1,
    };
  }

  function envelopeSearchPayload({ account, mailbox, role, allMailMirror = false, message }) {
    const envelope = message.envelope || {};
    const messageId = envelope.messageId || null;
    const references = normalizeMessageIds(envelope.references);
    const inReplyTo = normalizeMessageIds(envelope.inReplyTo)[0] || null;
    const subject = envelope.subject || '(no subject)';
    const flags = new Set(setValues(message.flags));
    const labels = setValues(message.labels).map(String);
    const mailboxRole = role || folderForMailbox(mailbox);
    const isSent = mailboxRole === 'sent';
    const isDraft = mailboxRole === 'drafts';
    if (allMailMirror && messageId) {
      const existing = repos.messages.findByRfcId(account.id, messageId);
      if (existing && existing.mailbox !== mailbox) return null;
    }
    const existingUid = Number.isInteger(message.uid)
      ? repos.messages.findByUid?.(account.id, mailbox, message.uid)
      : null;
    if (existingUid?.sourceImported) return null;
    const thread = existingUid
      ? repos.threads.get(existingUid.threadId)
      : resolveThread({ accountId: account.id, subject, inReplyTo, references });
    const receivedAt = asIso(message.internalDate || envelope.date);
    return {
      account_id: account.id,
      thread_id: thread.id,
      mailbox,
      uid: Number.isInteger(message.uid) ? message.uid : null,
      rfc_message_id: messageId,
      in_reply_to: inReplyTo,
      references_json: stringify(references),
      subject,
      from_name: sender(envelope.from).name,
      from_email: sender(envelope.from).email,
      to_json: serializeAddresses(envelope.to),
      cc_json: serializeAddresses(envelope.cc),
      bcc_json: serializeAddresses(envelope.bcc),
      reply_to_json: stringify(addressList(envelope.replyTo), null),
      sent_at: asIso(envelope.date || message.internalDate),
      received_at: receivedAt,
      html_body: '',
      text_body: '',
      snippet: textSnippet(subject),
      // Real types, part numbers and size estimates from BODYSTRUCTURE, so the
      // list is right before the message is opened and each file downloads
      // by its part.
      attachments_json: stringify(partialAttachmentMetadata(message.bodyStructure)),
      labels_json: stringify(labels),
      is_read: flags.has('\\Seen') ? 1 : 0,
      is_starred: flags.has('\\Flagged') ? 1 : 0,
      is_archived: mailboxRole === 'archive' ? 1 : 0,
      is_trashed: mailboxRole === 'trash' ? 1 : 0,
      is_spam: mailboxRole === 'spam' ? 1 : 0,
      snoozed_until: null,
      is_sent: isSent ? 1 : 0,
      is_draft: isDraft ? 1 : 0,
      source_imported: 0,
    };
  }

  /** Attachment rows for a message known only by its BODYSTRUCTURE. */
  function partialAttachmentMetadata(bodyStructure) {
    return bodyStructureAttachments(bodyStructure).map((item, index) => ({
      index,
      filename: item.filename,
      contentType: item.contentType,
      size: item.estimatedSize,
      contentId: item.contentId,
      // Where the file lives on the server, for a download of that part alone.
      part: item.part,
      encoding: item.encoding,
      encodedSize: item.encodedSize,
    }));
  }

  /**
   * Import a message too large to download whole: its headers, the first
   * plain and HTML body parts (up to 1 MiB each) and the attachment list
   * from BODYSTRUCTURE, with each file's part number. The row reads like any
   * other message, and fetchAttachment downloads one part on demand. Uses
   * BODY.PEEK only; the caller holds the mailbox lock. Never call it while a
   * FETCH on the same client is still streaming. Returns null when the
   * server did not return the message, false for a mirror duplicate.
   */
  async function partialImportPayload({ account, client, mailbox, role, allMailMirror = false, uid, generation }) {
    const meta = await client.fetchOne(uid, {
      uid: true,
      envelope: true,
      flags: true,
      labels: true,
      internalDate: true,
      size: true,
      bodyStructure: true,
      headers: true,
    }, { uid: true });
    if (!meta?.envelope || !meta.bodyStructure || Number(meta.uid) !== Number(uid)) return null;
    let headers = {};
    if (Buffer.isBuffer(meta.headers) && meta.headers.length) {
      try {
        headers = await simpleParser(Buffer.concat([meta.headers, Buffer.from('\r\n\r\n')]));
      } catch {
        headers = {};
      }
    }
    const bodies = {};
    let bodyMissing = false;
    const textParts = bodyStructureTextParts(meta.bodyStructure);
    for (const key of ['text', 'html']) {
      const found = textParts[key];
      if (!found) continue;
      try {
        const downloaded = await downloadPart(client, uid, found.part, PARTIAL_TEXT_MAX_BYTES);
        if (downloaded) bodies[key] = downloaded.body.toString('utf8');
        else bodyMissing = true;
      } catch (error) {
        bodyMissing = true;
        logger.warn({ accountId: account.id, mailbox, uid, part: key, ...attachmentFailureDiagnostic(error, 'download_text') }, 'Could not download a body part of a large message');
      }
    }
    assertAccountGeneration(account.id, generation);
    const parsed = {
      messageId: headers.messageId,
      references: headers.references,
      inReplyTo: headers.inReplyTo,
      subject: headers.subject,
      from: headers.from,
      to: headers.to,
      cc: headers.cc,
      bcc: headers.bcc,
      replyTo: headers.replyTo,
      date: headers.date,
      headerLines: headers.headerLines || [],
      text: bodies.text || '',
      html: bodies.html || '',
      attachments: [],
    };
    // false: a Gmail All Mail copy of mail aMail already holds elsewhere.
    const payload = importPayload({
      account,
      mailbox,
      role,
      allMailMirror,
      message: meta,
      parsed,
      attachmentsJson: stringify(partialAttachmentMetadata(meta.bodyStructure)),
    });
    if (!payload) return false;
    // A body part the server advertised but did not deliver keeps the row
    // incomplete: it stays out of the analysis queue, and opening it or
    // repair_incomplete_messages tries again instead of keeping it empty.
    if (bodyMissing) payload.source_imported = 0;
    return payload;
  }

  /**
   * Download one decoded body part. Returns { body, truncated }: imapflow
   * stops quietly at maxBytes, so ask for one byte more to tell a file that
   * is exactly the limit from one that was cut.
   */
  async function downloadPart(client, uid, part, maxBytes) {
    const result = await client.download(uid, part, { uid: true, maxBytes: maxBytes + 1 });
    const content = result?.content;
    if (!content) return null;
    const chunks = [];
    let total = 0;
    let truncated = false;
    for await (const chunk of content) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buffer.length > maxBytes) {
        chunks.push(buffer.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        content.destroy?.();
        break;
      }
      chunks.push(buffer);
      total += buffer.length;
    }
    return { body: Buffer.concat(chunks, total), truncated };
  }

  async function syncMailbox({ account, client, descriptor, limit, generation, mode = 'incremental', statusPreview = null, messageBudget = null }) {
    const { mailbox, role, allMailMirror = false } = descriptor;
    const maxMessageBytes = Number.isSafeInteger(config.syncMaxMessageBytes)
      ? config.syncMaxMessageBytes
      : DEFAULT_SYNC_MAX_MESSAGE_BYTES;
    let lock;
    let imported = 0;
    let skippedTooLarge = 0;
    let skippedUnavailable = 0;
    let skippedFailed = 0;
    let importedPartial = 0;
    const oversizedUids = [];
    const previousSync = repos.sync.get(account.id, mailbox);
    let lastUid = previousSync?.last_uid || 0;
    let uidValidity = null;
    let uidValidityChanged = false;
    let remaining = 0;
    const pendingWrites = [];

    const persistChunk = (payloads) => {
      const write = () => {
        for (const payload of payloads) {
          try {
            const saved = repos.messages.upsert(payload);
            if (saved) imported += 1;
          } catch (error) {
            skippedFailed += 1;
            const uid = Number(payload.uid || 0);
            const reason = skipReason(error);
            repos.sync.recordSkip?.({
              account_id: account.id,
              mailbox,
              uid,
              reason,
            });
            logger.warn(
              { accountId: account.id, mailbox, uid, err: reason },
              'IMAP message could not be imported; skipping it',
            );
          }
        }
      };
      if (typeof repos.runWriteBatch === 'function') repos.runWriteBatch(write);
      else write();
    };

    const persistPayloads = async (payloads) => {
      assertAccountGeneration(account.id, generation);
      if (!payloads.length) return;
      await runInYieldingChunks(payloads, persistChunk, { chunkSize: SYNC_WRITE_YIELD_BATCH });
    };

    const flushWrites = async () => {
      if (!pendingWrites.length) return;
      await persistPayloads(pendingWrites.splice(0, pendingWrites.length));
    };

    let highestModseq = previousSync?.highest_modseq || null;

    const saveProgress = () => {
      assertAccountGeneration(account.id, generation);
      repos.sync.save({
        account_id: account.id,
        mailbox,
        last_uid: lastUid,
        uid_validity: uidValidity,
        last_error: null,
        synced_at: new Date().toISOString(),
        highest_modseq: highestModseq,
      });
    };

    const ingestSource = async (message, source) => {
      const uid = Number(message.uid || 0);
      try {
        if (ingest.enabled) {
          try {
            const result = await ingest.ingest({
              source,
              account,
              trustedAuthservIds: resolveTrustedAuthservIds(account, config),
              mailbox,
              role,
              allMailMirror,
              message,
            });
            if (!result?.fallback) {
              if (result.ok && result.imported) imported += 1;
              else if (!result.ok) {
                skippedFailed += 1;
                repos.sync.recordSkip?.({
                  account_id: account.id,
                  mailbox,
                  uid,
                  reason: String(result.error || 'import-failed').slice(0, 500),
                });
              }
              return;
            }
          } catch {
            // Worker unavailable; parse on this thread.
          }
        }
        const payload = await ingestImapMessage({
          account,
          mailbox,
          role,
          allMailMirror,
          generation,
          message: { ...message, source },
        });
        if (payload) {
          pendingWrites.push(payload);
          if (pendingWrites.length >= SYNC_WRITE_CHUNK) await flushWrites();
        }
      } catch (error) {
        assertAccountGeneration(account.id, generation);
        // A message the parser or the database rejects must not pin the
        // window: retrying it on every cycle costs the full fetch and parse
        // each time and blocks everything newer in the mailbox.
        skippedFailed += 1;
        const reason = skipReason(error);
        repos.sync.recordSkip?.({
          account_id: account.id,
          mailbox,
          uid,
          reason,
        });
        logger.warn(
          { accountId: account.id, mailbox, uid, err: reason },
          'IMAP message could not be imported; skipping it',
        );
      }
    };

    // Download one chunk of sources with a single UID FETCH. ImapFlow applies
    // backpressure to fetch(): the loop body runs while the FETCH command still
    // owns the connection, so it must never issue another IMAP command (a
    // fetchOne here waits for the FETCH, which waits for the loop: deadlock).
    // Parsing and SQLite writes are fine because neither touches the socket.
    const fetchSources = async (chunk) => {
      const wantedUids = new Set(chunk.map((candidate) => candidate.uid));
      const seen = new Set();
      for await (const message of client.fetch(chunk.map((candidate) => candidate.uid).join(','), {
        uid: true,
        envelope: true,
        flags: true,
        labels: true,
        internalDate: true,
        size: true,
        source: { start: 0, maxLength: maxMessageBytes + 1 },
      }, { uid: true })) {
        const uid = Number(message.uid || 0);
        if (!wantedUids.has(uid) || seen.has(uid)) continue;
        seen.add(uid);
        const source = message.source;
        // The byte cap is one past the limit, so a longer source is exactly the
        // truncation signal. Do not compare with RFC822.SIZE: Gmail routinely
        // reports a size a few percent off the bytes it serves, and treating
        // that as unavailable silently dropped real mail.
        if (!Buffer.isBuffer(source)) {
          skippedUnavailable += 1;
        } else if (source.length > maxMessageBytes) {
          // Imported in parts once this FETCH has released the connection.
          oversizedUids.push(uid);
        } else {
          await ingestSource(message, source);
        }
        // Parsing is CPU-bound on this thread; yield so /api/health can run
        // inside a 25-message FETCH instead of after a whole mailbox page.
        await yieldEventLoop();
      }
      // Expunged between the size scan and this FETCH.
      skippedUnavailable += chunk.length - seen.size;
    };

    // Messages over the source cap were once skipped outright, so a large
    // newsletter or a quote with a big PDF never appeared at all. Import
    // their headers, text and attachment list instead; files download one
    // part at a time when someone opens them.
    const importOversized = async () => {
      const uids = oversizedUids.splice(0, oversizedUids.length);
      for (const uid of uids) {
        assertAccountGeneration(account.id, generation);
        try {
          const payload = await partialImportPayload({ account, client, mailbox, role, allMailMirror, uid, generation });
          if (payload) {
            importedPartial += 1;
            pendingWrites.push(payload);
            if (pendingWrites.length >= SYNC_WRITE_CHUNK) await flushWrites();
          } else if (payload === null) {
            skippedTooLarge += 1;
          }
        } catch (error) {
          assertAccountGeneration(account.id, generation);
          skippedTooLarge += 1;
          logger.warn(
            { accountId: account.id, mailbox, uid, ...attachmentFailureDiagnostic(error, 'partial_import') },
            'Large IMAP message could not be imported in parts; skipping it',
          );
        }
        await yieldEventLoop();
      }
    };

    const timing = createPhaseTimer({
      enabled: debugTimingEnabled(config),
      logger,
      label: 'imap_sync_mailbox',
    });

    async function readStatus() {
      if (statusPreview) return statusPreview;
      if (typeof client.status !== 'function') return null;
      try {
        const status = await client.status(mailbox, { uidNext: true, uidValidity: true, highestModseq: true, messages: true });
        return {
          uidNext: Number(status?.uidNext) || 0,
          uidValidity: Number(status?.uidValidity) || null,
          highestModseq: status?.highestModseq != null ? String(status.highestModseq) : null,
          messages: Number.isSafeInteger(Number(status?.messages)) ? Number(status.messages) : null,
        };
      } catch {
        return null;
      }
    }

    async function applyFlagChanges(changedSince) {
      const since = changedSince != null && changedSince !== '' ? changedSince : null;
      if (since == null) return;
      const query = { uid: true, flags: true };
      const options = { uid: true, changedSince: since };
      for await (const message of client.fetch('1:*', query, options)) {
        const uid = Number(message.uid || 0);
        const existing = uid ? repos.messages.findByUid?.(account.id, mailbox, uid) : null;
        if (!existing?.id || typeof repos.messages.setState !== 'function') continue;
        const flags = new Set(setValues(message.flags));
        // A read or star the server hasn't confirmed yet (retry queue) is the
        // newer value; taking the server's would undo it and the retry with it.
        const owed = repos.remoteOps?.get?.(existing.id)?.fields || [];
        const incoming = {
          ...(owed.includes('read') ? {} : { isRead: flags.has('\\Seen') }),
          ...(owed.includes('starred') ? {} : { isStarred: flags.has('\\Flagged') }),
        };
        if (Object.keys(incoming).length) repos.messages.setState(existing.id, incoming);
        await yieldEventLoop();
      }
    }

    // Drafts are edited, sent and discarded in other clients too, and each
    // change expunges a UID. The incremental UIDNEXT pass never sees that, so
    // without this the Drafts folder fills with every superseded version.
    //
    // Gmail also renumbers drafts on its own: shortly after an APPEND the
    // draft can leave its UID and come back at a higher one, sometimes after
    // the UIDNEXT pass has already moved lastUid past it. So a missing UID is
    // first matched by Message-ID against live UIDs aMail does not know
    // (the row follows the draft), and live UIDs at or below lastUid that
    // nothing claims are returned for import instead of being skipped forever.
    // A followed draft is downloaded again too: another client may have
    // changed it while keeping its Message-ID.
    async function reconcileDrafts(preview, previousUidValidity) {
      const none = { removed: 0, relocated: [], late: [] };
      const known = repos.messages.draftUids?.(account.id, mailbox) || [];
      if (!known.length && !preview?.messages) return none;
      if (preview?.uidValidity && previousUidValidity && preview.uidValidity !== previousUidValidity) return none;
      // Same count and nothing new can still hide a renumbered draft; with
      // CONDSTORE an unchanged HIGHESTMODSEQ rules that out too.
      const modseqUnchanged = preview?.highestModseq == null || highestModseq == null
        || String(preview.highestModseq) === String(highestModseq);
      if (preview && preview.messages === known.length && preview.uidNext && preview.uidNext - 1 <= lastUid && modseqUnchanged) return none;
      let draftLock;
      let present;
      const unclaimed = new Map();
      try {
        draftLock = await client.getMailboxLock(mailbox, { readOnly: true });
        if (previousUidValidity && Number(client.mailbox?.uidValidity) && Number(client.mailbox.uidValidity) !== previousUidValidity) return none;
        present = await client.search({ all: true }, { uid: true });
        if (!Array.isArray(present)) return none;
        const live = new Set(present.map(Number));
        const knownUids = new Set([...known.map((row) => row.uid), ...(repos.sync.skippedUids?.(account.id, mailbox) || [])]);
        const unknown = [...live].filter((uid) => uid > 0 && !knownUids.has(uid))
          .sort((a, b) => a - b)
          .slice(-DRAFT_RECONCILE_MAX_UNKNOWN);
        if (unknown.length && known.some((row) => !live.has(row.uid) && row.messageId)) {
          for await (const message of client.fetch(unknown.join(','), { uid: true, envelope: true }, { uid: true })) {
            unclaimed.set(Number(message.uid), normalizeMessageIds(message.envelope?.messageId)[0] || null);
          }
        } else {
          for (const uid of unknown) unclaimed.set(uid, null);
        }
      } finally {
        draftLock?.release();
      }
      const live = new Set(present.map(Number));
      let removed = 0;
      const relocated = [];
      for (const row of known) {
        if (live.has(row.uid)) continue;
        const wanted = normalizeMessageIds(row.messageId)[0] || null;
        const moved = wanted ? [...unclaimed].find(([, messageId]) => messageId === wanted)?.[0] : null;
        if (moved) {
          const before = repos.messages.get(row.id);
          repos.messages.relocate(row.id, { mailbox, uid: moved });
          unclaimed.delete(moved);
          relocated.push({ id: row.id, uid: moved, before });
        } else if (repos.messages.remove(row.id)) {
          removed += 1;
        }
      }
      const late = [...unclaimed.keys()].filter((uid) => uid <= lastUid);
      if (removed || relocated.length || late.length) {
        logger.info({ accountId: account.id, mailbox, removed, relocated: relocated.length, late: late.length }, 'Reconciled the Drafts mailbox with the server');
      }
      return { removed, relocated, late };
    }

    const draftContent = (message) => ({
      html: String(message?.htmlBody || '').trim(),
      text: String(message?.textBody || '').replace(/\s+/g, ' ').trim(),
    });

    // Downloads followed drafts again, then drafts at or below lastUid the
    // UIDNEXT pass will never revisit, within the account's message budget;
    // what the budget leaves out waits for the next pass. A late draft that
    // cannot be imported (too large, gone, unparseable) is recorded as a skip
    // so the next reconcile does not download it again.
    async function importReconciledDrafts({ relocated, late }) {
      const wanted = [...relocated.map((row) => row.uid), ...[...late].sort((a, b) => b - a)];
      let uids = wanted;
      if (messageBudget) {
        const take = Math.max(0, Number(messageBudget.left) || 0);
        uids = wanted.slice(0, take);
        messageBudget.left = take - uids.length;
      }
      for (let index = 0; index < uids.length; index += SYNC_SOURCE_CHUNK) {
        await fetchSources(uids.slice(index, index + SYNC_SOURCE_CHUNK).map((uid) => ({ uid, size: null })));
      }
      await flushWrites();
      const attempted = new Set(uids);
      for (const row of relocated) {
        // Keep the editable HTML only while the server copy says the same.
        if (!attempted.has(row.uid)) {
          repos.messages.setComposeHtml(row.id, null);
          continue;
        }
        const before = draftContent(row.before);
        const after = draftContent(repos.messages.get(row.id));
        // aMail stores no text part for an HTML-only draft while the parsed
        // server copy has one, so HTML decides whenever either side has it.
        const changed = before.html || after.html ? before.html !== after.html : before.text !== after.text;
        if (changed) repos.messages.setComposeHtml(row.id, null);
      }
      for (const uid of late) {
        if (!attempted.has(uid) || repos.messages.findByUid?.(account.id, mailbox, uid)) continue;
        repos.sync.recordSkip?.({ account_id: account.id, mailbox, uid, reason: 'late-draft-not-imported' });
      }
    }

    try {
      const previousUidValidity = Number(previousSync?.uid_validity) || null;
      const preview = await readStatus();
      let reconciled = { relocated: [], late: [] };
      if (role === 'drafts') {
        try {
          reconciled = await reconcileDrafts(preview, previousUidValidity);
        } catch (error) {
          logger.warn({ accountId: account.id, mailbox, err: cleanupError(error) }, 'Drafts reconciliation failed');
        }
      }
      const planPreview = planMailboxSync({
        lastUid,
        uidValidity: preview?.uidValidity ?? previousUidValidity,
        previousUidValidity,
        uidNext: preview?.uidNext,
        limit,
        role,
        mode,
        mailboxModseq: preview?.highestModseq,
        previousModseq: highestModseq,
      });
      timing.mark('status');
      const reconciledToImport = reconciled.relocated.length + reconciled.late.length;
      if (preview && planPreview.kind === 'unchanged' && !reconciledToImport) {
        uidValidity = preview.uidValidity;
        highestModseq = preview.highestModseq || highestModseq;
        timing.log({ accountId: account.id, mailbox, plan: planPreview.kind });
        return {
          mailbox,
          role,
          status: 'ok',
          imported: 0,
          skipped: 0,
          skipReasons: [],
          lastUid,
          remaining: 0,
          uidValidityChanged: false,
          plan: planPreview.kind,
        };
      }

      lock = await client.getMailboxLock(mailbox);
      assertAccountGeneration(account.id, generation);
      uidValidity = Number(client.mailbox?.uidValidity) || preview?.uidValidity || null;
      if (client.mailbox?.highestModseq != null) highestModseq = String(client.mailbox.highestModseq);
      const uidNext = Number(client.mailbox?.uidNext || preview?.uidNext || 0);
      if (reconciledToImport) await importReconciledDrafts(reconciled);
      const plan = planMailboxSync({
        lastUid,
        uidValidity,
        previousUidValidity,
        uidNext,
        limit,
        role,
        mode,
        mailboxModseq: highestModseq,
        previousModseq: previousSync?.highest_modseq || null,
      });
      uidValidityChanged = Boolean(plan.uidValidityChanged);
      if (plan.resetCursor) {
        lastUid = 0;
        repos.sync.clearSkips?.(account.id, mailbox);
        if (uidValidityChanged) {
          logger.info({ accountId: account.id, mailbox }, 'IMAP UIDVALIDITY changed; resynchronizing mailbox window');
        }
      }

      if (plan.kind === 'unchanged') {
        timing.log({ accountId: account.id, mailbox, plan: plan.kind });
        return {
          mailbox,
          role,
          status: 'ok',
          imported,
          skipped: 0,
          skipReasons: [],
          lastUid,
          remaining: 0,
          uidValidityChanged,
          plan: plan.kind,
        };
      }

      if (plan.kind === 'flags') {
        await applyFlagChanges(plan.changedSince);
        saveProgress();
        timing.log({ accountId: account.id, mailbox, plan: plan.kind });
        return {
          mailbox,
          role,
          status: 'ok',
          imported,
          skipped: 0,
          skipReasons: [],
          lastUid,
          remaining: 0,
          uidValidityChanged,
          plan: plan.kind,
        };
      }

      // A pass that imports new UIDs also moves HIGHESTMODSEQ forward. Read
      // and star changes made elsewhere since the last pass would be lost if
      // the new modseq were saved without first applying them.
      const previousModseq = previousSync?.highest_modseq ?? null;
      if (!plan.resetCursor && previousModseq != null && highestModseq != null
        && compareModseq(highestModseq, previousModseq) > 0) {
        await applyFlagChanges(previousModseq);
      }

      const scanDrafts = Boolean(plan.scanDrafts);
      const latestUid = Math.max(0, uidNext - 1);
      const pages = uidPages(plan.firstUid, plan.endUid, limit);
      const startedAt = Date.now();
      let pageIndex = 0;
      for (const page of pages) {
        const scanned = [];
        for await (const message of client.fetch(`${page.firstUid}:${page.endUid}`, { uid: true, size: true }, { uid: true })) {
          const uid = Number(message.uid || 0);
          if (uid < 1 || uid > latestUid) continue;
          if (!scanDrafts && uid <= lastUid) continue;
          const size = Number(message.size);
          scanned.push({ uid, size: Number.isSafeInteger(size) && size >= 0 ? size : null });
        }
        const candidates = [];
        for (const candidate of scanned) {
          if (scanDrafts && candidate.uid <= lastUid) {
            const existing = repos.messages.findByUid?.(account.id, mailbox, candidate.uid);
            if (existing) continue;
          }
          candidates.push(candidate);
        }
        candidates.sort((a, b) => a.uid - b.uid);
        // The budget covers every message this pass imports, whole or in
        // parts, so a mailbox of large mail cannot run past it.
        let selected = candidates;
        if (messageBudget) {
          const take = Math.max(0, Number(messageBudget.left) || 0);
          if (take < candidates.length) selected = candidates.slice(0, take);
          messageBudget.left = take - selected.length;
        }
        const fetchList = [];
        for (const candidate of selected) {
          if (candidate.size !== null && candidate.size > maxMessageBytes) oversizedUids.push(candidate.uid);
          else fetchList.push(candidate);
        }
        for (let index = 0; index < fetchList.length; index += SYNC_SOURCE_CHUNK) {
          await fetchSources(fetchList.slice(index, index + SYNC_SOURCE_CHUNK));
        }
        await importOversized();
        await flushWrites();
        // A capped page records progress only up to its last selected UID, so
        // the next pass picks up where this one stopped.
        const cappedPage = selected.length < candidates.length || (messageBudget && messageBudget.left <= 0);
        if (!scanDrafts) {
          lastUid = Math.max(lastUid, cappedPage ? (selected.at(-1)?.uid || lastUid) : page.endUid);
        } else if (scanned.length) lastUid = Math.max(lastUid, scanned.at(-1).uid);
        saveProgress();
        await yieldEventLoop();
        pageIndex += 1;
        timing.mark(`page_${page.firstUid}_${page.endUid}`);
        if (Date.now() - startedAt >= passBudgetMs) break;
        if (cappedPage) break;
      }
      const cappedMailbox = Boolean(messageBudget) && messageBudget.left <= 0;
      if (plan.jumpCursor && !cappedMailbox) lastUid = Math.max(lastUid, plan.endUid || lastUid);
      remaining = (scanDrafts || (plan.jumpCursor && !cappedMailbox)) ? 0 : Math.max(0, (plan.endUid || 0) - lastUid);
      if (remaining > 0) {
        logger.info({ accountId: account.id, mailbox, remaining }, 'IMAP mailbox backlog continues on the next pass');
      }
      timing.log({ accountId: account.id, mailbox, plan: plan.kind, imported, remaining });
      const skipped = skippedTooLarge + skippedUnavailable + skippedFailed;
      const skipReasons = [
        skippedTooLarge && { code: 'IMAP_MESSAGE_TOO_LARGE', count: skippedTooLarge, maxBytes: maxMessageBytes },
        skippedUnavailable && { code: 'IMAP_MESSAGE_SOURCE_UNAVAILABLE', count: skippedUnavailable },
        skippedFailed && { code: 'IMAP_MESSAGE_IMPORT_FAILED', count: skippedFailed },
      ].filter(Boolean);
      if (skipped) {
        logger.info(
          { accountId: account.id, mailbox, skipped, skippedTooLarge, skippedUnavailable, skippedFailed, maxMessageBytes },
          'IMAP messages skipped without importing source content',
        );
      }
      if (importedPartial) {
        logger.info({ accountId: account.id, mailbox, importedPartial, maxMessageBytes }, 'Large IMAP messages imported without their full source');
      }
      saveProgress();
      repos.accounts.markSynced(account.id);
      return {
        mailbox,
        role,
        status: skipped ? 'partial' : 'ok',
        imported,
        importedPartial,
        skipped,
        skipReasons,
        lastUid,
        remaining,
        uidValidityChanged,
      };
    } catch (error) {
      assertAccountGeneration(account.id, generation);
      await flushWrites();
      repos.sync.save({
        account_id: account.id,
        mailbox,
        last_uid: lastUid,
        uid_validity: uidValidity || Number(client.mailbox?.uidValidity) || null,
        last_error: cleanupError(error),
        synced_at: new Date().toISOString(),
      });
      logger.warn({ accountId: account.id, mailbox, err: cleanupError(error) }, 'IMAP mailbox synchronization failed');
      throw error;
    } finally {
      lock?.release();
    }
  }

  function syncMailboxTimed(args) {
    const mailbox = args?.descriptor?.mailbox;
    const accountId = args?.account?.id;
    return withImapDeadline(
      mailboxTimeoutMs,
      Promise.resolve().then(() => (args?.descriptor?.role === 'drafts'
        ? withDraftLock(accountId, () => syncMailbox(args))
        : syncMailbox(args))),
      () => {
        abortPooledImap(accountId, args.generation);
        logger.warn(
          { accountId, mailbox, timeoutMs: mailboxTimeoutMs },
          'IMAP mailbox synchronization exceeded its deadline; connection closed',
        );
      },
      {
        code: 'IMAP_MAILBOX_TIMEOUT',
        message: 'Synchronizing this mailbox took too long and was stopped.',
      },
    );
  }

  async function runSyncAccount(accountId, { mailbox, limit = config.syncBatchSize, mode = 'incremental' } = {}) {
    const generation = accountGeneration(accountId);
    const { account, credentials } = accountAndCredentials(accountId);
    const explicitMailbox = typeof mailbox === 'string' && mailbox.trim() ? mailbox.trim() : null;
    // Existing UI clients ask to sync "INBOX". Treat that as the normal account
    // bundle so Sent/Drafts/Archive/Trash/Spam arrive too; another mailbox is an
    // intentional targeted synchronization request.
    const singleMailbox = explicitMailbox && explicitMailbox.toLowerCase() !== 'inbox';
    if (!account.sync_enabled) {
      return {
        accountId,
        ...(singleMailbox ? { mailbox: explicitMailbox } : {}),
        skipped: true,
        reason: 'Sync is disabled for this account.',
        mailboxes: [],
      };
    }

    let entry;
    try {
      entry = await acquirePooledClient(account, credentials);
    } catch (error) {
      logger.warn({ accountId, err: cleanupError(error) }, 'IMAP connection for synchronization failed');
      throw new ServiceUnavailableError('Could not synchronize this account. Check its IMAP settings and app password.', 'IMAP_SYNC_FAILED');
    }
    const client = entry.client;

    try {
      const folders = singleMailbox ? null : await pooledList(entry);
      assertAccountGeneration(accountId, generation);
      const descriptors = singleMailbox
        ? [{ mailbox: explicitMailbox, role: folderForMailbox(explicitMailbox), allMailMirror: false }]
        : discoverSyncMailboxes(folders);
      const statusByMailbox = new Map();
      await Promise.all(descriptors.map(async (descriptor) => {
        if (typeof client.status !== 'function') {
          statusByMailbox.set(descriptor.mailbox, null);
          return;
        }
        try {
          const status = await client.status(descriptor.mailbox, { uidNext: true, uidValidity: true, highestModseq: true, messages: true });
          statusByMailbox.set(descriptor.mailbox, {
            uidNext: Number(status?.uidNext) || 0,
            uidValidity: Number(status?.uidValidity) || null,
            highestModseq: status?.highestModseq != null ? String(status.highestModseq) : null,
            messages: Number.isSafeInteger(Number(status?.messages)) ? Number(status.messages) : null,
          });
        } catch {
          statusByMailbox.set(descriptor.mailbox, null);
        }
      }));
      const mailboxes = [];
      const messageBudget = { left: maxMessagesPerAccount };
      for (const descriptor of descriptors) {
        try {
          if (messageBudget.left <= 0) {
            mailboxes.push({
              mailbox: descriptor.mailbox,
              role: descriptor.role,
              status: 'partial',
              imported: 0,
              skipped: 0,
              remaining: 1,
              capped: true,
              error: 'IMAP_SYNC_CAPPED',
            });
            continue;
          }
          mailboxes.push(await syncMailboxTimed({
            account, client, descriptor, limit, generation, mode,
            statusPreview: statusByMailbox.get(descriptor.mailbox) || null,
            messageBudget,
          }));
        } catch (error) {
          assertAccountGeneration(accountId, generation);
          const failed = {
            mailbox: descriptor.mailbox,
            role: descriptor.role,
            status: 'failed',
            imported: 0,
            error: error?.code || 'IMAP_SYNC_FAILED',
          };
          mailboxes.push(failed);
          if (singleMailbox || error?.code === 'IMAP_MAILBOX_TIMEOUT' || error?.code === 'IMAP_SYNC_TIMEOUT') {
            throw error?.code === 'IMAP_MAILBOX_TIMEOUT' || error?.code === 'IMAP_SYNC_TIMEOUT'
              ? error
              : new ServiceUnavailableError('Could not synchronize this mailbox. Check its IMAP settings and app password.', 'IMAP_SYNC_FAILED');
          }
        }
      }
      // The session just proved it can log in and talk to the server: the
      // cheapest moment to push changes that failed earlier.
      if (!singleMailbox) {
        assertAccountGeneration(accountId, generation);
        await retryRemoteOps(accountId);
        await reconcileRemotePresence({ account, client, folders, descriptors, results: mailboxes, generation });
      }
      const imported = mailboxes.reduce((sum, item) => sum + (item.imported || 0), 0);
      const skipped = mailboxes.reduce((sum, item) => sum + (item.skipped || 0), 0);
      const remaining = mailboxes.reduce((sum, item) => sum + (item.remaining || 0), 0);
      const status = mailboxes.some((item) => item.status === 'failed')
        ? (mailboxes.some((item) => item.status !== 'failed') ? 'partial' : 'failed')
        : (mailboxes.some((item) => item.status === 'partial') ? 'partial' : 'ok');
      if (singleMailbox) {
        const summary = mailboxes[0] || { mailbox: explicitMailbox, imported: 0, lastUid: 0, status };
        return {
          accountId,
          mailbox: explicitMailbox,
          imported: summary.imported || 0,
          skipped: summary.skipped || 0,
          skipReasons: summary.skipReasons || [],
          lastUid: summary.lastUid || 0,
          remaining: summary.remaining || 0,
          uidValidityChanged: Boolean(summary.uidValidityChanged),
          status,
          mailboxes,
        };
      }
      return { accountId, imported, skipped, remaining, status, mailboxes };
    } catch (error) {
      // After a deadline the entry may already have been replaced by a newer
      // session; only retire the one this run used.
      if (imapPool.get(account.id) === entry) await evictPoolEntry(account.id);
      throw error;
    } finally {
      if (imapPool.get(account.id) === entry) releasePooledClient(account.id);
    }
  }


  /**
   * Notice mail another client moved or deleted. For each synced inbox,
   * archive, trash and spam mailbox (at most every RECONCILE_INTERVAL_MS),
   * compare the server's UID list with the local rows. Missing rows are
   * marked first; on a later pass they are looked up by Message-ID in the
   * account's other folders and moved there locally. A message gone from the
   * inbox and found nowhere is archived locally, never deleted. Never throws.
   */
  async function reconcileRemotePresence({ account, client, folders, descriptors, results, generation, force = false }) {
    const summary = { checked: 0, marked: 0, cleared: 0, moved: 0, archived: 0, held: 0 };
    if (!repos.messages.presence || typeof client.search !== 'function') return summary;
    const started = Date.now();
    const intervalMs = Number.isFinite(config.reconcileIntervalMs) ? config.reconcileIntervalMs : RECONCILE_INTERVAL_MS;
    const confirmMs = Number.isFinite(config.reconcileConfirmMs) ? config.reconcileConfirmMs : RECONCILE_CONFIRM_MS;
    const pendingFor = (id) => {
      try { return repos.remoteOps?.get?.(id) || null; } catch { return null; }
    };
    const resolved = [];
    for (const descriptor of descriptors) {
      if (!RECONCILE_ROLES.has(descriptor.role)) continue;
      if (Date.now() - started > RECONCILE_BUDGET_MS) break;
      const result = results.find((item) => item.mailbox === descriptor.mailbox);
      if (!result || result.status === 'failed' || result.uidValidityChanged) continue;
      const previous = repos.sync.get(account.id, descriptor.mailbox);
      if (!previous?.uid_validity) continue;
      const lastChecked = Date.parse(previous.reconciled_at || '') || 0;
      if (!force && Date.now() - lastChecked < intervalMs) continue;
      const rows = repos.messages.presence(account.id, descriptor.mailbox)
        .filter((row) => row.uid <= Number(previous.last_uid || 0));
      let lock;
      let present;
      let exists = null;
      try {
        assertAccountGeneration(account.id, generation);
        if (!rows.length) {
          repos.sync.markReconciled?.(account.id, descriptor.mailbox);
          continue;
        }
        lock = await client.getMailboxLock(descriptor.mailbox, { readOnly: true });
        if (Number(client.mailbox?.uidValidity) !== Number(previous.uid_validity)) continue;
        exists = Number.isSafeInteger(Number(client.mailbox?.exists)) ? Number(client.mailbox.exists) : null;
        present = await client.search({ all: true }, { uid: true });
      } catch (error) {
        logger.warn({ accountId: account.id, mailbox: descriptor.mailbox, err: cleanupError(error) }, 'Could not list server UIDs to check for moved mail');
        continue;
      } finally {
        lock?.release();
      }
      // A listing that disagrees with the mailbox's own count is not a
      // snapshot we can trust to say what is gone.
      if (!Array.isArray(present) || (exists !== null && present.length !== exists)) continue;
      summary.checked += 1;
      const live = new Set(present.map(Number));
      const back = rows.filter((row) => row.missingSince && live.has(row.uid)).map((row) => row.id);
      if (back.length) summary.cleared += repos.messages.clearRemoteMissing(back);
      const missing = rows.filter((row) => !live.has(row.uid));
      if (missing.length >= RECONCILE_MASS_MIN && missing.length >= rows.length * RECONCILE_MASS_SHARE) {
        summary.held += missing.length;
        logger.warn({ accountId: account.id, mailbox: descriptor.mailbox, missing: missing.length, local: rows.length },
          'Most of this mailbox vanished from the server at once; not changing local mail');
        repos.sync.markReconciled?.(account.id, descriptor.mailbox);
        continue;
      }
      // A change aMail still owes the server explains the difference; the
      // retry queue settles it.
      const eligible = missing.filter((row) => !pendingFor(row.id));
      const fresh = eligible.filter((row) => !row.missingSince).map((row) => row.id);
      if (fresh.length) summary.marked += repos.messages.markRemoteMissing(fresh);
      const confirmedBefore = Date.now() - confirmMs;
      for (const row of eligible) {
        if (row.missingSince && Date.parse(row.missingSince) <= confirmedBefore && resolved.length < RECONCILE_MAX_RESOLVE) {
          resolved.push({ ...row, source: descriptor });
        }
      }
      repos.sync.markReconciled?.(account.id, descriptor.mailbox);
    }
    if (!resolved.length) return summary;

    // Look the confirmed ones up by Message-ID: special-use folders first,
    // then other selectable folders, never Sent or Drafts.
    const found = new Map();
    const candidates = discoverSearchMailboxes(folders)
      .filter((item) => item.role !== 'sent' && item.role !== 'drafts')
      .slice(0, RECONCILE_MAX_FOLDERS);
    const lookup = resolved.filter((row) => row.messageId);
    for (const candidate of candidates) {
      if (Date.now() - started > RECONCILE_BUDGET_MS) break;
      const wanted = lookup.filter((row) => !found.has(row.id) && row.source.mailbox !== candidate.mailbox);
      if (!wanted.length) continue;
      let lock;
      try {
        assertAccountGeneration(account.id, generation);
        lock = await client.getMailboxLock(candidate.mailbox, { readOnly: true });
        for (let index = 0; index < wanted.length; index += RECONCILE_SEARCH_BATCH) {
          const batch = wanted.slice(index, index + RECONCILE_SEARCH_BATCH);
          const clauses = batch.map((row) => ({ header: { 'message-id': row.messageId } }));
          const uids = await client.search(clauses.length === 1 ? clauses[0] : { or: clauses }, { uid: true });
          if (!Array.isArray(uids) || !uids.length) continue;
          const byMessageId = new Map();
          for await (const message of client.fetch(uids.map(Number).join(','), { uid: true, envelope: true }, { uid: true })) {
            const id = normalizeMessageIds(message.envelope?.messageId)[0] || null;
            // Two server copies with one Message-ID is ambiguous: leave it.
            if (id) byMessageId.set(id, byMessageId.has(id) ? null : Number(message.uid));
          }
          for (const row of batch) {
            const uid = byMessageId.get(normalizeMessageIds(row.messageId)[0] || row.messageId);
            if (Number.isSafeInteger(uid) && uid > 0) found.set(row.id, { mailbox: candidate.mailbox, uid });
          }
        }
      } catch (error) {
        logger.warn({ accountId: account.id, mailbox: candidate.mailbox, err: cleanupError(error) }, 'Could not search a folder for moved mail');
      } finally {
        lock?.release();
      }
    }

    for (const row of resolved) {
      try {
        const destination = found.get(row.id);
        if (destination) {
          const role = reconcileRole(destination.mailbox, folders, descriptors);
          if (!role) continue;
          if (repos.messages.applyRemoteMove(row.id, { ...destination, role })) summary.moved += 1;
        } else if (row.source.role === 'inbox') {
          if (repos.messages.goneFromInbox(row.id, { mailbox: row.source.mailbox, uid: row.uid })) summary.archived += 1;
        }
        // Gone from archive, trash or spam and found nowhere: purged or filed
        // somewhere we can't see. The mark is all we keep; placement stays.
      } catch (error) {
        logger.warn({ accountId: account.id, messageId: row.id, err: cleanupError(error) }, 'Could not apply a remote move locally');
      }
    }
    logger.info({ accountId: account.id, ...summary }, 'Reconciled mail moved or deleted by other clients');
    return summary;
  }

  const accountInFlight = new Map();
  const accountLastSync = new Map();
  const accountTimeoutMs = Number.isSafeInteger(config.syncAccountTimeoutMs)
    ? config.syncAccountTimeoutMs
    : DEFAULT_SYNC_ACCOUNT_TIMEOUT_MS;

  // Every full sync waits for the one in flight, so a single account whose
  // IMAP session never answers would stall synchronization for all of them
  // until the process restarts. Past the deadline the socket is destroyed
  // (LOGOUT would queue behind the stuck command), which rejects whatever is
  // pending and lets the pass finish with this account marked failed.
  function withSyncDeadline(accountId, promise, generation) {
    return withImapDeadline(
      accountTimeoutMs,
      promise,
      () => {
        abortPooledImap(accountId, generation);
        logger.warn({ accountId, timeoutMs: accountTimeoutMs }, 'IMAP synchronization exceeded its deadline; connection closed');
      },
      {
        code: 'IMAP_SYNC_TIMEOUT',
        message: 'Synchronizing this account took too long and was stopped.',
      },
    );
  }
  const accountSyncKey = (accountId, { mailbox, limit }) => `${accountId}\u0000${syncKey({ mailbox, limit })}`;

  async function syncAccount(accountId, {
    mailbox, limit = config.syncBatchSize, maxAgeMs = 0, force = false, retryFailed, mode = 'incremental',
  } = {}) {
    const allowRetry = retryFailed === undefined ? force : Boolean(retryFailed);
    const generation = accountGeneration(accountId);
    const key = accountSyncKey(accountId, { mailbox, limit });
    const pending = accountInFlight.get(key);
    if (pending) return pending.promise;
    if (!allowRetry && accountIsCoolingDown(accountId)) return cooldownSkipResult(accountId, { mailbox });
    const floor = force ? 0 : (Number(config.syncMinIntervalMs) || 0);
    const age = Math.max(Number(maxAgeMs) || 0, floor);
    const last = accountLastSync.get(key);
    if (age > 0 && last && Date.now() - last.finishedAt < age) return last.result;
    const promise = withSyncDeadline(accountId, runSyncAccount(accountId, { mailbox, limit, mode }), generation);
    const entry = { promise, startedAt: Date.now(), accountId, job: null };
    accountInFlight.set(key, entry);
    notifySyncFlight();
    try {
      const result = await promise;
      assertAccountGeneration(accountId, generation);
      noteSyncSuccess(accountId);
      accountLastSync.set(key, { finishedAt: Date.now(), result });
      // lastSyncedAt is what agents read. The 'recent' skip uses this
      // in-memory finishedAt. Both must move on a successful pass even when
      // IMAP found 0 new messages (plan.kind unchanged/flags).
      if (result?.status === 'ok' || result?.status === 'partial') {
        repos.accounts.markSynced?.(accountId);
      }
      logger.info({
        accountId,
        durationMs: Date.now() - entry.startedAt,
        status: result?.status,
        imported: result?.imported || 0,
      }, 'IMAP account synchronization finished');
      return result;
    } catch (error) {
      if (accountGeneration(accountId) === generation) noteSyncFailure(accountId, error);
      throw error;
    } finally {
      if (accountInFlight.get(key) === entry) accountInFlight.delete(key);
      notifySyncFlight();
    }
  }

  async function runSyncAll({ mailbox = null, limit, force = false, retryFailed, mode = 'incremental' } = {}) {
    const accounts = repos.accounts.list().filter((account) => account.syncEnabled);
    const singleMailbox = typeof mailbox === 'string' && mailbox.trim() && mailbox.trim().toLowerCase() !== 'inbox';
    const startedAt = Date.now();
    // Accounts are independent IMAP sessions, so a slow provider only holds up
    // its own worker. Results keep the account list's order.
    const results = new Array(accounts.length);
    let next = 0;
    const worker = async () => {
      while (next < accounts.length) {
        const index = next;
        next += 1;
        const account = accounts[index];
        try {
          results[index] = await syncAccount(account.id, { mailbox, limit, force, retryFailed, mode });
        } catch (error) {
          results[index] = { accountId: account.id, ...(singleMailbox ? { mailbox } : {}), status: 'failed', mailboxes: [], error: error.code || 'IMAP_SYNC_FAILED' };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(syncConcurrency, accounts.length) }, worker));
    const failed = results.filter((result) => result?.status === 'failed' && !result?.coolingDown).length;
    const cooling = results.filter((result) => result?.coolingDown).length;
    const imported = results.reduce((sum, result) => sum + (Number(result?.imported) || 0), 0);
    logger.info({
      durationMs: Date.now() - startedAt,
      accounts: results.length,
      imported,
      failed,
      coolingDown: cooling,
    }, 'IMAP full synchronization finished');
    return results;
  }

  function afterSyncMaintenance() {
    try {
      const days = Number(config.retainDays) || 0;
      if (days > 0 && typeof repos.retention?.pruneBodies === 'function') {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const pruned = repos.retention.pruneBodies(cutoff);
        if (pruned > 0) {
          logger.info({ pruned, retainDays: days }, 'Pruned bodies of mail older than the retention window');
          const later = setTimeout(() => {
            try { repos.vacuumIfDue?.(); } catch { /* VACUUM is best-effort while idle */ }
          }, 15_000);
          later.unref?.();
        }
      }
    } catch (error) {
      logger.warn({ err: cleanupError(error) }, 'Mail body retention prune failed');
    }
    try {
      repos.checkpointWal?.('PASSIVE');
    } catch (error) {
      logger.warn({ err: cleanupError(error) }, 'WAL checkpoint failed');
    }
  }

  // A full sync walks every mailbox of every account over IMAP and is the most
  // expensive thing this process does. Callers that only poll (the web client
  // tick, an agent checking for mail) are coalesced: a request identical to one
  // already running joins it, and `maxAgeMs` lets a caller accept the result of
  // a run that finished recently instead of starting another.
  let inFlightSync = null;
  let lastFullSync = null;
  let settingsGeneration = 0;
  const syncFlightListeners = new Set();
  let lastNotifiedFlight = false;

  function syncIsInFlight() {
    return Boolean(inFlightSync) || accountInFlight.size > 0 || poolConnecting.size > 0;
  }

  function notifySyncFlight() {
    const inFlight = syncIsInFlight();
    if (inFlight === lastNotifiedFlight) return;
    lastNotifiedFlight = inFlight;
    for (const listener of syncFlightListeners) {
      try {
        listener(inFlight);
      } catch {
        // SSE must not fail the IMAP pass.
      }
    }
  }

  function onSyncFlight(listener) {
    if (typeof listener !== 'function') return () => {};
    syncFlightListeners.add(listener);
    return () => syncFlightListeners.delete(listener);
  }
  const syncKey = ({ mailbox, limit }) => {
    const target = typeof mailbox === 'string' && mailbox.trim() ? mailbox.trim() : 'INBOX';
    return `${target.toLowerCase() === 'inbox' ? 'INBOX' : target}\u0000${limit ?? config.syncBatchSize ?? ''}`;
  };

  function scheduleInboxProbe(accountId, delayMs = IDLE_WAKE_COALESCE_MS) {
    if (closed || inboxProbeTimers.has(accountId)) return;
    const timer = setTimeout(() => {
      inboxProbeTimers.delete(accountId);
      void probeAccountInbox(accountId).catch((error) => {
        logger.warn({ accountId, err: cleanupError(error) }, 'IMAP inbox probe failed');
      });
    }, delayMs);
    timer.unref?.();
    inboxProbeTimers.set(accountId, timer);
  }

  function withProbeSlot(work) {
    const start = () => {
      probeSlots += 1;
      return Promise.resolve()
        .then(work)
        .finally(() => {
          probeSlots -= 1;
          const resume = probeWaiters.shift();
          if (resume) resume();
        });
    };
    if (probeSlots < syncConcurrency) return start();
    return new Promise((resolve, reject) => {
      probeWaiters.push(() => {
        start().then(resolve, reject);
      });
    });
  }

  async function runInboxProbe(accountId) {
    const generation = accountGeneration(accountId);
    if (accountIsCoolingDown(accountId)) {
      return { accountId, status: 'skipped', changed: false, imported: 0, probed: false, coolingDown: true };
    }
    for (const key of accountInFlight.keys()) {
      if (!key.startsWith(`${accountId}\u0000`)) continue;
      const pooled = imapPool.get(accountId);
      if (pooled) pooled.idlePending = true;
      else scheduleInboxProbe(accountId, INBOX_BACKLOG_DELAY_MS);
      return { accountId, status: 'deferred', changed: false, imported: 0, probed: false };
    }

    let account;
    let credentials;
    try {
      ({ account, credentials } = accountAndCredentials(accountId));
    } catch (error) {
      return { accountId, status: 'failed', changed: false, imported: 0, error: error.code || 'IMAP_SYNC_FAILED' };
    }
    if (!account.sync_enabled) {
      return { accountId, skipped: true, changed: false, imported: 0, probed: false };
    }

    let entry;
    try {
      entry = await acquirePooledClient(account, credentials);
    } catch (error) {
      noteSyncFailure(accountId, { code: 'IMAP_SYNC_FAILED' });
      logger.warn({ accountId, err: cleanupError(error) }, 'IMAP inbox probe could not connect');
      return { accountId, status: 'failed', changed: false, imported: 0, error: 'IMAP_SYNC_FAILED' };
    }
    // This probe observes wakes that arrived before the SELECT. A wake during
    // the SELECT is recorded again and runs once more after release.
    entry.idlePending = false;
    try {
      assertAccountGeneration(accountId, generation);
      const folders = await pooledList(entry);
      const descriptor = discoverSyncMailboxes(folders).find((item) => item.role === 'inbox')
        || { mailbox: 'INBOX', role: 'inbox', allMailMirror: false };
      let lock;
      let latestUid = 0;
      try {
        lock = await entry.client.getMailboxLock(descriptor.mailbox);
        assertAccountGeneration(accountId, generation);
        const uidNext = Number(entry.client.mailbox?.uidNext || 0);
        latestUid = Math.max(0, uidNext - 1);
      } finally {
        lock?.release();
      }
      const previous = repos.sync.get(account.id, descriptor.mailbox);
      const lastUid = Number(previous?.last_uid) || 0;
      // UIDNEXT is enough to notice mail. Bodies are fetched only for UIDs
      // above the high-water mark, and only after this check says the box moved.
      if (latestUid <= lastUid) {
        return { accountId, mailbox: descriptor.mailbox, status: 'ok', changed: false, imported: 0, probed: true };
      }
      const summary = await syncMailboxTimed({
        account,
        client: entry.client,
        descriptor,
        limit: config.syncBatchSize,
        generation,
        mode: 'incremental',
      });
      return {
        accountId,
        mailbox: descriptor.mailbox,
        status: summary.status,
        changed: (summary.imported || 0) > 0 || (summary.remaining || 0) > 0,
        imported: summary.imported || 0,
        remaining: summary.remaining || 0,
        probed: true,
      };
    } catch (error) {
      if (imapPool.get(account.id) === entry) await evictPoolEntry(account.id);
      noteSyncFailure(accountId, error);
      logger.warn({ accountId, err: cleanupError(error) }, 'IMAP inbox probe failed');
      return { accountId, status: 'failed', changed: false, imported: 0, error: error.code || 'IMAP_SYNC_FAILED' };
    } finally {
      if (imapPool.get(account.id) === entry) releasePooledClient(account.id);
    }
  }

  async function probeAccountInbox(accountId) {
    if (closed) return { accountId, status: 'skipped', changed: false, imported: 0, probed: false };
    const existing = inboxProbeInFlight.get(accountId);
    if (existing) {
      inboxFollowUp.add(accountId);
      return existing;
    }
    const promise = (async () => {
      try {
        return await withProbeSlot(() => runInboxProbe(accountId));
      } finally {
        inboxProbeInFlight.delete(accountId);
      }
    })();
    inboxProbeInFlight.set(accountId, promise);
    const result = await promise;
    if ((result?.remaining || 0) > 0 && !closed) scheduleInboxProbe(accountId, INBOX_BACKLOG_DELAY_MS);
    if (inboxFollowUp.delete(accountId) && !closed) return probeAccountInbox(accountId);
    return result;
  }

  async function probeInboxes() {
    const accounts = repos.accounts.list().filter((account) => account.syncEnabled);
    const results = new Array(accounts.length);
    let next = 0;
    const worker = async () => {
      while (next < accounts.length) {
        const index = next;
        next += 1;
        const account = accounts[index];
        try {
          results[index] = await probeAccountInbox(account.id);
        } catch (error) {
          results[index] = {
            accountId: account.id,
            status: 'failed',
            changed: false,
            imported: 0,
            error: error.code || 'IMAP_SYNC_FAILED',
          };
        }
      }
    };
    const workers = Math.min(syncConcurrency, accounts.length);
    if (workers > 0) await Promise.all(Array.from({ length: workers }, worker));
    return results;
  }

  async function syncAll({ mailbox = null, limit, maxAgeMs = 0, force = false, retryFailed, mode = 'incremental' } = {}) {
    const key = syncKey({ mailbox, limit });
    while (inFlightSync) {
      if (inFlightSync.key === key) return inFlightSync.promise;
      await inFlightSync.promise.catch(() => {});
    }
    const floor = force ? 0 : (Number(config.syncMinIntervalMs) || 0);
    const age = Math.max(Number(maxAgeMs) || 0, floor);
    if (age > 0 && lastFullSync?.key === key && Date.now() - lastFullSync.finishedAt < age) {
      return lastFullSync.results;
    }
    const generation = settingsGeneration;
    const promise = runSyncAll({ mailbox, limit, force, retryFailed, mode }).finally(() => afterSyncMaintenance());
    inFlightSync = { key, promise, startedAt: Date.now(), job: null };
    notifySyncFlight();
    try {
      const results = await promise;
      if (generation === settingsGeneration) lastFullSync = { key, finishedAt: Date.now(), results };
      scheduleBacklogDrain(results);
      return results;
    } finally {
      inFlightSync = null;
      notifySyncFlight();
    }
  }

  function remoteChangeCounts() {
    try {
      return repos.remoteOps?.counts?.() || { pending: 0, stuck: 0 };
    } catch {
      return { pending: 0, stuck: 0 };
    }
  }

  function runtimeStatus() {
    const started = [];
    if (inFlightSync?.startedAt) started.push(inFlightSync.startedAt);
    for (const entry of accountInFlight.values()) {
      if (entry?.startedAt) started.push(entry.startedAt);
    }
    const oldestStartedAtMs = started.length ? Math.min(...started) : null;
    return {
      inFlight: syncIsInFlight(),
      queueDepth: accountInFlight.size + probeWaiters.length + poolConnecting.size,
      oldestStartedAt: oldestStartedAtMs ? new Date(oldestStartedAtMs).toISOString() : null,
      oldestAgeMs: oldestStartedAtMs == null ? null : Math.max(0, Date.now() - oldestStartedAtMs),
      imapPoolSize: imapPool.size,
      connecting: poolConnecting.size,
      coolingDown: accountCooldown.size,
      probesQueued: probeWaiters.length,
      ingestWorker: ingest.live,
      remoteChanges: remoteChangeCounts(),
    };
  }

  function describeEnqueueState(options) {
    const key = syncKey(options);
    const floor = options.force ? 0 : (Number(config.syncMinIntervalMs) || 0);
    const age = Math.max(Number(options.maxAgeMs) || 0, floor);
    if (age > 0 && lastFullSync?.key === key && Date.now() - lastFullSync.finishedAt < age) return 'recent';
    if (inFlightSync?.key === key) return 'in-flight';
    if (inFlightSync) return 'queued';
    return 'started';
  }

  function scheduleBacklogDrain(results) {
    if (closed || drainTimer) return;
    if (!(Number(config.syncIntervalMinutes) > 0)) return;
    const backlog = (Array.isArray(results) ? results : []).reduce(
      (sum, result) => sum + (Number(result?.remaining) || 0),
      0,
    );
    if (backlog <= 0) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      enqueueSyncAll({ force: true, retryFailed: false, mode: 'incremental' });
    }, BACKLOG_DRAIN_DELAY_MS);
    drainTimer.unref?.();
  }

  function logSyncJobFinished(job, fields) {
    logger.info({
      event: 'sync_job_finished',
      jobId: job.id,
      durationMs: syncJobDurationMs(job),
      ...fields,
    }, 'Sync job finished');
  }

  function finishSyncJob(job, promise, { warnMessage, accountId } = {}) {
    void promise.then((result) => {
      const summary = summarizeSyncResults(result);
      jobBoard.finish(job, {
        status: summary.status === 'failed' ? 'error' : 'done',
        result: summary,
        error: summary.status === 'failed' ? 'IMAP_SYNC_FAILED' : null,
      });
      logSyncJobFinished(job, {
        accounts: summary.accounts,
        ok: summary.ok,
        failed: summary.failed,
        timedOut: summary.timedOut,
        status: summary.status,
      });
    }).catch((error) => {
      const cleaned = cleanupError(error);
      const timedOut = SYNC_TIMEOUT_CODES.has(error?.code) ? 1 : 0;
      jobBoard.finish(job, { status: 'error', error: cleaned });
      logger.warn({ err: cleaned, ...(accountId ? { accountId } : {}) }, warnMessage);
      logSyncJobFinished(job, {
        accounts: accountId ? 1 : 0,
        ok: 0,
        failed: 1,
        timedOut,
        status: 'error',
      });
    });
  }

  function skippedSyncJob({ kind, accountId = null, reason }) {
    const job = jobBoard.create({ kind, accountId, status: 'done' });
    jobBoard.finish(job, { status: 'done', result: { skipped: reason } });
    return job;
  }

  function enqueueEnvelope(state, job, extra = {}) {
    return {
      accepted: true,
      state,
      jobId: job.id,
      job: publicSyncJob(job),
      status: mcpEnqueueStatus(state),
      sync: runtimeStatus(),
      ...extra,
    };
  }

  function enqueueSyncAll(options = {}) {
    const state = describeEnqueueState(options);
    if (state === 'recent') {
      return enqueueEnvelope(state, skippedSyncJob({ kind: 'all', reason: 'recent' }));
    }
    if (state === 'in-flight' && inFlightSync?.job) {
      return enqueueEnvelope(state, inFlightSync.job);
    }
    const job = jobBoard.create({ kind: 'all', status: state === 'queued' ? 'queued' : 'running' });
    job.status = 'running';
    logger.info({ event: 'sync_job_started', jobId: job.id, kind: 'all', state }, 'Sync job started');
    const work = syncAll(options);
    if (inFlightSync && !inFlightSync.job) inFlightSync.job = job;
    finishSyncJob(job, work, { warnMessage: 'Background mail sync failed' });
    return enqueueEnvelope(state, job);
  }

  function enqueueSyncAccount(accountId, options = {}) {
    const key = accountSyncKey(accountId, options);
    const pending = accountInFlight.get(key);
    let state = 'started';
    const allowRetry = options.retryFailed === undefined ? options.force : Boolean(options.retryFailed);
    if (!allowRetry && accountIsCoolingDown(accountId)) state = 'cooling';
    else if (pending) state = 'in-flight';
    else {
      const floor = options.force ? 0 : (Number(config.syncMinIntervalMs) || 0);
      const age = Math.max(Number(options.maxAgeMs) || 0, floor);
      const last = accountLastSync.get(key);
      if (age > 0 && last && Date.now() - last.finishedAt < age) state = 'recent';
    }
    if (state === 'recent') {
      return enqueueEnvelope(state, skippedSyncJob({ kind: 'account', accountId, reason: 'recent' }), { accountId });
    }
    if (state === 'cooling') {
      return enqueueEnvelope(state, skippedSyncJob({ kind: 'account', accountId, reason: 'cooling' }), { accountId });
    }
    if (state === 'in-flight' && pending?.job) {
      return enqueueEnvelope(state, pending.job, { accountId });
    }
    const job = jobBoard.create({ kind: 'account', accountId, status: 'running' });
    logger.info({ event: 'sync_job_started', jobId: job.id, kind: 'account', accountId, state }, 'Sync job started');
    const work = syncAccount(accountId, options);
    const inflight = accountInFlight.get(key);
    if (inflight && !inflight.job) inflight.job = job;
    finishSyncJob(job, work, { warnMessage: 'Background account sync failed', accountId });
    return enqueueEnvelope(state, job, { accountId });
  }

  function getSyncJob(jobId) {
    return publicSyncJob(jobBoard.get(jobId));
  }

  function latestSyncJob() {
    return publicSyncJob(jobBoard.latest());
  }

  async function close() {
    closed = true;
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = null;
    for (const timer of inboxProbeTimers.values()) clearTimeout(timer);
    inboxProbeTimers.clear();
    inboxFollowUp.clear();
    const ids = [...imapPool.keys()];
    await Promise.all(ids.map((id) => evictPoolEntry(id)));
    await ingest.close().catch(() => {});
    if (!events) messageEvents.close();
  }

  function invalidateAccount(accountId) {
    // Retire the session immediately: LOGOUT can queue behind a stuck FETCH.
    // Generation checks also retire connections still opening and prevent a
    // parser that finishes later from repopulating an account's local cache.
    accountGenerations.set(accountId, accountGeneration(accountId) + 1);
    settingsGeneration += 1;
    const entry = imapPool.get(accountId);
    if (entry) {
      imapPool.delete(accountId);
      clearPoolTimer(entry);
      entry.usable = false;
      try { entry.client.close?.(); } catch { /* Already closed. */ }
    }
    poolConnecting.delete(accountId);
    accountCooldown.delete(accountId);
    for (const key of accountInFlight.keys()) if (key.startsWith(`${accountId}\u0000`)) accountInFlight.delete(key);
    notifySyncFlight();
    for (const key of accountLastSync.keys()) if (key.startsWith(`${accountId}\u0000`)) accountLastSync.delete(key);
    const probeTimer = inboxProbeTimers.get(accountId);
    if (probeTimer) clearTimeout(probeTimer);
    inboxProbeTimers.delete(accountId);
    inboxFollowUp.delete(accountId);
    // Small transient caches contain message ids, so clear them conservatively.
    attachmentCache.clear();
    attachmentFetches.clear();
    lastFullSync = null;
  }

  async function fetchAttachment(messageId, index, options = {}) {
    const resolvedIndex = Number(index);
    const strict = Boolean(options?.strict);
    // Browser downloads share one IMAP fetch per attachment. A second click
    // that arrives before the first parse finishes waits instead of opening
    // another mailbox session. Strict callers still verify on their own.
    if (!strict && Number.isInteger(resolvedIndex) && resolvedIndex >= 0) {
      const cacheKey = `${messageId}:${resolvedIndex}`;
      const pending = attachmentFetches.get(cacheKey);
      if (pending) return pending;
      const work = fetchAttachmentOnce(messageId, index, options).finally(() => {
        if (attachmentFetches.get(cacheKey) === work) attachmentFetches.delete(cacheKey);
      });
      attachmentFetches.set(cacheKey, work);
      return work;
    }
    return fetchAttachmentOnce(messageId, index, options);
  }

  /**
   * One attachment by its BODYSTRUCTURE part. The part is chosen by the same
   * order the row was built from and checked against the stored part number
   * and filename, so a UID that now holds another message, or a shifted part
   * list, fails instead of returning the wrong file. Size is checked from the
   * structure before any download and again on the decoded bytes.
   */
  async function fetchAttachmentPart({
    client, message, uid = message.uid, resolvedIndex, meta, rawMeta, strict, byteLimit, tooLarge, relocated = false,
  }) {
    const structure = await client.fetchOne(uid, { uid: true, envelope: true, bodyStructure: true }, { uid: true });
    if (!structure) return null;
    if (!structure.bodyStructure) {
      throw new NotFoundError('This message is no longer in its mailbox on the server.');
    }
    const verify = strict || relocated;
    if (verify && (Number(structure.uid) !== Number(uid)
      || String(structure.envelope?.messageId || '').trim() !== String(message.messageId || '').trim())) {
      throw attachmentIdentityError();
    }
    const parts = bodyStructureAttachments(structure.bodyStructure);
    const node = parts[resolvedIndex];
    if (!node) throw new NotFoundError('Attachment not found in the original message.');
    const expectedPart = typeof rawMeta?.part === 'string' ? rawMeta.part : null;
    if ((expectedPart && expectedPart !== node.part) || (verify && meta?.filename && meta.filename !== node.filename)) {
      throw attachmentIdentityError();
    }
    // Refuse early only when the file is surely too large; the decoded
    // download below enforces the exact limit.
    if (strict && minDecodedSize(node.encodedSize, node.encoding) > byteLimit) throw tooLarge();
    const downloaded = await downloadPart(client, uid, node.part, strict ? byteLimit : MAX_AGENT_ATTACHMENT_BYTES);
    if (!downloaded) throw new NotFoundError('Attachment not found in the original message.');
    if (downloaded.truncated) throw tooLarge();
    return {
      filename: node.filename || meta?.filename || 'attachment',
      contentType: node.contentType || meta?.contentType || 'application/octet-stream',
      body: downloaded.body,
      contentId: node.contentId || meta?.contentId || null,
    };
  }

  async function fetchAttachmentOnce(messageId, index, { strict = false, maxBytes = MAX_STRICT_ATTACHMENT_BYTES } = {}) {
    const byteLimit = Number.isSafeInteger(maxBytes) && maxBytes > 0
      ? Math.min(maxBytes, MAX_AGENT_ATTACHMENT_BYTES)
      : MAX_STRICT_ATTACHMENT_BYTES;
    const tooLarge = () => new ValidationError(`Attachment exceeds the ${Math.round(byteLimit / (1024 * 1024))} MiB limit.`, { reason: 'ATTACHMENT_TOO_LARGE' });
    const resolvedIndex = Number(index);
    if (!Number.isInteger(resolvedIndex) || resolvedIndex < 0) {
      throw new ValidationError('Attachment index is invalid.');
    }
    const cacheKey = `${messageId}:${resolvedIndex}`;
    // Strict callers must verify the current message/part, never reuse a value
    // obtained by the legacy filename/content-id fallback or a previous UID.
    const cached = strict ? null : cachedAttachment(cacheKey);
    if (cached) return cached;

    const message = repos.messages.get(messageId);
    if (!message) throw new NotFoundError('Message not found.');
    const strictMatches = strict && Array.isArray(message.attachments)
      ? message.attachments.filter((item) => item?.index === resolvedIndex)
      : [];
    if (strict && strictMatches.length !== 1) throw new NotFoundError('Attachment not found.');
    const strictMeta = strictMatches[0];
    let rawAttachments = [];
    try {
      rawAttachments = JSON.parse(repos.messages.getRaw?.(messageId)?.attachments_json || '[]');
    } catch {
      rawAttachments = [];
    }
    if (!Array.isArray(rawAttachments)) rawAttachments = [];
    const rawMatches = rawAttachments.filter((item, index) => (Number.isInteger(item?.index) ? item.index : index) === resolvedIndex);
    const rawMeta = strict ? (rawMatches.length === 1 ? rawMatches[0] : null)
      : rawMatches[0] || rawAttachments[resolvedIndex];
    // A row imported in parts lists an estimated size; check its lower bound
    // here and the exact size once the part is downloaded.
    const knownSize = typeof rawMeta?.part === 'string'
      ? minDecodedSize(rawMeta.encodedSize, rawMeta.encoding)
      : Number(strictMeta?.size);
    if (strict && knownSize > byteLimit) throw tooLarge();
    if (strict && typeof rawMeta?.content === 'string' && rawMeta.content.length > Math.ceil(byteLimit / 3) * 4) throw tooLarge();
    const stored = attachmentContentBuffer(rawMeta);
    if (stored) {
      if (strict && stored.length > byteLimit) throw tooLarge();
      if (strict && !strictParsedAttachment([{ ...rawMeta, size: stored.length, content: stored }], 0, strictMeta)) {
        throw attachmentIdentityError();
      }
      const value = {
        filename: rawMeta.filename || 'attachment',
        contentType: rawMeta.contentType || 'application/octet-stream',
        body: stored,
        contentId: rawMeta.contentId || null,
      };
      if (!strict) rememberAttachment(cacheKey, value);
      return value;
    }
    const meta = strictMeta || (message.attachments || []).find((item) => item.index === resolvedIndex)
      || message.attachments?.[resolvedIndex]
      || (rawMeta ? publicAttachmentMeta(rawMeta, resolvedIndex) : null);
    if (!meta) throw new NotFoundError('Attachment not found.');
    if (!Number.isInteger(message.uid) || message.uid < 1) {
      throw new ServiceUnavailableError(
        'This attachment is not available from IMAP. Sync the mailbox and try again.',
        'ATTACHMENT_IMAP_UID_MISSING',
      );
    }
    if (strict && (typeof message.messageId !== 'string' || !message.messageId.trim() || !message.mailbox)) {
      throw attachmentIdentityError();
    }

    const usePart = message.sourceImported === false || typeof rawMeta?.part === 'string';
    const { account, credentials } = accountAndCredentials(message.accountId);
    if (strict && account.id !== message.accountId) throw attachmentIdentityError();
    const configuredMaxMessageBytes = Number.isSafeInteger(config.syncMaxMessageBytes) && config.syncMaxMessageBytes > 0
      ? config.syncMaxMessageBytes
      : DEFAULT_SYNC_MAX_MESSAGE_BYTES;
    const maxMessageBytes = strict ? Math.min(configuredMaxMessageBytes, MAX_STRICT_ATTACHMENT_SOURCE_BYTES) : configuredMaxMessageBytes;
    const previousUidValidity = strict ? repos.sync?.get?.(message.accountId, message.mailbox)?.uid_validity : null;
    const client = newImapClient(account, credentials);
    let lock;
    let operation = 'connect';
    const sourceUnavailable = () => new ServiceUnavailableError(
      'The original message could not be downloaded for this attachment.',
      'ATTACHMENT_SOURCE_UNAVAILABLE',
    );
    const missingOnServer = () => (usePart
      ? new NotFoundError('This message is no longer in its mailbox on the server.')
      : sourceUnavailable());

    async function readAtUid(uid, { relocated = false } = {}) {
      const verify = strict || relocated;
      if (usePart) {
        operation = 'fetch_structure';
        return fetchAttachmentPart({
          client, message, uid, resolvedIndex, meta, rawMeta, strict, byteLimit, tooLarge, relocated,
        });
      }
      operation = 'fetch_source';
      const sourceMessage = await client.fetchOne(uid, {
        uid: true,
        source: { start: 0, maxLength: maxMessageBytes + 1 },
      }, { uid: true });
      if (!sourceMessage) return null;
      const source = sourceMessage.source;
      if (!Buffer.isBuffer(source) || source.length > maxMessageBytes) {
        throw sourceUnavailable();
      }
      if (verify && sourceMessage.uid !== uid) throw attachmentIdentityError();
      operation = 'parse_source';
      const parsed = await simpleParser(source);
      if (verify && parsed.messageId !== message.messageId) throw attachmentIdentityError();
      const picked = verify ? strictParsedAttachment(parsed.attachments, resolvedIndex, meta)
        : pickParsedAttachment(parsed.attachments, resolvedIndex, meta);
      if (verify && !picked) throw attachmentIdentityError();
      const body = picked?.content;
      if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
        throw new NotFoundError('Attachment not found in the original message.');
      }
      if (strict && body.length > byteLimit) throw tooLarge();
      return {
        filename: picked.filename || meta.filename || 'attachment',
        contentType: picked.contentType || meta.contentType || 'application/octet-stream',
        body: Buffer.from(body),
        contentId: picked.cid || meta.contentId || null,
      };
    }

    try {
      await client.connect();
      operation = 'open_mailbox';
      lock = await client.getMailboxLock(message.mailbox || 'INBOX', { readOnly: true });
      if (strict && ((client.mailbox?.path && client.mailbox.path !== message.mailbox)
        || (previousUidValidity != null && String(previousUidValidity) !== String(client.mailbox?.uidValidity)))) {
        throw attachmentIdentityError();
      }
      let value = await readAtUid(message.uid);
      if (value == null) {
        operation = 'relocate';
        lock?.release();
        lock = null;
        const located = await locateMovedAttachment(client, message);
        if (!located) {
          logger.info({ accountId: account.id, messageId, mailbox: message.mailbox }, 'Attachment fetch could not relocate a missing message');
          throw missingOnServer();
        }
        logger.info({
          accountId: account.id,
          messageId,
          fromMailbox: message.mailbox,
          toMailbox: located.mailbox,
          uid: located.uid,
        }, 'Attachment fetch relocated a missing message');
        lock = located.lock;
        value = await readAtUid(located.uid, { relocated: true });
        if (value == null) throw missingOnServer();
      }
      if (!strict) rememberAttachment(cacheKey, value);
      return value;
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ServiceUnavailableError || error instanceof ValidationError) throw error;
      // Command text can contain credentials, and response/parser text may
      // contain mail content. Emit only fixed diagnostic enums for this path.
      logger.warn({ messageId, ...attachmentFailureDiagnostic(error, operation) }, 'IMAP attachment download failed');
      throw new ServiceUnavailableError('Could not download this attachment from the mail server.', 'ATTACHMENT_IMAP_FAILED');
    } finally {
      lock?.release();
      await client.logout().catch(() => {});
    }
  }

  async function verifyAccountConnections(account, credentials) {
    // Validate both auth variants synchronously so malformed input is a 400 and
    // never opens either socket.
    buildAuth(credentials, account.email, 'imap');
    buildAuth(credentials, account.email, 'smtp');

    const checkImap = async () => {
      const client = newImapClient(account, credentials);
      try {
        await client.connect();
      } finally {
        await client.logout().catch(() => {});
      }
    };
    const checkSmtp = async () => {
      const transport = newSmtpTransport(account, credentials);
      try {
        await transport.verify();
      } finally {
        transport.close?.();
      }
    };
    const [imap, smtp] = await Promise.allSettled([checkImap(), checkSmtp()]);
    const outcomes = {
      imap: imap.status === 'fulfilled'
        ? { ok: true }
        : { ok: false, ...classifyMailConnectionError(imap.reason, { protocol: 'imap', provider: account.provider }) },
      smtp: smtp.status === 'fulfilled'
        ? { ok: true }
        : { ok: false, ...classifyMailConnectionError(smtp.reason, { protocol: 'smtp', provider: account.provider }) },
    };
    if (!outcomes.imap.ok || !outcomes.smtp.ok) throw connectionTestError(outcomes);
    return { imap: true, smtp: true };
  }

  async function testSettings(input) {
    const email = String(input?.email || '').trim().toLowerCase();
    if (!isEmail(email)) throw new ValidationError('A valid account email is required.');
    if (!input?.credentials || typeof input.credentials !== 'object') {
      throw new ValidationError('Account credentials are required for a connection test.');
    }
    const connection = accountConnection({ ...input, email });
    return verifyAccountConnections({
      email,
      provider: connection.provider,
      imap_host: connection.imap.host,
      imap_port: connection.imap.port,
      imap_secure: Number(connection.imap.secure),
      smtp_host: connection.smtp.host,
      smtp_port: connection.smtp.port,
      smtp_secure: Number(connection.smtp.secure),
    }, input.credentials);
  }

  async function testAccount(accountId) {
    const { account, credentials } = accountAndCredentials(accountId);
    return verifyAccountConnections(account, credentials);
  }

  async function appendProviderSentCopy({ account, credentials, rawMessage, sentAt }) {
    if (String(account.provider || '').toLowerCase() === 'gmail') {
      const status = { attempted: false, status: 'provider-managed', reason: 'gmail-auto-copies-sent' };
      logger.info({ accountId: account.id, sentCopy: status }, 'Provider Sent copy status');
      return status;
    }

    let client;
    try {
      client = newImapClient(account, credentials);
      await client.connect();
      const sent = discoverSyncMailboxes(await client.list()).find((descriptor) => descriptor.role === 'sent');
      if (!sent) {
        const status = { attempted: true, status: 'skipped', reason: 'sent-mailbox-not-found' };
        logger.info({ accountId: account.id, sentCopy: status }, 'Provider Sent copy status');
        return status;
      }
      const appended = await client.append(sent.mailbox, rawMessage, ['\\Seen'], sentAt);
      if (!appended) {
        const error = new Error('IMAP server rejected APPEND.');
        error.code = 'IMAP_APPEND_REJECTED';
        throw error;
      }
      const status = { attempted: true, status: 'appended', mailbox: sent.mailbox };
      logger.info({ accountId: account.id, sentCopy: status }, 'Provider Sent copy status');
      return status;
    } catch (error) {
      const status = { attempted: true, status: 'failed', reason: sentAppendFailureCode(error, account) };
      // Do not attach the upstream Error object: an IMAP response can include
      // authentication context or server implementation details.
      logger.warn({ accountId: account.id, sentCopy: status }, 'Provider Sent copy could not be appended after SMTP accepted the message');
      return status;
    } finally {
      await client?.logout().catch(() => {});
    }
  }

  // ---- Server drafts --------------------------------------------------------
  // A draft is a message in the account's own Drafts mailbox, flagged \Draft.
  // Saving APPENDs the new version and then expunges the version it replaces,
  // which is what Thunderbird, Apple Mail and Gmail's own IMAP clients do. The
  // local row keeps one id across versions so callers can keep saving to it.

  const FALLBACK_DRAFTS_MAILBOX = 'Drafts';

  async function locateDraftsMailbox(client) {
    const drafts = discoverSyncMailboxes(await client.list()).find((descriptor) => descriptor.role === 'drafts');
    if (drafts) return { mailbox: drafts.mailbox, created: false };
    // Every mainstream provider has one; a bare Dovecot/Mail-in-a-Box account
    // may not until a client creates it. Create it where other clients would.
    await client.mailboxCreate(FALLBACK_DRAFTS_MAILBOX);
    return { mailbox: FALLBACK_DRAFTS_MAILBOX, created: true };
  }

  async function appendedDraftUid(client, mailbox, appended, messageId) {
    const uid = Number(appended?.uid);
    if (Number.isSafeInteger(uid) && uid > 0) return uid;
    // No UIDPLUS: find the copy by its unique Message-ID. If even that fails
    // the row stays uid-less and the next Drafts sync fills the UID in.
    let lock;
    try {
      lock = await client.getMailboxLock(mailbox);
      const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
      const found = Array.isArray(uids) ? uids.map(Number).filter((value) => Number.isSafeInteger(value) && value > 0) : [];
      return found.length ? Math.max(...found) : null;
    } catch {
      return null;
    } finally {
      lock?.release();
    }
  }

  /**
   * Expunge the server copy a save replaced. Only deletes when the UID still
   * holds the same Message-ID, so a stale UID (UIDVALIDITY reset, another
   * client's edit) can never take an unrelated message with it.
   */
  async function deleteServerDraftCopy(client, { mailbox, uid, messageId }) {
    if (!mailbox) return { status: 'skipped', reason: 'no-imap-mailbox' };
    if (!messageId) return { status: 'kept', reason: 'no-message-id' };
    let lock;
    try {
      lock = await client.getMailboxLock(mailbox);
      if (!Number.isInteger(uid) || uid < 1) {
        // Saved without UIDPLUS and not synced yet: the Message-ID is unique
        // to this one version, so a single match is that copy.
        const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
        if (!Array.isArray(uids) || uids.length === 0) return { status: 'skipped', reason: 'already-gone' };
        if (uids.length > 1) return { status: 'kept', reason: 'ambiguous-message-id' };
        uid = Number(uids[0]);
      }
      const found = await client.fetchOne(uid, { uid: true, envelope: true }, { uid: true });
      if (!found) return { status: 'skipped', reason: 'already-gone' };
      const serverId = normalizeMessageIds(found.envelope?.messageId)[0] || null;
      if (serverId !== normalizeMessageIds(messageId)[0]) return { status: 'kept', reason: 'message-id-mismatch' };
      const deleted = await client.messageDelete(uid, { uid: true });
      return deleted ? { status: 'deleted' } : { status: 'failed', reason: 'imap-delete-rejected' };
    } catch (error) {
      logger.warn({ mailbox, code: classifyMailConnectionError(error, { protocol: 'imap' }).code }, 'Previous server draft could not be removed');
      return { status: 'failed', reason: 'imap-delete-failed' };
    } finally {
      lock?.release();
    }
  }

  async function withDraftClient(account, credentials, fn) {
    const client = newImapClient(account, credentials);
    try {
      await client.connect();
      return await fn(client);
    } catch (error) {
      if (error instanceof ValidationError || error instanceof NotFoundError || error instanceof ServiceUnavailableError) throw error;
      const classified = classifyMailConnectionError(error, { protocol: 'imap', provider: account.provider });
      logger.warn({ accountId: account.id, code: classified.code }, 'Server draft could not be saved');
      const failure = new ServiceUnavailableError(
        'The draft could not be saved to the mail server\'s Drafts folder. Check the account\'s IMAP settings and try again.',
        'DRAFT_SAVE_FAILED',
      );
      failure.details = { reason: classified.code };
      throw failure;
    } finally {
      await client.logout().catch(() => {});
    }
  }

  function withoutUrlAttachments(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const strip = (list) => (Array.isArray(list) ? list.filter((item) => !item?.url) : list);
    return { ...input, attachments: strip(input.attachments), addAttachments: strip(input.addAttachments) };
  }

  /** Bytes for attachments a server draft carries but aMail never stored. */
  async function draftAttachmentsWithBytes(plan) {
    if (!plan.server || plan.attachments.every((attachment) => attachment.content)) return plan.attachments;
    const existing = [];
    for (const meta of plan.server.attachments) {
      if (meta.content) {
        existing.push(meta);
        continue;
      }
      let fetched;
      try {
        // Strict: the cached UID must still hold this draft (same UIDVALIDITY,
        // Message-ID and part), or another message's file would be copied in.
        fetched = await fetchAttachment(plan.server.id, meta.index, { strict: true, maxBytes: MAX_COMPOSE_ATTACHMENT_BYTES });
      } catch (error) {
        if (!(error instanceof NotFoundError || error instanceof ServiceUnavailableError || error instanceof ValidationError)) throw error;
        throw new ValidationError(
          `${meta.filename || 'An attachment'} could not be read from the server copy of this draft. Sync the mailbox, or attach the file again.`,
          { reason: error.code || 'ATTACHMENT_UNAVAILABLE' },
        );
      }
      existing.push({ ...meta, content: Buffer.from(fetched.body).toString('base64'), size: fetched.body.length });
    }
    const merged = mergeDraftAttachments(plan.incomingAttachments, existing);
    const missing = merged.find((attachment) => !attachment.content);
    if (missing) {
      throw new ValidationError(`${missing.filename} is not in this draft any more. Attach the file again or remove it.`);
    }
    return merged;
  }

  /**
   * Save a draft to the account's server Drafts mailbox. Never sends mail.
   * `draftId` may name a server draft (a messages row) or an old local-only
   * draft; the latter is moved to the server and its local copy removed.
   */
  async function saveDraft(input = {}, draftId = null) {
    // Plan once to learn the account; plan again inside the lock so a save
    // that waited sees the UID the previous save left behind. The first plan
    // skips `{ url }` attachments: they are downloaded only after the draft,
    // account and write policy check out, and outside the lock so a slow
    // download does not hold up other saves on the account.
    const firstPlan = prepareDraft(repos, withoutUrlAttachments(input), draftId);
    assertImapWritesAllowed(firstPlan.accountId);
    // Check the file count with the URLs included before downloading any.
    const urlCount = ['attachments', 'addAttachments']
      .reduce((sum, key) => sum + (Array.isArray(input?.[key]) ? input[key].filter((item) => item?.url).length : 0), 0);
    if (urlCount && firstPlan.attachments.filter((item) => !item.contentId).length + urlCount > MAX_COMPOSE_ATTACHMENT_COUNT) {
      throw new ValidationError(`Attach at most ${MAX_COMPOSE_ATTACHMENT_COUNT} files.`);
    }
    const resolved = await resolveAttachmentReferences(input, draftAttachmentFetcher);
    return withDraftLock(firstPlan.accountId, () => saveDraftLocked(resolved, draftId));
  }

  async function saveDraftLocked(input, draftId) {
    const plan = prepareDraft(repos, input, draftId);
    assertImapWritesAllowed(plan.accountId);
    const { account, credentials } = accountAndCredentials(plan.accountId);
    const attachments = await draftAttachmentsWithBytes(plan);
    const messageId = createMessageId(account);
    const savedAt = new Date();
    const raw = await compileMessage({
      messageId,
      date: savedAt,
      from: { name: account.display_name, address: account.email },
      to: recipientsToHeader(plan.to) || undefined,
      cc: recipientsToHeader(plan.cc) || undefined,
      // Unlike a sent message, a draft keeps its Bcc header: it is only on
      // the owner's server, and the client that sends it needs the list.
      bcc: recipientsToHeader(plan.bcc) || undefined,
      subject: plan.subject,
      text: plan.textBody || textSnippet(plan.htmlBody),
      html: plan.htmlBody || undefined,
      inReplyTo: plan.inReplyTo || undefined,
      references: plan.references.length ? plan.references.join(' ') : undefined,
      headers: { 'X-Mailer': 'aMail' },
      attachments: attachments.length ? mailerAttachments(attachments, { shownContentIds: referencedContentIds(plan.htmlBody) }) : undefined,
    });
    const rawMessage = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''));
    if (!rawMessage.length) throw new Error('RFC822 compilation produced an empty draft.');

    const server = await withDraftClient(account, credentials, async (client) => {
      const target = await locateDraftsMailbox(client);
      const appended = await client.append(target.mailbox, rawMessage, ['\\Draft', '\\Seen'], savedAt);
      if (!appended) {
        throw new ServiceUnavailableError('The mail server refused to store the draft.', 'DRAFT_APPEND_REJECTED');
      }
      const uid = await appendedDraftUid(client, target.mailbox, appended, messageId);
      const previous = plan.server
        ? await deleteServerDraftCopy(client, plan.server)
        : { status: 'none' };
      return { mailbox: target.mailbox, uid, createdMailbox: target.created, previous };
    });

    const row = {
      account_id: account.id,
      mailbox: server.mailbox,
      uid: server.uid,
      rfc_message_id: messageId,
      in_reply_to: plan.inReplyTo,
      references_json: stringify(plan.references),
      subject: plan.subject || '(no subject)',
      from_name: account.display_name || '',
      from_email: account.email,
      to_json: stringify(plan.to),
      cc_json: stringify(plan.cc),
      bcc_json: stringify(plan.bcc),
      reply_to_json: null,
      sent_at: savedAt.toISOString(),
      received_at: savedAt.toISOString(),
      html_body: sanitizeEmailHtml(plan.htmlBody || toSafeHtmlFromText(plan.textBody)).html,
      text_body: plan.textBody,
      snippet: textSnippet(plan.textBody || plan.htmlBody),
      attachments_json: stringify(storedAttachmentRecords(attachments)),
      labels_json: '[]',
      is_read: 1,
      is_starred: 0,
      is_archived: 0,
      is_trashed: 0,
      is_spam: 0,
      snoozed_until: null,
      is_sent: 0,
      is_draft: 1,
      source_imported: 1,
    };
    let saved = null;
    if (plan.server) {
      const thread = plan.threadId ? repos.threads.get(plan.threadId) : null;
      saved = repos.messages.replace(plan.server.id, { ...row, thread_id: thread?.id || plan.server.threadId });
    }
    // The row can be gone if a Drafts sync removed it while this save ran;
    // the server already holds the new copy, so store it as a fresh row.
    if (!saved) {
      const thread = resolveThread({
        accountId: account.id,
        subject: plan.subject,
        inReplyTo: plan.inReplyTo,
        references: plan.references,
        threadId: plan.threadId,
      });
      saved = repos.messages.upsert({ ...row, thread_id: thread.id });
      if (plan.legacy) repos.drafts.remove(plan.legacy.id);
    }
    repos.messages.setComposeHtml(saved.id, plan.htmlBody);
    logger.info({
      accountId: account.id,
      draft: { mailbox: server.mailbox, hasUid: Boolean(server.uid), previous: server.previous.status, migrated: Boolean(plan.legacy) },
    }, 'Draft saved to the server Drafts mailbox');
    return {
      draft: providerDraft(repos, saved.id),
      created: !plan.server,
      server: {
        mailbox: server.mailbox,
        uid: server.uid,
        createdMailbox: server.createdMailbox,
        replaced: server.previous.status,
        ...(server.previous.reason ? { replacedReason: server.previous.reason } : {}),
        ...(plan.legacy ? { migratedFrom: plan.legacy.id } : {}),
      },
    };
  }

  /** Remove a server draft after it was sent. Best-effort; never fails the send. */
  async function retireSentDraft(draftId, { account, credentials }) {
    if (!draftId) return null;
    if (repos.drafts.get?.(draftId)) {
      repos.drafts.remove(draftId);
      return { status: 'deleted', location: 'local' };
    }
    const draft = providerDraft(repos, draftId);
    if (!draft || draft.accountId !== account.id) return { status: 'skipped', reason: 'draft-not-found' };
    let result;
    try {
      const client = newImapClient(account, credentials);
      try {
        await client.connect();
        result = await deleteServerDraftCopy(client, draft);
      } finally {
        await client.logout().catch(() => {});
      }
    } catch (error) {
      logger.warn({ accountId: account.id, code: classifyMailConnectionError(error, { protocol: 'imap', provider: account.provider }).code }, 'Sent draft could not be removed from the server');
      result = { status: 'failed', reason: 'imap-connection-failed' };
    }
    // Keep the row when the server still holds it, so the person can see the
    // leftover draft instead of it reappearing on a later full sync.
    if (['deleted', 'skipped'].includes(result.status)) repos.messages.remove(draft.id);
    return { ...result, location: 'server' };
  }

  /**
   * Move drafts saved by older aMail versions (local `drafts` table only) to
   * each account's server Drafts. Dry run by default: lists, connects to nothing.
   */
  async function migrateLocalDrafts({ dryRun = true, accountId = null } = {}) {
    const drafts = repos.drafts.listAll().filter((draft) => !accountId || draft.accountId === accountId);
    const protectedEmails = new Set(config.imapWriteProtectedAccounts || []);
    const items = drafts.map((draft) => {
      const summary = legacyDraftSummary(repos, draft);
      const blocked = protectedEmails.has(String(summary.accountEmail || '').trim().toLowerCase())
        ? 'imap-write-protected'
        : null;
      return { ...summary, ...(blocked ? { blocked } : {}) };
    });
    if (dryRun) return { dryRun: true, total: items.length, drafts: items };
    const results = [];
    for (const item of items) {
      if (item.blocked) {
        results.push({ ...item, status: 'skipped' });
        continue;
      }
      try {
        const saved = await saveDraft({}, item.id);
        results.push({ ...item, status: 'moved', draftId: saved.draft.id, mailbox: saved.server.mailbox });
      } catch (error) {
        results.push({ ...item, status: 'failed', error: error?.code || 'DRAFT_SAVE_FAILED' });
      }
    }
    return {
      dryRun: false,
      total: items.length,
      moved: results.filter((item) => item.status === 'moved').length,
      failed: results.filter((item) => item.status === 'failed').length,
      skipped: results.filter((item) => item.status === 'skipped').length,
      drafts: results,
    };
  }

  async function sendMessage(input) {
    assertImapWritesAllowed(input.accountId);
    const { account, credentials } = accountAndCredentials(input.accountId);
    const to = recipientList(input.to, 'To');
    const cc = recipientList(input.cc, 'Cc');
    const bcc = recipientList(input.bcc, 'Bcc');
    if (!to.length && !cc.length && !bcc.length) throw new ValidationError('At least one recipient is required.');
    if (to.length + cc.length + bcc.length > MAX_MESSAGE_RECIPIENTS) {
      throw new ValidationError(`A message can have at most ${MAX_MESSAGE_RECIPIENTS} recipients.`);
    }

    const parent = input.replyToMessageId ? repos.messages.findByRfcId(account.id, input.replyToMessageId) : null;
    const subject = String(input.subject || parent?.subject || '').trim() || '(no subject)';
    if (subject.length > 998 || /[\u0000-\u001f\u007f-\u009f]/.test(subject)) {
      throw new ValidationError('Subject must be a single line no longer than 998 characters.');
    }
    const references = [...new Set([...(parent?.references || []), parent?.messageId].filter(Boolean))];
    const rawTextBody = String(input.textBody || '');
    // Pictures pasted into the body arrive as data: URLs. Recipients' clients
    // (Gmail among them) do not show those, so each becomes an inline part
    // the body points at by Content-ID. Done first: the size limit below is
    // on the text of the message, not on the pictures in it.
    const pasted = Array.isArray(input.attachments) || input.attachments == null
      ? inlineDataImages(input.htmlBody, input.attachments ?? [])
      : { html: String(input.htmlBody || ''), attachments: input.attachments };
    const rawHtmlBody = String(pasted.html || '');
    if (rawHtmlBody.length > 1_000_000 || rawTextBody.length > 1_000_000) {
      throw new ValidationError('Message bodies must each be no longer than 1,000,000 characters.');
    }
    const htmlBody = sanitizeComposeHtml(rawHtmlBody);
    const signedWithData = appendSignature({
      html: htmlBody,
      text: rawTextBody || textSnippet(htmlBody || rawHtmlBody),
      signature: account.signature,
      includeSignature: input.includeSignature !== false,
    });
    // Second pass for a logo embedded in the signature that was just added.
    const withSignature = inlineDataImages(signedWithData.html, pasted.attachments);
    const signed = { ...signedWithData, html: withSignature.html };
    const messageId = createMessageId(account);
    const sentAt = new Date();
    const attachments = normalizeComposeAttachments(withSignature.attachments);
    const envelope = {
      from: account.email,
      to: [...to, ...cc, ...bcc].map((recipient) => recipient.email),
    };
    const message = {
      envelope,
      messageId,
      date: sentAt,
      from: { name: account.display_name, address: account.email },
      to: recipientsToHeader(to) || undefined,
      cc: recipientsToHeader(cc) || undefined,
      // Bcc intentionally exists only in the SMTP envelope. Putting it in the
      // compiled raw message would disclose hidden recipients to everyone.
      subject,
      text: signed.text,
      html: signed.html || undefined,
      inReplyTo: parent?.messageId || input.inReplyTo || undefined,
      references: references.length ? references.join(' ') : undefined,
      headers: { 'X-Mailer': 'aMail' },
      attachments: attachments.length ? mailerAttachments(attachments, { shownContentIds: referencedContentIds(signed.html) }) : undefined,
    };
    let transport;
    let rawMessage;
    let delivery;
    try {
      const compiled = await compileMessage(message);
      rawMessage = Buffer.isBuffer(compiled)
        ? compiled
        : (typeof compiled === 'string' ? Buffer.from(compiled) : null);
      if (!rawMessage?.length) throw new Error('RFC822 compilation produced an empty message.');
      transport = newSmtpTransport(account, credentials);
      const smtpResult = await transport.sendMail({ envelope, raw: rawMessage });
      delivery = smtpDeliverySummary(smtpResult, envelope.to.length, { resolved: true });
    } catch (error) {
      const rejected = smtpDeliverySummary(error, envelope.to.length);
      if (rejected.status === 'rejected') {
        logger.warn({ accountId: account.id, delivery: rejected }, 'SMTP rejected every message recipient');
        throw rejectedDeliveryError(rejected);
      }
      logger.warn({ accountId: account.id, err: cleanupError(error) }, 'SMTP send failed');
      throw new ServiceUnavailableError('Message could not be sent. Check SMTP settings and app password.', 'SMTP_SEND_FAILED');
    } finally {
      transport?.close?.();
    }

    if (delivery.acceptedCount === 0) {
      logger.warn({ accountId: account.id, delivery }, 'SMTP did not confirm any message recipient');
      throw rejectedDeliveryError(delivery);
    }
    if (delivery.status === 'partial') {
      logger.warn({ accountId: account.id, delivery }, 'SMTP accepted the message for only some recipients');
    }

    // Creating a local thread is a write. Defer it until SMTP confirms at least
    // one recipient so an all-rejected attempt cannot leave an empty thread.
    const thread = resolveThread({
      accountId: account.id,
      subject,
      inReplyTo: parent?.messageId || input.inReplyTo,
      references,
      threadId: input.threadId,
    });
    const sanitized = sanitizeEmailHtml(signed.html || toSafeHtmlFromText(signed.text));
    const saved = repos.messages.upsert({
      account_id: account.id,
      thread_id: thread.id,
      mailbox: 'Sent',
      uid: null,
      rfc_message_id: messageId,
      in_reply_to: parent?.messageId || input.inReplyTo || null,
      references_json: stringify(references),
      subject,
      from_name: account.display_name,
      from_email: account.email,
      to_json: stringify(to),
      cc_json: stringify(cc),
      bcc_json: stringify(bcc),
      reply_to_json: null,
      sent_at: sentAt.toISOString(),
      received_at: sentAt.toISOString(),
      html_body: sanitized.html,
      text_body: signed.text,
      snippet: textSnippet(signed.text),
      attachments_json: stringify(storedAttachmentRecords(attachments)),
      labels_json: '[]',
      is_read: 1,
      is_starred: 0,
      is_archived: 0,
      is_trashed: 0,
      is_spam: 0,
      snoozed_until: null,
      is_sent: 1,
    });
    messageEvents.messageSent(saved);
    const sentCopy = await appendProviderSentCopy({ account, credentials, rawMessage, sentAt });
    const draftCleanup = input.draftId ? await retireSentDraft(input.draftId, { account, credentials }) : null;
    return { ...saved, delivery, sentCopy, ...(draftCleanup ? { draftCleanup } : {}) };
  }

  async function syncMessageStateToImap(message, state) {
    // IMAP has no portable Snooze command or special-use flag. Keep the local
    // snooze timestamp authoritative rather than pretending it was synced.
    if (state.snoozedUntil !== undefined) {
      return {
        message,
        remoteSync: { attempted: false, status: 'local-only', reason: 'snooze-is-not-portable-imap' },
      };
    }
    // The analyzed flag is aMail's own agent bookkeeping; it has no IMAP
    // counterpart, so an analyzed-only change never opens a mail connection.
    const imapRelevant = ['isRead', 'isStarred', 'isArchived', 'isTrashed', 'isSpam']
      .some((key) => state[key] !== undefined);
    if (!imapRelevant) {
      return {
        message,
        remoteSync: { attempted: false, status: 'local-only', reason: 'analyzed-flag-is-local' },
      };
    }
    if (!Number.isInteger(message.uid) || message.uid < 1) {
      return {
        message,
        remoteSync: { attempted: false, status: 'local-only', reason: 'message-has-no-imap-uid' },
      };
    }
    const { account, credentials } = accountAndCredentials(message.accountId);
    // Mutations share the account's pooled session with sync. An agent or a
    // thread-wide action can issue thousands of these; a login per message
    // (and, for a thread, all of them at once) is what providers throttle.
    // ImapFlow queues commands and the mailbox lock serializes SELECTs.
    const entry = await acquirePooledClient(account, credentials);
    const client = entry.client;
    let lock;
    const action = remotePlacement(state, message);
    const flagChange = state.isRead !== undefined || state.isStarred !== undefined;
    try {
      let destination = null;
      let folders = [];
      let skipped = null;
      if (action) {
        folders = await pooledList(entry);
        destination = specialUseDestination(folders, action);
        if (!destination) {
          skipped = { attempted: false, status: 'skipped', action, reason: 'special-use-mailbox-not-found' };
        } else if (destination === message.mailbox) {
          skipped = { attempted: false, status: 'skipped', action, reason: 'already-in-destination', destination };
        }
        // No move to make, but a read or star riding along (a retried change
        // merged with this one) still has to reach the server.
        if (skipped && !flagChange) return { message, remoteSync: skipped };
      }
      lock = await client.getMailboxLock(message.mailbox || 'INBOX');
      if (state.isRead !== undefined) {
        const method = state.isRead ? 'messageFlagsAdd' : 'messageFlagsRemove';
        await client[method](message.uid, ['\\Seen'], { uid: true });
      }
      if (state.isStarred !== undefined) {
        const method = state.isStarred ? 'messageFlagsAdd' : 'messageFlagsRemove';
        await client[method](message.uid, ['\\Flagged'], { uid: true });
      }
      if (!action || skipped) {
        return {
          message,
          remoteSync: { attempted: true, status: 'synced', action: 'flags', ...(skipped ? { placement: skipped.reason } : {}) },
        };
      }
      // A message can't leave an "All Mail" folder (Gmail): it is a view of
      // every message. Restoring it to the inbox is a COPY, which on Gmail
      // adds the Inbox label. Everything else is a MOVE; ImapFlow uses MOVE when
      // available and safely falls back to COPY + EXPUNGE.
      const copyOnly = action === 'inbox' && isAllMailFolder(folders, message.mailbox);
      const moveResult = copyOnly
        ? await client.messageCopy(message.uid, destination, { uid: true })
        : await client.messageMove(message.uid, destination, { uid: true });
      if (!moveResult) throw new Error(`IMAP ${action} move was rejected`);

      let movedMessage = message;
      let tracking = 'awaiting-mailbox-sync';
      try {
        movedMessage = repos.messages.relocate(message.id, {
          mailbox: destination,
          // UIDPLUS gives us the destination UID. Without it, null prevents a
          // later flag mutation from accidentally targeting a stale source UID.
          uid: mappedUid(moveResult, message.uid),
        }) || message;
        tracking = movedMessage.uid ? 'updated' : 'awaiting-mailbox-sync';
      } catch (error) {
        logger.warn({ messageId: message.id, err: cleanupError(error) }, 'IMAP move succeeded but local UID tracking could not be updated');
        tracking = 'untracked';
      }
      return {
        message: movedMessage,
        remoteSync: { attempted: true, status: 'moved', action, destination, tracking },
      };
    } catch (error) {
      if (imapPool.get(account.id) === entry && (failedImapClients.has(client) || !entry.usable)) {
        await evictPoolEntry(account.id);
      }
      throw error;
    } finally {
      lock?.release();
      if (imapPool.get(account.id) === entry) releasePooledClient(account.id);
    }
  }

  async function hydrateMessageSource(id, { signal } = {}) {
    const message = repos.messages.get(id);
    if (!message) throw new NotFoundError('Message not found.');
    if (message.sourceImported !== false) return message;
    if (!Number.isInteger(message.uid) || message.uid < 1) return message;
    const { account, credentials } = accountAndCredentials(message.accountId);
    const generation = accountGeneration(account.id);
    const maxMessageBytes = Number.isSafeInteger(config.syncMaxMessageBytes)
      ? config.syncMaxMessageBytes
      : DEFAULT_SYNC_MAX_MESSAGE_BYTES;
    const client = newImapClient(account, credentials);
    let lock;
    try {
      if (signal?.aborted) return message;
      await client.connect();
      lock = await client.getMailboxLock(message.mailbox || 'INBOX', { readOnly: true });
      const sourceMessage = await client.fetchOne(message.uid, {
        uid: true,
        envelope: true,
        flags: true,
        labels: true,
        internalDate: true,
        source: { start: 0, maxLength: maxMessageBytes + 1 },
      }, { uid: true });
      const source = sourceMessage?.source;
      const mailbox = message.mailbox || 'INBOX';
      const role = message.isDraft ? 'drafts' : folderForMailbox(message.mailbox);
      let payload = null;
      if (Buffer.isBuffer(source) && source.length > maxMessageBytes) {
        // Too large to keep whole: import the text and attachment list, and
        // let fetchAttachment download each file by its part.
        payload = await partialImportPayload({ account, client, mailbox, role, uid: message.uid, generation });
      } else if (Buffer.isBuffer(source)) {
        payload = await ingestImapMessage({
          account,
          mailbox,
          role,
          generation,
          message: { ...sourceMessage, source },
        });
      }
      if (!payload) return message;
      // A UID can be reused after UIDVALIDITY changes; never fill this row
      // with another message's content.
      if (message.messageId && payload.rfc_message_id && payload.rfc_message_id !== message.messageId) return message;
      payload.source_imported ??= 1;
      return repos.messages.upsert(payload) || message;
    } catch (error) {
      logger.warn({ messageId: id, err: cleanupError(error) }, 'Could not hydrate message source from IMAP');
      return message;
    } finally {
      lock?.release();
      await client.logout().catch(() => {});
    }
  }

  /**
   * Find and re-import messages aMail holds only partly. Two kinds:
   *
   * - Rows a search built from envelopes alone (source_imported = 0): no
   *   body, files listed by name at 0 bytes. Re-imported in full when they fit
   *   the sync size cap, and otherwise as a partial import (text and file
   *   list, files downloaded one part at a time).
   * - Messages sync passed over because they were larger than the cap
   *   (includeSkipped, one account): found with IMAP SEARCH LARGER, inside
   *   the last sinceDays days, and imported in parts.
   *
   * dryRun only counts. Every IMAP step is read-only (EXAMINE, BODY.PEEK).
   * Re-imported messages join the not-yet-analyzed queue like new mail.
   */
  async function repairIncompleteMessages({
    accountId = null,
    dryRun = true,
    limit = 10,
    offset = 0,
    withAttachmentsOnly = true,
    includeSkipped = false,
    sinceDays = 30,
  } = {}) {
    if (accountId && !repos.accounts.getRaw(accountId)) throw new NotFoundError('Account not found.');
    if (includeSkipped && !accountId) throw new ValidationError('includeSkipped needs an accountId.');
    const take = Math.min(Math.max(Number(limit) || 0, 1), 25);
    const before = repos.messages.incompleteSummary?.({ accountId }) || [];
    const result = {
      dryRun: Boolean(dryRun),
      incomplete: before,
      totalIncomplete: before.reduce((sum, row) => sum + row.messages, 0),
      totalWithAttachments: before.reduce((sum, row) => sum + row.withAttachments, 0),
    };
    if (includeSkipped) {
      result.skippedLarge = await repairSkippedLargeMessages(accountId, {
        sinceDays: Math.min(Math.max(Number(sinceDays) || 30, 1), 365),
        importLimit: dryRun ? 0 : take,
      });
    }
    if (dryRun) return result;
    const ids = repos.messages.incompleteIds({
      accountId, withAttachments: withAttachmentsOnly !== false, limit: take, offset: Math.max(Number(offset) || 0, 0),
    });
    const repaired = [];
    const failed = [];
    for (const id of ids) {
      const message = await hydrateMessageSource(id);
      if (message?.sourceImported === false) {
        failed.push(id);
        continue;
      }
      let raw = [];
      try {
        raw = JSON.parse(repos.messages.getRaw?.(id)?.attachments_json || '[]');
      } catch {
        raw = [];
      }
      const partial = Array.isArray(raw) && raw.some((item) => typeof item?.part === 'string');
      repaired.push({ id, import: partial ? 'partial' : 'full' });
    }
    const after = repos.messages.incompleteSummary?.({ accountId }) || [];
    return {
      ...result,
      repaired,
      failed,
      remaining: after.reduce((sum, row) => sum + row.messages, 0),
      // Failures stay incomplete; pass this offset to step past them.
      nextOffset: failed.length ? Math.max(Number(offset) || 0, 0) + failed.length : Math.max(Number(offset) || 0, 0),
    };
  }

  async function repairSkippedLargeMessages(accountId, { sinceDays, importLimit }) {
    const { account, credentials } = accountAndCredentials(accountId);
    const generation = accountGeneration(account.id);
    const maxMessageBytes = Number.isSafeInteger(config.syncMaxMessageBytes)
      ? config.syncMaxMessageBytes
      : DEFAULT_SYNC_MAX_MESSAGE_BYTES;
    const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
    const out = { sinceDays, maxMessageBytes, found: 0, imported: 0, alreadyCopied: 0, failed: 0, remaining: 0, mailboxes: [] };
    let budget = importLimit;
    let attempted = 0;
    const client = newImapClient(account, credentials);
    try {
      await client.connect();
      const descriptors = discoverSyncMailboxes(await client.list())
        .filter((item) => item.role !== 'trash' && item.role !== 'spam');
      for (const descriptor of descriptors) {
        assertAccountGeneration(account.id, generation);
        const syncState = repos.sync.get(account.id, descriptor.mailbox);
        const lastUid = Number(syncState?.last_uid || 0);
        if (!lastUid) continue;
        let lock;
        const row = { mailbox: descriptor.mailbox, found: 0, imported: 0 };
        try {
          lock = await client.getMailboxLock(descriptor.mailbox, { readOnly: true });
          if (syncState?.uid_validity != null && String(syncState.uid_validity) !== String(client.mailbox?.uidValidity)) {
            row.uidValidityChanged = true;
            out.mailboxes.push(row);
            continue;
          }
          const uids = await client.search({ since, larger: maxMessageBytes }, { uid: true });
          // Only UIDs sync already moved past; newer ones are imported by sync.
          let missing = (Array.isArray(uids) ? uids : [])
            .map(Number)
            .filter((uid) => Number.isInteger(uid) && uid > 0 && uid <= lastUid)
            .filter((uid) => !repos.messages.findByUid(account.id, descriptor.mailbox, uid))
            .sort((left, right) => right - left);
          if (descriptor.allMailMirror && missing.length) {
            // Gmail's All Mail holds a copy of every inbox and sent message;
            // a copy aMail already has under another mailbox is not missing.
            const copied = new Set();
            for await (const item of client.fetch(missing.join(','), { uid: true, envelope: true }, { uid: true })) {
              const messageId = item.envelope?.messageId;
              if (messageId && repos.messages.findByRfcId(account.id, messageId)) copied.add(Number(item.uid));
            }
            out.alreadyCopied += copied.size;
            missing = missing.filter((uid) => !copied.has(uid));
          }
          row.found = missing.length;
          out.found += missing.length;
          for (const uid of missing) {
            if (budget <= 0) break;
            budget -= 1;
            attempted += 1;
            try {
              const payload = await partialImportPayload({
                account, client, mailbox: descriptor.mailbox, role: descriptor.role, allMailMirror: descriptor.allMailMirror, uid, generation,
              });
              if (payload === false) {
                out.alreadyCopied += 1;
              } else if (payload && repos.messages.upsert(payload)) {
                row.imported += 1;
                out.imported += 1;
              } else {
                out.failed += 1;
              }
            } catch (error) {
              assertAccountGeneration(account.id, generation);
              out.failed += 1;
              logger.warn(
                { accountId: account.id, mailbox: descriptor.mailbox, uid, ...attachmentFailureDiagnostic(error, 'repair_partial_import') },
                'Large message could not be imported in parts during repair',
              );
            }
          }
        } finally {
          lock?.release();
        }
        out.mailboxes.push(row);
      }
    } finally {
      await client.logout().catch(() => {});
    }
    // Not tried yet; a failed UID is still missing and is tried again next call.
    out.remaining = Math.max(0, out.found - attempted);
    return out;
  }

  function storeSearchPayloads(pending, threadIds, accountId) {
    if (!pending.length) return;
    const write = () => {
      for (const payload of pending) {
        try {
          const saved = repos.messages.upsert(payload);
          if (saved?.threadId) threadIds.add(saved.threadId);
        } catch (error) {
          logger.warn({ accountId, err: cleanupError(error) }, 'IMAP SEARCH hit could not be stored');
        }
      }
    };
    if (typeof repos.runWriteBatch === 'function') repos.runWriteBatch(write);
    else write();
  }

  async function searchAccountMailboxes({
    account,
    credentials,
    parsed,
    folder,
    abort,
    mode = 'shallow',
    onProgress = null,
    onHits = null,
    paceMs = null,
  }) {
    const deep = mode === 'deep';
    const generation = accountGeneration(account.id);
    const entry = await acquirePooledClient(account, credentials);
    const client = entry.client;
    const threadIds = new Set();
    const mailboxGap = paceMs == null ? (deep ? IMAP_DEEP_MAILBOX_GAP_MS : 0) : paceMs;
    const batchGap = paceMs == null ? (deep ? IMAP_DEEP_BATCH_GAP_MS : 0) : paceMs;
    try {
      const folders = await pooledList(entry);
      const discovered = deep ? discoverSearchMailboxes(folders) : discoverSyncMailboxes(folders);
      const mailboxCap = deep ? IMAP_DEEP_MAILBOX_CAP : IMAP_SEARCH_MAILBOX_CAP;
      const descriptors = (deep ? mailboxesForDeepSearch : mailboxesForSearch)(discovered, folder).slice(0, mailboxCap);
      const useGmraw = canUseGmraw(account, client);
      if (!useGmraw && !imapSearchIsSelective(parsed)) return { threadIds: [...threadIds], mailboxes: descriptors };
      const raw = useGmraw ? toGmailRawQuery(parsed) : '';
      const imapQuery = useGmraw ? (raw ? { gmraw: raw } : null) : toImapSearchQuery(parsed);
      if (!imapQuery) return { threadIds: [...threadIds], mailboxes: descriptors };
      onProgress?.({
        accountId: account.id,
        email: account.email,
        mailbox: null,
        phase: 'list',
        folderIndex: -1,
        folderCount: descriptors.length,
        folders: descriptors.map((item) => item.mailbox),
      });
      const uidCap = deep ? IMAP_DEEP_SEARCH_UID_CAP : IMAP_SEARCH_UID_CAP;
      const fetchCap = deep ? IMAP_DEEP_SEARCH_UID_CAP : IMAP_ENVELOPE_FETCH_CAP;
      const batchSize = deep ? IMAP_DEEP_ENVELOPE_BATCH : IMAP_ENVELOPE_FETCH_CAP;
      for (const [index, descriptor] of descriptors.entries()) {
        if (abort?.aborted) return { threadIds: [...threadIds], mailboxes: descriptors };
        let lock;
        try {
          lock = await client.getMailboxLock(descriptor.mailbox, { readOnly: true });
          const uids = newestUids(await client.search(imapQuery, { uid: true }) || [], uidCap);
          if (abort?.aborted) return { threadIds: [...threadIds], mailboxes: descriptors };
          const missing = [];
          for (const uid of uids) {
            const existing = repos.messages.findByUid?.(account.id, descriptor.mailbox, uid);
            if (existing) {
              if (existing.threadId) threadIds.add(existing.threadId);
              continue;
            }
            missing.push(uid);
            if (missing.length >= fetchCap) break;
          }
          for (let offset = 0; offset < missing.length; offset += batchSize) {
            if (abort?.aborted) return { threadIds: [...threadIds], mailboxes: descriptors };
            const batch = missing.slice(offset, offset + batchSize);
            const pending = [];
            for await (const message of client.fetch(batch.join(','), {
              uid: true,
              envelope: true,
              flags: true,
              labels: true,
              internalDate: true,
              bodyStructure: true,
            }, { uid: true })) {
              if (abort?.aborted) return { threadIds: [...threadIds], mailboxes: descriptors };
              if (parsed.hasAttachment != null && !useGmraw) {
                const filenames = bodyStructureFilenames(message.bodyStructure);
                if (parsed.hasAttachment === true && !filenames.length) continue;
                if (parsed.hasAttachment === false && filenames.length) continue;
              }
              const payload = envelopeSearchPayload({
                account,
                mailbox: descriptor.mailbox,
                role: descriptor.role,
                allMailMirror: descriptor.allMailMirror,
                message,
              });
              if (payload) pending.push(payload);
            }
            storeSearchPayloads(pending, threadIds, account.id);
            assertAccountGeneration(account.id, generation);
            if (pending.length) {
              await onHits?.({ accountId: account.id, mailbox: descriptor.mailbox, threadIds: [...threadIds] });
            }
            if (offset + batchSize < missing.length) await delay(batchGap, abort);
          }
        } catch (error) {
          logger.warn({ accountId: account.id, err: cleanupError(error) }, 'IMAP SEARCH failed for a mailbox');
        } finally {
          lock?.release();
        }
        onProgress?.({
          accountId: account.id,
          email: account.email,
          mailbox: descriptor.mailbox,
          folderIndex: index,
          folderCount: descriptors.length,
          threadIds: [...threadIds],
        });
        if (index < descriptors.length - 1) await delay(mailboxGap, abort);
      }
      return { threadIds: [...threadIds], mailboxes: descriptors };
    } finally {
      if (imapPool.get(account.id) === entry) releasePooledClient(account.id);
    }
  }

  async function searchAndMaterialize({
    accounts = [],
    parsed,
    folder = 'inbox',
    signal,
    mode = 'shallow',
    onProgress = null,
    onHits = null,
    paceMs = null,
  } = {}) {
    const deep = mode === 'deep';
    const generation = deep ? searchGeneration : ++searchGeneration;
    if (!deep) activeSearchAbort?.abort();
    const abort = new AbortController();
    if (!deep) activeSearchAbort = abort;
    if (signal) {
      if (signal.aborted) abort.abort();
      else signal.addEventListener?.('abort', () => abort.abort(), { once: true });
    }
    const run = async () => {
      const threadIds = [];
      if ((!deep && generation !== searchGeneration) || abort.aborted) return { cancelled: true, threadIds };
      // Search uses the accounts already in this list request. Disabled background
      // sync must not hide provider SEARCH for leftover-text human queries.
      const list = (accounts || []).filter(Boolean);
      const accountGap = paceMs == null ? (deep ? IMAP_DEEP_ACCOUNT_GAP_MS : 0) : paceMs;
      for (const [index, account] of list.entries()) {
        if ((!deep && generation !== searchGeneration) || abort.aborted) return { cancelled: true, threadIds };
        try {
          const raw = repos.accounts.getRaw(account.id) || account;
          const credentials = decryptJson(raw.credential_ciphertext, config.credentialKey);
          const found = await searchAccountMailboxes({
            account: raw,
            credentials,
            parsed,
            folder,
            abort,
            mode,
            onProgress: (progress) => {
              onProgress?.({
                ...progress,
                accountIndex: index,
                accountCount: list.length,
              });
            },
            onHits,
            paceMs,
          });
          const ids = Array.isArray(found) ? found : found?.threadIds;
          if (Array.isArray(ids)) threadIds.push(...ids);
        } catch (error) {
          logger.warn({ accountId: account.id, err: cleanupError(error) }, 'IMAP SEARCH fallback failed for an account');
          onProgress?.({
            accountId: account.id,
            email: account.email,
            mailbox: null,
            accountIndex: index,
            accountCount: list.length,
            error: true,
          });
        }
        if (index < list.length - 1) await delay(accountGap, abort);
      }
      return {
        cancelled: abort.aborted || (!deep && generation !== searchGeneration),
        threadIds: [...new Set(threadIds)],
      };
    };
    const queued = searchChain.then(run, run);
    searchChain = queued.catch(() => {});
    return queued;
  }

  function queueRemoteOp(message, fields, error) {
    if (!repos.remoteOps?.enqueue || !fields.length) return null;
    try {
      return repos.remoteOps.enqueue({
        messageId: message.id,
        accountId: message.accountId,
        fields,
        nextAttemptAt: new Date(Date.now() + remoteOpDelayMs(0)).toISOString(),
        error: cleanupError(error),
      });
    } catch (queueError) {
      logger.warn({ messageId: message.id, err: cleanupError(queueError) }, 'Could not queue a failed server change for retry');
      return null;
    }
  }

  async function updateMessageState(id, state) {
    const existing = repos.messages.get(id);
    if (!existing) throw new NotFoundError('Message not found.');
    if (['isRead', 'isStarred', 'isArchived', 'isTrashed', 'isSpam'].some((key) => state[key] !== undefined)) {
      // Reject before local state, metering, credentials or a pooled IMAP
      // connection are touched, including mixed analyzed + provider changes.
      assertImapWritesAllowed(existing.accountId);
    }
    const updated = repos.messages.setState(id, state);
    // Only the transition into "analyzed" is metered, so re-marking an already
    // analyzed message (or toggling it back) never inflates the count.
    if (state.isAnalyzed === true && !existing.isAnalyzed && updated?.isAnalyzed) {
      metering?.recordAnalyzed?.(1);
      messageEvents.messageAnalyzed(updated);
    }
    // A change for this message that failed earlier rides along, so the server
    // catches up with everything still owed for it in one round trip.
    const fields = remoteOpFields(state);
    const pending = fields.length && state.snoozedUntil === undefined ? repos.remoteOps?.get?.(id) : null;
    const attempt = pending ? { ...remoteOpState(pending.fields, updated), ...state } : state;
    // Local state stays usable offline. The API response says whether IMAP
    // accepted, skipped, or failed it; a failure is queued and retried.
    try {
      const { message, remoteSync } = await syncMessageStateToImap(updated, attempt);
      if (pending) repos.remoteOps.complete(id, pending.revision);
      return { ...message, remoteSync };
    } catch (error) {
      logger.warn({ messageId: id, err: cleanupError(error) }, 'Could not synchronize message mutation to IMAP');
      const queued = queueRemoteOp(updated, remoteOpFields(attempt), error);
      return {
        ...updated,
        remoteSync: queued
          ? { attempted: true, status: 'queued', reason: 'imap-operation-failed', retryAt: queued.nextAttemptAt }
          : { attempted: true, status: 'failed', reason: 'imap-operation-failed' },
      };
    }
  }

  /**
   * Push queued server changes for one account. Runs after that account's
   * sync, one change at a time, and never throws: a failure only reschedules.
   */
  async function retryRemoteOps(accountId, { limit = REMOTE_OP_RETRY_BATCH } = {}) {
    const summary = { attempted: 0, synced: 0, failed: 0, stuck: 0 };
    if (!repos.remoteOps?.due) return summary;
    try {
      assertImapWritesAllowed(accountId);
    } catch {
      return summary;
    }
    let due;
    try {
      due = repos.remoteOps.due(accountId, { limit });
    } catch (error) {
      logger.warn({ accountId, err: cleanupError(error) }, 'Could not read queued server changes');
      return summary;
    }
    for (const op of due) {
      const message = repos.messages.get(op.messageId);
      if (!message) continue;
      summary.attempted += 1;
      try {
        await syncMessageStateToImap(message, remoteOpState(op.fields, message));
        repos.remoteOps.complete(op.messageId, op.revision);
        summary.synced += 1;
      } catch (error) {
        const attempts = op.attempts + 1;
        const stuck = attempts >= REMOTE_OP_MAX_ATTEMPTS;
        repos.remoteOps.recordFailure({
          messageId: op.messageId,
          revision: op.revision,
          nextAttemptAt: new Date(Date.now() + remoteOpDelayMs(attempts)).toISOString(),
          error: cleanupError(error),
          stuck,
        });
        summary.failed += 1;
        if (stuck) {
          summary.stuck += 1;
          logger.warn({ accountId, messageId: op.messageId, attempts, err: cleanupError(error) }, 'Server change is stuck after repeated retries');
        }
      }
    }
    if (summary.attempted) logger.info({ accountId, ...summary }, 'Retried queued server changes');
    return summary;
  }

  return {
    syncAccount,
    syncAll,
    enqueueSyncAll,
    enqueueSyncAccount,
    getSyncJob,
    latestSyncJob,
    runtimeStatus,
    onSyncFlight,
    probeInboxes,
    testSettings,
    testAccount,
    sendMessage,
    saveDraft,
    migrateLocalDrafts,
    updateMessageState,
    retryRemoteOps,
    fetchAttachment,
    hydrateMessageSource,
    repairIncompleteMessages,
    searchAndMaterialize,
    invalidateAccount,
    events: messageEvents,
    close,
  };
}
