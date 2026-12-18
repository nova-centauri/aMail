/**
 * SQL for conversation list/search. Operators and leftover FTS text are
 * evaluated here so listing is not clipped to a JS candidate window.
 */
import { mailboxQueryIsActive } from '../mail/search-query.js';

/**
 * Covers every column the folder predicates and the per-thread stats read, so
 * a listing with no candidate hit set never opens a message row (and so never
 * decrypts a body). Defined in db.js.
 */
export const FOLDER_STATE_INDEX = 'idx_messages_folder_state';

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
      CROSS JOIN messages m INDEXED BY idx_messages_thread
      WHERE m.thread_id = hits.thread_id
        AND m.account_id = hits.account_id
        AND ${accountSql}
        AND ${folderPredicate('m')}`;
}

const SEARCH_HITS_TABLE = 'search_thread_hits';

function isQueryOnly(db) {
  const value = db.pragma('query_only', { simple: true });
  return value === 1 || value === 'on' || value === true;
}

/**
 * Run page, count, and category statements. When a candidate hit set exists,
 * materialize it once into a temp table so the three statements do not each
 * redo the FTS lookup or folder pass.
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

  if (!built.hitsSql) {
    return runQueries(built.pageSql, built.countSql, built.categorySql);
  }

  const wasQueryOnly = isQueryOnly(db);
  if (wasQueryOnly) db.pragma('query_only = OFF');
  try {
    db.exec(`DROP TABLE IF EXISTS temp.${SEARCH_HITS_TABLE}`);
    db.exec(`CREATE TEMP TABLE ${SEARCH_HITS_TABLE} (
      thread_id TEXT NOT NULL,
      account_id TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO ${SEARCH_HITS_TABLE} ${built.hitsSql}`).run(built.params);
    db.exec(`CREATE INDEX ${SEARCH_HITS_TABLE}_thread ON ${SEARCH_HITS_TABLE}(thread_id, account_id)`);
    return runQueries(built.pageSqlFromHits, built.countSqlFromHits, built.categorySqlFromHits);
  } finally {
    try { db.exec(`DROP TABLE IF EXISTS temp.${SEARCH_HITS_TABLE}`); } catch { /* already dropped */ }
    if (wasQueryOnly) db.pragma('query_only = ON');
  }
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
          -- expression from the message row, not from the index.
          SELECT
            m.thread_id AS thread_id,
            m.account_id AS account_id,
            m.id AS id,
            m.smart_category AS latest_category,
            COALESCE(m.sent_at, m.received_at, m.created_at) AS latest_at
          FROM messages m INDEXED BY ${folder === 'inbox' ? 'idx_messages_inbox_list' : FOLDER_STATE_INDEX}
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

  if (hideQuiet) filters.push("stats.latest_category <> 'ops_quiet'");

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
  const pageWhere = [
    filters.length ? filters.join('\n      AND ') : '',
    category ? 'stats.latest_category = @category' : '',
  ].filter(Boolean);
  const pageWhereSql = pageWhere.length ? `WHERE ${pageWhere.join('\n      AND ')}` : '';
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
    : `FROM messages m INDEXED BY ${FOLDER_STATE_INDEX}
      WHERE ${accountSql}
        AND ${folderPredicate('m')}`;
  // The inner SELECT has no window function, so its indexed expressions (the
  // timestamp and the attachment flag) are read from FOLDER_STATE_INDEX.
  const statsCtes = (sourceSql) => `ranked AS (
      SELECT thread_id, account_id, id, is_read, is_starred, analyzed_at,
        has_attachment, smart_category, source_imported, ts,
        ROW_NUMBER() OVER (
          PARTITION BY account_id, thread_id
          ORDER BY ts DESC, id DESC
        ) AS rk
      FROM (
        SELECT
          m.thread_id AS thread_id,
          m.account_id AS account_id,
          m.id AS id,
          m.is_read AS is_read,
          m.is_starred AS is_starred,
          m.analyzed_at AS analyzed_at,
          CASE WHEN json_valid(m.attachments_json) AND json_array_length(m.attachments_json) > 0
            THEN 1 ELSE 0 END AS has_attachment,
          m.smart_category AS smart_category,
          COALESCE(m.source_imported, 1) AS source_imported,
          COALESCE(m.sent_at, m.received_at, m.created_at) AS ts
        ${sourceSql}
      ) candidates
    ),
    stats AS (
      SELECT
        thread_id,
        account_id,
        MAX(ts) AS latest_at,
        MAX(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS has_unread,
        MAX(is_starred) AS has_starred,
        MAX(CASE WHEN COALESCE(source_imported, 1) = 1 AND analyzed_at IS NULL THEN 1 ELSE 0 END) AS has_unanalyzed,
        SUM(CASE WHEN COALESCE(source_imported, 1) = 1 THEN 1 ELSE 0 END) AS imported_count,
        MAX(has_attachment) AS has_attachment,
        MAX(CASE WHEN rk = 1 THEN smart_category END) AS latest_category
      FROM ranked
      GROUP BY account_id, thread_id
    ),
    filtered AS (
      SELECT thread_id, account_id, latest_at, latest_category
      FROM stats
      ${whereSql}
    ),
    paged AS (
      SELECT thread_id, account_id, latest_at, latest_category
      FROM stats
      ${pageWhereSql}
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
    pageSqlFromHits: fromHitsCteSql ? selectPage(fromHitsCteSql) : null,
    countSqlFromHits: fromHitsCteSql ? selectCount(fromHitsCteSql) : null,
    categorySqlFromHits: fromHitsCteSql ? selectCategory(fromHitsCteSql) : null,
  };
}
