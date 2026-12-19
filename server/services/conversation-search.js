/**
 * SQL for conversation list/search. Operators and leftover FTS text are
 * evaluated here so listing is not clipped to a JS candidate window.
 */
import { mailboxQueryIsActive } from '../mail/search-query.js';

export function folderPredicate(alias) {
  const a = alias;
  return `CASE @folder
          WHEN 'inbox' THEN ${a}.mailbox = 'INBOX' AND ${a}.is_archived = 0 AND ${a}.is_trashed = 0 AND ${a}.is_spam = 0 AND ${a}.is_draft = 0 AND (${a}.snoozed_until IS NULL OR ${a}.snoozed_until <= @now)
          WHEN 'starred' THEN ${a}.is_starred = 1 AND ${a}.is_trashed = 0
          WHEN 'sent' THEN ${a}.is_sent = 1 AND ${a}.is_trashed = 0
          WHEN 'drafts' THEN ${a}.is_draft = 1 AND ${a}.is_trashed = 0 AND ${a}.is_spam = 0
          WHEN 'snoozed' THEN ${a}.snoozed_until > @now AND ${a}.is_trashed = 0 AND ${a}.is_spam = 0
          WHEN 'all' THEN ${a}.is_trashed = 0 AND ${a}.is_spam = 0 AND ${a}.is_draft = 0
          WHEN 'trash' THEN ${a}.is_trashed = 1
          WHEN 'spam' THEN ${a}.is_spam = 1 AND ${a}.is_trashed = 0
          WHEN 'archive' THEN ${a}.is_archived = 1 AND ${a}.is_trashed = 0 AND ${a}.is_spam = 0 AND (${a}.snoozed_until IS NULL OR ${a}.snoozed_until <= @now)
          ELSE ${a}.mailbox = @mailbox AND ${a}.is_trashed = 0 AND ${a}.is_spam = 0
        END`;
}

function column(alias, name) {
  return alias ? `${alias}.${name}` : name;
}

/** Newest-first timestamp of one message. Shared by queries and indexes. */
export function messageTimeSql(alias = 'm') {
  return `COALESCE(${column(alias, 'sent_at')}, ${column(alias, 'received_at')}, ${column(alias, 'created_at')})`;
}

/** 1 when a message lists any attachment. Shared by queries and indexes. */
export function hasAttachmentSql(alias = 'm') {
  const attachments = column(alias, 'attachments_json');
  return `CASE WHEN json_valid(${attachments}) AND json_array_length(${attachments}) > 0 THEN 1 ELSE 0 END`;
}

export const THREAD_STATS_INDEX = 'idx_messages_thread_stats';
export const THREAD_STATS_COLUMNS = Object.freeze([
  'account_id', 'thread_id', 'sent_at', 'received_at', 'created_at', 'id',
  'mailbox', 'is_archived', 'is_trashed', 'is_spam', 'is_draft', 'is_sent', 'is_starred', 'snoozed_until',
  'is_read', 'analyzed_at', 'source_imported', 'smart_category', 'attachments_json',
]);

/**
 * Covering index for per-conversation stats. Every column the folder
 * predicate and the stats CTE read is in the index, so date, read, starred,
 * analyzed and attachment filters never visit message rows. Those rows carry
 * html/text bodies before these columns, so reading one walks (and through
 * SQLCipher decrypts) its overflow pages; scanning every row of a large
 * account three times per search is what hit QUERY_DEADLINE. Leading
 * (account_id, thread_id) serves both a per-account scan and a per-thread
 * seek from a candidate hit set, newest message first within each thread.
 */
export function threadStatsIndexSql() {
  return `CREATE INDEX ${THREAD_STATS_INDEX}
    ON messages(account_id, thread_id, ${messageTimeSql('')} DESC, id DESC,
      mailbox, is_archived, is_trashed, is_spam, is_draft, is_sent, is_starred, snoozed_until,
      is_read, analyzed_at, source_imported, smart_category, (${hasAttachmentSql('')}))`;
}

export function escapeLike(value) {
  return String(value || '').toLowerCase().replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function likeContains(value) {
  return `%${escapeLike(value)}%`;
}

function accountPredicate(accountIds, params) {
  const ids = [...new Set((accountIds || []).filter(Boolean))];
  if (!ids.length) return { sql: '0', ids };
  if (ids.length === 1) {
    params.accountId = ids[0];
    return { sql: 'm.account_id = @accountId', ids };
  }
  const placeholders = ids.map((id, index) => {
    params[`account${index}`] = id;
    return `@account${index}`;
  });
  return { sql: `m.account_id IN (${placeholders.join(', ')})`, ids };
}

function existsInThread(alias, extraSql, seekThread = true) {
  // Seek the thread, never the account. Without INDEXED BY, SQLite picks
  // idx_messages_analyzed (account_id) and re-reads every message per thread.
  const indexedBy = seekThread ? ' INDEXED BY idx_messages_thread' : '';
  return `EXISTS (
      SELECT 1 FROM messages ${alias}${indexedBy}
      WHERE ${alias}.thread_id = stats.thread_id
        AND ${alias}.account_id = stats.account_id
        AND ${folderPredicate(alias)}
        AND (${extraSql})
    )`;
}

function accountSqlFor(accountSql, alias) {
  if (alias === 'm') return accountSql;
  return accountSql.replaceAll('m.', `${alias}.`);
}

function likeHaystack(alias, columns, param) {
  return columns.map((column) => `lower(${alias}.${column}) LIKE ${param} ESCAPE '\\'`).join(' OR ');
}

/**
 * Bind a Gmail-style from: token to an indexed from_email lookup.
 * Exact addresses seek; local-parts are a prefix; domains scan the index.
 */
export function bindFromAddress(params, key, value) {
  const token = String(value || '').trim().toLowerCase().replace(/^<|>$/g, '');
  if (token.includes('@')) {
    params[key] = token;
    params[`${key}Kind`] = 'email';
    return;
  }
  params[key] = escapeLike(token);
  params[`${key}Kind`] = token.includes('.') ? 'domain' : 'local';
}

export function fromLocalPartExpression(column = 'from_email') {
  return `lower(CASE WHEN instr(${column}, '@') > 0
    THEN substr(${column}, 1, instr(${column}, '@') - 1)
    ELSE ${column} END)`;
}

export function fromDomainExpression(column = 'from_email') {
  return `lower(CASE WHEN instr(${column}, '@') > 0
    THEN substr(${column}, instr(${column}, '@') + 1)
    ELSE '' END)`;
}

export function fromAddressSql(alias, key, kind) {
  if (kind === 'email') return `lower(${alias}.from_email) = @${key}`;
  if (kind === 'domain') return `${fromDomainExpression(`${alias}.from_email`)} = @${key}`;
  return `${fromLocalPartExpression(`${alias}.from_email`)} = @${key}`;
}

export function fromAddressIndex(kind) {
  if (kind === 'domain') return 'idx_messages_from_domain';
  if (kind === 'local') return 'idx_messages_from_local';
  return 'idx_messages_from_email';
}

function fromHitsCte(accountSql, fromValues, params) {
  const arms = fromValues.map((value, index) => {
    const key = `from${index}`;
    bindFromAddress(params, key, value);
    const kind = params[`${key}Kind`];
    return `SELECT DISTINCT m.thread_id AS thread_id, m.account_id AS account_id
      FROM messages m INDEXED BY ${fromAddressIndex(kind)}
      WHERE ${fromAddressSql('m', key, kind)}
        AND ${accountSql}
        AND ${folderPredicate('m')}`;
  });
  return `from_hits AS MATERIALIZED (
      ${arms.join('\n      INTERSECT\n      ')}
    )`;
}

function ftsHitsCte(accountSql, params, extraThreadIds) {
  const extra = [...new Set((extraThreadIds || []).filter(Boolean))];
  extra.forEach((id, index) => {
    params[`extraThread${index}`] = id;
  });
  const extraUnion = extra.length
    ? `
      UNION
      SELECT DISTINCT m.thread_id AS thread_id, m.account_id AS account_id
      FROM messages m
      WHERE ${accountSql}
        AND ${folderPredicate('m')}
        AND m.thread_id IN (${extra.map((_, index) => `@extraThread${index}`).join(', ')})`
    : '';
  return `fts_hits AS MATERIALIZED (
      SELECT DISTINCT fts_m.thread_id AS thread_id, fts_m.account_id AS account_id
      FROM messages_fts
      JOIN messages fts_m ON fts_m.rowid = messages_fts.rowid
      WHERE messages_fts MATCH @ftsQuery
        AND ${accountSqlFor(accountSql, 'fts_m')}
        AND ${folderPredicate('fts_m')}${extraUnion}
    )`;
}

function likeHitsCte(name, accountSql, values, params, columns, keyPrefix) {
  const arms = values.map((value, index) => {
    const key = `${keyPrefix}${index}`;
    params[key] = likeContains(value);
    return `SELECT DISTINCT m.thread_id AS thread_id, m.account_id AS account_id
      FROM messages m
      WHERE ${accountSql}
        AND ${folderPredicate('m')}
        AND (${likeHaystack('m', columns, `@${key}`)})`;
  });
  return `${name} AS MATERIALIZED (
      ${arms.join('\n      INTERSECT\n      ')}
    )`;
}

function personHitsCte(accountSql, emails, params) {
  const personSql = emails.map((email, index) => {
    const key = `person${index}`;
    params[key] = email;
    return `lower(m.from_email) = @${key}
        OR instr(lower(m.from_name), @${key}) > 0
        OR instr(lower(m.to_json), @${key}) > 0
        OR instr(lower(m.cc_json), @${key}) > 0
        OR instr(lower(COALESCE(m.reply_to_json, '')), @${key}) > 0`;
  }).join('\n        OR ');
  return `person_hits AS MATERIALIZED (
      SELECT DISTINCT m.thread_id AS thread_id, m.account_id AS account_id
      FROM messages m
      WHERE ${accountSql}
        AND ${folderPredicate('m')}
        AND (${personSql})
    )`;
}

function rankedSourceFromHits(hitsRelation, accountSql) {
  return `FROM ${hitsRelation} hits
      CROSS JOIN messages m INDEXED BY ${THREAD_STATS_INDEX}
      WHERE m.account_id = hits.account_id
        AND m.thread_id = hits.thread_id
        AND ${accountSql}
        AND ${folderPredicate('m')}`;
}

const SEARCH_HITS_TABLE = 'search_thread_hits';
const SEARCH_STATS_TABLE = 'search_thread_stats';

function isQueryOnly(db) {
  const value = db.pragma('query_only', { simple: true });
  return value === 1 || value === 'on' || value === true;
}

function withTempTables(db, work) {
  const wasQueryOnly = isQueryOnly(db);
  if (wasQueryOnly) db.pragma('query_only = OFF');
  try {
    return work();
  } finally {
    for (const table of [SEARCH_STATS_TABLE, SEARCH_HITS_TABLE]) {
      try { db.exec(`DROP TABLE IF EXISTS temp.${table}`); } catch { /* already dropped */ }
    }
    if (wasQueryOnly) db.pragma('query_only = ON');
  }
}

/**
 * Run page, count, and category statements. Filtered searches compute the
 * per-conversation stats once into a temp table (after materializing any
 * candidate hit set) and answer all three from it, instead of running the
 * stats CTE three times.
 */
export function executeConversationSearch(db, built) {
  if (built.empty) return { threadIds: [], total: 0, categoryCounts: [] };

  const runQueries = (pageSql, countSql, categorySql) => {
    const pageRows = db.prepare(pageSql).all(built.params);
    const threadIds = pageRows.map((row) => row.threadId);
    const categoryCounts = db.prepare(categorySql).all(built.params);
    if (built.deriveTotalFromCategories) {
      const selected = String(built.params.category || '');
      const total = selected
        ? Number(categoryCounts.find((row) => row.category === selected)?.count) || 0
        : categoryCounts.reduce((sum, row) => sum + (Number(row.count) || 0), 0);
      return { threadIds, total, categoryCounts };
    }
    const pageTotal = built.cheap && pageRows.length && pageRows[0].total != null
      ? Number(pageRows[0].total)
      : null;
    const total = pageTotal != null
      ? pageTotal
      : (built.cheap && (Number(built.params.offset) || 0) === 0 && !pageRows.length
        ? 0
        : (Number(db.prepare(countSql).get(built.params)?.total) || 0));
    return { threadIds, total, categoryCounts };
  };

  if (!built.statsSql) {
    return runQueries(built.pageSql, built.countSql, built.categorySql);
  }

  return withTempTables(db, () => {
    let statsSql = built.statsSql;
    if (built.hitsSql) {
      db.exec(`DROP TABLE IF EXISTS temp.${SEARCH_HITS_TABLE}`);
      db.exec(`CREATE TEMP TABLE ${SEARCH_HITS_TABLE} (
        thread_id TEXT NOT NULL,
        account_id TEXT NOT NULL
      )`);
      db.prepare(`INSERT INTO ${SEARCH_HITS_TABLE} ${built.hitsSql}`).run(built.params);
      db.exec(`CREATE INDEX ${SEARCH_HITS_TABLE}_thread ON ${SEARCH_HITS_TABLE}(thread_id, account_id)`);
      statsSql = built.statsSqlFromHits;
    }
    db.exec(`DROP TABLE IF EXISTS temp.${SEARCH_STATS_TABLE}`);
    db.exec(`CREATE TEMP TABLE ${SEARCH_STATS_TABLE} (
      thread_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      latest_at TEXT,
      latest_category TEXT
    )`);
    db.prepare(`INSERT INTO ${SEARCH_STATS_TABLE} ${statsSql}`).run(built.params);
    const categoryWhere = built.params.category ? 'WHERE latest_category = @category' : '';
    const page = db.prepare(`SELECT thread_id AS threadId FROM ${SEARCH_STATS_TABLE}
      ${categoryWhere}
      ORDER BY latest_at DESC, thread_id DESC
      LIMIT @limit OFFSET @offset`).all(built.params);
    const total = Number(db.prepare(`SELECT COUNT(*) AS total FROM ${SEARCH_STATS_TABLE}
      ${categoryWhere}`).get(built.params)?.total) || 0;
    const categoryCounts = db.prepare(`SELECT latest_category AS category, COUNT(*) AS count
      FROM ${SEARCH_STATS_TABLE}
      WHERE latest_category IS NOT NULL AND latest_category <> 'ops_quiet'
      GROUP BY latest_category`).all();
    return { threadIds: page.map((row) => row.threadId), total, categoryCounts };
  });
}

/**
 * Default inbox polling only needs latest-message category + recency.
 * Operator/FTS filters still use the full per-thread stats CTE.
 */
export function listingNeedsThreadStats(input = {}) {
  if (input.forceLegacy) return true;
  const query = input.parsed && mailboxQueryIsActive(input.parsed) ? input.parsed : null;
  return Boolean(
    input.ftsQuery
    || query
    || (input.personEmails || []).length
    || (input.extraThreadIds || []).length
    || (input.restrictThreadIds || []).length
  );
}

/**
 * Same predicates as idx_messages_inbox_list so SQLCipher can satisfy the
 * poller window from skinny index pages instead of decrypting html_body.
 */
export function cheapInboxPredicate(alias) {
  const a = alias;
  return `${a}.mailbox = 'INBOX'
    AND ${a}.is_archived = 0
    AND ${a}.is_trashed = 0
    AND ${a}.is_spam = 0
    AND COALESCE(${a}.is_draft, 0) = 0
    AND (${a}.snoozed_until IS NULL OR ${a}.snoozed_until <= @now)`;
}

export function listingProbe(limit, offset) {
  const need = Math.max(1, (Number(limit) || 50) + (Number(offset) || 0));
  return Math.min(20_000, need + Math.ceil(need * 0.25) + 16);
}

/**
 * Previous cheap inbox path: window every inbox row, materialize latest-per-thread,
 * then COUNT(*) that set. Kept so the bench can show the production stall.
 */
export function cheapWindowedListingSql({ accountSql, hideQuiet, category, folder }) {
  const rankedWhere = folder === 'inbox' ? cheapInboxPredicate('m') : folderPredicate('m');
  const headedWhere = [
    hideQuiet ? "latest_category <> 'ops_quiet'" : '',
    category ? 'latest_category = @category' : '',
  ].filter(Boolean);
  const headedWhereSql = headedWhere.length ? `WHERE ${headedWhere.join('\n      AND ')}` : '';
  const cte = `WITH latest AS MATERIALIZED (
      SELECT thread_id, account_id, latest_at, latest_category
      FROM (
        SELECT thread_id, account_id, latest_at, latest_category,
          ROW_NUMBER() OVER (
            PARTITION BY account_id, thread_id
            ORDER BY latest_at DESC, id DESC
          ) AS rk
        FROM (
          -- Kept apart from the window on purpose: a SELECT that has both a
          -- window function and an indexed expression in its result reads the
          -- expression from the message row, not from the index. Folders other
          -- than the inbox are answered from the thread-stats index alone.
          SELECT
            m.thread_id AS thread_id,
            m.account_id AS account_id,
            m.id AS id,
            m.smart_category AS latest_category,
            COALESCE(m.sent_at, m.received_at, m.created_at) AS latest_at
          FROM messages m INDEXED BY ${folder === 'inbox' ? 'idx_messages_inbox_list' : THREAD_STATS_INDEX}
          WHERE ${accountSql}
            AND ${rankedWhere}
        ) candidates
      ) ranked
      WHERE rk = 1
    )`;
  return {
    cheap: true,
    deriveTotalFromCategories: false,
    pageSql: `${cte}
      SELECT thread_id AS threadId,
        (SELECT COUNT(*) FROM latest ${headedWhereSql}) AS total
      FROM latest
      ${headedWhereSql}
      ORDER BY latest_at DESC, thread_id DESC
      LIMIT @limit OFFSET @offset`,
    countSql: `${cte}
      SELECT COUNT(*) AS total FROM latest
      ${headedWhereSql}`,
    categorySql: `${cte}
      SELECT latest_category AS category, COUNT(*) AS count
      FROM latest
      WHERE latest_category IS NOT NULL AND latest_category <> 'ops_quiet'
      GROUP BY latest_category`,
  };
}

/**
 * Default inbox poller: walk the covering index newest-first per account and
 * stop after a small probe. A 20-account IN() cannot use that order, so each
 * account is a bounded LIMIT and the union is merged in SQL.
 */
function cheapInboxListingSql({ ids, hideQuiet, category, params }) {
  const probe = listingProbe(params.limit, params.offset);
  params.probe = probe;
  const arms = ids.map((id, index) => {
    params[`headAccount${index}`] = id;
    return `SELECT thread_id, latest_at, latest_category FROM (
        SELECT
          m.thread_id AS thread_id,
          COALESCE(m.sent_at, m.received_at, m.created_at) AS latest_at,
          m.smart_category AS latest_category
        FROM messages m INDEXED BY idx_messages_inbox_list
        WHERE m.account_id = @headAccount${index}
          AND ${cheapInboxPredicate('m')}
        ORDER BY COALESCE(m.sent_at, m.received_at, m.created_at) DESC, m.thread_id DESC, m.id DESC
        LIMIT @probe
      )`;
  }).join('\n      UNION ALL\n      ');
  const headedWhere = [
    hideQuiet ? "latest_category <> 'ops_quiet'" : '',
    category ? 'latest_category = @category' : '',
  ].filter(Boolean);
  const headedAndSql = headedWhere.length ? `AND ${headedWhere.join('\n      AND ')}` : '';
  const accountIn = ids.map((_, index) => `@headAccount${index}`).join(', ');
  const latestCte = `WITH latest AS (
      SELECT thread_id, latest_category FROM (
        SELECT
          m.thread_id AS thread_id,
          m.smart_category AS latest_category,
          ROW_NUMBER() OVER (
            PARTITION BY m.account_id, m.thread_id
            ORDER BY COALESCE(m.sent_at, m.received_at, m.created_at) DESC, m.id DESC
          ) AS rk
        FROM messages m INDEXED BY idx_messages_inbox_list
        WHERE m.account_id IN (${accountIn})
          AND ${cheapInboxPredicate('m')}
      ) ranked
      WHERE rk = 1
    )`;
  return {
    cheap: true,
    deriveTotalFromCategories: true,
    pageSql: `WITH heads AS (
      SELECT thread_id, latest_at, latest_category,
        ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY latest_at DESC) AS rk
      FROM (
      ${arms}
      )
    )
      SELECT thread_id AS threadId
      FROM heads
      WHERE rk = 1
      ${headedAndSql}
      ORDER BY latest_at DESC, thread_id DESC
      LIMIT @limit OFFSET @offset`,
    countSql: `${latestCte}
      SELECT COUNT(*) AS total FROM latest
      WHERE 1 = 1
      ${headedAndSql}`,
    categorySql: `${latestCte}
      SELECT latest_category AS category, COUNT(*) AS count
      FROM latest
      WHERE latest_category IS NOT NULL AND latest_category <> 'ops_quiet'
      GROUP BY latest_category`,
  };
}

function cheapListingSql({ accountSql, hideQuiet, category, folder, ids, params, forceWindowed }) {
  if (folder === 'inbox' && !forceWindowed) {
    return cheapInboxListingSql({ ids, hideQuiet, category, params });
  }
  return cheapWindowedListingSql({ accountSql, hideQuiet, category, folder });
}

/**
 * Build the CTE shared by the page, total, and category-count queries.
 * Message bodies are never selected.
 */
export function buildConversationSearch(input = {}) {
  const {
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
    nowIso,
    forceWindowed = false,
    forceFullScan = false,
  } = input;
  const params = {
    folder,
    mailbox: String(mailbox || 'INBOX'),
    now: nowIso,
    category: category ? String(category) : '',
    hideQuiet: hideQuiet ? 1 : 0,
    limit,
    offset,
  };
  const { sql: accountSql, ids } = accountPredicate(accountIds, params);
  if (!ids.length) {
    return {
      params,
      empty: true,
      pageSql: 'SELECT NULL AS threadId WHERE 0',
      countSql: 'SELECT 0 AS total',
      categorySql: 'SELECT NULL AS category, 0 AS count WHERE 0',
    };
  }

  const query = parsed && mailboxQueryIsActive(parsed) ? parsed : null;
  const fromValues = query?.from?.length ? query.from : [];
  const emails = [...new Set((personEmails || []).map((email) => String(email || '').trim().toLowerCase()).filter(Boolean))];
  const useCandidateHits = !forceFullScan;
  const filters = [];
  const hitCtes = [];
  const hitNames = [];

  if (ftsQuery) {
    params.ftsQuery = ftsQuery;
    if (useCandidateHits) {
      hitCtes.push(ftsHitsCte(accountSql, params, extraThreadIds));
      hitNames.push('fts_hits');
    } else {
      const extra = [...new Set((extraThreadIds || []).filter(Boolean))];
      extra.forEach((id, index) => {
        params[`extraThread${index}`] = id;
      });
      const extraSql = extra.length
        ? ` OR stats.thread_id IN (${extra.map((_, index) => `@extraThread${index}`).join(', ')})`
        : '';
      filters.push(`(EXISTS (
      SELECT 1 FROM messages fts_m
      JOIN messages_fts fts ON fts.rowid = fts_m.rowid
      WHERE fts_m.thread_id = stats.thread_id
        AND fts_m.account_id = stats.account_id
        AND ${folderPredicate('fts_m')}
        AND messages_fts MATCH @ftsQuery
    )${extraSql})`);
    }
  }

  if (query) {
    query.notFrom.forEach((value, index) => {
      const key = `notFrom${index}`;
      bindFromAddress(params, key, value);
      filters.push(`NOT ${existsInThread('nfrom_m', fromAddressSql('nfrom_m', key, params[`${key}Kind`]), useCandidateHits)}`);
    });
    if (query.to.length && useCandidateHits) {
      hitCtes.push(likeHitsCte('to_hits', accountSql, query.to, params, ['to_json', 'cc_json'], 'to'));
      hitNames.push('to_hits');
    } else {
      query.to.forEach((value, index) => {
        const key = `to${index}`;
        params[key] = likeContains(value);
        filters.push(existsInThread('to_m', likeHaystack('to_m', ['to_json', 'cc_json'], `@${key}`), useCandidateHits));
      });
    }
    query.notTo.forEach((value, index) => {
      const key = `notTo${index}`;
      params[key] = likeContains(value);
      filters.push(`NOT ${existsInThread('nto_m', likeHaystack('nto_m', ['to_json', 'cc_json'], `@${key}`), useCandidateHits)}`);
    });
    if (query.subject.length && useCandidateHits) {
      hitCtes.push(likeHitsCte('subject_hits', accountSql, query.subject, params, ['subject'], 'subject'));
      hitNames.push('subject_hits');
    } else {
      query.subject.forEach((value, index) => {
        const key = `subject${index}`;
        params[key] = likeContains(value);
        filters.push(existsInThread('subj_m', likeHaystack('subj_m', ['subject'], `@${key}`), useCandidateHits));
      });
    }
    query.notSubject.forEach((value, index) => {
      const key = `notSubject${index}`;
      params[key] = likeContains(value);
      filters.push(`NOT ${existsInThread('nsubj_m', likeHaystack('nsubj_m', ['subject'], `@${key}`), useCandidateHits)}`);
    });
    if (query.hasAttachment === true) filters.push('stats.has_attachment = 1');
    if (query.hasAttachment === false) filters.push('stats.has_attachment = 0');
    if (query.after) {
      params.after = query.after;
      filters.push('stats.latest_at >= @after');
    }
    if (query.before) {
      params.before = query.before;
      filters.push('stats.latest_at < @before');
    }
    if (query.isUnread === true) filters.push('stats.has_unread = 1');
    if (query.isUnread === false) filters.push('stats.has_unread = 0');
    if (query.isStarred === true) filters.push('stats.has_starred = 1');
    if (query.isStarred === false) filters.push('stats.has_starred = 0');
    if (query.isAnalyzed === true) filters.push('stats.has_unanalyzed = 0 AND stats.imported_count > 0');
    if (query.isAnalyzed === false) filters.push('stats.has_unanalyzed = 1');
  }

  if (emails.length) {
    if (useCandidateHits) {
      hitCtes.push(personHitsCte(accountSql, emails, params));
      hitNames.push('person_hits');
    } else {
      const personSql = emails.map((email, index) => {
        const key = `person${index}`;
        params[key] = email;
        return `lower(person_m.from_email) = @${key}
        OR instr(lower(person_m.from_name), @${key}) > 0
        OR instr(lower(person_m.to_json), @${key}) > 0
        OR instr(lower(person_m.cc_json), @${key}) > 0
        OR instr(lower(COALESCE(person_m.reply_to_json, '')), @${key}) > 0`;
      }).join(' OR ');
      filters.push(existsInThread('person_m', personSql, useCandidateHits));
    }
  }

  const restrict = [...new Set((restrictThreadIds || []).filter(Boolean))];
  if (restrict.length) {
    filters.push(`stats.thread_id IN (${restrict.map((id, index) => {
      params[`restrict${index}`] = id;
      return `@restrict${index}`;
    }).join(', ')})`);
  }

  if (!listingNeedsThreadStats({ ...input, parsed: query })) {
    return {
      params,
      empty: false,
      ...cheapListingSql({
        accountSql,
        hideQuiet,
        category,
        folder,
        ids,
        params,
        forceWindowed,
      }),
    };
  }

  const whereSql = filters.length ? `WHERE ${filters.join('\n      AND ')}` : '';
  if (fromValues.length) {
    hitCtes.unshift(fromHitsCte(accountSql, fromValues, params));
    hitNames.unshift('from_hits');
  }
  // CROSS JOIN fixes the loop order: materialize the small candidate hit set
  // first, then seek messages by thread. A normal JOIN let SQLite scan all
  // account messages and probe the hit set, which was especially costly through
  // SQLCipher and repeated for page/count/category queries.
  if (hitNames.length > 1) {
    hitCtes.push(`thread_hits AS MATERIALIZED (
      ${hitNames.map((name) => `SELECT thread_id, account_id FROM ${name}`).join('\n      INTERSECT\n      ')}
    )`);
  }
  const hitsName = hitNames.length > 1 ? 'thread_hits' : (hitNames[0] || null);
  const rankedSource = hitsName
    ? rankedSourceFromHits(hitsName, accountSql)
    : `FROM messages m INDEXED BY ${THREAD_STATS_INDEX}
      WHERE ${accountSql}
        AND ${folderPredicate('m')}`;
  // Plain GROUP BY, no window function: SQLite only reads indexed
  // expressions from a covering index when no window rewrite sits between
  // them, so ROW_NUMBER() here sent every message back to its row. The newest
  // message's category is looked up per surviving conversation instead.
  const latestCategorySql = (outer) => `(SELECT head.smart_category
        FROM messages head INDEXED BY ${THREAD_STATS_INDEX}
        WHERE head.account_id = ${outer}.account_id
          AND head.thread_id = ${outer}.thread_id
          AND ${folderPredicate('head')}
        ORDER BY ${messageTimeSql('head')} DESC, head.id DESC
        LIMIT 1)`;
  const headWhere = (extra) => {
    const parts = [hideQuiet ? "headed.latest_category <> 'ops_quiet'" : '', extra].filter(Boolean);
    return parts.length ? `WHERE ${parts.join('\n        AND ')}` : '';
  };
  const statsCtes = (sourceSql) => `stats AS (
      SELECT
        m.thread_id AS thread_id,
        m.account_id AS account_id,
        MAX(${messageTimeSql('m')}) AS latest_at,
        MAX(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END) AS has_unread,
        MAX(m.is_starred) AS has_starred,
        MAX(CASE WHEN COALESCE(m.source_imported, 1) = 1 AND m.analyzed_at IS NULL THEN 1 ELSE 0 END) AS has_unanalyzed,
        SUM(CASE WHEN COALESCE(m.source_imported, 1) = 1 THEN 1 ELSE 0 END) AS imported_count,
        MAX(${hasAttachmentSql('m')}) AS has_attachment
      ${sourceSql}
      GROUP BY m.account_id, m.thread_id
    ),
    headed AS (
      SELECT thread_id, account_id, latest_at, ${latestCategorySql('stats')} AS latest_category
      FROM stats
      ${whereSql}
    ),
    filtered AS (
      SELECT thread_id, account_id, latest_at, latest_category
      FROM headed
      ${headWhere('')}
    ),
    paged AS (
      SELECT thread_id, account_id, latest_at, latest_category
      FROM headed
      ${headWhere(category ? 'headed.latest_category = @category' : '')}
    )`;
  const hitCteSql = hitCtes.length ? `${hitCtes.join(',\n    ')},\n    ` : '';
  const cte = `WITH ${hitCteSql}${statsCtes(rankedSource)}`;
  const selectPage = (prefix) => `${prefix}
      SELECT thread_id AS threadId
      FROM paged
      ORDER BY latest_at DESC, thread_id DESC
      LIMIT @limit OFFSET @offset`;
  const selectCount = (prefix) => `${prefix}
      SELECT COUNT(*) AS total FROM paged`;
  const selectCategory = (prefix) => `${prefix}
      SELECT latest_category AS category, COUNT(*) AS count
      FROM filtered
      WHERE latest_category IS NOT NULL AND latest_category <> 'ops_quiet'
      GROUP BY latest_category`;
  const hitsSql = hitsName
    ? `WITH ${hitCtes.join(',\n    ')}
      SELECT thread_id, account_id FROM ${hitsName}`
    : null;
  // One pass that yields every conversation passing the filters. The executor
  // stores it once and answers page, total and category counts from it.
  const selectFiltered = (prefix) => `${prefix}
      SELECT thread_id, account_id, latest_at, latest_category FROM filtered`;
  const fromHitsCteSql = hitsName
    ? `WITH ${statsCtes(rankedSourceFromHits(SEARCH_HITS_TABLE, accountSql))}`
    : null;

  return {
    params,
    empty: false,
    cheap: false,
    hitsName,
    hitsSql,
    pageSql: selectPage(cte),
    countSql: selectCount(cte),
    categorySql: selectCategory(cte),
    statsSql: selectFiltered(cte),
    statsSqlFromHits: fromHitsCteSql ? selectFiltered(fromHitsCteSql) : null,
    pageSqlFromHits: fromHitsCteSql ? selectPage(fromHitsCteSql) : null,
    countSqlFromHits: fromHitsCteSql ? selectCount(fromHitsCteSql) : null,
    categorySqlFromHits: fromHitsCteSql ? selectCategory(fromHitsCteSql) : null,
  };
}
