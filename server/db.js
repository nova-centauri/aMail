import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  SMART_CATEGORY_SLUGS,
  SMART_FILTER_VERSION,
  categoryLabel,
  classifyMessage,
  isSmartCategory,
  smartFilterFingerprint,
} from './services/smart-filter.js';

const SMART_FILTER_FINGERPRINT_SETTING = 'smartFilterFingerprint';
import { ftsDocument } from './services/fts.js';
import {
  buildConversationSearch,
  executeConversationSearch,
  fromDomainExpression,
  fromLocalPartExpression,
} from './services/conversation-search.js';
import {
  createChangeVersionStore,
  stampFromRow,
} from './services/change-version.js';
import { AUTHENTICATION_COLUMNS, publicAuthentication } from './services/auth-results.js';

const json = (value, fallback = []) => {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

const stringify = (value, fallback = []) => JSON.stringify(value ?? fallback);
const now = () => new Date().toISOString();

function canonicalSchemaSql(value) {
  return String(value || '')
    .replace(/\bIF\s+NOT\s+EXISTS\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .replace(/;\s*$/, '')
    .trim()
    .toLowerCase();
}

function ensureSchemaObject(db, { type, name, sql }) {
  if (!/^[a-z0-9_]+$/i.test(name)) throw new Error(`Unsafe schema object name: ${name}`);
  const existing = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name)?.sql;
  if (canonicalSchemaSql(existing) === canonicalSchemaSql(sql)) return false;
  db.exec(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
  db.exec(sql);
  return true;
}

function ensureIndex(db, name, sql) {
  return ensureSchemaObject(db, { type: 'index', name, sql });
}

function ensureTrigger(db, name, sql) {
  return ensureSchemaObject(db, { type: 'trigger', name, sql });
}

// List/search candidates never need full message bodies. Keep this projection
// explicit so SQLite does not load them before the UI's conversation pagination.
const MESSAGE_METADATA_COLUMNS = `id, account_id, thread_id, mailbox, uid, rfc_message_id, in_reply_to,
  references_json, subject, from_name, from_email, to_json, cc_json,
  bcc_json, reply_to_json, sent_at, received_at, snippet, attachments_json,
  labels_json, is_read, is_starred, is_archived, is_trashed, is_spam,
  snoozed_until, is_sent, analyzed_at, analyzed_by, smart_category,
  smart_category_reason, source_imported, remote_missing_at, claimed_by, claimed_until,
  ${AUTHENTICATION_COLUMNS.join(', ')},
  created_at, updated_at`;

/** Inbox list hydrate: no bodies, no attachment blobs. */
const LIST_ENVELOPE_COLUMNS = `id, account_id, thread_id, mailbox, uid, rfc_message_id, subject, from_name, from_email,
  to_json, cc_json, bcc_json, reply_to_json, sent_at, received_at, snippet, labels_json,
  is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent, is_draft,
  analyzed_at, analyzed_by, smart_category, smart_category_reason, source_imported,
  ${AUTHENTICATION_COLUMNS.join(', ')},
  created_at, updated_at`;

function publicAccount(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    avatarUrl: row.avatar_blob ? `/api/accounts/${row.id}/avatar` : null,
    color: row.color,
    provider: row.provider,
    imap: { host: row.imap_host, port: row.imap_port, secure: Boolean(row.imap_secure) },
    smtp: { host: row.smtp_host, port: row.smtp_port, secure: Boolean(row.smtp_secure) },
    signature: row.signature || '',
    // Receiving-server names whose Authentication-Results headers are believed
    // for this account, on top of the global and provider defaults.
    trustedAuthservIds: json(row.trusted_authserv_ids),
    syncEnabled: Boolean(row.sync_enabled),
    lastSyncedAt: row.last_synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicMessage(row) {
  if (!row) return null;
  const category = isSmartCategory(row.smart_category) ? row.smart_category : 'primary';
  return {
    id: row.id,
    accountId: row.account_id,
    threadId: row.thread_id,
    mailbox: row.mailbox,
    uid: row.uid,
    messageId: row.rfc_message_id,
    inReplyTo: row.in_reply_to,
    references: json(row.references_json),
    subject: row.subject || '(no subject)',
    from: { name: row.from_name || '', email: row.from_email || '' },
    to: json(row.to_json),
    cc: json(row.cc_json),
    bcc: json(row.bcc_json),
    replyTo: json(row.reply_to_json, null),
    sentAt: row.sent_at,
    receivedAt: row.received_at,
    htmlBody: row.html_body || '',
    textBody: row.text_body || '',
    snippet: row.snippet || '',
    attachments: json(row.attachments_json).map((attachment, index) => ({
      index: Number.isInteger(attachment?.index) ? attachment.index : index,
      filename: attachment?.filename || attachment?.name || 'attachment',
      contentType: attachment?.contentType || 'application/octet-stream',
      size: Number(attachment?.size) || 0,
      contentId: attachment?.contentId || attachment?.cid || null,
    })),
    labels: json(row.labels_json),
    isRead: Boolean(row.is_read),
    isStarred: Boolean(row.is_starred),
    isArchived: Boolean(row.is_archived),
    isTrashed: Boolean(row.is_trashed),
    isSpam: Boolean(row.is_spam),
    snoozedUntil: row.snoozed_until,
    isSent: Boolean(row.is_sent),
    isDraft: Boolean(row.is_draft),
    // Agent-facing counterpart of read/unread: set when an agent (or person)
    // has processed this message. Stored locally; never pushed to IMAP.
    isAnalyzed: Boolean(row.analyzed_at),
    analyzedAt: row.analyzed_at || null,
    analyzedBy: row.analyzed_by || null,
    sourceImported: row.source_imported === undefined || row.source_imported === null ? true : Boolean(row.source_imported),
    // When sync last noticed this message gone from its server mailbox.
    remoteMissingAt: row.remote_missing_at || null,
    // An agent's lease on reviewing this message (claim_messages). A claim
    // whose time has passed is free for anyone to take.
    claimedBy: row.claimed_by || null,
    claimedUntil: row.claimed_by ? (row.claimed_until || null) : null,
    // SPF/DKIM/DMARC as the receiving server reported them. Null for mail
    // stored before aMail recorded these headers. See docs/webhooks.md.
    authentication: publicAuthentication(row),
    listId: row.list_id || null,
    hasListUnsubscribe: Boolean(row.list_unsubscribe),
    category,
    categoryLabel: categoryLabel(category),
    categoryReason: row.smart_category_reason || 'No automated category signal matched.',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicMessageMetadata(row) {
  const { htmlBody: _html, textBody: _text, ...message } = publicMessage(row);
  return message;
}

function publicListEnvelope(row) {
  if (!row) return null;
  const message = publicMessageMetadata({
    ...row,
    attachments_json: '[]',
    html_body: '',
    text_body: '',
    references_json: row.references_json || '[]',
  });
  message.hasAttachments = Boolean(row.has_attachment);
  return message;
}

/** Bounded review metadata. Fetch get_message for omitted bodies or clipped fields. */
function publicReviewMessage(row) {
  const message = publicMessageMetadata(row);
  let summaryTruncated = false;
  const clip = (value, limit) => {
    if (typeof value !== 'string') return value;
    if (value.length > limit) summaryTruncated = true;
    return value.slice(0, limit);
  };
  const bounded = (values, transform) => {
    if (values.length > 20) summaryTruncated = true;
    return values.slice(0, 20).map(transform);
  };
  const person = (value) => typeof value === 'string'
    ? clip(value, 320)
    : { name: clip(value?.name || '', 256), email: clip(value?.email || value?.address || '', 320) };
  message.subject = clip(message.subject, 1000);
  message.snippet = clip(message.snippet, 1000);
  message.from = person(message.from);
  for (const field of ['to', 'cc', 'bcc', 'replyTo']) {
    if (Array.isArray(message[field])) message[field] = bounded(message[field], person);
  }
  message.messageId = clip(message.messageId, 1000);
  message.inReplyTo = clip(message.inReplyTo, 1000);
  message.references = bounded(message.references, (value) => clip(value, 1000));
  message.labels = bounded(message.labels, (value) => clip(value, 256));
  message.mailbox = clip(message.mailbox, 256);
  message.categoryReason = clip(message.categoryReason, 1000);
  message.attachmentCount = message.attachments.length;
  message.hasAttachments = message.attachmentCount > 0;
  message.attachments = bounded(message.attachments, (value) => ({
    ...value,
    filename: clip(value.filename, 256),
    contentType: clip(value.contentType, 256),
    contentId: clip(value.contentId, 256),
  }));
  return { ...message, summaryTruncated };
}

function publicThread(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    subject: row.subject || '(no subject)',
    participants: json(row.participants_json),
    snippet: row.snippet || '',
    latestAt: row.latest_at,
    messageCount: row.message_count,
    unreadCount: row.unread_count,
    unanalyzedCount: Number(row.unanalyzed_count) || 0,
    isAnalyzed: (Number(row.unanalyzed_count) || 0) === 0,
    isStarred: Boolean(row.is_starred),
    labels: json(row.labels_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicDraft(row, { includeContent = true } = {}) {
  if (!row) return null;
  const attachments = json(row.attachments_json).map((attachment, index) => {
    const meta = {
      index: Number.isInteger(attachment?.index) ? attachment.index : index,
      filename: attachment?.filename || attachment?.name || 'attachment',
      contentType: attachment?.contentType || 'application/octet-stream',
      size: Number(attachment?.size) || 0,
    };
    if (attachment?.contentId || attachment?.cid) meta.contentId = attachment.contentId || attachment.cid;
    if (includeContent && attachment?.content) meta.content = attachment.content;
    return meta;
  });
  return {
    id: row.id,
    accountId: row.account_id,
    threadId: row.thread_id,
    to: json(row.to_json),
    cc: json(row.cc_json),
    bcc: json(row.bcc_json),
    subject: row.subject || '',
    htmlBody: row.html_body || '',
    textBody: row.text_body || '',
    attachments,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      avatar_blob BLOB,
      avatar_mime TEXT,
      color TEXT NOT NULL DEFAULT '#1a73e8',
      provider TEXT NOT NULL DEFAULT 'custom',
      imap_host TEXT NOT NULL,
      imap_port INTEGER NOT NULL,
      imap_secure INTEGER NOT NULL DEFAULT 1,
      smtp_host TEXT NOT NULL,
      smtp_port INTEGER NOT NULL,
      smtp_secure INTEGER NOT NULL DEFAULT 1,
      credential_ciphertext TEXT NOT NULL,
      signature TEXT NOT NULL DEFAULT '',
      sync_enabled INTEGER NOT NULL DEFAULT 1,
      last_synced_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      subject TEXT NOT NULL DEFAULT '',
      normalized_subject TEXT NOT NULL DEFAULT '',
      participants_json TEXT NOT NULL DEFAULT '[]',
      snippet TEXT NOT NULL DEFAULT '',
      latest_at TEXT NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0,
      unread_count INTEGER NOT NULL DEFAULT 0,
      unanalyzed_count INTEGER NOT NULL DEFAULT 0,
      is_starred INTEGER NOT NULL DEFAULT 0,
      labels_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_threads_folder ON threads(account_id, latest_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      mailbox TEXT NOT NULL DEFAULT 'INBOX',
      uid INTEGER,
      rfc_message_id TEXT,
      in_reply_to TEXT,
      references_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '',
      from_name TEXT NOT NULL DEFAULT '',
      from_email TEXT NOT NULL DEFAULT '',
      to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]',
      bcc_json TEXT NOT NULL DEFAULT '[]',
      reply_to_json TEXT,
      sent_at TEXT,
      received_at TEXT,
      html_body TEXT NOT NULL DEFAULT '',
      text_body TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      labels_json TEXT NOT NULL DEFAULT '[]',
      is_read INTEGER NOT NULL DEFAULT 0,
      is_starred INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_trashed INTEGER NOT NULL DEFAULT 0,
      is_spam INTEGER NOT NULL DEFAULT 0,
      snoozed_until TEXT,
      is_sent INTEGER NOT NULL DEFAULT 0,
      is_draft INTEGER NOT NULL DEFAULT 0,
      analyzed_at TEXT,
      analyzed_by TEXT NOT NULL DEFAULT '',
      smart_category TEXT NOT NULL DEFAULT 'primary' CHECK (smart_category IN ('primary', 'github_ci', 'logs', 'status', 'ops_error', 'ops_quiet')),
      smart_category_reason TEXT NOT NULL DEFAULT '',
      smart_category_rule TEXT NOT NULL DEFAULT '',
      smart_category_version INTEGER NOT NULL DEFAULT 0,
      source_imported INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(account_id, mailbox, uid)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, sent_at);
    CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages(account_id, mailbox, is_archived, is_trashed, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_rfc_id ON messages(account_id, rfc_message_id);

    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
      to_json TEXT NOT NULL DEFAULT '[]',
      cc_json TEXT NOT NULL DEFAULT '[]',
      bcc_json TEXT NOT NULL DEFAULT '[]',
      subject TEXT NOT NULL DEFAULT '',
      html_body TEXT NOT NULL DEFAULT '',
      text_body TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drafts_account ON drafts(account_id, updated_at DESC);

    -- Editable HTML of drafts aMail saved to the server. messages.html_body is
    -- the display copy (no styles, inert remote images); feeding that back to
    -- the composer would strip a draft's formatting on every save.
    CREATE TABLE IF NOT EXISTS draft_compose_html (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      html TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS change_version (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL DEFAULT 0,
      message_at TEXT,
      sync_at TEXT,
      account_at TEXT
    );
    INSERT OR IGNORE INTO change_version (id, version) VALUES (1, 0);

    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      transports_json TEXT NOT NULL DEFAULT '[]',
      name TEXT NOT NULL DEFAULT 'Passkey',
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      mailbox TEXT NOT NULL,
      last_uid INTEGER NOT NULL DEFAULT 0,
      uid_validity INTEGER,
      last_error TEXT,
      synced_at TEXT,
      PRIMARY KEY (account_id, mailbox)
    );

    CREATE TABLE IF NOT EXISTS sync_skips (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      mailbox TEXT NOT NULL,
      uid INTEGER NOT NULL,
      reason TEXT NOT NULL,
      seen_at TEXT NOT NULL,
      PRIMARY KEY (account_id, mailbox, uid)
    );
  `);
  const syncColumns = new Set(db.prepare('PRAGMA table_info(sync_state)').all().map((column) => column.name));
  if (!syncColumns.has('highest_modseq')) db.exec('ALTER TABLE sync_state ADD COLUMN highest_modseq TEXT');
  const messageColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name));
  if (!messageColumns.has('is_spam')) db.exec('ALTER TABLE messages ADD COLUMN is_spam INTEGER NOT NULL DEFAULT 0');
  if (!messageColumns.has('snoozed_until')) db.exec('ALTER TABLE messages ADD COLUMN snoozed_until TEXT');
  if (!messageColumns.has('smart_category')) db.exec("ALTER TABLE messages ADD COLUMN smart_category TEXT NOT NULL DEFAULT 'primary'");
  if (!messageColumns.has('smart_category_reason')) db.exec("ALTER TABLE messages ADD COLUMN smart_category_reason TEXT NOT NULL DEFAULT ''");
  if (!messageColumns.has('smart_category_rule')) db.exec("ALTER TABLE messages ADD COLUMN smart_category_rule TEXT NOT NULL DEFAULT ''");
  if (!messageColumns.has('smart_category_version')) db.exec('ALTER TABLE messages ADD COLUMN smart_category_version INTEGER NOT NULL DEFAULT 0');
  if (!messageColumns.has('analyzed_at')) db.exec('ALTER TABLE messages ADD COLUMN analyzed_at TEXT');
  if (!messageColumns.has('analyzed_by')) db.exec("ALTER TABLE messages ADD COLUMN analyzed_by TEXT NOT NULL DEFAULT ''");
  if (!messageColumns.has('source_imported')) db.exec('ALTER TABLE messages ADD COLUMN source_imported INTEGER NOT NULL DEFAULT 1');
  if (!messageColumns.has('is_draft')) db.exec('ALTER TABLE messages ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_smart_category ON messages(account_id, smart_category, sent_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_analyzed ON messages(account_id, analyzed_at)');
  const threadColumns = new Set(db.prepare('PRAGMA table_info(threads)').all().map((column) => column.name));
  if (!threadColumns.has('unanalyzed_count')) {
    db.exec('ALTER TABLE threads ADD COLUMN unanalyzed_count INTEGER NOT NULL DEFAULT 0');
    db.exec(`UPDATE threads SET unanalyzed_count = (
      SELECT COUNT(*) FROM messages WHERE messages.thread_id = threads.id AND messages.analyzed_at IS NULL
    )`);
  }

  // SQLite cannot ALTER a CHECK constraint in place. Rebuild the messages table
  // when an older smart_category check would reject ops_error / ops_quiet.
  const messagesTableSql = String(db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'`).get()?.sql || '');
  const hasLegacyCategoryCheck = /CHECK\s*\(\s*smart_category\s+IN\s*\(\s*'primary'\s*,\s*'github_ci'\s*,\s*'logs'\s*,\s*'status'\s*\)\s*\)/i.test(messagesTableSql);
  if (hasLegacyCategoryCheck) {
    db.pragma('foreign_keys = OFF');
    const rebuildMessages = db.transaction(() => {
      db.exec(`
        CREATE TABLE messages_migrated (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          mailbox TEXT NOT NULL DEFAULT 'INBOX',
          uid INTEGER,
          rfc_message_id TEXT,
          in_reply_to TEXT,
          references_json TEXT NOT NULL DEFAULT '[]',
          subject TEXT NOT NULL DEFAULT '',
          from_name TEXT NOT NULL DEFAULT '',
          from_email TEXT NOT NULL DEFAULT '',
          to_json TEXT NOT NULL DEFAULT '[]',
          cc_json TEXT NOT NULL DEFAULT '[]',
          bcc_json TEXT NOT NULL DEFAULT '[]',
          reply_to_json TEXT,
          sent_at TEXT,
          received_at TEXT,
          html_body TEXT NOT NULL DEFAULT '',
          text_body TEXT NOT NULL DEFAULT '',
          snippet TEXT NOT NULL DEFAULT '',
          attachments_json TEXT NOT NULL DEFAULT '[]',
          labels_json TEXT NOT NULL DEFAULT '[]',
          is_read INTEGER NOT NULL DEFAULT 0,
          is_starred INTEGER NOT NULL DEFAULT 0,
          is_archived INTEGER NOT NULL DEFAULT 0,
          is_trashed INTEGER NOT NULL DEFAULT 0,
          is_spam INTEGER NOT NULL DEFAULT 0,
          snoozed_until TEXT,
          is_sent INTEGER NOT NULL DEFAULT 0,
          analyzed_at TEXT,
          analyzed_by TEXT NOT NULL DEFAULT '',
          smart_category TEXT NOT NULL DEFAULT 'primary' CHECK (smart_category IN ('primary', 'github_ci', 'logs', 'status', 'ops_error', 'ops_quiet')),
          smart_category_reason TEXT NOT NULL DEFAULT '',
          smart_category_rule TEXT NOT NULL DEFAULT '',
          smart_category_version INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(account_id, mailbox, uid)
        );
        INSERT INTO messages_migrated (
          id, account_id, thread_id, mailbox, uid, rfc_message_id, in_reply_to, references_json,
          subject, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
          sent_at, received_at, html_body, text_body, snippet, attachments_json, labels_json,
          is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent,
          analyzed_at, analyzed_by,
          smart_category, smart_category_reason, smart_category_rule, smart_category_version,
          created_at, updated_at
        )
        SELECT
          id, account_id, thread_id, mailbox, uid, rfc_message_id, in_reply_to, references_json,
          subject, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
          sent_at, received_at, html_body, text_body, snippet, attachments_json, labels_json,
          is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent,
          analyzed_at, analyzed_by,
          CASE
            WHEN smart_category IN ('primary', 'github_ci', 'logs', 'status', 'ops_error', 'ops_quiet') THEN smart_category
            ELSE 'primary'
          END,
          smart_category_reason, smart_category_rule, smart_category_version,
          created_at, updated_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_migrated RENAME TO messages;
        CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, sent_at);
        CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages(account_id, mailbox, is_archived, is_trashed, sent_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_rfc_id ON messages(account_id, rfc_message_id);
        CREATE INDEX IF NOT EXISTS idx_messages_smart_category ON messages(account_id, smart_category, sent_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_analyzed ON messages(account_id, analyzed_at);
      `);
    });
    rebuildMessages();
    db.pragma('foreign_keys = ON');
  }

  // Reply threading falls back to the newest thread with the same subject.
  db.exec('CREATE INDEX IF NOT EXISTS idx_threads_subject ON threads(account_id, normalized_subject, latest_at DESC)');

  const columnsAfterRebuild = new Set(db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name));
  if (!columnsAfterRebuild.has('source_imported')) {
    db.exec('ALTER TABLE messages ADD COLUMN source_imported INTEGER NOT NULL DEFAULT 1');
  }
  if (!columnsAfterRebuild.has('is_draft')) {
    db.exec('ALTER TABLE messages ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0');
  }
  // Set when a sync no longer finds the message's UID in its mailbox (another
  // client moved or deleted it). Cleared whenever the server shows it again.
  if (!columnsAfterRebuild.has('remote_missing_at')) {
    db.exec('ALTER TABLE messages ADD COLUMN remote_missing_at TEXT');
  }
  // One agent per email: who is reviewing an unanalyzed message, and until when.
  if (!columnsAfterRebuild.has('claimed_by')) db.exec('ALTER TABLE messages ADD COLUMN claimed_by TEXT');
  if (!columnsAfterRebuild.has('claimed_until')) db.exec('ALTER TABLE messages ADD COLUMN claimed_until TEXT');
  // Sender authentication as the receiving server reported it. All nullable:
  // mail imported before these columns existed keeps NULL (never evaluated).
  const authColumnTypes = {
    auth_spf: 'TEXT', auth_dkim: 'TEXT', auth_dmarc: 'TEXT', auth_authserv_id: 'TEXT',
    auth_trusted: 'INTEGER', auth_dkim_domains: 'TEXT', auth_from_aligned: 'INTEGER',
    return_path: 'TEXT', list_id: 'TEXT', list_unsubscribe: 'INTEGER',
  };
  for (const column of AUTHENTICATION_COLUMNS) {
    if (!columnsAfterRebuild.has(column)) db.exec(`ALTER TABLE messages ADD COLUMN ${column} ${authColumnTypes[column]}`);
  }
  const accountColumns = new Set(db.prepare('PRAGMA table_info(accounts)').all().map((column) => column.name));
  if (!accountColumns.has('trusted_authserv_ids')) {
    db.exec("ALTER TABLE accounts ADD COLUMN trusted_authserv_ids TEXT NOT NULL DEFAULT '[]'");
  }
  const syncColumnsAfterRebuild = new Set(db.prepare('PRAGMA table_info(sync_state)').all().map((column) => column.name));
  if (!syncColumnsAfterRebuild.has('reconciled_at')) db.exec('ALTER TABLE sync_state ADD COLUMN reconciled_at TEXT');

  // Sidebar polling must count compact index entries rather than visit message
  // rows carrying bodies and inline attachment data on every refresh.
  const badgeColumns = ['is_read', 'is_spam', 'is_starred', 'snoozed_until'];
  // Older partial schemas can still run classification migrations without the
  // mail-state columns needed by these optional polling indexes.
  if (badgeColumns.every((column) => columnsAfterRebuild.has(column))) db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_badge_inbox
      ON messages(account_id, thread_id, is_read, snoozed_until, analyzed_at, source_imported)
      WHERE mailbox = 'INBOX' AND is_archived = 0 AND is_trashed = 0 AND is_spam = 0
        AND smart_category <> 'ops_quiet';
    CREATE INDEX IF NOT EXISTS idx_messages_badge_starred
      ON messages(account_id, thread_id) WHERE is_starred = 1 AND is_trashed = 0;
    CREATE INDEX IF NOT EXISTS idx_messages_badge_snoozed
      ON messages(account_id, thread_id, snoozed_until)
      WHERE snoozed_until IS NOT NULL AND is_trashed = 0 AND is_spam = 0;
  `);

  // Review pages seek directly through pending messages, both across all
  // accounts and within one account. Install after any legacy table rebuild.
  ensureIndex(db, 'idx_messages_review_order', `CREATE INDEX idx_messages_review_order
    ON messages(COALESCE(received_at, sent_at, created_at), id)
    WHERE analyzed_at IS NULL AND COALESCE(source_imported, 1) = 1`);
  ensureIndex(db, 'idx_messages_review_account_order', `CREATE INDEX idx_messages_review_account_order
    ON messages(account_id, COALESCE(received_at, sent_at, created_at), id)
    WHERE analyzed_at IS NULL AND COALESCE(source_imported, 1) = 1`);
  ensureIndex(db, 'idx_messages_inbox_list', `CREATE INDEX idx_messages_inbox_list
    ON messages(account_id, COALESCE(sent_at, received_at, created_at) DESC, thread_id, id, smart_category, snoozed_until)
    WHERE mailbox = 'INBOX' AND is_archived = 0 AND is_trashed = 0 AND is_spam = 0 AND COALESCE(is_draft, 0) = 0`);
  // The Drafts badge and the draft list run on every mailbox load. Without this
  // they walk each account's whole message table, bodies included, to find a
  // handful of rows; on an encrypted database that decrypts all of it each time.
  ensureIndex(db, 'idx_messages_drafts', `CREATE INDEX idx_messages_drafts
    ON messages(account_id, COALESCE(received_at, sent_at, created_at) DESC, id)
    WHERE is_draft = 1 AND is_trashed = 0 AND is_spam = 0`);
  // Only the oldest partial schemas lack these columns; they cannot list mail
  // by folder at all, so they go without the folder-state index.
  const listingColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name));
  const hasListingColumns = (...names) => names.every((name) => listingColumns.has(name));
  // Every column a folder listing or an is:/has:/before:/after: filter reads,
  // so Starred, Sent, All Mail, Archive, Trash, Spam and the agent queue are
  // answered from this index. The flags sit after the bodies in a message row;
  // reading them from the table decrypts the whole mailbox on each listing.
  if (hasListingColumns(
    'smart_category', 'mailbox', 'is_archived', 'is_trashed', 'is_spam', 'is_draft', 'is_sent',
    'is_starred', 'is_read', 'snoozed_until', 'analyzed_at', 'source_imported', 'attachments_json',
    'sent_at', 'received_at', 'created_at',
  )) {
    ensureIndex(db, 'idx_messages_folder_state', `CREATE INDEX idx_messages_folder_state
      ON messages(
        account_id, thread_id, COALESCE(sent_at, received_at, created_at) DESC, id,
        smart_category, mailbox, is_archived, is_trashed, is_spam, is_draft, is_sent,
        is_starred, is_read, snoozed_until, analyzed_at, source_imported,
        (CASE WHEN json_valid(attachments_json) AND json_array_length(attachments_json) > 0 THEN 1 ELSE 0 END)
      )`);
  }
  ensureIndex(db, 'idx_messages_from_email', `CREATE INDEX idx_messages_from_email
    ON messages(lower(from_email), account_id)`);
  ensureIndex(db, 'idx_messages_from_local', `CREATE INDEX idx_messages_from_local
    ON messages(${fromLocalPartExpression()}, account_id)`);
  ensureIndex(db, 'idx_messages_from_domain', `CREATE INDEX idx_messages_from_domain
    ON messages(${fromDomainExpression()}, account_id)`);

  // Rules are partly operator-configured (ops-digest sources), so a changed
  // fingerprint reclassifies everything rather than only version-stale rows.
  const fingerprint = smartFilterFingerprint();
  const storedFingerprint = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(SMART_FILTER_FINGERPRINT_SETTING);
  const rulesChanged = json(storedFingerprint?.value_json, null) !== fingerprint;
  const staleMessages = rulesChanged
    ? db.prepare('SELECT id, subject, from_name, from_email, labels_json, snippet, text_body FROM messages').all()
    : db.prepare(`SELECT id, subject, from_name, from_email, labels_json, snippet, text_body
      FROM messages
      WHERE smart_category_version <> ?
        OR smart_category_reason = ''
        OR smart_category_rule = ''
        OR smart_category NOT IN (${SMART_CATEGORY_SLUGS.map(() => '?').join(', ')})`)
      .all(SMART_FILTER_VERSION, ...SMART_CATEGORY_SLUGS);
  if (staleMessages.length) {
    const updateCategory = db.prepare(`UPDATE messages SET
      smart_category = @smart_category,
      smart_category_reason = @smart_category_reason,
      smart_category_rule = @smart_category_rule,
      smart_category_version = @smart_category_version
      WHERE id = @id`);
    db.transaction((messages) => {
      for (const message of messages) {
        const classification = classifyMessage(message);
        updateCategory.run({
          id: message.id,
          smart_category: classification.category,
          smart_category_reason: classification.categoryReason,
          smart_category_rule: classification.rule,
          smart_category_version: classification.version,
        });
      }
    })(staleMessages);
  }
  if (rulesChanged) {
    db.prepare(`INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(SMART_FILTER_FINGERPRINT_SETTING, JSON.stringify(fingerprint), now());
  }

  wakeLegacySnoozes(db);
  ensureRemoteOps(db);
  ensureWebhooks(db);
  ensureMessagesFts(db);
}

/**
 * Outbound webhook subscriptions and their delivery queue/log. A delivery row
 * is one event for one subscription: `pending` rows are the retry queue (so it
 * survives a restart), the rest are the pruned log. Additive, IF NOT EXISTS.
 */
function ensureWebhooks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'api',
      url TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      events_json TEXT NOT NULL DEFAULT '[]',
      account_ids_json TEXT NOT NULL DEFAULT '[]',
      secret_ciphertext TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      disabled_reason TEXT,
      disabled_at TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      dropped_count INTEGER NOT NULL DEFAULT 0,
      last_success_at TEXT,
      last_failure_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'dropped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_attempt_at TEXT,
      last_delivery_id TEXT,
      response_status INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
      ON webhook_deliveries(subscription_id, next_attempt_at, id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_subscription
      ON webhook_deliveries(subscription_id, created_at DESC, id);
  `);
}

/**
 * Server changes (read, star, folder moves) that IMAP has not confirmed yet.
 * One row per message: later failures for the same message merge into it, so
 * a retry always pushes the message's current local state, never a stale one.
 * Additive and created with IF NOT EXISTS, so it is safe on a live database.
 */
function ensureRemoteOps(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_ops (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      fields_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stuck')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_remote_ops_due ON remote_ops(account_id, status, next_attempt_at);
  `);
}

export const REMOTE_OP_FIELDS = ['read', 'starred', 'placement'];

function remoteOpFields(fieldsJson) {
  const fields = json(fieldsJson);
  return Array.isArray(fields) ? fields.filter((field) => REMOTE_OP_FIELDS.includes(field)) : [];
}

function publicRemoteOp(row) {
  if (!row) return null;
  return {
    messageId: row.message_id,
    accountId: row.account_id,
    fields: remoteOpFields(row.fields_json),
    status: row.status,
    attempts: Number(row.attempts) || 0,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error || null,
    revision: Number(row.revision) || 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SNOOZE_UNARCHIVE_SETTING = 'migration.snooze_unarchive_v1';

/**
 * Snooze used to also set the local archive flag, so a snoozed message came
 * back in Archive instead of the inbox when its time passed. Snooze never
 * moved the server copy, so a snoozed row still in INBOX was archived only by
 * that bug. Runs once; a message archived on the server lives in another
 * mailbox and is left alone.
 */
function wakeLegacySnoozes(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name));
  if (!['snoozed_until', 'is_archived', 'mailbox'].every((column) => columns.has(column))) return;
  const done = db.prepare('SELECT 1 FROM settings WHERE key = ?').get(SNOOZE_UNARCHIVE_SETTING);
  if (done) return;
  db.transaction(() => {
    const { changes } = db.prepare(`UPDATE messages SET is_archived = 0
      WHERE snoozed_until IS NOT NULL AND is_archived = 1 AND mailbox = 'INBOX'`).run();
    db.prepare(`INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(SNOOZE_UNARCHIVE_SETTING, JSON.stringify({ changes }), now());
  })();
}

const FTS_BACKFILL_BATCH = 100;
const SEARCH_INDEX_COLUMNS = `id, account_id, thread_id, mailbox, subject, from_name, from_email,
  to_json, cc_json, bcc_json, reply_to_json, sent_at, received_at, created_at, text_body, snippet,
  attachments_json, is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent,
  analyzed_at, smart_category, source_imported`;
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const WAL_AUTOCHECKPOINT_PAGES = 1000;
const SQLITE_CACHE_KIB = -16000;
const SQLITE_MMAP_BYTES = 268435456;
const LAST_VACUUM_SETTING = 'lastVacuumAt';

function isUniqueMailboxUidConstraint(error) {
  return /UNIQUE constraint failed: messages\.account_id, mailbox, uid/i.test(String(error?.message || ''));
}

function prepareSqliteTempDir(dataDir) {
  const sqliteTmpDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(sqliteTmpDir, { recursive: true, mode: 0o700 });
  // The Compose service is read-only with a 64 MiB /tmp tmpfs. FTS rebuilds of a
  // live mailbox can overflow that and crash the process before listen().
  process.env.SQLITE_TMPDIR = sqliteTmpDir;
  return sqliteTmpDir;
}

const FTS_CREATE_SQL = `CREATE VIRTUAL TABLE messages_fts USING fts5(
      subject,
      snippet,
      from_name,
      from_email,
      recipients,
      text_body,
      attachments,
      content='',
      contentless_delete=1,
      tokenize = 'unicode61 remove_diacritics 2'
    )`;

const FTS_DELETE_TRIGGER_SQL = `CREATE TRIGGER messages_ad_fts AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.rowid;
END`;

const FTS_INSERT_SQL = `INSERT INTO messages_fts(
    rowid, subject, snippet, from_name, from_email, recipients, text_body, attachments
  ) VALUES (@rowid, @subject, @snippet, @from_name, @from_email, @recipients, @text_body, @attachments)`;

function messagesFtsSql(db) {
  return String(db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'`).get()?.sql || '');
}

function isDesiredMessagesFts(sql) {
  return /content\s*=\s*''/.test(sql) && /\battachments\b/.test(sql);
}

function isContentBearingMessagesFts(sql) {
  return Boolean(sql) && !/content\s*=\s*''/.test(sql) && !/content\s*=/.test(sql);
}

function createMessagesFtsTable(db) {
  db.exec('DROP TRIGGER IF EXISTS messages_ad_fts; DROP TABLE IF EXISTS messages_fts;');
  try {
    db.exec(FTS_CREATE_SQL);
  } catch {
    db.exec(FTS_CREATE_SQL.replace(/\s*contentless_delete=1,\s*/, '\n      '));
  }
  db.exec(FTS_DELETE_TRIGGER_SQL);
}

function insertFtsDocuments(db, rows) {
  const insertFts = db.prepare(FTS_INSERT_SQL);
  const insertBatch = db.transaction((batch) => {
    for (const row of batch) {
      try {
        insertFts.run(ftsDocument(row, json));
      } catch {
        // One unindexable body must not keep the whole inbox from starting.
      }
    }
  });
  insertBatch(rows);
}

function backfillMessagesFts(db, { batchSize = FTS_BACKFILL_BATCH } = {}) {
  const ftsCount = db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get()?.count || 0;
  const messageCount = db.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count || 0;
  const ftsColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name));
  const canIndexFts = ['to_json', 'cc_json', 'bcc_json', 'text_body', 'snippet', 'from_name', 'from_email', 'subject', 'attachments_json']
    .every((column) => ftsColumns.has(column));
  if (!canIndexFts || ftsCount === messageCount) return;

  db.exec(`INSERT INTO messages_fts(messages_fts) VALUES('delete-all')`);
  const selectBatch = db.prepare(`
    SELECT rowid, subject, snippet, from_name, from_email, to_json, cc_json, bcc_json, text_body, attachments_json
    FROM messages
    WHERE rowid > ?
    ORDER BY rowid
    LIMIT ?
  `);

  let lastRowid = 0;
  for (;;) {
    const rows = selectBatch.all(lastRowid, batchSize);
    if (!rows.length) break;
    insertFtsDocuments(db, rows);
    lastRowid = rows[rows.length - 1].rowid;
  }
}

function ensureMessagesFts(db) {
  const existingSql = messagesFtsSql(db);
  if (isDesiredMessagesFts(existingSql)) {
    ensureTrigger(db, 'messages_ad_fts', FTS_DELETE_TRIGGER_SQL);
    backfillMessagesFts(db);
    return;
  }

  // Content-bearing FTS stores a second copy of the body. Copy those documents
  // before dropping the table so pruneBodies' emptied text_body does not wipe
  // search tokens that the old index still holds.
  let preserved = [];
  if (isContentBearingMessagesFts(existingSql)) {
    try {
      preserved = db.prepare(`
        SELECT fts.rowid AS rowid, fts.subject AS subject, fts.snippet AS snippet,
          fts.from_name AS from_name, fts.from_email AS from_email, fts.recipients AS recipients,
          fts.text_body AS text_body, messages.to_json AS to_json, messages.cc_json AS cc_json,
          messages.bcc_json AS bcc_json, messages.attachments_json AS attachments_json
        FROM messages_fts fts
        LEFT JOIN messages ON messages.rowid = fts.rowid
      `).all();
    } catch {
      preserved = [];
    }
  }

  createMessagesFtsTable(db);
  if (preserved.length) {
    const insertFts = db.prepare(FTS_INSERT_SQL);
    const insertBatch = db.transaction((rows) => {
      for (const row of rows) {
        try {
          insertFts.run({
            ...ftsDocument(row, json),
            text_body: String(row.text_body || '').slice(0, 80_000),
            recipients: row.recipients || ftsDocument(row, json).recipients,
          });
        } catch {
          // Same as backfill: skip one bad row rather than failing open.
        }
      }
    });
    insertBatch(preserved);
    return;
  }
  backfillMessagesFts(db);
}

const SQLITE_HEADER = 'SQLite format 3\0';
const DATABASE_KEY_BYTES = 32;

export class DatabaseKeyError extends Error {
  constructor(message, code = 'DATABASE_KEY_INVALID') {
    super(message);
    this.name = 'DatabaseKeyError';
    this.code = code;
  }
}

function assertDatabaseKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== DATABASE_KEY_BYTES) {
    throw new DatabaseKeyError(`Database key must be ${DATABASE_KEY_BYTES} raw bytes.`, 'DATABASE_KEY_MALFORMED');
  }
}

/**
 * Apply a raw SQLCipher-compatible key. The `x'…'` form hands SQLite the key
 * bytes directly, so no passphrase KDF runs inside the database engine and the
 * same 32 bytes always open the same file.
 */
function applyDatabaseKey(db, key) {
  assertDatabaseKey(key);
  db.pragma("cipher='sqlcipher'");
  db.pragma(`key="x'${key.toString('hex')}'"`);
}

/**
 * `true` for an existing plaintext SQLite file, `false` for an existing file
 * whose header is not SQLite's (encrypted, or not a database), `null` when the
 * file is missing or empty and will be created fresh.
 */
export function isPlaintextSqliteFile(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(SQLITE_HEADER.length);
    const read = fs.readSync(handle, header, 0, header.length, 0);
    if (read < header.length) return null;
    return header.toString('latin1') === SQLITE_HEADER;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/**
 * Open a database, keyed when `key` is given, and fail fast with a clear error
 * instead of at the first query if the key does not fit the file.
 */
export function openDatabase(dbPath, { key = null, readonly = false } = {}) {
  const db = new Database(dbPath, { readonly });
  try {
    if (key) applyDatabaseKey(db, key);
    db.prepare('SELECT count(*) AS count FROM sqlite_master').get();
  } catch (error) {
    db.close();
    if (error?.code === 'SQLITE_NOTADB') {
      throw new DatabaseKeyError(
        key
          ? 'The database could not be opened with the configured key. It was encrypted with a different key.'
          : 'The database is encrypted but no database key is configured. Re-enable AMAIL_ENCRYPT_DATABASE with the original AMAIL_ENCRYPTION_KEY.',
        key ? 'DATABASE_KEY_INVALID' : 'DATABASE_KEY_REQUIRED',
      );
    }
    throw error;
  }
  return db;
}

/**
 * Encrypt an existing plaintext database in place. SQLite3MC refuses to rekey a
 * WAL-mode file, so the journal is switched to DELETE first (which also
 * checkpoints and removes the -wal/-shm files); the caller restores WAL.
 */
export function encryptDatabaseInPlace(dbPath, key) {
  assertDatabaseKey(key);
  if (isPlaintextSqliteFile(dbPath) !== true) {
    throw new DatabaseKeyError('Only a plaintext SQLite database can be encrypted in place.', 'DATABASE_NOT_PLAINTEXT');
  }
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = DELETE');
    db.pragma("cipher='sqlcipher'");
    db.pragma(`rekey="x'${key.toString('hex')}'"`);
  } finally {
    db.close();
  }
}

export function createDatabase(config, { key = config.databaseKey || null, checkpoint = true } = {}) {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const sqliteTmpDir = prepareSqliteTempDir(config.dataDir);
  const plaintext = isPlaintextSqliteFile(config.dbPath);
  // Turning encryption on for an existing install migrates the file once, on
  // the first boot with a key. Turning it back off is refused rather than
  // silently starting with an empty database next to the encrypted one.
  if (key && plaintext === true) encryptDatabaseInPlace(config.dbPath, key);
  if (!key && plaintext === false) {
    throw new DatabaseKeyError(
      'The database is encrypted but no database key is configured. Re-enable AMAIL_ENCRYPT_DATABASE with the original AMAIL_ENCRYPTION_KEY.',
      'DATABASE_KEY_REQUIRED',
    );
  }
  const db = openDatabase(config.dbPath, { key });
  db.pragma('journal_mode = WAL');
  // NORMAL is safe with WAL: a crash loses at most the last transaction, and
  // IMAP is the source of truth. FULL was fsyncing every autocommit.
  db.pragma('synchronous = NORMAL');
  db.pragma(`cache_size = ${SQLITE_CACHE_KIB}`);
  db.pragma(`wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`);
  // SQLite reuses a WAL file but never shrinks it, so one large import leaves
  // hundreds of megabytes on the volume for good. Truncate it back to this
  // size after checkpoints, and reclaim any oversized WAL from earlier runs.
  db.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
  // mmap is incompatible with SQLCipher-style encryption; skip it when keyed.
  if (!key) db.pragma(`mmap_size = ${SQLITE_MMAP_BYTES}`);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma(`temp_store_directory = '${sqliteTmpDir.replace(/'/g, "''")}'`);
  initSchema(db);
  // A second connection (sync ingest worker) must not TRUNCATE the WAL out
  // from under the HTTP thread's readers.
  if (checkpoint) db.pragma('wal_checkpoint(TRUNCATE)');
  return db;
}

/**
 * Storage for outbound webhooks (services/webhooks.js owns the behaviour).
 * Rows are returned raw; the service decides what is public.
 */
function createWebhookRepository(db) {
  const queries = {
    list: db.prepare('SELECT * FROM webhook_subscriptions ORDER BY created_at ASC, rowid ASC'),
    get: db.prepare('SELECT * FROM webhook_subscriptions WHERE id = ?'),
    count: db.prepare("SELECT COUNT(*) AS count FROM webhook_subscriptions WHERE source = 'api'"),
    insert: db.prepare(`INSERT INTO webhook_subscriptions (
      id, source, url, description, events_json, account_ids_json, secret_ciphertext, enabled, created_at, updated_at
    ) VALUES (
      @id, @source, @url, @description, @events_json, @account_ids_json, @secret_ciphertext, @enabled, @created_at, @updated_at
    )`),
    update: db.prepare(`UPDATE webhook_subscriptions SET
      url = @url, description = @description, events_json = @events_json,
      account_ids_json = @account_ids_json, secret_ciphertext = @secret_ciphertext,
      enabled = @enabled, disabled_reason = @disabled_reason, disabled_at = @disabled_at,
      consecutive_failures = @consecutive_failures, dropped_count = @dropped_count,
      last_success_at = @last_success_at, last_failure_at = @last_failure_at, last_error = @last_error,
      updated_at = @updated_at
      WHERE id = @id`),
    remove: db.prepare('DELETE FROM webhook_subscriptions WHERE id = ?'),
    deliveryInsert: db.prepare(`INSERT INTO webhook_deliveries (
      id, subscription_id, event_id, event_type, payload_json, status, attempts, next_attempt_at,
      last_attempt_at, last_delivery_id, response_status, last_error, created_at, completed_at
    ) VALUES (
      @id, @subscription_id, @event_id, @event_type, @payload_json, @status, @attempts, @next_attempt_at,
      @last_attempt_at, @last_delivery_id, @response_status, @last_error, @created_at, @completed_at
    )`),
    deliveryGet: db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?'),
    deliveryUpdate: db.prepare(`UPDATE webhook_deliveries SET
      status = @status, attempts = @attempts, next_attempt_at = @next_attempt_at,
      last_attempt_at = @last_attempt_at, last_delivery_id = @last_delivery_id,
      response_status = @response_status, last_error = @last_error, completed_at = @completed_at
      WHERE id = @id`),
    pendingCount: db.prepare("SELECT COUNT(*) AS count FROM webhook_deliveries WHERE subscription_id = ? AND status = 'pending'"),
    oldestPending: db.prepare(`SELECT id FROM webhook_deliveries
      WHERE subscription_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT ?`),
    closePending: db.prepare(`UPDATE webhook_deliveries SET status = @status, next_attempt_at = NULL,
      last_error = @error, completed_at = @at WHERE subscription_id = @subscriptionId AND status = 'pending'`),
    closeOne: db.prepare(`UPDATE webhook_deliveries SET status = @status, next_attempt_at = NULL,
      last_error = @error, completed_at = @at WHERE id = @id AND status = 'pending'`),
    dueFor: db.prepare(`SELECT * FROM webhook_deliveries
      WHERE subscription_id = @subscriptionId AND status = 'pending' AND next_attempt_at <= @now
      ORDER BY next_attempt_at ASC, rowid ASC LIMIT 1`),
    nextDueAt: db.prepare(`SELECT MIN(d.next_attempt_at) AS at FROM webhook_deliveries d
      JOIN webhook_subscriptions s ON s.id = d.subscription_id
      WHERE d.status = 'pending' AND s.enabled = 1`),
    recent: db.prepare(`SELECT * FROM webhook_deliveries WHERE subscription_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?`),
    prune: db.prepare(`DELETE FROM webhook_deliveries
      WHERE subscription_id = @subscriptionId AND status <> 'pending' AND id NOT IN (
        SELECT id FROM webhook_deliveries WHERE subscription_id = @subscriptionId AND status <> 'pending'
        ORDER BY created_at DESC, rowid DESC LIMIT @keep
      )`),
    pendingTotal: db.prepare("SELECT COUNT(*) AS count FROM webhook_deliveries WHERE status = 'pending'"),
  };
  return {
    list: () => queries.list.all(),
    get: (id) => queries.get.get(id) || null,
    count: () => Number(queries.count.get()?.count) || 0,
    insert(row) {
      queries.insert.run(row);
      return queries.get.get(row.id);
    },
    /** Merge `fields` over the stored row. Null when the subscription is gone. */
    update(id, fields) {
      const existing = queries.get.get(id);
      if (!existing) return null;
      queries.update.run({ ...existing, ...fields, id, updated_at: fields.updated_at || now() });
      return queries.get.get(id);
    },
    remove: (id) => queries.remove.run(id).changes > 0,
    deliveries: {
      insert(row) {
        queries.deliveryInsert.run({
          attempts: 0, last_attempt_at: null, last_delivery_id: null, response_status: null,
          last_error: null, completed_at: null, ...row,
        });
      },
      get: (id) => queries.deliveryGet.get(id) || null,
      update(id, fields) {
        const existing = queries.deliveryGet.get(id);
        if (!existing) return null;
        queries.deliveryUpdate.run({ ...existing, ...fields, id });
        return queries.deliveryGet.get(id);
      },
      pendingCount: (subscriptionId) => Number(queries.pendingCount.get(subscriptionId)?.count) || 0,
      oldestPending: (subscriptionId, limit) => queries.oldestPending.all(subscriptionId, limit).map((row) => row.id),
      /** Close one pending row as `dropped` or `failed`. */
      close: (id, { status, error, at = now() }) => queries.closeOne.run({ id, status, error, at }).changes > 0,
      /** Close every pending row of a subscription (it was disabled). */
      closePending: (subscriptionId, { status, error, at = now() }) => queries.closePending
        .run({ subscriptionId, status, error, at }).changes,
      /** The next delivery one subscription is owed right now, if any. */
      dueFor: (subscriptionId, at = now()) => queries.dueFor.get({ subscriptionId, now: at }) || null,
      nextDueAt: () => queries.nextDueAt.get()?.at || null,
      recent: (subscriptionId, limit = 50) => queries.recent.all(subscriptionId, limit),
      prune: (subscriptionId, keep) => queries.prune.run({ subscriptionId, keep }).changes,
      pendingTotal: () => Number(queries.pendingTotal.get()?.count) || 0,
    },
  };
}

export function createRepositories(db) {
  const messageListSql = (projection) => `SELECT ${projection} FROM messages m
      WHERE m.account_id = @accountId AND
        CASE @folder
          WHEN 'inbox' THEN m.mailbox = 'INBOX' AND m.is_archived = 0 AND m.is_trashed = 0 AND m.is_spam = 0 AND m.is_draft = 0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
          WHEN 'starred' THEN m.is_starred = 1 AND m.is_trashed = 0
          WHEN 'sent' THEN m.is_sent = 1 AND m.is_trashed = 0
          WHEN 'drafts' THEN m.is_draft = 1 AND m.is_trashed = 0 AND m.is_spam = 0
          WHEN 'snoozed' THEN m.snoozed_until > @now AND m.is_trashed = 0 AND m.is_spam = 0
          WHEN 'all' THEN m.is_trashed = 0 AND m.is_spam = 0 AND m.is_draft = 0
          WHEN 'trash' THEN m.is_trashed = 1
          WHEN 'spam' THEN m.is_spam = 1 AND m.is_trashed = 0
          WHEN 'archive' THEN m.is_archived = 1 AND m.is_trashed = 0 AND m.is_spam = 0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
          ELSE m.mailbox = @mailbox AND m.is_trashed = 0 AND m.is_spam = 0
        END
        AND (@category = '' OR m.smart_category = @category)
        AND (@query = '' OR m.subject LIKE @likeQuery OR m.from_name LIKE @likeQuery OR m.from_email LIKE @likeQuery OR m.snippet LIKE @likeQuery)
      ORDER BY COALESCE(m.sent_at, m.received_at, m.created_at) DESC LIMIT @limit OFFSET @offset`;
  // With a reviewer name, other agents' live claims drop out of the queue.
  const CLAIM_VISIBLE_SQL = `(@claimant IS NULL OR claimed_by IS NULL OR claimed_by = @claimant
        OR claimed_until IS NULL OR claimed_until <= @now)`;
  const reviewQueueSql = (scoped, after) => `SELECT ${MESSAGE_METADATA_COLUMNS}
      FROM messages WHERE analyzed_at IS NULL AND COALESCE(source_imported, 1) = 1
        AND ${CLAIM_VISIBLE_SQL}
        ${scoped ? 'AND account_id = @accountId' : ''}
        ${after ? 'AND (COALESCE(received_at, sent_at, created_at), id) > (@afterTimestamp, @afterId)' : ''}
      ORDER BY COALESCE(received_at, sent_at, created_at) ASC, id ASC
      LIMIT @limit`;
  const queries = {
    accountById: db.prepare('SELECT * FROM accounts WHERE id = ?'),
    accountByEmail: db.prepare('SELECT * FROM accounts WHERE email = ? COLLATE NOCASE'),
    accountList: db.prepare('SELECT * FROM accounts ORDER BY display_name COLLATE NOCASE, email COLLATE NOCASE'),
    accountInsert: db.prepare(`INSERT INTO accounts (
      id, email, display_name, avatar_blob, avatar_mime, color, provider,
      imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure,
      credential_ciphertext, signature, sync_enabled, trusted_authserv_ids, created_at, updated_at
    ) VALUES (
      @id, @email, @display_name, @avatar_blob, @avatar_mime, @color, @provider,
      @imap_host, @imap_port, @imap_secure, @smtp_host, @smtp_port, @smtp_secure,
      @credential_ciphertext, @signature, @sync_enabled, @trusted_authserv_ids, @created_at, @updated_at
    )`),
    accountUpdate: db.prepare(`UPDATE accounts SET
      display_name = @display_name, avatar_blob = @avatar_blob, avatar_mime = @avatar_mime,
      color = @color, provider = @provider, imap_host = @imap_host, imap_port = @imap_port,
      imap_secure = @imap_secure, smtp_host = @smtp_host, smtp_port = @smtp_port,
      smtp_secure = @smtp_secure, credential_ciphertext = @credential_ciphertext,
      signature = @signature, sync_enabled = @sync_enabled,
      trusted_authserv_ids = @trusted_authserv_ids, updated_at = @updated_at
      WHERE id = @id`),
    accountDelete: db.prepare('DELETE FROM accounts WHERE id = ?'),
    accountSynced: db.prepare('UPDATE accounts SET last_synced_at = ?, updated_at = ? WHERE id = ?'),
    accountAvatar: db.prepare('SELECT avatar_blob, avatar_mime, display_name, email FROM accounts WHERE id = ?'),

    threadById: db.prepare('SELECT * FROM threads WHERE id = ?'),
    threadBySubject: db.prepare('SELECT * FROM threads WHERE account_id = ? AND normalized_subject = ? ORDER BY latest_at DESC LIMIT 1'),
    threadList: db.prepare(`SELECT * FROM threads WHERE account_id = @accountId
      ORDER BY latest_at DESC LIMIT @limit OFFSET @offset`),
    threadInsert: db.prepare(`INSERT INTO threads (
      id, account_id, subject, normalized_subject, participants_json, snippet, latest_at,
      message_count, unread_count, unanalyzed_count, is_starred, labels_json, created_at, updated_at
    ) VALUES (
      @id, @account_id, @subject, @normalized_subject, @participants_json, @snippet, @latest_at,
      @message_count, @unread_count, @unanalyzed_count, @is_starred, @labels_json, @created_at, @updated_at
    )`),
    threadUpdateSummary: db.prepare(`UPDATE threads SET
      subject = @subject, participants_json = @participants_json, snippet = @snippet,
      latest_at = @latest_at, message_count = @message_count, unread_count = @unread_count,
      unanalyzed_count = @unanalyzed_count,
      is_starred = @is_starred, labels_json = @labels_json, updated_at = @updated_at
      WHERE id = @id`),
    messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
    messageAnalysisById: db.prepare('SELECT id, account_id, analyzed_at, analyzed_by FROM messages WHERE id = ?'),
    // This queue filters before LIMIT and spans all cached folders. Do not route
    // it through the conversation UI's bounded list/search candidate window.
    unanalyzedMessages: db.prepare(reviewQueueSql(false, false)),
    unanalyzedMessagesAfter: db.prepare(reviewQueueSql(false, true)),
    unanalyzedAccountMessages: db.prepare(reviewQueueSql(true, false)),
    unanalyzedAccountMessagesAfter: db.prepare(reviewQueueSql(true, true)),
    unanalyzedMessageCount: db.prepare(`SELECT COUNT(*) AS count FROM messages WHERE analyzed_at IS NULL AND COALESCE(source_imported, 1) = 1
      AND ${CLAIM_VISIBLE_SQL}`),
    unanalyzedAccountMessageCount: db.prepare(`SELECT COUNT(*) AS count FROM messages WHERE analyzed_at IS NULL AND COALESCE(source_imported, 1) = 1
      AND ${CLAIM_VISIBLE_SQL} AND account_id = @accountId`),
    claimedByOthersCount: db.prepare(`SELECT COUNT(*) AS count FROM messages WHERE analyzed_at IS NULL AND COALESCE(source_imported, 1) = 1
      AND claimed_by IS NOT NULL AND claimed_by <> @claimant AND claimed_until > @now
      AND (@accountId IS NULL OR account_id = @accountId)`),
    messageClaimRow: db.prepare('SELECT id, account_id, analyzed_at, claimed_by, claimed_until, source_imported FROM messages WHERE id = ?'),
    // The WHERE clause is the lock: only a free, expired or own claim is taken.
    messageClaim: db.prepare(`UPDATE messages SET claimed_by = @claimant, claimed_until = @until
      WHERE id = @id AND analyzed_at IS NULL
        AND (claimed_by IS NULL OR claimed_by = @claimant OR claimed_until IS NULL OR claimed_until <= @now)`),
    messageReleaseClaim: db.prepare(`UPDATE messages SET claimed_by = NULL, claimed_until = NULL
      WHERE id = @id AND claimed_by = @claimant`),
    messageReleaseAllClaims: db.prepare(`UPDATE messages SET claimed_by = NULL, claimed_until = NULL
      WHERE claimed_by = @claimant`),
    messageByUid: db.prepare('SELECT * FROM messages WHERE account_id = ? AND mailbox = ? AND uid = ?'),
    // Rows a search materialized from envelopes alone (no body, attachment
    // names only). repair_incomplete_messages counts and re-imports them.
    incompleteSummary: db.prepare(`SELECT account_id,
        COUNT(*) AS messages,
        SUM(CASE WHEN COALESCE(attachments_json, '[]') <> '[]' THEN 1 ELSE 0 END) AS with_attachments
      FROM messages WHERE source_imported = 0 AND (@accountId IS NULL OR account_id = @accountId)
      GROUP BY account_id ORDER BY account_id`),
    incompleteIds: db.prepare(`SELECT id FROM messages
      WHERE source_imported = 0 AND (@accountId IS NULL OR account_id = @accountId)
        AND (@withAttachments = 0 OR COALESCE(attachments_json, '[]') <> '[]')
      ORDER BY COALESCE(received_at, sent_at, created_at) DESC, id LIMIT @limit OFFSET @offset`),
    messageByRfcId: db.prepare('SELECT * FROM messages WHERE account_id = ? AND rfc_message_id = ? ORDER BY sent_at DESC LIMIT 1'),
    messagesByThread: db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sent_at, received_at, created_at) ASC'),
    messageList: db.prepare(messageListSql('m.*')),
    messageListMetadata: db.prepare(messageListSql(MESSAGE_METADATA_COLUMNS.split(',').map((column) => `m.${column.trim()}`).join(', '))),
    messageCount: db.prepare(`SELECT COUNT(*) AS count FROM messages m
      WHERE m.account_id = @accountId AND
        CASE @folder
          WHEN 'inbox' THEN m.mailbox = 'INBOX' AND m.is_archived = 0 AND m.is_trashed = 0 AND m.is_spam = 0 AND m.is_draft = 0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
          WHEN 'starred' THEN m.is_starred = 1 AND m.is_trashed = 0
          WHEN 'sent' THEN m.is_sent = 1 AND m.is_trashed = 0
          WHEN 'drafts' THEN m.is_draft = 1 AND m.is_trashed = 0 AND m.is_spam = 0
          WHEN 'snoozed' THEN m.snoozed_until > @now AND m.is_trashed = 0 AND m.is_spam = 0
          WHEN 'all' THEN m.is_trashed = 0 AND m.is_spam = 0 AND m.is_draft = 0
          WHEN 'trash' THEN m.is_trashed = 1
          WHEN 'spam' THEN m.is_spam = 1 AND m.is_trashed = 0
          WHEN 'archive' THEN m.is_archived = 1 AND m.is_trashed = 0 AND m.is_spam = 0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
          ELSE m.mailbox = @mailbox AND m.is_trashed = 0 AND m.is_spam = 0
        END
        AND (@category = '' OR m.smart_category = @category)
        AND (@query = '' OR m.subject LIKE @likeQuery OR m.from_name LIKE @likeQuery OR m.from_email LIKE @likeQuery OR m.snippet LIKE @likeQuery)`),
    messageCategoryCounts: db.prepare(`WITH scoped AS (
      SELECT m.*,
        CASE WHEN @query = '' OR m.subject LIKE @likeQuery OR m.from_name LIKE @likeQuery OR m.from_email LIKE @likeQuery OR m.snippet LIKE @likeQuery THEN 1 ELSE 0 END AS query_match
      FROM messages m
      WHERE m.account_id = @accountId AND
        CASE @folder
          WHEN 'inbox' THEN m.mailbox = 'INBOX' AND m.is_archived = 0 AND m.is_trashed = 0 AND m.is_spam = 0 AND m.is_draft = 0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
          WHEN 'starred' THEN m.is_starred = 1 AND m.is_trashed = 0
          WHEN 'sent' THEN m.is_sent = 1 AND m.is_trashed = 0
          WHEN 'drafts' THEN m.is_draft = 1 AND m.is_trashed = 0 AND m.is_spam = 0
          WHEN 'snoozed' THEN m.snoozed_until > @now AND m.is_trashed = 0 AND m.is_spam = 0
          WHEN 'all' THEN m.is_trashed = 0 AND m.is_spam = 0 AND m.is_draft = 0
          WHEN 'trash' THEN m.is_trashed = 1
          WHEN 'spam' THEN m.is_spam = 1 AND m.is_trashed = 0
          WHEN 'archive' THEN m.is_archived = 1 AND m.is_trashed = 0 AND m.is_spam = 0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
          ELSE m.mailbox = @mailbox AND m.is_trashed = 0 AND m.is_spam = 0
        END
    ), ranked AS (
      SELECT smart_category AS category,
        ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY COALESCE(sent_at, received_at, created_at) DESC, id DESC) AS message_rank,
        MAX(query_match) OVER (PARTITION BY thread_id) AS thread_matches
      FROM scoped
    )
    SELECT category, COUNT(*) AS count FROM ranked
      WHERE message_rank = 1 AND (@query = '' OR thread_matches = 1)
      GROUP BY category`),
    // Conversation-level badges for the sidebar: unread inbox threads, starred
    // threads, and drafts. Counts are account-scoped and independent of the list
    // filter so switching folders does not zero out the badges.
    folderBadgeCounts: db.prepare(`SELECT
      (
        SELECT COUNT(DISTINCT thread_id) FROM messages INDEXED BY idx_messages_badge_inbox
        WHERE account_id = @accountId
          AND mailbox = 'INBOX'
          AND is_archived = 0 AND is_trashed = 0 AND is_spam = 0
          AND is_read = 0
          AND (snoozed_until IS NULL OR snoozed_until <= @now)
          AND smart_category <> 'ops_quiet'
      ) AS inbox,
      (
        SELECT COUNT(DISTINCT thread_id) FROM messages INDEXED BY idx_messages_badge_starred
        WHERE account_id = @accountId
          AND is_starred = 1 AND is_trashed = 0
      ) AS starred,
      (
        SELECT COUNT(DISTINCT thread_id) FROM messages INDEXED BY idx_messages_badge_snoozed
        WHERE account_id = @accountId
          AND snoozed_until > @now AND is_trashed = 0 AND is_spam = 0
      ) AS snoozed,
      (
        (SELECT COUNT(*) FROM drafts WHERE account_id = @accountId)
        + (SELECT COUNT(*) FROM messages INDEXED BY idx_messages_drafts WHERE account_id = @accountId AND is_draft = 1 AND is_trashed = 0 AND is_spam = 0)
      ) AS drafts,
      (
        SELECT COUNT(DISTINCT thread_id) FROM messages INDEXED BY idx_messages_badge_inbox
        WHERE account_id = @accountId
          AND mailbox = 'INBOX'
          AND is_archived = 0 AND is_trashed = 0 AND is_spam = 0
          AND analyzed_at IS NULL
          AND COALESCE(source_imported, 1) = 1
          AND (snoozed_until IS NULL OR snoozed_until <= @now)
          AND smart_category <> 'ops_quiet'
      ) AS unanalyzed
    `),
    messageInsert: db.prepare(`INSERT INTO messages (
      id, account_id, thread_id, mailbox, uid, rfc_message_id, in_reply_to, references_json,
      subject, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
      sent_at, received_at, html_body, text_body, snippet, attachments_json, labels_json,
      is_read, is_starred, is_archived, is_trashed, is_spam, snoozed_until, is_sent, is_draft,
      smart_category, smart_category_reason, smart_category_rule, smart_category_version,
      source_imported, ${AUTHENTICATION_COLUMNS.join(', ')}, created_at, updated_at
    ) VALUES (
      @id, @account_id, @thread_id, @mailbox, @uid, @rfc_message_id, @in_reply_to, @references_json,
      @subject, @from_name, @from_email, @to_json, @cc_json, @bcc_json, @reply_to_json,
      @sent_at, @received_at, @html_body, @text_body, @snippet, @attachments_json, @labels_json,
      @is_read, @is_starred, @is_archived, @is_trashed, @is_spam, @snoozed_until, @is_sent, @is_draft,
      @smart_category, @smart_category_reason, @smart_category_rule, @smart_category_version,
      @source_imported, ${AUTHENTICATION_COLUMNS.map((column) => `@${column}`).join(', ')}, @created_at, @updated_at
    )`),
    messageUpdate: db.prepare(`UPDATE messages SET
      thread_id = @thread_id, mailbox = @mailbox, uid = @uid, rfc_message_id = @rfc_message_id,
      in_reply_to = @in_reply_to, references_json = @references_json, subject = @subject,
      from_name = @from_name, from_email = @from_email, to_json = @to_json, cc_json = @cc_json,
      bcc_json = @bcc_json, reply_to_json = @reply_to_json, sent_at = @sent_at,
      received_at = @received_at, html_body = @html_body, text_body = @text_body, snippet = @snippet,
      attachments_json = @attachments_json, labels_json = @labels_json, is_read = @is_read,
      is_starred = @is_starred, is_archived = @is_archived, is_trashed = @is_trashed,
      is_spam = @is_spam, snoozed_until = @snoozed_until,
      is_sent = @is_sent, is_draft = @is_draft, smart_category = @smart_category,
      smart_category_reason = @smart_category_reason, smart_category_rule = @smart_category_rule,
      smart_category_version = @smart_category_version,
      source_imported = COALESCE(@source_imported, source_imported), remote_missing_at = NULL,
      ${AUTHENTICATION_COLUMNS.map((column) => `${column} = CASE WHEN @auth_set = 1 THEN @${column} ELSE ${column} END`).join(',\n      ')},
      updated_at = @updated_at
      WHERE id = @id`),
    // An inbound copy of this Message-ID the account already holds (the same
    // mail under another folder or label), so a second row is not new mail.
    inboundCopyExists: db.prepare(`SELECT 1 FROM messages
      WHERE account_id = ? AND rfc_message_id = ? AND is_sent = 0 AND COALESCE(is_draft, 0) = 0 LIMIT 1`),
    messageRelocate: db.prepare(`UPDATE messages SET mailbox = @mailbox, uid = @uid, updated_at = @updated_at WHERE id = @id`),
    messageDelete: db.prepare('DELETE FROM messages WHERE id = ?'),
    threadDelete: db.prepare('DELETE FROM threads WHERE id = ?'),
    draftComposeHtmlGet: db.prepare('SELECT html FROM draft_compose_html WHERE message_id = ?'),
    draftComposeHtmlPut: db.prepare(`INSERT INTO draft_compose_html (message_id, html) VALUES (?, ?)
      ON CONFLICT(message_id) DO UPDATE SET html = excluded.html`),
    draftComposeHtmlDelete: db.prepare('DELETE FROM draft_compose_html WHERE message_id = ?'),
    draftUidsInMailbox: db.prepare(`SELECT id, uid, rfc_message_id FROM messages
      WHERE account_id = ? AND mailbox = ? AND is_draft = 1 AND uid IS NOT NULL`),
    messageState: db.prepare(`UPDATE messages SET
      is_read = COALESCE(@is_read, is_read),
      is_starred = COALESCE(@is_starred, is_starred),
      is_archived = COALESCE(@is_archived, is_archived),
      is_trashed = COALESCE(@is_trashed, is_trashed),
      is_spam = COALESCE(@is_spam, is_spam),
      snoozed_until = CASE WHEN @snoozed_change = 1 THEN @snoozed_until ELSE snoozed_until END,
      analyzed_at = CASE WHEN @analyzed_change = 1 THEN @analyzed_at ELSE analyzed_at END,
      analyzed_by = CASE WHEN @analyzed_change = 1 THEN @analyzed_by ELSE analyzed_by END,
      claimed_by = CASE WHEN @analyzed_change = 1 THEN NULL ELSE claimed_by END,
      claimed_until = CASE WHEN @analyzed_change = 1 THEN NULL ELSE claimed_until END,
      updated_at = @updated_at
      WHERE id = @id`),
    syncState: db.prepare('SELECT * FROM sync_state WHERE account_id = ? AND mailbox = ?'),
    syncStateUpsert: db.prepare(`INSERT INTO sync_state (account_id, mailbox, last_uid, uid_validity, last_error, synced_at, highest_modseq)
      VALUES (@account_id, @mailbox, @last_uid, @uid_validity, @last_error, @synced_at, @highest_modseq)
      ON CONFLICT(account_id, mailbox) DO UPDATE SET
        last_uid = CASE
          WHEN excluded.uid_validity IS NULL OR excluded.uid_validity IS sync_state.uid_validity
            THEN MAX(excluded.last_uid, sync_state.last_uid)
          ELSE excluded.last_uid END,
        uid_validity = COALESCE(excluded.uid_validity, sync_state.uid_validity),
        last_error = excluded.last_error, synced_at = excluded.synced_at,
        highest_modseq = COALESCE(excluded.highest_modseq, highest_modseq)`),
    syncSkipUpsert: db.prepare(`INSERT INTO sync_skips (account_id, mailbox, uid, reason, seen_at)
      VALUES (@account_id, @mailbox, @uid, @reason, @seen_at)
      ON CONFLICT(account_id, mailbox, uid) DO UPDATE SET
        reason = excluded.reason, seen_at = excluded.seen_at`),
    syncSkipClear: db.prepare('DELETE FROM sync_skips WHERE account_id = ? AND mailbox = ?'),
    syncSkipUids: db.prepare('SELECT uid FROM sync_skips WHERE account_id = ? AND mailbox = ?'),
    syncReconciled: db.prepare('UPDATE sync_state SET reconciled_at = ? WHERE account_id = ? AND mailbox = ?'),
    presenceRows: db.prepare(`SELECT id, uid, rfc_message_id, remote_missing_at FROM messages
      WHERE account_id = ? AND mailbox = ? AND uid IS NOT NULL AND is_draft = 0`),
    markRemoteMissing: db.prepare('UPDATE messages SET remote_missing_at = @at WHERE id = @id AND remote_missing_at IS NULL'),
    clearRemoteMissing: db.prepare('UPDATE messages SET remote_missing_at = NULL WHERE id = ?'),
    messagePlacement: db.prepare(`UPDATE messages SET mailbox = @mailbox, uid = @uid,
      is_archived = @is_archived, is_trashed = @is_trashed, is_spam = @is_spam,
      is_read = @is_read, is_starred = @is_starred,
      analyzed_at = @analyzed_at, analyzed_by = @analyzed_by,
      remote_missing_at = NULL, updated_at = @updated_at
      WHERE id = @id`),
    messageGoneFromInbox: db.prepare(`UPDATE messages SET is_archived = 1, uid = NULL, updated_at = @updated_at
      WHERE id = @id AND mailbox = @mailbox AND uid = @uid`),
    maxMessageUpdated: db.prepare('SELECT MAX(updated_at) AS t FROM messages'),
    maxSyncSynced: db.prepare('SELECT MAX(synced_at) AS t FROM sync_state'),
    maxAccountUpdated: db.prepare('SELECT MAX(updated_at) AS t FROM accounts'),
    changeVersionGet: db.prepare('SELECT * FROM change_version WHERE id = 1'),
    changeVersionPut: db.prepare(`INSERT INTO change_version (id, version, message_at, sync_at, account_at)
      VALUES (1, @version, @message_at, @sync_at, @account_at)
      ON CONFLICT(id) DO UPDATE SET
        version = excluded.version,
        message_at = excluded.message_at,
        sync_at = excluded.sync_at,
        account_at = excluded.account_at`),
    pruneBodies: db.prepare(`UPDATE messages SET html_body = '', text_body = '', updated_at = @updated_at
      WHERE COALESCE(received_at, sent_at, created_at) < @cutoff
        AND (html_body != '' OR text_body != '')`),
    draftById: db.prepare('SELECT * FROM drafts WHERE id = ?'),
    draftList: db.prepare('SELECT * FROM drafts WHERE account_id = ? ORDER BY updated_at DESC'),
    draftListAll: db.prepare('SELECT * FROM drafts ORDER BY updated_at DESC'),
    providerDraftMessages: db.prepare(`SELECT * FROM messages INDEXED BY idx_messages_drafts
      WHERE account_id = ? AND is_draft = 1 AND is_trashed = 0 AND is_spam = 0
      ORDER BY COALESCE(received_at, sent_at, created_at) DESC`),
    draftInsert: db.prepare(`INSERT INTO drafts (
      id, account_id, thread_id, to_json, cc_json, bcc_json, subject, html_body,
      text_body, attachments_json, created_at, updated_at
    ) VALUES (
      @id, @account_id, @thread_id, @to_json, @cc_json, @bcc_json, @subject, @html_body,
      @text_body, @attachments_json, @created_at, @updated_at
    )`),
    draftUpdate: db.prepare(`UPDATE drafts SET thread_id = @thread_id, to_json = @to_json,
      cc_json = @cc_json, bcc_json = @bcc_json, subject = @subject, html_body = @html_body,
      text_body = @text_body, attachments_json = @attachments_json, updated_at = @updated_at WHERE id = @id`),
    draftDelete: db.prepare('DELETE FROM drafts WHERE id = ?'),
    settingList: db.prepare('SELECT * FROM settings ORDER BY key'),
    settingByKey: db.prepare('SELECT * FROM settings WHERE key = ?'),
    settingUpsert: db.prepare(`INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`),
    messageRow: db.prepare('SELECT rowid, * FROM messages WHERE id = ?'),
    ftsInsert: db.prepare(FTS_INSERT_SQL),
    ftsDelete: db.prepare('DELETE FROM messages_fts WHERE rowid = ?'),
    remoteOpGet: db.prepare('SELECT * FROM remote_ops WHERE message_id = ?'),
    remoteOpInsert: db.prepare(`INSERT INTO remote_ops (
      message_id, account_id, fields_json, status, attempts, next_attempt_at, last_error, revision, created_at, updated_at
    ) VALUES (@message_id, @account_id, @fields_json, 'pending', 0, @next_attempt_at, @last_error, 1, @now, @now)`),
    remoteOpMerge: db.prepare(`UPDATE remote_ops SET fields_json = @fields_json, status = 'pending', attempts = 0,
      next_attempt_at = @next_attempt_at, last_error = @last_error, revision = revision + 1, updated_at = @now
      WHERE message_id = @message_id`),
    remoteOpFailed: db.prepare(`UPDATE remote_ops SET status = @status, attempts = attempts + 1,
      next_attempt_at = @next_attempt_at, last_error = @last_error, updated_at = @now
      WHERE message_id = @message_id AND revision = @revision`),
    remoteOpComplete: db.prepare('DELETE FROM remote_ops WHERE message_id = ? AND revision = ?'),
    remoteOpReassign: db.prepare(`UPDATE remote_ops SET message_id = @to, revision = revision + 1, updated_at = @now
      WHERE message_id = @from`),
    remoteOpDue: db.prepare(`SELECT * FROM remote_ops
      WHERE account_id = @accountId AND status = 'pending' AND next_attempt_at <= @now
      ORDER BY next_attempt_at ASC, message_id ASC LIMIT @limit`),
    remoteOpList: db.prepare(`SELECT * FROM remote_ops
      WHERE (@status IS NULL OR status = @status) AND (@accountId IS NULL OR account_id = @accountId)
      ORDER BY status DESC, next_attempt_at ASC, message_id ASC LIMIT @limit`),
    remoteOpCounts: db.prepare(`SELECT status, COUNT(*) AS count FROM remote_ops GROUP BY status`),
    remoteOpRequeue: db.prepare(`UPDATE remote_ops SET status = 'pending', attempts = 0, next_attempt_at = @now,
      revision = revision + 1, updated_at = @now
      WHERE status = 'stuck' AND (@messageId IS NULL OR message_id = @messageId)`),
    passkeyById: db.prepare('SELECT * FROM passkeys WHERE id = ?'),
    passkeyList: db.prepare('SELECT * FROM passkeys ORDER BY created_at DESC'),
    passkeyCount: db.prepare('SELECT COUNT(*) AS count FROM passkeys'),
    passkeyInsert: db.prepare(`INSERT INTO passkeys (
      id, public_key, counter, device_type, backed_up, transports_json, name, created_at, last_used_at
    ) VALUES (
      @id, @public_key, @counter, @device_type, @backed_up, @transports_json, @name, @created_at, @last_used_at
    )`),
    passkeyTouch: db.prepare('UPDATE passkeys SET counter = @counter, last_used_at = @last_used_at WHERE id = @id'),
    passkeyDelete: db.prepare('DELETE FROM passkeys WHERE id = ?'),
  };

  const syncFts = (id) => {
    const row = queries.messageRow.get(id);
    if (!row) return;
    queries.ftsDelete.run(row.rowid);
    queries.ftsInsert.run(ftsDocument(row, json));
  };

  let queueSearch = () => {};

  function seedChangeStamp() {
    const existing = queries.changeVersionGet.get();
    const loaded = stampFromRow(existing);
    if (loaded.version > 0 || loaded.messageAt || loaded.accountAt || loaded.syncAt) return existing;
    const messageAt = queries.maxMessageUpdated.get()?.t || null;
    const syncAt = queries.maxSyncSynced.get()?.t || null;
    const accountAt = queries.maxAccountUpdated.get()?.t || null;
    if (!messageAt && !syncAt && !accountAt) return existing || { version: 0 };
    const seeded = {
      version: 1,
      message_at: messageAt,
      sync_at: syncAt,
      account_at: accountAt,
    };
    queries.changeVersionPut.run(seeded);
    return seeded;
  }

  const changes = createChangeVersionStore({
    load: seedChangeStamp,
    persist: (row) => queries.changeVersionPut.run(row),
    now,
  });

  const recomputeThread = db.transaction((threadId) => {
    const thread = queries.threadById.get(threadId);
    if (!thread) return null;
    const messages = queries.messagesByThread.all(threadId);
    if (!messages.length) return null;
    const newest = messages.at(-1);
    const participants = [...new Map(messages.flatMap((message) => {
      const from = message.from_email ? [{ name: message.from_name, email: message.from_email }] : [];
      return [...from, ...json(message.to_json)];
    }).filter((item) => item?.email).map((item) => [item.email.toLowerCase(), item])).values()];
    const labels = [...new Set(messages.flatMap((message) => json(message.labels_json)))];
    queries.threadUpdateSummary.run({
      id: threadId,
      subject: newest.subject || thread.subject,
      participants_json: stringify(participants),
      snippet: newest.snippet || '',
      latest_at: newest.sent_at || newest.received_at || newest.created_at,
      message_count: messages.length,
      unread_count: messages.filter((message) => !message.is_read).length,
      unanalyzed_count: messages.filter((message) => !message.analyzed_at && Number(message.source_imported ?? 1) === 1).length,
      is_starred: messages.some((message) => message.is_starred) ? 1 : 0,
      labels_json: stringify(labels),
      updated_at: now(),
    });
    return queries.threadById.get(threadId);
  });

  let writeBatchDepth = 0;
  const pendingThreadIds = new Set();
  const pendingFtsIds = new Set();

  const finishMessageWrite = (threadIds, messageId) => {
    if (writeBatchDepth > 0) {
      for (const threadId of threadIds) {
        if (threadId) pendingThreadIds.add(threadId);
      }
      if (messageId) pendingFtsIds.add(messageId);
      return;
    }
    for (const threadId of threadIds) {
      if (threadId) recomputeThread(threadId);
    }
    if (messageId) {
      syncFts(messageId);
      queueSearch({ messageIds: [messageId] });
    }
  };

  // Committed message-row writes that the lifecycle events care about
  // (services/message-events.js): a row that did not exist before, or an
  // envelope-only row whose full source just arrived. Listeners run after the
  // outermost transaction commits, never inside it, and a rolled-back write is
  // never announced. The sync worker thread forwards its own writes to the
  // main thread, which re-publishes them here.
  const messageWriteListeners = new Set();
  const pendingMessageWrites = [];
  const publishMessageWrite = (write) => {
    for (const listener of messageWriteListeners) {
      try {
        listener(write);
      } catch {
        // A broken subscriber must not fail or roll back the write.
      }
    }
  };
  const flushMessageWrites = () => {
    if (db.inTransaction || !pendingMessageWrites.length) return;
    for (const write of pendingMessageWrites.splice(0)) publishMessageWrite(write);
  };
  /** Run a message write, then announce what it committed (or forget it on failure). */
  const announcing = (write) => (...args) => {
    const mark = pendingMessageWrites.length;
    let result;
    try {
      result = write(...args);
    } catch (error) {
      pendingMessageWrites.length = Math.min(pendingMessageWrites.length, mark);
      throw error;
    }
    flushMessageWrites();
    return result;
  };

  // Callers that do not parse headers (sent copies, drafts, envelope-only
  // search hits) leave the authentication columns alone.
  const authParams = (input) => {
    const params = { auth_set: input.auth_spf === undefined ? 0 : 1 };
    for (const column of AUTHENTICATION_COLUMNS) params[column] = input[column] ?? null;
    return params;
  };

  const insertMessageRow = (row) => {
    const inbound = !row.is_sent && !row.is_draft;
    const copy = inbound && row.rfc_message_id
      ? Boolean(queries.inboundCopyExists.get(row.account_id, row.rfc_message_id))
      : false;
    queries.messageInsert.run({ ...row, ...authParams(row) });
    finishMessageWrite([row.thread_id], row.id);
    changes.bump('message', row.updated_at);
    pendingMessageWrites.push({ kind: 'created', id: row.id, copy });
    return publicMessage(queries.messageById.get(row.id));
  };

  const updateMessageRow = (existing, input) => {
    // Fields still waiting in the retry queue keep their local value: the
    // server copy being re-imported predates the change aMail owes it.
    const owed = queries.remoteOpGet.get(existing.id);
    const fields = owed ? remoteOpFields(owed.fields_json) : [];
    const row = { ...input };
    if (fields.includes('read')) row.is_read = existing.is_read;
    if (fields.includes('starred')) row.is_starred = existing.is_starred;
    if (fields.includes('placement')) {
      row.is_archived = existing.is_archived;
      row.is_trashed = existing.is_trashed;
      row.is_spam = existing.is_spam;
    }
    queries.messageUpdate.run({ ...row, ...authParams(row) });
    if (Number(existing.source_imported ?? 1) === 0 && Number(row.source_imported) === 1) {
      // An envelope-only search hit now has its source: this is the first
      // time the message is fully available, so it counts as created.
      pendingMessageWrites.push({ kind: 'created', id: existing.id, copy: false });
    }
    const threads = existing.thread_id === row.thread_id
      ? [existing.thread_id]
      : [existing.thread_id, row.thread_id];
    finishMessageWrite(threads, existing.id);
    changes.bump('message', row.updated_at);
    return publicMessage(queries.messageById.get(existing.id));
  };

  return {
    runWriteBatch(fn) {
      let indexedIds = [];
      const mark = pendingMessageWrites.length;
      let result;
      try {
        result = db.transaction(() => {
          writeBatchDepth += 1;
          try {
            const batched = fn();
            if (writeBatchDepth === 1) {
              for (const threadId of pendingThreadIds) recomputeThread(threadId);
              for (const id of pendingFtsIds) syncFts(id);
              indexedIds = [...pendingFtsIds];
              pendingThreadIds.clear();
              pendingFtsIds.clear();
            }
            return batched;
          } finally {
            writeBatchDepth -= 1;
          }
        })();
      } catch (error) {
        pendingMessageWrites.length = Math.min(pendingMessageWrites.length, mark);
        throw error;
      }
      if (indexedIds.length) queueSearch({ messageIds: indexedIds });
      flushMessageWrites();
      return result;
    },
    /** Committed new-message writes; see `announcing` above. */
    messageWrites: {
      subscribe(listener) {
        if (typeof listener !== 'function') return () => {};
        messageWriteListeners.add(listener);
        return () => messageWriteListeners.delete(listener);
      },
      publish(write) {
        if (write && typeof write === 'object' && typeof write.id === 'string') publishMessageWrite(write);
      },
    },
    setSearchIndexer(fn) {
      queueSearch = typeof fn === 'function' ? fn : () => {};
    },
    checkpointWal(mode = 'PASSIVE') {
      const allowed = new Set(['PASSIVE', 'RESTART', 'FULL', 'TRUNCATE']);
      const chosen = allowed.has(String(mode || '').toUpperCase()) ? String(mode).toUpperCase() : 'PASSIVE';
      db.pragma(`wal_checkpoint(${chosen})`);
    },
    vacuum() {
      db.exec('VACUUM');
      queries.settingUpsert.run(LAST_VACUUM_SETTING, JSON.stringify(now()), now());
    },
    vacuumIfDue({ minIntervalMs = 24 * 60 * 60 * 1000 } = {}) {
      const last = json(queries.settingByKey.get(LAST_VACUUM_SETTING)?.value_json, null);
      const lastMs = last ? Date.parse(last) : 0;
      if (Number.isFinite(lastMs) && Date.now() - lastMs < minIntervalMs) return false;
      this.vacuum();
      return true;
    },
    accounts: {
      list: () => queries.accountList.all().map(publicAccount),
      get: (id) => publicAccount(queries.accountById.get(id)),
      getRaw: (id) => queries.accountById.get(id) || null,
      getByEmailRaw: (email) => queries.accountByEmail.get(email) || null,
      create(input) {
        const id = randomUUID();
        const timestamp = now();
        queries.accountInsert.run({ id, created_at: timestamp, updated_at: timestamp, trusted_authserv_ids: '[]', ...input });
        changes.bump('account', timestamp);
        return publicAccount(queries.accountById.get(id));
      },
      update(id, input) {
        const existing = queries.accountById.get(id);
        if (!existing) return null;
        const timestamp = now();
        queries.accountUpdate.run({ ...existing, ...input, id, updated_at: timestamp });
        changes.bump('account', timestamp);
        return publicAccount(queries.accountById.get(id));
      },
      remove: (id) => {
        queueSearch({ accountRemoved: id });
        const removed = queries.accountDelete.run(id).changes > 0;
        if (removed) changes.bump('account');
        return removed;
      },
      markSynced(id) {
        const timestamp = now();
        queries.accountSynced.run(timestamp, timestamp, id);
      },
      avatar: (id) => queries.accountAvatar.get(id) || null,
    },
    messages: {
      get: (id) => publicMessage(queries.messageById.get(id)),
      analysisStatus: db.transaction((ids) => ids.map((id) => {
        const row = queries.messageAnalysisById.get(id);
        return row ? { id: row.id, accountId: row.account_id,
          isAnalyzed: Boolean(row.analyzed_at), analyzedAt: row.analyzed_at || null,
          analyzedBy: row.analyzed_by || null } : null;
      })),
      getRaw: (id) => queries.messageById.get(id) || null,
      listUnanalyzed: db.transaction(({ accountId = null, limit = 50, afterTimestamp = null, afterId = null, includeTotal = true, claimant = null } = {}) => {
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new RangeError('Review queue limit must be an integer from 1 to 200.');
        }
        // The read transaction keeps the count and page in the same snapshot.
        const scoped = accountId !== null;
        const count = scoped ? queries.unanalyzedAccountMessageCount : queries.unanalyzedMessageCount;
        const page = scoped
          ? (afterTimestamp === null ? queries.unanalyzedAccountMessages : queries.unanalyzedAccountMessagesAfter)
          : (afterTimestamp === null ? queries.unanalyzedMessages : queries.unanalyzedMessagesAfter);
        // COUNT(*) over every unanalyzed row is a SQLCipher scan. Cursor
        // pages skip it; hasMore still comes from the limit+1 fetch.
        const at = now();
        const total = includeTotal ? count.get({ accountId, claimant, now: at }).count : null;
        const rows = page.all({ accountId, limit: limit + 1, afterTimestamp, afterId, claimant, now: at });
        const items = rows.slice(0, limit).map(publicReviewMessage);
        const claimedByOthers = claimant === null ? null
          : queries.claimedByOthersCount.get({ accountId, claimant, now: at }).count;
        return { items, total, hasMore: rows.length > limit, claimedByOthers };
      }),
      /**
       * Claim unanalyzed messages for one reviewer until a lease runs out, so
       * two agents never work the same email. With ids, each one is claimed or
       * refused; without, the oldest messages nobody else holds are taken. An
       * expired claim is free, and marking a message analyzed releases it.
       */
      claim: db.transaction(({ claimant, ids = null, accountId = null, limit = 20, leaseMs, at = now() }) => {
        const owner = String(claimant || '').trim().slice(0, 120);
        if (!owner) throw new RangeError('A claim needs the reviewer name.');
        const until = new Date(Date.parse(at) + leaseMs).toISOString();
        const claimed = [];
        const refused = [];
        const take = (id) => queries.messageClaim.run({ id, claimant: owner, until, now: at }).changes === 1;
        if (Array.isArray(ids)) {
          for (const id of ids) {
            const row = queries.messageClaimRow.get(id);
            if (!row) refused.push({ id, reason: 'not-found' });
            else if (row.analyzed_at) refused.push({ id, reason: 'already-analyzed' });
            else if (take(id)) claimed.push(id);
            else refused.push({ id, reason: 'claimed', claimedBy: row.claimed_by, claimedUntil: row.claimed_until });
          }
        } else {
          const page = accountId === null ? queries.unanalyzedMessages : queries.unanalyzedAccountMessages;
          for (const row of page.all({ accountId, limit, claimant: owner, now: at })) {
            if (take(row.id)) claimed.push(row.id);
          }
        }
        const messages = claimed.map((id) => publicReviewMessage(queries.messageById.get(id)));
        return { claimedBy: owner, claimedUntil: until, messages, refused };
      }).immediate,
      releaseClaims: db.transaction(({ claimant, ids = null }) => {
        const owner = String(claimant || '').trim().slice(0, 120);
        if (!owner) throw new RangeError('Releasing claims needs the reviewer name.');
        if (!Array.isArray(ids)) return queries.messageReleaseAllClaims.run({ claimant: owner }).changes;
        return ids.reduce((sum, id) => sum + queries.messageReleaseClaim.run({ id, claimant: owner }).changes, 0);
      }),
      list({ accountId, folder = 'inbox', mailbox = 'INBOX', query = '', category = '', limit = 50, offset = 0, includeBodies = true, includeTotal = true }) {
        const params = {
          accountId,
          folder,
          mailbox,
          query,
          category: category ? String(category) : '',
          likeQuery: `%${query}%`,
          limit,
          offset,
          now: now(),
        };
        const statement = includeBodies ? queries.messageList : queries.messageListMetadata;
        const items = statement.all(params).map(includeBodies ? publicMessage : publicMessageMetadata);
        return { items, ...(includeTotal ? { total: queries.messageCount.get(params).count } : {}) };
      },
      categoryCounts({ accountId, folder = 'inbox', mailbox = 'INBOX', query = '' }) {
        const counts = Object.fromEntries(SMART_CATEGORY_SLUGS.map((category) => [category, 0]));
        const rows = queries.messageCategoryCounts.all({
          accountId,
          folder,
          mailbox,
          query,
          likeQuery: `%${query}%`,
          now: now(),
        });
        for (const row of rows) {
          if (isSmartCategory(row.category)) counts[row.category] = row.count;
        }
        return counts;
      },
      listDrafts: (accountId) => queries.providerDraftMessages.all(accountId).map(publicMessage),
      folderCounts(accountId) {
        const row = queries.folderBadgeCounts.get({ accountId, now: now() }) || {};
        return {
          inbox: Number(row.inbox) || 0,
          starred: Number(row.starred) || 0,
          snoozed: Number(row.snoozed) || 0,
          drafts: Number(row.drafts) || 0,
          unanalyzed: Number(row.unanalyzed) || 0,
        };
      },
      folderCountsForAccounts(accountIds = []) {
        const ids = [...new Set((accountIds || []).filter(Boolean))];
        if (!ids.length) return { inbox: 0, starred: 0, snoozed: 0, drafts: 0, unanalyzed: 0 };
        const params = { now: now() };
        const placeholders = ids.map((id, index) => {
          params[`account${index}`] = id;
          return `@account${index}`;
        }).join(', ');
        const row = db.prepare(`
          SELECT
            (
              SELECT COUNT(DISTINCT m.thread_id) FROM messages m INDEXED BY idx_messages_badge_inbox
              WHERE m.account_id IN (${placeholders})
                AND m.mailbox = 'INBOX'
                AND m.is_archived = 0 AND m.is_trashed = 0 AND m.is_spam = 0
                AND m.is_read = 0
                AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
                AND m.smart_category <> 'ops_quiet'
            ) AS inbox,
            (
              SELECT COUNT(DISTINCT m.thread_id) FROM messages m INDEXED BY idx_messages_badge_starred
              WHERE m.account_id IN (${placeholders})
                AND m.is_starred = 1 AND m.is_trashed = 0
            ) AS starred,
            (
              SELECT COUNT(DISTINCT m.thread_id) FROM messages m INDEXED BY idx_messages_badge_snoozed
              WHERE m.account_id IN (${placeholders})
                AND m.snoozed_until > @now AND m.is_trashed = 0 AND m.is_spam = 0
            ) AS snoozed,
            (
              (SELECT COUNT(*) FROM drafts WHERE account_id IN (${placeholders}))
              + (SELECT COUNT(*) FROM messages INDEXED BY idx_messages_drafts
                 WHERE account_id IN (${placeholders}) AND is_draft = 1 AND is_trashed = 0 AND is_spam = 0)
            ) AS drafts,
            (
              SELECT COUNT(DISTINCT m.thread_id) FROM messages m INDEXED BY idx_messages_badge_inbox
              WHERE m.account_id IN (${placeholders})
                AND m.mailbox = 'INBOX'
                AND m.is_archived = 0 AND m.is_trashed = 0 AND m.is_spam = 0
                AND m.analyzed_at IS NULL
                AND COALESCE(m.source_imported, 1) = 1
                AND (m.snoozed_until IS NULL OR m.snoozed_until <= @now)
                AND m.smart_category <> 'ops_quiet'
            ) AS unanalyzed
        `).get(params) || {};
        return {
          inbox: Number(row.inbox) || 0,
          starred: Number(row.starred) || 0,
          snoozed: Number(row.snoozed) || 0,
          drafts: Number(row.drafts) || 0,
          unanalyzed: Number(row.unanalyzed) || 0,
        };
      },
      forThread: (threadId) => queries.messagesByThread.all(threadId).map(publicMessage),
      findByRfcId: (accountId, messageId) => publicMessage(queries.messageByRfcId.get(accountId, messageId)),
      findByUid: (accountId, mailbox, uid) => publicMessage(queries.messageByUid.get(accountId, mailbox, uid)),
      incompleteSummary: ({ accountId = null } = {}) => queries.incompleteSummary.all({ accountId }).map((row) => ({
        accountId: row.account_id,
        messages: Number(row.messages) || 0,
        withAttachments: Number(row.with_attachments) || 0,
      })),
      incompleteIds: ({ accountId = null, withAttachments = true, limit = 10, offset = 0 } = {}) => queries.incompleteIds.all({
        accountId, withAttachments: withAttachments ? 1 : 0, limit, offset,
      }).map((row) => row.id),
      upsert: announcing(db.transaction((input) => {
        const classification = classifyMessage(input);
        const classifiedInput = {
          ...input,
          smart_category: classification.category,
          smart_category_reason: classification.categoryReason,
          smart_category_rule: classification.rule,
          smart_category_version: classification.version,
          source_imported: input.source_imported === 0 ? 0 : 1,
        };
        const uid = classifiedInput.uid === null || classifiedInput.uid === undefined
          ? null
          : Number(classifiedInput.uid);
        const byUid = uid === null || !Number.isInteger(uid)
          ? null
          : queries.messageByUid.get(classifiedInput.account_id, classifiedInput.mailbox, uid);
        const byRfc = !byUid && classifiedInput.rfc_message_id
          ? queries.messageByRfcId.get(classifiedInput.account_id, classifiedInput.rfc_message_id)
          : null;
        const timestamp = now();
        const row = {
          ...classifiedInput,
          uid,
          is_draft: classifiedInput.is_draft ? 1 : 0,
          updated_at: timestamp,
        };

        if (byUid) {
          row.id = byUid.id;
          // Envelope-only IMAP hits must not wipe a fully imported source.
          if (Number(byUid.source_imported ?? 1) === 1 && classifiedInput.source_imported === 0) {
            return publicMessage(byUid);
          }
          return updateMessageRow(byUid, row);
        }

        // A local Sent copy has no UID yet; the next Sent sync finds it by
        // Message-ID in the same mailbox and fills the server-assigned UID in.
        if (byRfc && byRfc.mailbox === classifiedInput.mailbox) {
          row.id = byRfc.id;
          if (Number(byRfc.source_imported ?? 1) === 1 && classifiedInput.source_imported === 0) {
            return publicMessage(byRfc);
          }
          return updateMessageRow(byRfc, row);
        }

        // Same RFC Message-ID in a different mailbox is a copy, not a move.
        // Rewriting the other row's (mailbox, uid) collides with UNIQUE when
        // that key is already occupied and silently relocates the original.
        row.id ||= randomUUID();
        row.created_at ||= timestamp;
        try {
          return insertMessageRow(row);
        } catch (error) {
          if (!isUniqueMailboxUidConstraint(error)) throw error;
          const occupant = uid === null ? null : queries.messageByUid.get(
            classifiedInput.account_id,
            classifiedInput.mailbox,
            uid,
          );
          return publicMessage(occupant || byRfc);
        }
      })),
      setState(id, state) {
        const row = queries.messageById.get(id);
        if (!row) return null;
        const timestamp = now();
        queries.messageState.run({
          id,
          updated_at: timestamp,
          is_read: state.isRead === undefined ? null : Number(Boolean(state.isRead)),
          is_starred: state.isStarred === undefined ? null : Number(Boolean(state.isStarred)),
          is_archived: state.isArchived === undefined ? null : Number(Boolean(state.isArchived)),
          is_trashed: state.isTrashed === undefined ? null : Number(Boolean(state.isTrashed)),
          is_spam: state.isSpam === undefined ? null : Number(Boolean(state.isSpam)),
          // null clears a snooze; undefined leaves it alone.
          snoozed_change: state.snoozedUntil === undefined ? 0 : 1,
          snoozed_until: state.snoozedUntil ?? null,
          analyzed_change: state.isAnalyzed === undefined ? 0 : 1,
          analyzed_at: state.isAnalyzed ? (state.analyzedAt || now()) : null,
          analyzed_by: state.isAnalyzed ? String(state.analyzedBy || '').slice(0, 120) : '',
        });
        recomputeThread(row.thread_id);
        queueSearch({ messageIds: [id] });
        changes.bump('message', timestamp);
        return publicMessage(queries.messageById.get(id));
      },
      /**
       * Rewrite one stored message in place, keeping its id. Server drafts use
       * this: each save APPENDs a new copy and expunges the old one, but the
       * draft id the UI and agents hold stays the same. A row the sync already
       * imported for the new (mailbox, uid) is our own copy and gives way.
       */
      replace: announcing(db.transaction((id, input) => {
        const existing = queries.messageById.get(id);
        if (!existing) return null;
        const uid = input.uid === null || input.uid === undefined ? null : Number(input.uid);
        if (uid !== null) {
          const occupant = queries.messageByUid.get(existing.account_id, input.mailbox, uid);
          if (occupant && occupant.id !== id) {
            queries.messageDelete.run(occupant.id);
            if (occupant.thread_id !== existing.thread_id && occupant.thread_id !== input.thread_id) {
              if (!recomputeThread(occupant.thread_id)) queries.threadDelete.run(occupant.thread_id);
            }
          }
        }
        const classification = classifyMessage(input);
        const row = {
          ...existing,
          ...input,
          id,
          uid,
          account_id: existing.account_id,
          is_draft: input.is_draft ? 1 : 0,
          smart_category: classification.category,
          smart_category_reason: classification.categoryReason,
          smart_category_rule: classification.rule,
          smart_category_version: classification.version,
          source_imported: input.source_imported === 0 ? 0 : 1,
          created_at: existing.created_at,
          updated_at: now(),
        };
        return updateMessageRow(existing, row);
      })),
      /** Drop one cached message (a sent or superseded draft). Empty threads go too. */
      remove: db.transaction((id) => {
        const existing = queries.messageById.get(id);
        if (!existing) return false;
        queries.messageDelete.run(id);
        const thread = recomputeThread(existing.thread_id);
        if (!thread) queries.threadDelete.run(existing.thread_id);
        else queueSearch({ messageIds: queries.messagesByThread.all(existing.thread_id).map((row) => row.id) });
        changes.bump('message');
        return true;
      }),
      /** Editable HTML of a draft aMail saved, or null for drafts other clients wrote. */
      composeHtml: (id) => queries.draftComposeHtmlGet.get(id)?.html ?? null,
      setComposeHtml(id, html) {
        if (html) queries.draftComposeHtmlPut.run(id, html);
        else queries.draftComposeHtmlDelete.run(id);
      },
      draftUids: (accountId, mailbox) => queries.draftUidsInMailbox.all(accountId, mailbox)
        .map((row) => ({ id: row.id, uid: Number(row.uid), messageId: row.rfc_message_id || null })),
      relocate(id, { mailbox, uid }) {
        const row = queries.messageById.get(id);
        if (!row) return null;
        const timestamp = now();
        queries.messageRelocate.run({ id, mailbox, uid, updated_at: timestamp });
        queueSearch({ messageIds: [id] });
        changes.bump('message', timestamp);
        return publicMessage(queries.messageById.get(id));
      },
      /** Rows sync can check against the server's UID list for one mailbox. */
      presence: (accountId, mailbox) => queries.presenceRows.all(accountId, mailbox).map((row) => ({
        id: row.id,
        uid: Number(row.uid),
        messageId: row.rfc_message_id || null,
        missingSince: row.remote_missing_at || null,
      })),
      /** First sighting of a missing UID. Marks only; changes no placement. */
      markRemoteMissing: db.transaction((ids, at = now()) => {
        let marked = 0;
        for (const id of ids) marked += queries.markRemoteMissing.run({ id, at }).changes;
        if (marked) changes.bump('message');
        return marked;
      }),
      clearRemoteMissing: db.transaction((ids) => {
        let cleared = 0;
        for (const id of ids) cleared += queries.clearRemoteMissing.run(id).changes;
        if (cleared) changes.bump('message');
        return cleared;
      }),
      /**
       * Another client moved this message: point the row at its new mailbox and
       * UID and set its folder flags from that mailbox's role. If sync already
       * imported the destination copy as a second row, that copy gives way and
       * the original row (and its id, which agents and MCC may hold) is kept,
       * taking the copy's read and star state and analyzed mark if it has one.
       */
      applyRemoteMove: db.transaction((id, { mailbox, uid, role }) => {
        const row = queries.messageById.get(id);
        if (!row) return null;
        const occupant = queries.messageByUid.get(row.account_id, mailbox, uid);
        const copy = occupant && occupant.id !== id ? occupant : null;
        if (copy) {
          // A change still owed for the copy follows it to the surviving row,
          // which takes the copy's UID; deleting the copy would cascade it away.
          const copyOp = queries.remoteOpGet.get(copy.id);
          if (copyOp) {
            const ownOp = queries.remoteOpGet.get(id);
            if (ownOp) {
              const merged = REMOTE_OP_FIELDS.filter((field) => remoteOpFields(ownOp.fields_json).includes(field)
                || remoteOpFields(copyOp.fields_json).includes(field));
              queries.remoteOpMerge.run({
                message_id: id, fields_json: JSON.stringify(merged), next_attempt_at: copyOp.next_attempt_at,
                last_error: copyOp.last_error, now: now(),
              });
            } else {
              queries.remoteOpReassign.run({ from: copy.id, to: id, now: now() });
            }
          }
          queries.messageDelete.run(copy.id);
          if (copy.thread_id !== row.thread_id && !recomputeThread(copy.thread_id)) queries.threadDelete.run(copy.thread_id);
        }
        const timestamp = now();
        queries.messagePlacement.run({
          id,
          mailbox,
          uid,
          is_archived: role === 'archive' ? 1 : 0,
          is_trashed: role === 'trash' ? 1 : 0,
          is_spam: role === 'spam' ? 1 : 0,
          is_read: copy ? copy.is_read : row.is_read,
          is_starred: copy ? copy.is_starred : row.is_starred,
          analyzed_at: row.analyzed_at || copy?.analyzed_at || null,
          analyzed_by: row.analyzed_at ? row.analyzed_by : (copy?.analyzed_by || ''),
          updated_at: timestamp,
        });
        finishMessageWrite([row.thread_id], id);
        changes.bump('message', timestamp);
        return { message: publicMessage(queries.messageById.get(id)), mergedCopyId: copy?.id || null };
      }),
      /**
       * A message gone from the inbox that sync could not find anywhere else:
       * deleted for good, or moved to a folder aMail can't search. Keep the
       * row and show it under Archive; dropping the UID keeps later actions
       * local instead of aiming at a UID the server no longer has.
       */
      goneFromInbox(id, { mailbox, uid }) {
        const timestamp = now();
        const changed = queries.messageGoneFromInbox.run({ id, mailbox, uid, updated_at: timestamp }).changes > 0;
        if (changed) {
          const row = queries.messageById.get(id);
          finishMessageWrite([row?.thread_id], id);
          changes.bump('message', timestamp);
        }
        return changed;
      },
      searchConversations({
        accountIds = [],
        folder = 'inbox',
        mailbox = 'INBOX',
        parsed = null,
        ftsQuery = '',
        category = '',
        personEmails = [],
        hideQuiet = false,
        extraThreadIds = [],
        restrictThreadIds = [],
        limit = 50,
        offset = 0,
        forceLegacy = false,
        forceWindowed = false,
        forceFullScan = false,
        nowIso = null,
      } = {}) {
        const built = buildConversationSearch({
          accountIds,
          folder,
          mailbox,
          parsed,
          ftsQuery,
          category,
          personEmails,
          hideQuiet,
          extraThreadIds,
          restrictThreadIds,
          limit,
          offset,
          forceLegacy,
          forceWindowed,
          forceFullScan,
          nowIso: nowIso || now(),
        });
        return executeConversationSearch(db, built);
      },
      searchThreadIds({ accountId, folder = 'inbox', mailbox = 'INBOX', ftsQuery, limit = 500 }) {
        if (!ftsQuery) return [];
        return this.searchConversations({
          accountIds: [accountId],
          folder,
          mailbox,
          ftsQuery,
          limit,
          offset: 0,
        }).threadIds;
      },
      searchThreadPage({ after = '', limit = 20 } = {}) {
        return db.prepare('SELECT id FROM threads WHERE id > ? ORDER BY id ASC LIMIT ?')
          .all(String(after || ''), limit)
          .map((row) => row.id);
      },
      searchThreadIdsForMessages(messageIds = []) {
        const ids = [...new Set(messageIds.filter(Boolean))];
        if (!ids.length) return [];
        return db.prepare(`SELECT DISTINCT thread_id AS id FROM messages WHERE id IN (${ids.map(() => '?').join(',')})`)
          .all(...ids)
          .map((row) => row.id);
      },
      searchRowsForThreads(threadIds = []) {
        const ids = [...new Set(threadIds.filter(Boolean))];
        if (!ids.length) return [];
        return db.prepare(`SELECT ${SEARCH_INDEX_COLUMNS} FROM messages WHERE thread_id IN (${ids.map(() => '?').join(',')})`)
          .all(...ids);
      },
      latestForThreads(threadIds = [], { folder = 'inbox', mailbox = 'INBOX' } = {}) {
        const ids = [...new Set((threadIds || []).filter(Boolean))];
        if (!ids.length) return new Map();
        const placeholders = ids.map(() => '?').join(',');
        const folderCase = `CASE ?
                  WHEN 'inbox' THEN mailbox = 'INBOX' AND is_archived = 0 AND is_trashed = 0 AND is_spam = 0 AND COALESCE(is_draft, 0) = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?)
                  WHEN 'starred' THEN is_starred = 1 AND is_trashed = 0
                  WHEN 'sent' THEN is_sent = 1 AND is_trashed = 0
                  WHEN 'drafts' THEN is_draft = 1 AND is_trashed = 0 AND is_spam = 0
                  WHEN 'snoozed' THEN snoozed_until > ? AND is_trashed = 0 AND is_spam = 0
                  WHEN 'all' THEN is_trashed = 0 AND is_spam = 0 AND COALESCE(is_draft, 0) = 0
                  WHEN 'trash' THEN is_trashed = 1
                  WHEN 'spam' THEN is_spam = 1 AND is_trashed = 0
                  WHEN 'archive' THEN is_archived = 1 AND is_trashed = 0 AND is_spam = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?)
                  ELSE mailbox = ? AND is_trashed = 0 AND is_spam = 0
                END`;
        const sql = `SELECT ${LIST_ENVELOPE_COLUMNS}, flags.has_attachment
          FROM messages
          JOIN (
            SELECT thread_id,
              MAX(CASE WHEN json_valid(attachments_json) AND json_array_length(attachments_json) > 0 THEN 1 ELSE 0 END) AS has_attachment
            FROM messages
            WHERE thread_id IN (${placeholders}) AND ${folderCase}
            GROUP BY thread_id
          ) flags USING (thread_id)
          WHERE id IN (
            SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (
                PARTITION BY thread_id
                ORDER BY COALESCE(sent_at, received_at, created_at) DESC, id DESC
              ) AS rk
              FROM messages
              WHERE thread_id IN (${placeholders}) AND ${folderCase}
            ) ranked
            WHERE rk = 1
          )`;
        const nowValue = now();
        const folderParams = [folder, nowValue, nowValue, nowValue, mailbox];
        const rows = db.prepare(sql).all(...ids, ...folderParams, ...ids, ...folderParams);
        return new Map(rows.map((row) => [row.thread_id, publicListEnvelope(row)]));
      },
      forThreads(threadIds = [], { folder = '', mailbox = 'INBOX', includeBodies = true } = {}) {
        const ids = [...new Set(threadIds.filter(Boolean))];
        if (!ids.length) return [];
        const sql = `SELECT ${includeBodies ? '*' : MESSAGE_METADATA_COLUMNS} FROM messages WHERE thread_id IN (${ids.map(() => '?').join(',')})
          ${folder ? `AND CASE ?
            WHEN 'inbox' THEN mailbox = 'INBOX' AND is_archived = 0 AND is_trashed = 0 AND is_spam = 0 AND is_draft = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?)
            WHEN 'starred' THEN is_starred = 1 AND is_trashed = 0
            WHEN 'sent' THEN is_sent = 1 AND is_trashed = 0
            WHEN 'drafts' THEN is_draft = 1 AND is_trashed = 0 AND is_spam = 0
            WHEN 'snoozed' THEN snoozed_until > ? AND is_trashed = 0 AND is_spam = 0
            WHEN 'all' THEN is_trashed = 0 AND is_spam = 0 AND is_draft = 0
            WHEN 'trash' THEN is_trashed = 1
            WHEN 'spam' THEN is_spam = 1 AND is_trashed = 0
            WHEN 'archive' THEN is_archived = 1 AND is_trashed = 0 AND is_spam = 0 AND (snoozed_until IS NULL OR snoozed_until <= ?)
            ELSE mailbox = ? AND is_trashed = 0 AND is_spam = 0
          END` : ''}
          ORDER BY COALESCE(sent_at, received_at, created_at) ASC`;
        const statement = db.prepare(sql);
        const nowValue = now();
        const params = folder
          ? [...ids, folder, nowValue, nowValue, nowValue, mailbox]
          : ids;
        return statement.all(...params).map(includeBodies ? publicMessage : publicMessageMetadata);
      },
    },
    threads: {
      get: (id) => publicThread(queries.threadById.get(id)),
      getMany(ids = []) {
        const clean = [...new Set((ids || []).filter(Boolean))];
        if (!clean.length) return new Map();
        const rows = db.prepare(`SELECT * FROM threads WHERE id IN (${clean.map(() => '?').join(',')})`).all(...clean);
        return new Map(rows.map((row) => [row.id, publicThread(row)]));
      },
      findBySubject: (accountId, subject) => publicThread(queries.threadBySubject.get(accountId, subject)),
      list: ({ accountId, limit = 50, offset = 0 }) => queries.threadList.all({ accountId, limit, offset }).map(publicThread),
      create(input) {
        const id = randomUUID();
        const timestamp = now();
        queries.threadInsert.run({
          id,
          participants_json: '[]',
          snippet: '',
          message_count: 0,
          unread_count: 0,
          unanalyzed_count: 0,
          is_starred: 0,
          labels_json: '[]',
          created_at: timestamp,
          updated_at: timestamp,
          ...input,
        });
        return publicThread(queries.threadById.get(id));
      },
      recompute: (id) => publicThread(recomputeThread(id)),
    },
    sync: {
      get: (accountId, mailbox) => queries.syncState.get(accountId, mailbox) || null,
      save: (state) => {
        queries.syncStateUpsert.run({ highest_modseq: null, ...state });
        if (state?.synced_at) changes.bump('sync', state.synced_at);
      },
      recordSkip(state) {
        queries.syncSkipUpsert.run({
          account_id: state.account_id,
          mailbox: state.mailbox,
          uid: Number(state.uid),
          reason: String(state.reason || 'import-failed').slice(0, 500),
          seen_at: state.seen_at || now(),
        });
      },
      clearSkips: (accountId, mailbox) => queries.syncSkipClear.run(accountId, mailbox),
      skippedUids: (accountId, mailbox) => queries.syncSkipUids.all(accountId, mailbox).map((row) => Number(row.uid)),
      markReconciled: (accountId, mailbox, at = now()) => queries.syncReconciled.run(at, accountId, mailbox).changes > 0,
    },
    changes,
    webhooks: createWebhookRepository(db),
    retention: {
      // Clears stored bodies only. The contentless FTS index keeps tokens until
      // the next upsert, which is what lets pruned mail stay searchable.
      pruneBodies(cutoffIso) {
        const timestamp = now();
        const pruned = queries.pruneBodies.run({ cutoff: cutoffIso, updated_at: timestamp }).changes;
        if (pruned > 0) changes.bump('message', timestamp);
        return pruned;
      },
    },
    drafts: {
      get: (id) => publicDraft(queries.draftById.get(id), { includeContent: true }),
      list: (accountId) => queries.draftList.all(accountId).map((row) => publicDraft(row, { includeContent: false })),
      listAll: () => queries.draftListAll.all().map((row) => publicDraft(row, { includeContent: false })),
      create(input) {
        const id = randomUUID();
        const timestamp = now();
        queries.draftInsert.run({ id, created_at: timestamp, updated_at: timestamp, ...input });
        changes.bump('message', timestamp);
        return publicDraft(queries.draftById.get(id));
      },
      update(id, input) {
        const existing = queries.draftById.get(id);
        if (!existing) return null;
        const timestamp = now();
        queries.draftUpdate.run({ ...existing, ...input, id, updated_at: timestamp });
        changes.bump('message', timestamp);
        return publicDraft(queries.draftById.get(id));
      },
      remove: (id) => {
        const removed = queries.draftDelete.run(id).changes > 0;
        if (removed) changes.bump('message');
        return removed;
      },
    },
    remoteOps: {
      get: (messageId) => publicRemoteOp(queries.remoteOpGet.get(messageId)),
      /**
       * Record a server change that failed. Fields merge into any pending row
       * for the message; a new failure revives a stuck row because it is a new
       * intent the owner just expressed.
       */
      enqueue: db.transaction(({ messageId, accountId, fields, nextAttemptAt, error = null }) => {
        const wanted = REMOTE_OP_FIELDS.filter((field) => fields.includes(field));
        if (!wanted.length) return null;
        const timestamp = now();
        const existing = queries.remoteOpGet.get(messageId);
        const params = {
          message_id: messageId,
          account_id: accountId,
          next_attempt_at: nextAttemptAt,
          last_error: error ? String(error).slice(0, 500) : null,
          now: timestamp,
        };
        if (existing) {
          const merged = REMOTE_OP_FIELDS.filter((field) => wanted.includes(field) || json(existing.fields_json).includes(field));
          queries.remoteOpMerge.run({ ...params, fields_json: JSON.stringify(merged) });
        } else {
          queries.remoteOpInsert.run({ ...params, fields_json: JSON.stringify(wanted) });
        }
        return publicRemoteOp(queries.remoteOpGet.get(messageId));
      }),
      /** A retry failed. Ignored when a newer failure already replaced the row. */
      recordFailure({ messageId, revision, nextAttemptAt, error = null, stuck = false }) {
        return queries.remoteOpFailed.run({
          message_id: messageId,
          revision,
          status: stuck ? 'stuck' : 'pending',
          next_attempt_at: nextAttemptAt,
          last_error: error ? String(error).slice(0, 500) : null,
          now: now(),
        }).changes > 0;
      },
      /** Done, unless a newer failure for the same message arrived meanwhile. */
      complete: (messageId, revision) => queries.remoteOpComplete.run(messageId, revision).changes > 0,
      due: (accountId, { limit = 25, at = now() } = {}) => queries.remoteOpDue
        .all({ accountId, now: at, limit }).map(publicRemoteOp),
      list: ({ status = null, accountId = null, limit = 100 } = {}) => queries.remoteOpList
        .all({ status, accountId, limit }).map(publicRemoteOp),
      counts() {
        const counts = { pending: 0, stuck: 0 };
        for (const row of queries.remoteOpCounts.all()) counts[row.status] = Number(row.count) || 0;
        return counts;
      },
      /** Give stuck changes a fresh set of attempts (all, or one message). */
      requeue: (messageId = null) => queries.remoteOpRequeue.run({ messageId, now: now() }).changes,
    },
    settings: {
      list: () => Object.fromEntries(queries.settingList.all().map((row) => [row.key, json(row.value_json, null)])),
      get: (key) => {
        const row = queries.settingByKey.get(key);
        return row ? json(row.value_json, null) : undefined;
      },
      set: (key, value) => queries.settingUpsert.run(key, JSON.stringify(value), now()),
    },
    passkeys: {
      listRaw: () => queries.passkeyList.all(),
      getRaw: (id) => queries.passkeyById.get(id) || null,
      count: () => Number(queries.passkeyCount.get()?.count) || 0,
      create(input) {
        const timestamp = now();
        queries.passkeyInsert.run({
          ...input,
          created_at: timestamp,
          last_used_at: null,
        });
        return queries.passkeyById.get(input.id);
      },
      touch(id, counter) {
        queries.passkeyTouch.run({ id, counter, last_used_at: now() });
        return queries.passkeyById.get(id);
      },
      remove: (id) => queries.passkeyDelete.run(id).changes > 0,
    },
    close() {
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // A leftover reader must not block shutdown.
      }
      db.close();
    },
  };
}

export { json, stringify, now, publicAccount, publicMessage, publicThread, publicDraft, isUniqueMailboxUidConstraint };
