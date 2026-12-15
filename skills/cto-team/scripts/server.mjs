#!/usr/bin/env node
// CTO Team board server: a zero-dependency kanban + live team status page.
// Binds to 127.0.0.1 only. One server per project data folder (.cto-team/).
//
//   node server.mjs --data <project>/.cto-team [--port 4747] [--name "Project"] [--strict-port]
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROSTER, ROLE_IDS, ACTORS, COLUMNS, STATUS_IDS, PRIORITIES, TYPES, VERSION, parseArgs, nowIso,
} from './common.mjs';
import { openStore, DOC_KINDS } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const DATA_DIR = path.resolve(args.data && args.data !== true ? args.data : path.join(process.cwd(), '.cto-team'));
const PROJECT_ROOT = path.dirname(DATA_DIR);
const BASE_PORT = Number(args.port) || 4747;
const HOST = '127.0.0.1';
/** Where to listen. 127.0.0.1 by default; 0.0.0.0 (or a LAN address) lets other devices on the network in, with a token. */
const BIND = typeof args.host === 'string' ? args.host : HOST;
const NETWORK = !['127.0.0.1', 'localhost', '::1'].includes(BIND);
const BOARD_FILE = path.join(DATA_DIR, 'board.json');
const SERVER_FILE = path.join(DATA_DIR, 'server.json');
const UI_FILE = path.join(HERE, '..', 'ui', 'index.html');
const MAX_EVENTS = 2000;
const MAX_TICKET_LOG = 400; // kept in memory per ticket; the database keeps every line
const PUBLIC_LOG = 40;
/** Done tickets stay in memory (and on the page) for this many days after their last change; older ones are paged from the database. */
const HOT_DAYS = 7;
const hotSince = () => new Date(Date.now() - HOT_DAYS * 864e5).toISOString(); // log lines per ticket sent to the page; the ticket modal fetches the rest
const MAX_BODY = 1024 * 1024;
const MAX_WAIT_S = 280;

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- state

function freshBoard() {
  return {
    version: 1,
    project: { name: typeof args.name === 'string' ? args.name : path.basename(PROJECT_ROOT), root: PROJECT_ROOT },
    settings: { wipLimit: 2, openPRs: true },
    seq: 0,
    nextId: 1,
    tickets: [],
    agents: {},
    events: [],
  };
}

function migrate(b) {
  const base = freshBoard();
  const out = { ...base, ...b, settings: { ...base.settings, ...(b.settings || {}) } };
  out.project = { ...base.project, ...(b.project || {}), root: PROJECT_ROOT };
  if (typeof args.name === 'string') out.project.name = args.name;
  // allowPR (off by default) became openPRs (on by default): finished work always lands as a pull request.
  if (out.settings.openPRs === undefined) out.settings.openPRs = true;
  delete out.settings.allowPR;
  out.agents = out.agents || {};
  for (const r of ROSTER) {
    if (!out.agents[r.id]) out.agents[r.id] = { state: 'idle', ticket: null, activity: '', updatedAt: nowIso() };
  }
  for (const t of out.tickets) migrateTicket(t);
  return out;
}
function migrateTicket(t) {
  {
    t.log = t.log || [];
    t.artifacts = t.artifacts || [];
    t.acceptance = t.acceptance || [];
    t.history = t.history || [{ status: 'backlog', at: t.createdAt, by: t.createdBy }];
    t.summary = t.summary || '';
    t.pr = t.pr || null;
  }
  return t;
}

const store = openStore(DATA_DIR);

function load() {
  if (store.empty() && fs.existsSync(BOARD_FILE)) {
    try {
      store.importBoard(migrate(JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8'))));
      fs.renameSync(BOARD_FILE, `${BOARD_FILE}.imported-${Date.now()}`);
      console.log('Imported board.json into board.db');
    } catch (e) {
      console.error(`Could not import board.json (${e.message}); it is left untouched and the board starts empty`);
    }
  }
  return migrate(store.loadBoard(MAX_TICKET_LOG, hotSince()) || {});
}

let board = load();

const save = () => store.persist(board);

const roleName = (id) => (id === 'cto' ? 'CTO' : ROSTER.find((r) => r.id === id)?.name || id);

function emit(type, actor, ticketId, message, extra = {}) {
  const ev = {
    seq: ++board.seq, at: nowIso(), type, actor, ticket: ticketId || null,
    message: message || '', inbox: actor === 'cto', ...extra,
  };
  board.events.push(ev);
  if (board.events.length > 500) board.events.splice(0, board.events.length - 500);
  return ev;
}

function addLog(t, actor, kind, message) {
  t.log.push({ at: nowIso(), actor, kind, message });
  if (t.log.length > MAX_TICKET_LOG) t.log.splice(0, t.log.length - MAX_TICKET_LOG);
  t.updatedAt = nowIso();
}

/** Record a status change. Progress counts within the current stage, so it restarts at 0 (done is 100). */
function enterStage(t, actor) {
  t.history.push({ status: t.status, at: nowIso(), by: actor });
  if (t.history.length > 200) t.history.splice(0, t.history.length - 200);
  if (t.status === 'done') t.progress = 100;
  else if (t.status !== 'blocked') t.progress = 0;
}

function setAgent(role, patch) {
  if (!ROLE_IDS.includes(role)) return;
  board.agents[role] = { ...board.agents[role], ...patch, updatedAt: nowIso() };
}

function releaseAgentsOn(ticketId) {
  for (const id of ROLE_IDS) {
    if (board.agents[id]?.ticket === ticketId) setAgent(id, { state: 'idle', ticket: null, activity: '' });
  }
}

/** A ticket as the page sees it: the recent log only (the modal fetches the full one). */
function publicTicket(t) {
  return { ...t, log: t.log.slice(-PUBLIC_LOG), logCount: t.log.length };
}

function publicBoard() {
  return {
    ...board,
    counts: store.statusCounts(), hotDays: HOT_DAYS,
    tickets: board.tickets.map(publicTicket),
    events: board.events.slice(-150),
    roster: ROSTER,
    columns: COLUMNS,
    server: { version: VERSION, pid: process.pid, port: activePort, startedAt, dataDir: DATA_DIR },
    remote: publicRemote(),
  };
}

// ---------------------------------------------------------------- live updates

const streams = new Set();
let waiters = [];

let sentSeq = board.seq;
function commit(removed = []) {
  const changed = save();
  const patch = {
    removed, counts: store.statusCounts(),
    tickets: board.tickets.filter((t) => changed.has(t.id)).map(publicTicket),
    events: board.events.filter((e) => e.seq > sentSeq),
    agents: board.agents, settings: board.settings, seq: board.seq, nextId: board.nextId, remote: publicRemote(),
  };
  sentSeq = board.seq;
  const payload = `event: patch\ndata: ${JSON.stringify(patch)}\n\n`;
  for (const res of streams) res.write(payload);
  if (waiters.length) {
    const still = [];
    for (const w of waiters) {
      const evs = inboxSince(w.since);
      if (evs.length) w.done(evs);
      else still.push(w);
    }
    waiters = still;
  }
}

const inboxSince = (since) => store.inboxSince(since);

setInterval(() => { for (const res of streams) res.write(': ping\n\n'); }, 25000).unref();

// ---------------------------------------------------------------- validation

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => { throw new HttpError(400, msg); };

// The board is read by a busy CTO, so text the team writes has hard length limits.
// The CTO's own text is never limited. Longer material belongs in an attached document.
const LIMITS = { title: 80, summary: 200, message: 280, description: 1500, question: 200, context: 700, recommendation: 200, option: 120, criterion: 160, reason: 100 };
function short(actor, field, value, max = LIMITS[field]) {
  if (actor !== 'cto' && value && value.length > max) {
    bad(`${field} is ${value.length} characters; the limit is ${max}. Say it in plain words and put the detail in an attached document (BOARD artifact).`);
  }
  return value;
}
function shortList(actor, field, items, maxItems) {
  if (actor !== 'cto' && items.length > maxItems) bad(`${items.length} ${field}s; the limit is ${maxItems}.`);
  for (const x of items) short(actor, field, x);
  return items;
}

function str(v, max = 20000) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') v = String(v);
  return v.slice(0, max);
}
function oneOf(v, list, fallback) { return list.includes(v) ? v : fallback; }
function list(v) {
  if (Array.isArray(v)) return v.map((x) => str(x, 500)).filter(Boolean).slice(0, 50);
  if (typeof v === 'string') return v.split(/\r?\n|\|/).map((s) => s.trim()).filter(Boolean).slice(0, 50);
  return [];
}
function actorOf(body, fallback) {
  const a = body.actor || fallback;
  if (!ACTORS.includes(a)) bad(`actor must be one of ${ACTORS.join(', ')}`);
  return a;
}
/** A ticket to change: from memory, or loaded from the database (it then stays in memory until it goes cold again). */
function ticketOr404(id) {
  let t = board.tickets.find((x) => x.id.toLowerCase() === String(id).toLowerCase());
  if (!t) {
    t = store.loadTicket(id, MAX_TICKET_LOG);
    if (!t) throw new HttpError(404, `no ticket ${id}`);
    migrateTicket(t);
    board.tickets.push(t);
  }
  return t;
}
/** A ticket to read: from memory, else straight from the database without loading it. */
function readTicket(id) {
  const t = board.tickets.find((x) => x.id.toLowerCase() === String(id).toLowerCase()) || store.readTicket(id);
  if (!t) throw new HttpError(404, `no ticket ${id}`);
  return migrateTicket(t);
}
/** Drop cold tickets from memory: archived ones, and done ones untouched for HOT_DAYS with no open pull request. */
function evictCold() {
  const since = hotSince(), busyOn = new Set(Object.values(board.agents).map((a) => a.ticket).filter(Boolean));
  const cold = board.tickets.filter((t) => !busyOn.has(t.id) && (t.archived || (t.status === 'done' && t.updatedAt < since && t.pr?.state !== 'OPEN')));
  if (!cold.length) return [];
  save();
  const ids = new Set(cold.map((t) => t.id));
  board.tickets = board.tickets.filter((t) => !ids.has(t.id));
  for (const id of ids) store.forget(id);
  return [...ids];
}

// ---------------------------------------------------------------- handlers

function createTicket(body) {
  const actor = actorOf(body, 'cto');
  const title = short(actor, 'title', str(body.title, 200).trim());
  if (!title) bad('title is required');
  const parent = body.parent ? ticketOr404(body.parent).id : null;
  const t = {
    id: `T-${board.nextId++}`,
    title,
    description: short(actor, 'description', str(body.description)),
    type: oneOf(body.type, TYPES, 'feature'),
    priority: oneOf(body.priority, PRIORITIES, 'P2'),
    status: actor === 'cto' ? 'backlog' : oneOf(body.status, STATUS_IDS, 'backlog'),
    assignee: ROLE_IDS.includes(body.assignee) ? body.assignee : null,
    progress: 0,
    parent,
    acceptance: shortList(actor, 'criterion', list(body.acceptance), 8),
    branch: null,
    createdBy: actor,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    archived: false,
    summary: '',
    pr: null,
    escalation: null,
    artifacts: [],
    log: [],
    history: [{ status: actor === 'cto' ? 'backlog' : oneOf(body.status, STATUS_IDS, 'backlog'), at: nowIso(), by: actor }],
  };
  board.tickets.push(t);
  addLog(t, actor, 'created', parent ? `Created as a sub-task of ${parent}` : `Created by ${roleName(actor)}`);
  emit('ticket.created', actor, t.id, t.title);
  return t;
}

function patchTicket(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  const changes = [];
  if (body.title !== undefined) { t.title = short(actor, 'title', str(body.title, 200).trim()) || t.title; changes.push('title'); }
  if (body.description !== undefined) { t.description = short(actor, 'description', str(body.description)); changes.push('description'); }
  if (body.type !== undefined) { t.type = oneOf(body.type, TYPES, t.type); changes.push(`type → ${t.type}`); }
  if (body.priority !== undefined && body.priority !== t.priority) {
    if (!PRIORITIES.includes(body.priority)) bad(`priority must be one of ${PRIORITIES.join(', ')}`);
    changes.push(`priority ${t.priority} → ${body.priority}`);
    t.priority = body.priority;
  }
  if (body.acceptance !== undefined) { t.acceptance = shortList(actor, 'criterion', list(body.acceptance), 8); changes.push('acceptance criteria'); }
  if (body.summary !== undefined) { t.summary = short(actor, 'summary', str(body.summary, 400).trim()); changes.push(`status: ${t.summary}`); }
  if (body.branch !== undefined) { t.branch = str(body.branch, 300) || null; changes.push(`branch → ${t.branch}`); }
  if (body.progress !== undefined) {
    const p = Math.max(0, Math.min(100, Math.round(Number(body.progress))));
    if (Number.isNaN(p)) bad('progress must be a number 0-100');
    t.progress = p;
    changes.push(`progress ${p}%`);
  }
  if (body.assignee !== undefined && body.assignee !== t.assignee) {
    if (body.assignee !== null && body.assignee !== '' && !ROLE_IDS.includes(body.assignee)) bad(`assignee must be one of ${ROLE_IDS.join(', ')}`);
    t.assignee = body.assignee || null;
    changes.push(`assigned to ${t.assignee ? roleName(t.assignee) : 'nobody'}`);
  }
  if (body.status !== undefined && body.status !== t.status) {
    if (!STATUS_IDS.includes(body.status)) bad(`status must be one of ${STATUS_IDS.join(', ')}`);
    if (body.status === 'done' || body.status === 'shipping') body.status = shipGate(t, body, actor, changes);
    if (body.status !== t.status) {
      if (body.status === 'blocked' && !(t.escalation && !t.escalation.answer)) bad('use the escalate endpoint to move a ticket to Needs CTO');
      const from = t.status;
      t.status = body.status;
      enterStage(t, actor);
      if (t.status === 'done') { t.progress = 100; releaseAgentsOn(t.id); if (t.ship) t.ship.pending = false; }
      if (t.status !== 'shipping' && t.status !== 'done' && t.ship) t.ship.pending = false;
      if (from === 'blocked' && t.escalation && !t.escalation.answer) t.escalation.withdrawn = nowIso();
      changes.push(`moved ${COLUMNS.find((c) => c.id === from)?.name} → ${COLUMNS.find((c) => c.id === t.status)?.name}`);
    }
  }
  if (body.archived !== undefined) { t.archived = !!body.archived; changes.push(t.archived ? 'archived' : 'unarchived'); }
  if (!changes.length) return t;
  const note = str(body.note, 4000);
  addLog(t, actor, 'update', changes.join(', ') + (note ? ` — ${note}` : ''));
  emit('ticket.updated', actor, t.id, changes.join(', ') + (note ? ` — ${note}` : ''));
  return t;
}

function logTicket(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  const message = short(actor, 'message', str(body.message, 8000).trim());
  if (!message) bad('message is required');
  if (body.progress !== undefined && body.progress !== null && body.progress !== '') {
    const p = Math.max(0, Math.min(100, Math.round(Number(body.progress))));
    if (!Number.isNaN(p)) t.progress = p;
  }
  const kind = oneOf(body.kind, ['note', 'progress', 'decision', 'handoff', 'result', 'blocker', 'comment'], 'note');
  addLog(t, actor, kind, message);
  if (actor !== 'cto' && t.status !== 'done') setAgent(actor, { state: kind === 'blocker' ? 'blocked' : 'working', ticket: t.id, activity: message.slice(0, 240) });
  emit(actor === 'cto' ? 'cto.comment' : 'ticket.log', actor, t.id, message, { kind });
  return t;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
/** Evidence is what proves the work: screenshots, test and CI output, QA reports. */
const EVIDENCE_KINDS = new Set(['screenshot', 'evidence', 'qa']);
function kindFor(label, file) {
  const s = `${label} ${file}`.toLowerCase();
  if (IMAGE_EXT.test(file) && !/mockup|wireframe|design/.test(label.toLowerCase())) return 'screenshot';
  if (/\.(log|txt|out)$/.test(file) && /test|ci\b|output|run|lint|check|coverage/.test(s)) return 'evidence';
  if (/\bqa\b|test report/.test(s)) return 'qa';
  if (/research|market|competitor/.test(s)) return 'research';
  if (/mockup|\.html?$|\.svg$|\.png$|\.jpe?g$/.test(s)) return 'mockup';
  if (/design|architect|spec|adr/.test(s)) return 'design';
  if (/runbook|playbook/.test(s)) return 'runbook';
  return 'report';
}

function readDocSource(raw) {
  const abs = path.resolve(PROJECT_ROOT, raw);
  let real;
  try { real = fs.realpathSync(abs); } catch { bad(`file not found: ${abs}`); }
  if (!isInside(real, PROJECT_ROOT) && !isInside(real, DATA_DIR)) bad('file is outside the project');
  if (/^\.env/i.test(path.basename(real))) bad('refusing to store env files');
  const stat = fs.statSync(real);
  if (!stat.isFile()) bad('not a file');
  if (stat.size > 8 * 1024 * 1024) bad('file is larger than 8 MB');
  return { abs: real, buf: fs.readFileSync(real), ext: path.extname(real).toLowerCase() || '.txt' };
}

/** A deliverable is attached to the ticket and stored as a versioned document in the wiki. */
function addArtifact(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  const raw = str(body.path, 1000).trim();
  if (!raw) bad('path is required');
  const isUrl = /^https?:\/\//i.test(raw);
  if (isUrl) {
    const label = str(body.label, 200).trim() || raw;
    if (!t.artifacts.some((a) => a.path === raw)) t.artifacts.push({ label, path: raw, kind: 'url', cat: oneOf(body.kind, DOC_KINDS, 'other'), caption: str(body.caption, 200), stage: t.status, by: actor, at: nowIso() });
    addLog(t, actor, 'artifact', `Attached ${label}`);
    emit('ticket.artifact', actor, t.id, label);
    return t;
  }
  const src = readDocSource(raw);
  const label = str(body.label, 200).trim() || path.basename(src.abs);
  let docId = store.findDocBySource(src.abs, t.id);
  let unchanged = false;
  if (docId) ({ unchanged } = store.addVersion(docId, { buf: src.buf, ext: src.ext, by: actor, note: str(body.note, 300), source: src.abs }));
  else docId = store.createDoc({ title: label, kind: oneOf(body.kind, DOC_KINDS, kindFor(label, src.abs)), ticket: t.id, by: actor, buf: src.buf, ext: src.ext, source: src.abs }).id;
  const existing = t.artifacts.find((a) => a.doc === docId || a.path === src.abs);
  const cat = store.getDoc(docId).kind, caption = str(body.caption, 200).trim();
  if (existing) Object.assign(existing, { label, doc: docId, path: src.abs, kind: 'file', cat, ext: src.ext, stage: t.status, at: nowIso(), by: actor, ...(caption ? { caption } : {}) });
  else t.artifacts.push({ label, path: src.abs, kind: 'file', doc: docId, cat, ext: src.ext, caption, stage: t.status, by: actor, at: nowIso() });
  const v = store.getDoc(docId).version;
  addLog(t, actor, 'artifact', unchanged ? `Re-attached ${label} (no changes)` : `${v > 1 ? 'Updated' : 'Attached'} ${label}${v > 1 ? ` (version ${v})` : ''}`);
  emit('ticket.artifact', actor, t.id, label, { doc: docId, cat, ext: src.ext });
  return t;
}

// ---------------------------------------------------------------- documents (wiki)

function docOr404(id) {
  const d = store.getDoc(String(id).toUpperCase());
  if (!d) throw new HttpError(404, `no document ${id}`);
  return d;
}

function createDocument(body) {
  const actor = actorOf(body, 'pm');
  const title = short(actor, 'title', str(body.title, 200).trim());
  if (!title) bad('title is required');
  const ticket = body.ticket ? ticketOr404(body.ticket).id : null;
  let buf, ext, source = null;
  if (body.path) ({ buf, ext, abs: source } = readDocSource(str(body.path, 1000).trim()));
  else { buf = Buffer.from(str(body.content, 2000000), 'utf8'); ext = '.md'; }
  const d = store.createDoc({ title, kind: oneOf(body.kind, DOC_KINDS, 'wiki'), ticket, by: actor, buf, ext, note: str(body.note, 300), source });
  if (ticket) {
    const t = ticketOr404(ticket);
    t.artifacts.push({ label: title, path: source || `doc:${d.id}`, kind: 'file', doc: d.id, by: actor, at: nowIso() });
    addLog(t, actor, 'artifact', `Wrote ${title}`);
  }
  emit('doc.created', actor, ticket, `${d.id} ${title}`, { doc: d.id });
  return d;
}

function updateDocument(id, body) {
  const actor = actorOf(body, 'pm');
  const d = docOr404(id);
  let buf, ext, source = null;
  if (body.path) ({ buf, ext, abs: source } = readDocSource(str(body.path, 1000).trim()));
  else if (body.content !== undefined) { buf = Buffer.from(str(body.content, 2000000), 'utf8'); ext = d.ext || '.md'; }
  if (buf) {
    const { doc, unchanged } = store.addVersion(d.id, { buf, ext, by: actor, note: str(body.note, 300), source });
    if (!unchanged) emit('doc.updated', actor, doc.ticket, `${doc.id} ${doc.title} (version ${doc.version})`, { doc: doc.id });
  }
  if (body.title || body.kind || body.status) {
    store.patchDoc(d.id, {
      title: body.title ? short(actor, 'title', str(body.title, 200).trim()) : null,
      kind: body.kind ? oneOf(body.kind, DOC_KINDS, d.kind) : null,
      status: body.status ? oneOf(body.status, ['current', 'draft', 'outdated'], d.status) : null,
    });
  }
  return store.getDoc(d.id);
}

function serveDoc(res, id, version) {
  const d = docOr404(id);
  const c = store.docContent(d.id, version);
  if (!c || !fs.existsSync(c.file)) throw new HttpError(404, 'document content is missing');
  const type = CONTENT_TYPES[c.ext] || 'application/octet-stream';
  const headers = { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (type.startsWith('text/html') || type.startsWith('image/svg')) headers['content-security-policy'] = 'sandbox allow-scripts';
  res.writeHead(200, headers);
  fs.createReadStream(c.file).pipe(res);
}

function escalate(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  if (actor !== 'pm') throw new HttpError(403, 'only the Product Manager escalates to the CTO');
  const question = short(actor, 'question', str(body.question, 1000).trim());
  if (!question) bad('question is required');
  if (t.escalation && !t.escalation.answer && !t.escalation.withdrawn) bad(`${t.id} already has an open question for the CTO`);
  const kind = body.kind === 'review' ? 'review' : 'question';
  t.escalation = {
    kind,
    reasons: shortList(actor, 'reason', list(body.reasons), 5),
    links: list(body.links).slice(0, 8),
    decision: null,
    question,
    context: short(actor, 'context', str(body.context, 6000)),
    options: shortList(actor, 'option', list(body.options), 4),
    recommendation: short(actor, 'recommendation', str(body.recommendation, 1000)),
    askedAt: nowIso(),
    answer: null,
    answeredAt: null,
    returnTo: t.status === 'blocked' ? 'planning' : t.status,
  };
  t.status = 'blocked';
  enterStage(t, 'pm');
  addLog(t, 'pm', 'escalation', kind === 'review' ? `Asked the CTO to review: ${question}` : `Asked the CTO: ${question}`);
  // A ticket waiting on the CTO parks in its own column and frees its WIP slot: the PM is not blocked, it moves on.
  setAgent('pm', { state: 'working', ticket: null, activity: `Asked the CTO about ${t.id}; moving on to other tickets` });
  emit('escalation.opened', 'pm', t.id, question, { kind });
  return t;
}

function answer(id, body) {
  const t = ticketOr404(id);
  if (!t.escalation || t.escalation.answer) bad(`${t.id} has no open question`);
  const note = str(body.answer, 6000).trim();
  let text = note;
  if (t.escalation.kind === 'review') {
    const decision = oneOf(body.decision, ['approved', 'changes'], null);
    if (!decision) bad('a review needs decision "approved" or "changes"');
    if (decision === 'changes' && !note) bad('say what should change');
    t.escalation.decision = decision;
    text = decision === 'approved' ? `Approved${note ? ` — ${note}` : ''}` : `Changes requested: ${note}`;
  }
  if (!text) bad('answer is required');
  t.escalation.answer = text;
  t.escalation.answeredAt = nowIso();
  if (t.status === 'blocked') { t.status = t.escalation.returnTo || 'planning'; enterStage(t, 'cto'); }
  addLog(t, 'cto', 'answer', `CTO answered: ${text}`);
  if (board.agents.pm?.ticket === t.id) setAgent('pm', { state: 'working', activity: `Acting on CTO answer for ${t.id}` });
  emit('escalation.answered', 'cto', t.id, text, { question: t.escalation.question, kind: t.escalation.kind || 'question', decision: t.escalation.decision });
  return t;
}

function setAgentState(role, body) {
  if (!ROLE_IDS.includes(role)) throw new HttpError(404, `no role ${role}`);
  const state = oneOf(body.state, ['idle', 'working', 'blocked'], 'working');
  const ticket = body.ticket ? ticketOr404(body.ticket).id : (state === 'idle' ? null : board.agents[role].ticket);
  setAgent(role, { state, ticket: state === 'idle' ? null : ticket, activity: state === 'idle' ? '' : str(body.activity, 240) });
  const t = ticket ? board.tickets.find((x) => x.id === ticket) : null;
  if (t && state !== 'idle' && body.activity) addLog(t, role, state === 'blocked' ? 'blocker' : 'progress', str(body.activity, 2000));
  emit('agent.state', role, ticket, `${roleName(role)} is ${state}${body.activity ? `: ${str(body.activity, 240)}` : ''}`);
  return board.agents[role];
}

function patchSettings(body) {
  const actor = actorOf(body, 'cto');
  const changes = [];
  if (body.wipLimit !== undefined) {
    const n = Math.max(1, Math.min(10, Math.round(Number(body.wipLimit))));
    if (Number.isNaN(n)) bad('wipLimit must be a number');
    board.settings.wipLimit = n;
    changes.push(`WIP limit ${n}`);
  }
  if (body.openPRs !== undefined) {
    board.settings.openPRs = body.openPRs === true || body.openPRs === 'true';
    changes.push(board.settings.openPRs ? 'finished work is opened as pull requests' : 'finished work stays on local branches');
  }
  if (changes.length) emit('settings.changed', actor, null, changes.join(', '));
  return board.settings;
}

// ---------------------------------------------------------------- pull requests

const PR_FIELDS = 'number,title,state,isDraft,url,headRefName,baseRefName,additions,deletions,changedFiles,reviewDecision,mergeable,statusCheckRollup,mergedAt';
const BAD = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
let ghMissing = false;
const prBusy = new Set();

function summarizeChecks(rollup = []) {
  const out = { total: rollup.length, passed: 0, failed: 0, pending: 0, failing: [] };
  for (const c of rollup) {
    const verdict = c.conclusion || c.state || '';
    const running = c.status ? c.status !== 'COMPLETED' : ['PENDING', 'EXPECTED'].includes(c.state);
    if (running) out.pending++;
    else if (BAD.has(verdict)) { out.failed++; out.failing.push(c.name || c.context || 'check'); }
    else out.passed++;
  }
  out.failing = out.failing.slice(0, 6);
  return out;
}

/** Code tickets reach Done only with an open (or merged) pull request whose checks have finished and passed. */
const CODE_TYPES = new Set(['feature', 'bug']);
const NO_CHECKS_GRACE_MS = 10 * 60 * 1000;
function needsShip(t) {
  if (board.settings.openPRs === false) return false;
  return !!(t.pr || t.branch || CODE_TYPES.has(t.type));
}
/** passed | running | failed | draft | closed | nopr */
function shipState(t) {
  const p = t.pr;
  if (!p) return 'nopr';
  if (p.state === 'MERGED') return 'passed';
  if (p.state === 'CLOSED') return 'closed';
  if (p.draft) return 'draft';
  const c = p.checks;
  if (!c || !p.checkedAt) return 'running';
  if (c.failed) return 'failed';
  if (c.pending) return 'running';
  if (!c.total) return Date.now() - Date.parse(p.attachedAt || p.checkedAt) > NO_CHECKS_GRACE_MS ? 'passed' : 'running';
  return 'passed';
}
const isEvidence = (a) => EVIDENCE_KINDS.has(a.cat) || (a.kind === 'file' && (IMAGE_EXT.test(a.path) || /\bqa\b|test/i.test(a.label)));
function shipGate(t, body, actor, changes) {
  if (body.status === 'shipping' && !t.pr) bad(`${t.id} has no pull request. Attach it first: BOARD pr ${t.id} <url>`);
  if (body.status === 'shipping') { t.ship = { pending: true, requestedAt: nowIso(), by: actor, notified: null }; return 'shipping'; }
  const waive = str(body.waive, 200).trim();
  if (actor === 'cto' || !needsShip(t)) return 'done';
  if (waive) { t.ship = { ...(t.ship || {}), waived: waive, pending: false }; changes.push(`CI gate waived: ${waive}`); return 'done'; }
  if (!t.artifacts.some(isEvidence)) bad(`${t.id} has no evidence attached. Attach proof the work is done: screenshots of the change (BOARD shot ${t.id} <file.png> "<what it shows>"), test or CI output, or QA's report (BOARD artifact ${t.id} <file> "<label>"). If it cannot have any: --waive "<why>"`);
  const st = shipState(t);
  if (st === 'nopr') bad(`${t.id} is a code ticket with no pull request. Open it and attach it (BOARD pr ${t.id} <url>); the ticket then moves to Shipping and to Done when CI passes. For a ticket with no code, use: BOARD done ${t.id} "..." --waive "<why there is no PR>"`);
  if (st === 'closed') bad(`Pull request #${t.pr.number} is closed. Reopen it or attach a new one.`);
  if (st === 'draft') bad(`Pull request #${t.pr.number} is a draft. Mark it ready for review (gh pr ready) first.`);
  if (st === 'failed') bad(`CI is failing on #${t.pr.number} (${t.pr.checks.failing.join(', ')}). Fix it, or if the failure also fails on the base branch: --waive "<evidence>"`);
  if (st === 'passed') return 'done';
  t.ship = { pending: true, requestedAt: nowIso(), by: actor, notified: null };
  changes.push(`waiting for CI on #${t.pr.number}; moves to Done when it passes`);
  setTimeout(() => refreshPr(t), 10);
  return 'shipping';
}
/** Called after every PR refresh: a Shipping ticket finishes when CI passes, and the PM is told once per failure. */
/** A ticket in Ship or Done whose open PR has failing checks goes back to Queued: nothing with failing CI stays finished. */
function requeueOnFailure(t) {
  if (!['shipping', 'done'].includes(t.status) || !t.pr || t.pr.state !== 'OPEN' || !t.pr.checks?.failed || t.ship?.waived) return false;
  const from = COLUMNS.find((c) => c.id === t.status)?.name, n = `#${t.pr.number}`, failing = t.pr.checks.failing.join(', ');
  t.status = 'backlog'; enterStage(t, 'pm'); t.progress = 0; releaseAgentsOn(t.id);
  t.ship = { ...(t.ship || {}), pending: false, requeuedAt: nowIso(), notified: `failed:${failing}` };
  const msg = `CI failed on ${n}: ${failing}. Moved ${from} → Queued until it is fixed.`.slice(0, 280);
  addLog(t, 'pm', 'blocker', msg);
  emit('ci.failed', 'pm', t.id, msg, { inbox: true });
  return true;
}
function advanceShip(t) {
  if (requeueOnFailure(t)) return true;
  if (t.status !== 'shipping') return false;
  const st = shipState(t), n = t.pr ? `#${t.pr.number}` : 'the PR';
  t.ship = t.ship || { pending: true, requestedAt: nowIso(), by: 'pm', notified: null };
  if (st === 'passed') {
    const from = t.status;
    t.status = 'done'; enterStage(t, 'pm'); t.progress = 100; releaseAgentsOn(t.id); t.ship.pending = false; t.ship.passedAt = nowIso();
    addLog(t, 'pm', 'update', `CI passed on ${n}; moved ${from === 'shipping' ? 'Shipping' : from} → Done`);
    emit('ticket.shipped', 'pm', t.id, `CI passed on ${n}; done`, { inbox: true });
    return true;
  }
  const key = st === 'failed' ? `failed:${t.pr.checks.failing.join(',')}` : st === 'closed' || st === 'draft' ? st : null;
  if (key && t.ship.notified !== key) {
    t.ship.notified = key;
    const msg = st === 'failed' ? `CI failed on ${n}: ${t.pr.checks.failing.join(', ')}` : st === 'closed' ? `${n} was closed while shipping` : `${n} is a draft again`;
    addLog(t, 'pm', 'blocker', msg.slice(0, 280));
    emit('ci.failed', 'pm', t.id, msg.slice(0, 280), { inbox: true });
    return true;
  }
  if (!key) t.ship.notified = null;
  return false;
}

// ---------------------------------------------------------------- related tickets and assets

const TICKET_REF = /\bT-\d+\b/g;
const refsIn = (text) => new Set(String(text || '').match(TICKET_REF) || []);
/** Tickets connected to this one, each with why: parent, sub-task, mentioned, mentions it, or linked through a document. */
function relatedTickets(t) {
  const out = new Map();
  const add = (id, why) => {
    if (!id || id === t.id) return;
    const mem = board.tickets.find((x) => x.id === id);
    const o = mem ? { id, title: mem.title, status: mem.status, archived: !!mem.archived } : store.briefOf(id);
    if (!o) return;
    const r = out.get(id) || { id, title: o.title, status: o.status, archived: o.archived, why: [] };
    if (!r.why.includes(why)) r.why.push(why);
    out.set(id, r);
  };
  add(t.parent, 'parent');
  for (const id of store.childrenOf(t.id)) add(id, 'sub-task');
  const own = [t.title, t.summary, t.description, ...(t.acceptance || []), ...t.log.map((l) => l.message), t.escalation?.question, t.escalation?.context].join('\n');
  for (const id of refsIn(own)) add(id, 'mentioned here');
  for (const id of store.mentioning(t.id)) add(id, 'mentions this');
  for (const l of store.db.prepare("SELECT l.src, l.dst FROM doc_links l JOIN docs d ON d.id = l.src WHERE d.ticket = ? AND l.dst LIKE 'T-%'").all(t.id)) add(l.dst, `linked from ${l.src}`);
  for (const l of store.db.prepare('SELECT l.src, d.ticket FROM doc_links l JOIN docs d ON d.id = l.src WHERE l.dst = ? AND d.ticket IS NOT NULL').all(t.id)) add(l.ticket, `its ${l.src} links here`);
  if (t.branch) for (const id of store.sharing('$.branch', t.branch, t.id)) add(id, 'same branch');
  if (t.pr) for (const id of store.sharing('$.pr.url', t.pr.url, t.id)) add(id, 'same pull request');
  return [...out.values()].sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2))).slice(0, 60);
}

function setPr(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  const url = str(body.url, 500).trim();
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
  if (!m) bad('url must be a GitHub pull request URL');
  const same = t.pr && t.pr.url === url;
  t.pr = { ...(same ? t.pr : {}), url, repo: m[1], number: Number(m[2]), state: same ? t.pr.state : 'OPEN', attachedAt: same ? t.pr.attachedAt || nowIso() : nowIso() };
  addLog(t, actor, 'pr', `Opened pull request #${m[2]}`);
  emit('ticket.pr', actor, t.id, `Pull request #${m[2]}`, { url });
  setTimeout(() => refreshPr(t), 10);
  return t;
}

function refreshPr(t) {
  if (!t.pr || ghMissing || prBusy.has(t.id)) return;
  prBusy.add(t.id);
  execFile('gh', ['pr', 'view', t.pr.url, '--json', PR_FIELDS], { cwd: PROJECT_ROOT, timeout: 30000, windowsHide: true }, (err, stdout) => {
    prBusy.delete(t.id);
    const before = JSON.stringify(t.pr);
    if (err) {
      if (err.code === 'ENOENT') ghMissing = true;
      t.pr.error = err.code === 'ENOENT' ? 'Install and sign in to the GitHub CLI (gh) to see PR status here' : 'Could not read the PR from GitHub';
    } else {
      try {
        const d = JSON.parse(stdout);
        const wasMerged = t.pr.state === 'MERGED';
        Object.assign(t.pr, {
          title: d.title, state: d.state, draft: d.isDraft, branch: d.headRefName, base: d.baseRefName,
          additions: d.additions, deletions: d.deletions, files: d.changedFiles, review: d.reviewDecision || null,
          mergeable: d.mergeable, mergedAt: d.mergedAt || null, checks: summarizeChecks(d.statusCheckRollup), error: null,
        });
        if (!wasMerged && d.state === 'MERGED') { addLog(t, 'pm', 'pr', `Pull request #${t.pr.number} was merged`); emit('pr.merged', 'pm', t.id, `#${t.pr.number} merged`); }
      } catch { t.pr.error = 'Unexpected reply from gh'; }
    }
    t.pr.checkedAt = nowIso();
    const moved = advanceShip(t);
    if (moved || JSON.stringify({ ...t.pr, checkedAt: 0 }) !== JSON.stringify({ ...JSON.parse(before), checkedAt: 0 })) commit();
  });
}

setInterval(() => { const gone = evictCold(); if (gone.length) commit(gone); }, 3600 * 1000).unref();
let prTick = 0;
setInterval(() => {
  prTick++;
  for (const t of board.tickets) {
    if (!t.pr || t.archived) continue;
    if (t.status === 'shipping') refreshPr(t);
    else if (prTick % 3 === 0 && !['MERGED', 'CLOSED'].includes(t.pr.state)) refreshPr(t);
  }
}, 20000).unref();

// ---------------------------------------------------------------- artifacts

const CONTENT_TYPES = {
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.csv': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.markdown': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
};

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function serveArtifact(res, id, n) {
  const t = readTicket(id);
  const a = t.artifacts[Number(n)];
  if (!a || a.kind !== 'file') throw new HttpError(404, 'no such artifact');
  if (a.doc) return serveDoc(res, a.doc);
  let real;
  try { real = fs.realpathSync(a.path); } catch { throw new HttpError(404, `file not found: ${a.path}`); }
  if (!isInside(real, PROJECT_ROOT) && !isInside(real, DATA_DIR)) throw new HttpError(403, 'artifact is outside the project folder');
  if (/^\.env/i.test(path.basename(real))) throw new HttpError(403, 'refusing to serve env files');
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new HttpError(404, 'not a file');
  if (stat.size > 8 * 1024 * 1024) throw new HttpError(413, 'artifact too large to preview');
  const type = CONTENT_TYPES[path.extname(real).toLowerCase()] || 'text/plain; charset=utf-8';
  const headers = { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  // Mockups run in an opaque origin so they cannot call this API.
  if (type.startsWith('text/html') || type.startsWith('image/svg')) headers['content-security-policy'] = 'sandbox allow-scripts';
  res.writeHead(200, headers);
  fs.createReadStream(real).pipe(res);
}

// ---------------------------------------------------------------- PM sessions (Claude Code background sessions)

const sameDir = (a, b) => path.resolve(a || '').toLowerCase() === path.resolve(b || '').toLowerCase();
const SESSION_ID = /^[\w.-]{1,100}$/;

function claude(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile('claude', args, { cwd: PROJECT_ROOT, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new HttpError(err.code === 'ENOENT' ? 501 : 500, err.code === 'ENOENT' ? 'Claude Code (claude) is not installed on this machine' : (stderr || err.message).trim().slice(0, 400)));
      else resolve(stdout);
    });
  });
}

async function listSessions() {
  const all = JSON.parse(await claude(['agents', '--json']) || '[]');
  return all.filter((x) => sameDir(x.cwd, PROJECT_ROOT)).map((x) => ({
    id: x.id || x.sessionId, name: x.name || '', kind: x.kind, status: x.state === 'done' ? 'done' : x.status, pid: x.pid,
    startedAt: x.startedAt ? new Date(x.startedAt).toISOString() : null, pm: /cto-team|cto team/i.test(x.name || ''),
  })).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

async function startSession(body, req) {
  const instruction = str(body.instruction, 600).replace(/\s+/g, ' ').trim();
  const model = oneOf(body.model, ['opus', 'sonnet'], 'opus');
  const mode = oneOf(body.mode, ['auto', 'acceptEdits', 'manual'], 'auto');
  const name = `CTO Team PM · ${board.project.name}${instruction ? ` · ${instruction.slice(0, 40)}` : ''}`;
  const out = await claude(['--bg', '--model', model, '--permission-mode', mode, '--name', name, `/cto-team ${instruction}`.trim()], 60000);
  const id = (out.match(/backgrounded\s*·\s*([\w-]+)/i) || out.match(/claude attach ([\w-]+)/) || [])[1] || '';
  emit('session.started', 'cto', null, `Started a PM session${instruction ? `: ${instruction}` : ''}`, { session: id, by: req.user || null });
  return { id, name, output: out.trim().slice(0, 500) };
}

function openTerminal(id) {
  const cmd = ['claude', 'attach', id];
  let child;
  if (process.platform === 'win32') child = spawn('wt', ['-d', PROJECT_ROOT, ...cmd], { detached: true, stdio: 'ignore', windowsHide: false });
  else if (process.platform === 'darwin') child = spawn('osascript', ['-e', `tell application "Terminal" to do script "cd ${JSON.stringify(PROJECT_ROOT).slice(1, -1)} && claude attach ${id}"`], { detached: true, stdio: 'ignore' });
  else child = spawn('x-terminal-emulator', ['-e', ...cmd], { cwd: PROJECT_ROOT, detached: true, stdio: 'ignore' });
  child.on('error', () => { if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', 'cmd', '/k', ...cmd], { cwd: PROJECT_ROOT, detached: true, stdio: 'ignore' }).unref(); });
  child.unref();
  return { ok: true };
}

// ---------------------------------------------------------------- remote access (Cloudflare Tunnel + Access)

const remote = () => store.meta('remote', {});
let tunnel = { proc: null, state: 'off', restarts: 0, error: '' };

function publicRemote() {
  const r = remote();
  if (!r.hostname) return null;
  return { hostname: r.hostname, url: `https://${r.hostname}`, tunnel: r.tunnel || null, tunnelState: tunnel.state, protected: !!(r.teamDomain && r.aud), error: tunnel.error };
}

function startTunnel() {
  const r = remote();
  if (!r.tunnel || tunnel.proc) return;
  tunnel.state = 'starting';
  const p = spawn('cloudflared', ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${activePort}`, r.tunnel], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  tunnel.proc = p;
  p.stderr.on('data', (d) => {
    const line = d.toString();
    if (/Registered tunnel connection/i.test(line)) { tunnel.state = 'up'; tunnel.error = ''; tunnel.restarts = 0; commit(); }
    else if (/\bERR\b/.test(line)) tunnel.error = line.replace(/^.*?ERR\s*/, '').trim().slice(0, 200);
  });
  p.on('error', (e) => { tunnel.error = e.code === 'ENOENT' ? 'cloudflared is not installed' : e.message; });
  p.on('exit', () => {
    tunnel.proc = null;
    tunnel.state = 'down';
    if (remote().tunnel && tunnel.restarts++ < 50) setTimeout(startTunnel, Math.min(60000, 2000 * tunnel.restarts)).unref();
    commit();
  });
}
function stopTunnel() { if (tunnel.proc) { tunnel.restarts = 999; tunnel.proc.kill(); } tunnel.state = 'off'; }

function setRemote(body) {
  if (body.off) { store.setMeta('remote', {}); stopTunnel(); emit('remote.changed', 'cto', null, 'Remote access turned off'); return publicRemote(); }
  const host = str(body.hostname, 200).trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) bad('hostname must be a domain name such as board.example.com');
  const r = {
    hostname: host,
    teamDomain: str(body.teamDomain, 200).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || null,
    aud: str(body.aud, 200).trim() || null,
    tunnel: str(body.tunnel, 100).trim() || null,
  };
  if (r.tunnel && !/^[\w.-]+$/.test(r.tunnel)) bad('tunnel must be a tunnel name or id');
  store.setMeta('remote', r);
  stopTunnel(); tunnel.restarts = 0;
  if (r.tunnel) setTimeout(startTunnel, 200);
  emit('remote.changed', 'cto', null, `Remote access at https://${host}${r.aud ? ' behind Cloudflare Access' : ' (locked until Cloudflare Access is configured)'}`);
  return publicRemote();
}

let certs = { at: 0, team: '', keys: [] };
async function accessKeys(team) {
  if (certs.team === team && Date.now() - certs.at < 3600e3) return certs.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new HttpError(503, 'could not load Cloudflare Access keys');
  certs = { at: Date.now(), team, keys: (await r.json()).keys || [] };
  return certs.keys;
}
const cookie = (req, name) => (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.[1];

/** Requests that arrive through the tunnel must carry a valid Cloudflare Access token for this application. */
async function verifyAccess(req) {
  const r = remote();
  if (!r.teamDomain || !r.aud) throw new HttpError(403, 'remote access is locked until Cloudflare Access is configured');
  const token = req.headers['cf-access-jwt-assertion'] || cookie(req, 'CF_Authorization');
  if (!token) throw new HttpError(401, 'sign in through Cloudflare Access');
  const [h, p, sig] = String(token).split('.');
  let header, payload;
  try { header = JSON.parse(Buffer.from(h, 'base64url')); payload = JSON.parse(Buffer.from(p, 'base64url')); } catch { throw new HttpError(401, 'bad access token'); }
  if (header.alg !== 'RS256') throw new HttpError(401, 'bad access token');
  let keys = await accessKeys(r.teamDomain);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { certs.at = 0; keys = await accessKeys(r.teamDomain); jwk = keys.find((k) => k.kid === header.kid); }
  if (!jwk) throw new HttpError(401, 'unknown access key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!ok || !aud.includes(r.aud) || payload.iss !== `https://${r.teamDomain}` || !(payload.exp * 1000 > Date.now())) throw new HttpError(401, 'access token rejected');
  return payload.email || payload.sub || 'remote';
}

// ---------------------------------------------------------------- http

let activePort = BASE_PORT;
const startedAt = nowIso();

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  if (req.bodyCache) return Promise.resolve(req.bodyCache);
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const fromThisComputer = (req) => LOOPBACK.has(req.socket.remoteAddress);
// "This computer" needs both a local Host header and a loopback connection: once the board listens on the network, anyone can send Host: 127.0.0.1.
const isLocalHost = (req) => { const host = (req.headers.host || '').toLowerCase(); return fromThisComputer(req) && (host === `127.0.0.1:${activePort}` || host === `localhost:${activePort}`); };

/** The token other devices on the network need. Kept in the board folder, never sent anywhere. */
let networkToken = null;
function loadNetworkToken() {
  const f = path.join(DATA_DIR, 'network-token');
  try { networkToken = fs.readFileSync(f, 'utf8').trim(); } catch { /* none yet */ }
  if (!networkToken) { networkToken = crypto.randomBytes(18).toString('base64url'); fs.writeFileSync(f, networkToken, { mode: 0o600 }); }
  return networkToken;
}
const sameToken = (a) => { if (!a || !networkToken) return false; const x = Buffer.from(String(a)), y = Buffer.from(networkToken); return x.length === y.length && crypto.timingSafeEqual(x, y); };
/** A device on the network: it opens the board once with ?token=…, which sets a cookie; the CLI can send a Bearer header. */
function networkAuth(req, res) {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams.get('token');
  if (q !== null) {
    if (!sameToken(q)) throw new HttpError(401, 'wrong board token');
    url.searchParams.delete('token');
    res.writeHead(302, { location: url.pathname + url.search, 'set-cookie': `cto_team_token=${networkToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` });
    res.end();
    return false;
  }
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!sameToken(cookie(req, 'cto_team_token')) && !sameToken(bearer)) throw new HttpError(401, 'this board needs its token: open the network link that board.mjs start printed');
  return true;
}
const networkUrls = () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal && (BIND === '0.0.0.0' || i.address === BIND)).map((i) => `http://${i.address}:${activePort}/?token=${networkToken}`);
const isRemoteHost = (req) => { const r = remote(); return !!r.hostname && (req.headers.host || '').toLowerCase() === r.hostname; };
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // CLI and curl send none
  if (req.network) return origin === `http://${req.headers.host}`;
  if (req.remote) return origin === `https://${remote().hostname}`;
  return origin === `http://127.0.0.1:${activePort}` || origin === `http://localhost:${activePort}`;
}

async function route(req, res) {
  const url = new URL(req.url, `http://${HOST}:${activePort}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  let match;

  if (m === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.readFileSync(UI_FILE));
  }
  if (m === 'GET' && p === '/api/health') return send(res, 200, { ok: true, remote: publicRemote(), version: VERSION, pid: process.pid, port: activePort, dataDir: DATA_DIR, project: board.project.name });
  if (m === 'GET' && p === '/api/board') return send(res, 200, publicBoard());
  if (m === 'GET' && p === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`retry: 2000\nevent: board\ndata: ${JSON.stringify(publicBoard())}\n\n`);
    streams.add(res);
    req.on('close', () => streams.delete(res));
    return undefined;
  }
  if (m === 'GET' && p === '/api/wait') {
    const since = Number(url.searchParams.get('since')) || 0;
    const timeout = Math.max(1, Math.min(MAX_WAIT_S, Number(url.searchParams.get('timeout')) || 60));
    const now = inboxSince(since);
    if (now.length) return send(res, 200, { seq: board.seq, events: now });
    return new Promise((resolve) => {
      const w = {
        since,
        done: (events) => { clearTimeout(timer); send(res, 200, { seq: board.seq, events }); resolve(); },
      };
      const timer = setTimeout(() => {
        waiters = waiters.filter((x) => x !== w);
        send(res, 200, { seq: board.seq, events: [] });
        resolve();
      }, timeout * 1000);
      req.on('close', () => { clearTimeout(timer); waiters = waiters.filter((x) => x !== w); resolve(); });
      waiters.push(w);
    });
  }
  if (m === 'GET' && (match = p.match(/^\/api\/tickets\/([^/]+)$/))) { const t = readTicket(match[1]); return send(res, 200, { ...t, log: store.fullLog(t.id), related: relatedTickets(t) }); }
  const sp = Object.fromEntries(url.searchParams);
  if (m === 'GET' && p === '/api/tickets') { const r = store.queryTickets(sp); r.items = r.items.map(migrateTicket); return send(res, 200, r); }
  if (m === 'GET' && p === '/api/assets') return send(res, 200, store.queryAssets(sp));
  if (m === 'GET' && p === '/api/docs') return send(res, 200, store.listDocs({ kind: url.searchParams.get('kind'), ticket: url.searchParams.get('ticket'), q: url.searchParams.get('q'), limit: sp.limit, offset: sp.offset }));
  if (m === 'GET' && p === '/api/decisions') return send(res, 200, store.decisions());
  if (m === 'GET' && p === '/api/events') return send(res, 200, store.eventsBefore(Number(sp.before) || Number.MAX_SAFE_INTEGER, Math.min(200, Number(sp.limit) || 100)));
  if (m === 'GET' && (match = p.match(/^\/api\/docs\/([^/]+)$/))) return send(res, 200, docOr404(match[1]));
  if (m === 'GET' && (match = p.match(/^\/api\/docs\/([^/]+)\/raw$/))) return serveDoc(res, match[1], url.searchParams.get('v'));
  if (m === 'GET' && p === '/api/sessions') return send(res, 200, await listSessions());
  if (m === 'GET' && (match = p.match(/^\/api\/sessions\/([^/]+)\/logs$/))) {
    if (!SESSION_ID.test(match[1])) bad('bad session id');
    const raw = await claude(['logs', match[1]]);
    const text = raw.replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n');
    return send(res, 200, { text: text.slice(-20000) });
  }
  if (m === 'GET' && (match = p.match(/^\/api\/tickets\/([^/]+)\/artifacts\/(\d+)$/))) return serveArtifact(res, match[1], match[2]);

  // ---- mutations
  if (m === 'POST' || m === 'PATCH' || m === 'DELETE') {
    if (!originAllowed(req)) throw new HttpError(403, 'cross-origin request refused');
    const body = await readBody(req);
    let out;
    if (m === 'POST' && p === '/api/sessions') return send(res, 200, await startSession(body, req));
    if (m === 'POST' && (match = p.match(/^\/api\/sessions\/([^/]+)\/(stop|open)$/))) {
      if (!SESSION_ID.test(match[1])) bad('bad session id');
      if (match[2] === 'open') { if (req.remote) throw new HttpError(403, 'a terminal can only be opened on this computer'); return send(res, 200, openTerminal(match[1])); }
      await claude(['stop', match[1]]);
      emit('session.stopped', 'cto', null, 'Stopped a PM session', { session: match[1] }); commit();
      return send(res, 200, { ok: true });
    }
    if (m === 'POST' && p === '/api/remote') { if (req.remote) throw new HttpError(403, 'remote access can only be changed on this computer'); out = setRemote(body); }
    else if (m === 'POST' && p === '/api/docs') out = createDocument(body);
    else if (m === 'PATCH' && (match = p.match(/^\/api\/docs\/([^/]+)$/))) out = updateDocument(match[1], body);
    else if (m === 'POST' && p === '/api/tickets') out = createTicket(body);
    else if (m === 'PATCH' && (match = p.match(/^\/api\/tickets\/([^/]+)$/))) out = patchTicket(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/log$/))) out = logTicket(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/artifacts$/))) out = addArtifact(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/escalate$/))) out = escalate(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/pr$/))) out = setPr(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/answer$/))) out = answer(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/agents\/([^/]+)$/))) out = setAgentState(match[1], body);
    else if (m === 'PATCH' && p === '/api/settings') out = patchSettings(body);
    else if (m === 'POST' && p === '/api/shutdown') {
      if (req.remote) throw new HttpError(403, 'the board can only be stopped on this computer');
      send(res, 200, { ok: true });
      setTimeout(shutdown, 50);
      return undefined;
    } else throw new HttpError(404, `no route ${m} ${p}`);
    commit();
    return send(res, 200, out);
  }
  throw new HttpError(404, `no route ${m} ${p}`);
}

const server = http.createServer(async (req, res) => {
  try {
    if (isRemoteHost(req)) {
      req.remote = true;
      req.user = await verifyAccess(req);
      // Remote people act as the CTO; the team's CLI only runs on this computer.
      if (req.method !== 'GET') {
        const b = await readBody(req);
        if (b.actor && b.actor !== 'cto') throw new HttpError(403, 'remote changes are made as the CTO');
        req.bodyCache = b;
      }
    } else if (!isLocalHost(req)) {
      if (!NETWORK || fromThisComputer(req)) throw new HttpError(403, 'host not allowed');
      // Another device on the network: it acts as the CTO, like the tunnel, and cannot stop the board, open terminals or change remote access.
      if (!networkAuth(req, res)) return;
      req.remote = true; req.network = true; req.user = `network ${req.socket.remoteAddress}`;
      if (req.method !== 'GET') {
        const b = await readBody(req);
        if (b.actor && b.actor !== 'cto') throw new HttpError(403, 'network changes are made as the CTO');
        req.bodyCache = b;
      }
    }
    await route(req, res);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message });
    else res.end();
  }
});
server.requestTimeout = 0;

function writeServerFile() {
  fs.writeFileSync(SERVER_FILE, JSON.stringify({
    url: `http://${HOST}:${activePort}`, port: activePort, host: BIND, ...(NETWORK ? { networkUrls: networkUrls() } : {}), pid: process.pid, dataDir: DATA_DIR, startedAt,
  }, null, 2));
}

function shutdown() {
  try {
    const info = JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8'));
    if (info.pid === process.pid) fs.unlinkSync(SERVER_FILE);
  } catch { /* already gone */ }
  for (const res of streams) res.end();
  stopTunnel();
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function listen(port, triesLeft) {
  activePort = port;
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && !args['strict-port'] && triesLeft > 0) listen(port + 1, triesLeft - 1);
    else { console.error(e.message); process.exit(1); }
  });
  if (NETWORK) loadNetworkToken();
  server.listen(port, BIND, () => {
    save();
    writeServerFile();
    for (const t of board.tickets) if (t.pr && !['MERGED', 'CLOSED'].includes(t.pr.state)) refreshPr(t);
    // Older boards kept deliverables only as file paths: copy each into the wiki once, so it is versioned and searchable.
    for (const t of board.tickets) for (const a of t.artifacts) {
      if (a.kind !== 'file' || a.doc) continue;
      try {
        const src = readDocSource(a.path);
        a.doc = store.findDocBySource(src.abs, t.id) || store.createDoc({ title: a.label, kind: kindFor(a.label, src.abs), ticket: t.id, by: a.by || 'pm', buf: src.buf, ext: src.ext, source: src.abs }).id;
      } catch { /* file gone or outside the project: keep the path */ }
    }
    // Deliverables from before 1.7 carry no category: take it from the document, and treat image files as screenshots.
    for (const t of board.tickets) for (const a of t.artifacts) {
      if (a.cat || !a.doc) continue;
      const d = store.getDoc(a.doc);
      if (!d) continue;
      a.ext = d.ext;
      a.cat = IMAGE_EXT.test(d.ext) && d.kind === 'mockup' && !/mockup|wireframe|design/i.test(a.label) ? 'screenshot' : d.kind;
    }
    save();
    startTunnel();
    console.log(`CTO Team board for "${board.project.name}" at http://${HOST}:${activePort}  (data: ${DATA_DIR})`);
    if (NETWORK) console.log(`Listening on ${BIND}:${activePort}. Other devices on the network open:\n  ${networkUrls().join('\n  ') || '(no network address found)'}`);
  });
}
// Two servers on one board would each hold their own copy in memory and overwrite each other's changes.
try {
  const other = JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8'));
  let up = false;
  try { up = other.pid !== process.pid && !!process.kill(other.pid, 0); } catch (e) { up = e.code === 'EPERM'; }
  if (up) { console.error(`Another board server (pid ${other.pid}, ${other.url}) already serves this board. Not starting a second one.`); process.exit(1); }
} catch { /* no server file: nothing else is running */ }
listen(BASE_PORT, 20);
