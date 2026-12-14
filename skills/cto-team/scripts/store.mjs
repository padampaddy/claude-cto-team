// SQLite storage for the board (node:sqlite, built into Node 22.13+; no dependencies).
//
// The server keeps the live board in memory and calls persist() after every change.
// persist() writes only what changed: ticket rows whose data differs, new log lines, new events.
// Documents (wiki pages and ticket deliverables) keep their bytes as content-addressed files in
// <data>/blobs and everything else (titles, versions, links, full-text index) in the database.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY, num INTEGER NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL, type TEXT NOT NULL,
  assignee TEXT, archived INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tickets_status ON tickets (archived, status);
CREATE TABLE IF NOT EXISTS ticket_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
  kind TEXT NOT NULL, message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_log_ticket ON ticket_log (ticket, id);
CREATE INDEX IF NOT EXISTS ticket_log_kind ON ticket_log (kind, id);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY, at TEXT NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL, ticket TEXT,
  inbox INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_inbox ON events (inbox, seq);
CREATE TABLE IF NOT EXISTS docs (
  id TEXT PRIMARY KEY, num INTEGER NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'current',
  ticket TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS docs_kind ON docs (kind, updated_at);
CREATE INDEX IF NOT EXISTS docs_ticket ON docs (ticket);
CREATE TABLE IF NOT EXISTS doc_versions (
  doc TEXT NOT NULL REFERENCES docs(id), version INTEGER NOT NULL, hash TEXT NOT NULL, ext TEXT NOT NULL,
  size INTEGER NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', source TEXT,
  PRIMARY KEY (doc, version)
);
CREATE TABLE IF NOT EXISTS doc_links (src TEXT NOT NULL, dst TEXT NOT NULL, PRIMARY KEY (src, dst));
CREATE INDEX IF NOT EXISTS doc_links_dst ON doc_links (dst);
CREATE INDEX IF NOT EXISTS tickets_updated ON tickets (archived, updated_at);
CREATE TABLE IF NOT EXISTS artifacts (
  ticket TEXT NOT NULL, idx INTEGER NOT NULL, at TEXT NOT NULL, akind TEXT NOT NULL, label TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '',
  doc TEXT, ext TEXT, by TEXT, data TEXT NOT NULL, PRIMARY KEY (ticket, idx)
);
CREATE INDEX IF NOT EXISTS artifacts_at ON artifacts (at DESC);
CREATE INDEX IF NOT EXISTS artifacts_kind ON artifacts (akind, at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5 (doc UNINDEXED, title, body, tokenize = 'porter unicode61');
`;

export const DOC_KINDS = ['wiki', 'research', 'design', 'mockup', 'screenshot', 'evidence', 'qa', 'runbook', 'decision', 'report', 'other'];
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
/** The asset groups the page filters by. */
export function akindOf(a) {
  if (a.kind === 'url') return 'url';
  const ext = a.ext || a.path || '';
  if (a.cat === 'mockup' || a.cat === 'design') return 'design';
  if (IMAGE_EXT.test(ext)) return 'screenshot';
  if (['evidence', 'qa', 'research', 'screenshot'].includes(a.cat)) return a.cat;
  if (/\bqa\b/i.test(a.label || '')) return 'qa';
  if (/test/i.test(a.label || '')) return 'evidence';
  return 'report';
}
const TEXT_EXT = new Set(['.md', '.markdown', '.txt', '.html', '.htm', '.svg', '.json', '.csv', '.log']);
const MAX_DOC_BYTES = 8 * 1024 * 1024;

export function openStore(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'board.db'));
  db.exec(SCHEMA);
  const blobDir = path.join(dataDir, 'blobs');
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

  const st = {
    getMeta: q('SELECT value FROM meta WHERE key = ?'),
    setMeta: q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
    upTicket: q(`INSERT INTO tickets (id, num, status, priority, type, assignee, archived, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET status = excluded.status, priority = excluded.priority, type = excluded.type, assignee = excluded.assignee,
      archived = excluded.archived, updated_at = excluded.updated_at, data = excluded.data`),
    addLog: q('INSERT INTO ticket_log (ticket, at, actor, kind, message) VALUES (?, ?, ?, ?, ?)'),
    addEvent: q('INSERT OR IGNORE INTO events (seq, at, type, actor, ticket, inbox, data) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  };

  const meta = (key, fallback) => { const r = st.getMeta.get(key); return r ? JSON.parse(r.value) : fallback; };
  const setMeta = (key, value) => st.setMeta.run(key, JSON.stringify(value));

  // ------------------------------------------------------------ board
  const saved = new WeakSet(); // log entries already written
  const ticketCache = new Map(); // id -> last written data JSON
  let savedSeq = 0;

  function ticketData(t) { const { log, ...rest } = t; return JSON.stringify(rest); }

  /** Load the board. Live tickets keep their recent log in memory; the full log stays in the database. */
  const recentLog = (id, n) => q('SELECT at, actor, kind, message FROM (SELECT * FROM ticket_log WHERE ticket = ? ORDER BY id DESC LIMIT ?) ORDER BY id').all(id, n).map((l) => ({ ...l }));
  /** Hot tickets stay in memory: everything not done, done ones changed since `since`, and any with an open pull request. */
  const HOT = "archived = 0 AND (status != 'done' OR updated_at >= ? OR json_extract(data, '$.pr.state') = 'OPEN')";
  function hydrate(r, logLimit) {
    const t = JSON.parse(r.data);
    t.log = recentLog(t.id, logLimit);
    for (const l of t.log) saved.add(l);
    ticketCache.set(t.id, r.data);
    return t;
  }
  function loadBoard(logLimit, since) {
    const b = meta('board', null);
    if (!b) return null;
    b.tickets = q(`SELECT id, data FROM tickets WHERE ${HOT} ORDER BY num`).all(since).map((r) => hydrate(r, logLimit));
    b.events = q('SELECT data FROM (SELECT * FROM events ORDER BY seq DESC LIMIT 300) ORDER BY seq').all().map((r) => JSON.parse(r.data));
    savedSeq = b.seq || 0;
    return b;
  }

  /** Write what changed since the last call. Returns the ids of tickets whose data or log changed. */
  function persist(board) {
    const changed = new Set();
    tx(() => {
      const { tickets, events, ...rest } = board;
      setMeta('board', rest);
      for (const t of tickets) {
        const data = ticketData(t);
        if (ticketCache.get(t.id) !== data) {
          st.upTicket.run(t.id, Number(t.id.slice(2)) || 0, t.status, t.priority, t.type, t.assignee, t.archived ? 1 : 0, t.updatedAt, data);
          ticketCache.set(t.id, data);
          changed.add(t.id);
          syncArtifacts(t);
        }
        let i = t.log.length - 1;
        while (i >= 0 && !saved.has(t.log[i])) i--;
        for (let k = i + 1; k < t.log.length; k++) {
          const l = t.log[k];
          st.addLog.run(t.id, l.at, l.actor, l.kind, l.message);
          saved.add(l);
          changed.add(t.id);
        }
      }
      for (const e of events) {
        if (e.seq <= savedSeq) continue;
        st.addEvent.run(e.seq, e.at, e.type, e.actor, e.ticket, e.inbox ? 1 : 0, JSON.stringify(e));
      }
      savedSeq = board.seq;
    });
    return changed;
  }

function syncArtifacts(t) {
    q('DELETE FROM artifacts WHERE ticket = ?').run(t.id);
    const ins = q('INSERT INTO artifacts (ticket, idx, at, akind, label, caption, doc, ext, by, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    (t.artifacts || []).forEach((a, i) => ins.run(t.id, i, a.at || t.updatedAt, akindOf(a), a.label || '', a.caption || '', a.doc || null, a.ext || null, a.by || null, JSON.stringify(a)));
  }
  // Boards from before 1.9 have no artifacts table rows: fill it once from the tickets.
  if (q('SELECT count(*) AS n FROM artifacts').get().n === 0) {
    tx(() => { for (const r of q('SELECT data FROM tickets').all()) syncArtifacts(JSON.parse(r.data)); });
  }

  /** A ticket that is not in memory, read straight from the database (with its recent log). */
  function readTicket(id, logLimit = 400) {
    const r = q('SELECT data FROM tickets WHERE lower(id) = lower(?)').get(String(id));
    if (!r) return null;
    const t = JSON.parse(r.data);
    t.log = recentLog(t.id, logLimit);
    return t;
  }
  /** Bring a cold ticket into memory so it can be changed. */
  function loadTicket(id, logLimit) {
    const r = q('SELECT id, data FROM tickets WHERE lower(id) = lower(?)').get(String(id));
    return r ? hydrate(r, logLimit) : null;
  }
  const isHot = (id, since) => !!q(`SELECT 1 FROM tickets WHERE id = ? AND ${HOT}`).get(id, since);
  const like = (s) => `%${String(s).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

  /** Paged ticket search for the Tickets list, the Done column and the PR view. */
  function queryTickets({ status, archived, q: search, type, assignee, priority, pr, sort, limit = 50, offset = 0, logLines = 6 } = {}) {
    const where = [], args = [];
    if (archived === 'only') where.push('archived = 1'); else if (archived !== 'all') where.push('archived = 0');
    if (status) { const list = String(status).split(','); where.push(`status IN (${list.map(() => '?').join(',')})`); args.push(...list); }
    if (type) { where.push('type = ?'); args.push(type); }
    if (priority) { where.push('priority = ?'); args.push(priority); }
    if (assignee) { where.push('assignee = ?'); args.push(assignee); }
    if (pr === 'yes') where.push("json_extract(data, '$.pr') IS NOT NULL");
    if (pr === 'open') where.push("json_extract(data, '$.pr.state') = 'OPEN'");
    if (pr === 'no') where.push("json_extract(data, '$.pr') IS NULL AND json_extract(data, '$.branch') IS NOT NULL");
    if (search) {
      for (const w of String(search).trim().split(/\s+/).slice(0, 6)) {
        where.push("(id LIKE ? ESCAPE '\\' OR json_extract(data, '$.title') LIKE ? ESCAPE '\\' OR json_extract(data, '$.summary') LIKE ? ESCAPE '\\' OR json_extract(data, '$.description') LIKE ? ESCAPE '\\')");
        args.push(like(w), like(w), like(w), like(w));
      }
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const order = sort === 'priority' ? 'priority, updated_at DESC' : sort === 'id' ? 'num DESC' : 'updated_at DESC';
    const total = q(`SELECT count(*) AS n FROM tickets ${w}`).get(...args).n;
    const rows = q(`SELECT data FROM tickets ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, Math.min(200, Number(limit) || 50), Math.max(0, Number(offset) || 0));
    const items = rows.map((r) => { const t = JSON.parse(r.data); t.log = recentLog(t.id, logLines); if (t.description?.length > 400) t.description = `${t.description.slice(0, 400)}…`; return t; });
    return { items, total, offset: Number(offset) || 0, limit: Number(limit) || 50 };
  }
  const statusCounts = () => {
    const out = { archived: q('SELECT count(*) AS n FROM tickets WHERE archived = 1').get().n };
    for (const r of q('SELECT status, count(*) AS n FROM tickets WHERE archived = 0 GROUP BY status').all()) out[r.status] = r.n;
    return out;
  };

  /** Paged assets across every ticket, newest first, with the tickets each document links to. */
  function queryAssets({ kind, q: search, ticket, limit = 48, offset = 0 } = {}) {
    const where = ['t.archived = 0'], args = [];
    if (kind) { where.push('a.akind = ?'); args.push(kind); }
    if (ticket) { where.push('a.ticket = ?'); args.push(ticket); }
    if (search) {
      for (const w of String(search).trim().split(/\s+/).slice(0, 6)) {
        where.push("(a.label LIKE ? ESCAPE '\\' OR a.caption LIKE ? ESCAPE '\\' OR a.ticket LIKE ? ESCAPE '\\' OR a.doc LIKE ? ESCAPE '\\' OR json_extract(t.data, '$.title') LIKE ? ESCAPE '\\')");
        args.push(like(w), like(w), like(w), like(w), like(w));
      }
    }
    const w = `FROM artifacts a JOIN tickets t ON t.id = a.ticket WHERE ${where.join(' AND ')}`;
    const total = q(`SELECT count(*) AS n ${w}`).get(...args).n;
    const rows = q(`SELECT a.ticket, a.idx, a.akind, a.data, json_extract(t.data, '$.title') AS title, t.status ${w} ORDER BY a.at DESC, a.ticket, a.idx LIMIT ? OFFSET ?`)
      .all(...args, Math.min(200, Number(limit) || 48), Math.max(0, Number(offset) || 0));
    const linksOf = q("SELECT dst FROM doc_links WHERE src = ? AND dst LIKE 'T-%'");
    const items = rows.map((r) => {
      const a = JSON.parse(r.data);
      return { ...a, ticket: r.ticket, index: r.idx, akind: r.akind, ticketTitle: r.title, ticketStatus: r.status,
        linked: a.doc ? linksOf.all(a.doc).map((x) => x.dst).filter((x) => x !== r.ticket) : [],
        url: a.kind === 'url' ? a.path : a.doc ? `/api/docs/${a.doc}/raw` : `/api/tickets/${r.ticket}/artifacts/${r.idx}` };
    });
    const counts = { all: q('SELECT count(*) AS n FROM artifacts a JOIN tickets t ON t.id = a.ticket WHERE t.archived = 0').get().n };
    for (const r of q('SELECT akind, count(*) AS n FROM artifacts a JOIN tickets t ON t.id = a.ticket WHERE t.archived = 0 GROUP BY akind').all()) counts[r.akind] = r.n;
    return { items, total, offset: Number(offset) || 0, counts };
  }

  /** Tickets whose text or log mention this id (word-exact), for related tickets. */
  function mentioning(id, limit = 50) {
    const re = new RegExp(`\\b${id}\\b`);
    const ids = new Set();
    for (const r of q("SELECT id, data FROM tickets WHERE data LIKE ? AND id != ?").all(like(id), id)) if (re.test(r.data)) ids.add(r.id);
    for (const r of q('SELECT ticket, message FROM ticket_log WHERE message LIKE ? AND ticket != ? ORDER BY id DESC LIMIT 5000').all(like(id), id)) if (re.test(r.message)) ids.add(r.ticket);
    return [...ids].slice(0, limit);
  }
  const briefOf = (id) => { const r = q('SELECT id, status, archived, data FROM tickets WHERE id = ?').get(id); if (!r) return null; const d = JSON.parse(r.data); return { id: r.id, title: d.title, status: r.status, archived: !!r.archived, parent: d.parent || null, branch: d.branch || null, pr: d.pr?.url || null }; };
  const childrenOf = (id) => q("SELECT id FROM tickets WHERE json_extract(data, '$.parent') = ?").all(id).map((r) => r.id);
  const sharing = (field, value, id) => q(`SELECT id FROM tickets WHERE json_extract(data, ?) = ? AND id != ? LIMIT 20`).all(field, value, id).map((r) => r.id);

  const fullLog = (id) => q('SELECT at, actor, kind, message FROM ticket_log WHERE ticket = ? ORDER BY id').all(id).map((l) => ({ ...l }));
  const inboxSince = (since, limit = 200) => q('SELECT data FROM events WHERE inbox = 1 AND seq > ? ORDER BY seq LIMIT ?').all(since, limit).map((r) => JSON.parse(r.data));
  const eventsBefore = (before, limit = 100) => q('SELECT data FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(before, limit).map((r) => JSON.parse(r.data));
  const decisions = (limit = 200) => q("SELECT l.ticket, l.at, l.actor, l.message, t.data FROM ticket_log l JOIN tickets t ON t.id = l.ticket WHERE l.kind = 'decision' ORDER BY l.id DESC LIMIT ?")
    .all(limit).map((r) => ({ ticket: r.ticket, title: JSON.parse(r.data).title, at: r.at, actor: r.actor, message: r.message }));

  // ------------------------------------------------------------ documents
  function writeBlob(buf, ext) {
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const dir = path.join(blobDir, hash.slice(0, 2));
    const file = path.join(dir, `${hash}${ext}`);
    if (!fs.existsSync(file)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, buf); }
    return hash;
  }
  const blobPath = (hash, ext) => path.join(blobDir, hash.slice(0, 2), `${hash}${ext}`);

  function textOf(buf, ext) {
    if (!TEXT_EXT.has(ext)) return '';
    let s = buf.toString('utf8');
    if (ext === '.html' || ext === '.htm' || ext === '.svg') s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ');
    return s.slice(0, 400000);
  }

  /** Links in a document: T-12 ticket mentions, D-3 doc mentions, and [[Page title]] wiki links. */
  function linksIn(text) {
    const out = new Set();
    for (const m of text.matchAll(/\b([TD]-\d+)\b/g)) out.add(m[1]);
    for (const m of text.matchAll(/\[\[([^\]|]{1,120})(?:\|[^\]]*)?\]\]/g)) {
      const r = q('SELECT id FROM docs WHERE lower(title) = lower(?)').get(m[1].trim());
      if (r) out.add(r.id);
    }
    return out;
  }

  const docRow = (id) => q('SELECT * FROM docs WHERE id = ?').get(id);

  function addVersion(id, { buf, ext, by, note, source, title }) {
    if (buf.length > MAX_DOC_BYTES) throw new Error('document is larger than 8 MB');
    const d = docRow(id);
    const hash = writeBlob(buf, ext);
    const last = q('SELECT hash FROM doc_versions WHERE doc = ? ORDER BY version DESC LIMIT 1').get(id);
    if (last && last.hash === hash && !title) return { doc: getDoc(id), unchanged: true };
    const at = new Date().toISOString();
    const version = d.version + (last && last.hash === hash ? 0 : 1);
    tx(() => {
      if (!last || last.hash !== hash) q('INSERT INTO doc_versions (doc, version, hash, ext, size, by, at, note, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, version, hash, ext, buf.length, by, at, note || '', source || null);
      q('UPDATE docs SET version = ?, updated_by = ?, updated_at = ?, title = coalesce(?, title) WHERE id = ?').run(version, by, at, title || null, id);
      const text = textOf(buf, ext);
      q('DELETE FROM docs_fts WHERE doc = ?').run(id);
      q('INSERT INTO docs_fts (doc, title, body) VALUES (?, ?, ?)').run(id, title || d.title, text);
      q('DELETE FROM doc_links WHERE src = ?').run(id);
      for (const dst of linksIn(text)) if (dst !== id) q('INSERT OR IGNORE INTO doc_links (src, dst) VALUES (?, ?)').run(id, dst);
      if (d.ticket) q('INSERT OR IGNORE INTO doc_links (src, dst) VALUES (?, ?)').run(id, d.ticket);
    });
    return { doc: getDoc(id), unchanged: false };
  }

  function createDoc({ title, kind, ticket, by, buf, ext, note, source }) {
    const num = (q('SELECT max(num) AS n FROM docs').get().n || 0) + 1;
    const id = `D-${num}`;
    const at = new Date().toISOString();
    q('INSERT INTO docs (id, num, title, kind, status, ticket, created_by, created_at, updated_by, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)')
      .run(id, num, title, kind, 'current', ticket || null, by, at, by, at);
    addVersion(id, { buf, ext, by, note: note || 'Created', source, title });
    return getDoc(id);
  }

  function patchDoc(id, { title, kind, status, ticket }) {
    q('UPDATE docs SET title = coalesce(?, title), kind = coalesce(?, kind), status = coalesce(?, status), ticket = coalesce(?, ticket) WHERE id = ?')
      .run(title || null, kind || null, status || null, ticket || null, id);
    if (title) q('UPDATE docs_fts SET title = ? WHERE doc = ?').run(title, id);
    return getDoc(id);
  }

  function getDoc(id) {
    const d = docRow(id);
    if (!d) return null;
    const versions = q('SELECT version, hash, ext, size, by, at, note, source FROM doc_versions WHERE doc = ? ORDER BY version DESC').all(id).map((v) => ({ ...v }));
    const links = q('SELECT dst FROM doc_links WHERE src = ?').all(id).map((r) => r.dst);
    const backlinks = q('SELECT src FROM doc_links WHERE dst = ?').all(id).map((r) => r.src);
    return { ...d, ext: versions[0]?.ext || '.md', versions, links, backlinks };
  }

  function findDocBySource(source, ticket) {
    const r = q('SELECT d.id FROM docs d JOIN doc_versions v ON v.doc = d.id WHERE v.source = ? AND (d.ticket IS ? OR d.ticket = ?) ORDER BY v.version DESC LIMIT 1').get(source, ticket || null, ticket || null);
    return r ? r.id : null;
  }

/** Every document-to-ticket and document-to-document link, for the related-tickets graph and the assets view. */
  function allLinks() {
    return q('SELECT l.src, l.dst, d.ticket AS srcTicket FROM doc_links l JOIN docs d ON d.id = l.src').all().map((r) => ({ ...r }));
  }
  function listDocs({ kind, ticket, q: search, limit = 100, offset = 0 } = {}) {
    limit = Math.min(200, Number(limit) || 100); offset = Math.max(0, Number(offset) || 0);
    if (search) {
      const terms = String(search).replace(/["'*^():]/g, ' ').trim().split(/\s+/).filter(Boolean).map((w) => `"${w}"*`).join(' ');
      if (!terms) return [];
      return q(`SELECT d.*, snippet(docs_fts, 2, '[', ']', ' … ', 18) AS snippet FROM docs_fts f JOIN docs d ON d.id = f.doc
        WHERE docs_fts MATCH ? AND (? IS NULL OR d.kind = ?) AND (? IS NULL OR d.ticket = ?) ORDER BY rank LIMIT ? OFFSET ?`)
        .all(terms, kind || null, kind || null, ticket || null, ticket || null, limit, offset).map((r) => ({ ...r }));
    }
    return q('SELECT * FROM docs WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR ticket = ?) ORDER BY updated_at DESC LIMIT ? OFFSET ?')
      .all(kind || null, kind || null, ticket || null, ticket || null, limit, offset).map((r) => ({ ...r }));
  }

  function docContent(id, version) {
    const v = version
      ? q('SELECT hash, ext FROM doc_versions WHERE doc = ? AND version = ?').get(id, Number(version))
      : q('SELECT hash, ext FROM doc_versions WHERE doc = ? ORDER BY version DESC LIMIT 1').get(id);
    return v ? { file: blobPath(v.hash, v.ext), ext: v.ext } : null;
  }

  const empty = () => q('SELECT count(*) AS n FROM meta').get().n === 0;

  /** One-time import of a board.json written by older versions, full logs and events included. */
  function importBoard(b) {
    tx(() => {
      const { tickets, events, ...rest } = b;
      setMeta('board', rest);
      for (const t of tickets) {
        const { log, ...data } = t;
        st.upTicket.run(t.id, Number(t.id.slice(2)) || 0, t.status, t.priority, t.type, t.assignee, t.archived ? 1 : 0, t.updatedAt, JSON.stringify(data));
        for (const l of log || []) st.addLog.run(t.id, l.at, l.actor, l.kind, l.message);
        syncArtifacts(t);
      }
      for (const e of events || []) st.addEvent.run(e.seq, e.at, e.type, e.actor, e.ticket, e.inbox ? 1 : 0, JSON.stringify(e));
    });
  }

  return {
    db, meta, setMeta, loadBoard, allLinks, readTicket, loadTicket, isHot, queryTickets, statusCounts, queryAssets, mentioning, briefOf, childrenOf, sharing, forget: (id) => ticketCache.delete(id), persist, fullLog, inboxSince, eventsBefore, decisions, empty, importBoard,
    createDoc, addVersion, patchDoc, getDoc, listDocs, docContent, findDocBySource, textOf,
  };
}
