#!/usr/bin/env node
// CTO Team board server: a zero-dependency kanban + live team status page.
// Binds to 127.0.0.1 only. One server per project data folder (.cto-team/).
//
//   node server.mjs --data <project>/.cto-team [--port 4747] [--name "Project"] [--strict-port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROSTER, ROLE_IDS, ACTORS, COLUMNS, STATUS_IDS, PRIORITIES, TYPES, parseArgs, nowIso,
} from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const DATA_DIR = path.resolve(args.data && args.data !== true ? args.data : path.join(process.cwd(), '.cto-team'));
const PROJECT_ROOT = path.dirname(DATA_DIR);
const BASE_PORT = Number(args.port) || 4747;
const HOST = '127.0.0.1';
const BOARD_FILE = path.join(DATA_DIR, 'board.json');
const SERVER_FILE = path.join(DATA_DIR, 'server.json');
const UI_FILE = path.join(HERE, '..', 'ui', 'index.html');
const MAX_EVENTS = 2000;
const MAX_TICKET_LOG = 400;
const MAX_BODY = 1024 * 1024;
const MAX_WAIT_S = 280;

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- state

function freshBoard() {
  return {
    version: 1,
    project: { name: typeof args.name === 'string' ? args.name : path.basename(PROJECT_ROOT), root: PROJECT_ROOT },
    settings: { wipLimit: 2, allowPR: false },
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
  out.agents = out.agents || {};
  for (const r of ROSTER) {
    if (!out.agents[r.id]) out.agents[r.id] = { state: 'idle', ticket: null, activity: '', updatedAt: nowIso() };
  }
  for (const t of out.tickets) {
    t.log = t.log || [];
    t.artifacts = t.artifacts || [];
    t.acceptance = t.acceptance || [];
    t.history = t.history || [{ status: 'backlog', at: t.createdAt, by: t.createdBy }];
  }
  return out;
}

function load() {
  try {
    return migrate(JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const bad = `${BOARD_FILE}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(BOARD_FILE, bad); } catch { /* nothing to keep */ }
      console.error(`board.json unreadable (${e.message}); kept a copy at ${bad} and started fresh`);
    }
    return migrate({});
  }
}

let board = load();

function save() {
  const json = JSON.stringify(board, null, 2);
  const tmp = `${BOARD_FILE}.tmp`;
  try {
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, BOARD_FILE);
  } catch {
    // Windows can refuse the rename while another process holds the file open.
    fs.writeFileSync(BOARD_FILE, json);
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

const roleName = (id) => (id === 'cto' ? 'CTO' : ROSTER.find((r) => r.id === id)?.name || id);

function emit(type, actor, ticketId, message, extra = {}) {
  const ev = {
    seq: ++board.seq, at: nowIso(), type, actor, ticket: ticketId || null,
    message: message || '', inbox: actor === 'cto', ...extra,
  };
  board.events.push(ev);
  if (board.events.length > MAX_EVENTS) board.events.splice(0, board.events.length - MAX_EVENTS);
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

function publicBoard() {
  return {
    ...board,
    events: board.events.slice(-150),
    roster: ROSTER,
    columns: COLUMNS,
    server: { pid: process.pid, port: activePort, startedAt, dataDir: DATA_DIR },
  };
}

// ---------------------------------------------------------------- live updates

const streams = new Set();
let waiters = [];

function commit() {
  save();
  const payload = `event: board\ndata: ${JSON.stringify(publicBoard())}\n\n`;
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

const inboxSince = (since) => board.events.filter((e) => e.inbox && e.seq > since);

setInterval(() => { for (const res of streams) res.write(': ping\n\n'); }, 25000).unref();

// ---------------------------------------------------------------- validation

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => { throw new HttpError(400, msg); };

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
function ticketOr404(id) {
  const t = board.tickets.find((x) => x.id.toLowerCase() === String(id).toLowerCase());
  if (!t) throw new HttpError(404, `no ticket ${id}`);
  return t;
}

// ---------------------------------------------------------------- handlers

function createTicket(body) {
  const actor = actorOf(body, 'cto');
  const title = str(body.title, 200).trim();
  if (!title) bad('title is required');
  const parent = body.parent ? ticketOr404(body.parent).id : null;
  const t = {
    id: `T-${board.nextId++}`,
    title,
    description: str(body.description),
    type: oneOf(body.type, TYPES, 'feature'),
    priority: oneOf(body.priority, PRIORITIES, 'P2'),
    status: actor === 'cto' ? 'backlog' : oneOf(body.status, STATUS_IDS, 'backlog'),
    assignee: ROLE_IDS.includes(body.assignee) ? body.assignee : null,
    progress: 0,
    parent,
    acceptance: list(body.acceptance),
    branch: null,
    createdBy: actor,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    archived: false,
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
  if (body.title !== undefined) { t.title = str(body.title, 200).trim() || t.title; changes.push('title'); }
  if (body.description !== undefined) { t.description = str(body.description); changes.push('description'); }
  if (body.type !== undefined) { t.type = oneOf(body.type, TYPES, t.type); changes.push(`type → ${t.type}`); }
  if (body.priority !== undefined && body.priority !== t.priority) {
    if (!PRIORITIES.includes(body.priority)) bad(`priority must be one of ${PRIORITIES.join(', ')}`);
    changes.push(`priority ${t.priority} → ${body.priority}`);
    t.priority = body.priority;
  }
  if (body.acceptance !== undefined) { t.acceptance = list(body.acceptance); changes.push('acceptance criteria'); }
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
    if (body.status === 'blocked' && !(t.escalation && !t.escalation.answer)) bad('use the escalate endpoint to move a ticket to Needs CTO');
    const from = t.status;
    t.status = body.status;
    enterStage(t, actor);
    if (t.status === 'done') { t.progress = 100; releaseAgentsOn(t.id); }
    if (from === 'blocked' && t.escalation && !t.escalation.answer) t.escalation.withdrawn = nowIso();
    changes.push(`moved ${COLUMNS.find((c) => c.id === from)?.name} → ${COLUMNS.find((c) => c.id === t.status)?.name}`);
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
  const message = str(body.message, 8000).trim();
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

function addArtifact(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  const raw = str(body.path, 1000).trim();
  if (!raw) bad('path is required');
  const isUrl = /^https?:\/\//i.test(raw);
  const abs = isUrl ? raw : path.resolve(PROJECT_ROOT, raw);
  const label = str(body.label, 200).trim() || path.basename(abs);
  const existing = t.artifacts.find((a) => a.path === abs);
  if (existing) existing.label = label;
  else t.artifacts.push({ label, path: abs, kind: isUrl ? 'url' : 'file', by: actor, at: nowIso() });
  addLog(t, actor, 'artifact', `Attached ${label}`);
  emit('ticket.artifact', actor, t.id, label);
  return t;
}

function escalate(id, body) {
  const t = ticketOr404(id);
  const actor = actorOf(body, 'pm');
  if (actor !== 'pm') throw new HttpError(403, 'only the Product Manager escalates to the CTO');
  const question = str(body.question, 1000).trim();
  if (!question) bad('question is required');
  if (t.escalation && !t.escalation.answer && !t.escalation.withdrawn) bad(`${t.id} already has an open question for the CTO`);
  t.escalation = {
    question,
    context: str(body.context, 6000),
    options: list(body.options).slice(0, 6),
    recommendation: str(body.recommendation, 1000),
    askedAt: nowIso(),
    answer: null,
    answeredAt: null,
    returnTo: t.status === 'blocked' ? 'planning' : t.status,
  };
  t.status = 'blocked';
  enterStage(t, 'pm');
  addLog(t, 'pm', 'escalation', `Asked the CTO: ${question}`);
  setAgent('pm', { state: 'blocked', ticket: t.id, activity: `Waiting on CTO: ${question.slice(0, 200)}` });
  emit('escalation.opened', 'pm', t.id, question);
  return t;
}

function answer(id, body) {
  const t = ticketOr404(id);
  const text = str(body.answer, 6000).trim();
  if (!text) bad('answer is required');
  if (!t.escalation || t.escalation.answer) bad(`${t.id} has no open question`);
  t.escalation.answer = text;
  t.escalation.answeredAt = nowIso();
  if (t.status === 'blocked') { t.status = t.escalation.returnTo || 'planning'; enterStage(t, 'cto'); }
  addLog(t, 'cto', 'answer', `CTO answered: ${text}`);
  if (board.agents.pm?.ticket === t.id) setAgent('pm', { state: 'working', activity: `Acting on CTO answer for ${t.id}` });
  emit('escalation.answered', 'cto', t.id, text, { question: t.escalation.question });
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
  if (body.allowPR !== undefined) {
    board.settings.allowPR = body.allowPR === true || body.allowPR === 'true';
    changes.push(board.settings.allowPR ? 'PM may push branches and open PRs' : 'PM keeps work on local branches');
  }
  if (changes.length) emit('settings.changed', actor, null, changes.join(', '));
  return board.settings;
}

// ---------------------------------------------------------------- artifacts

const CONTENT_TYPES = {
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.csv': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
};

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function serveArtifact(res, id, n) {
  const t = ticketOr404(id);
  const a = t.artifacts[Number(n)];
  if (!a || a.kind !== 'file') throw new HttpError(404, 'no such artifact');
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

// ---------------------------------------------------------------- http

let activePort = BASE_PORT;
const startedAt = nowIso();

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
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

function hostAllowed(req) {
  const host = (req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${activePort}` || host === `localhost:${activePort}`;
}
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // CLI and curl send none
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
  if (m === 'GET' && p === '/api/health') return send(res, 200, { ok: true, pid: process.pid, port: activePort, dataDir: DATA_DIR, project: board.project.name });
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
  if (m === 'GET' && (match = p.match(/^\/api\/tickets\/([^/]+)$/))) return send(res, 200, ticketOr404(match[1]));
  if (m === 'GET' && (match = p.match(/^\/api\/tickets\/([^/]+)\/artifacts\/(\d+)$/))) return serveArtifact(res, match[1], match[2]);

  // ---- mutations
  if (m === 'POST' || m === 'PATCH' || m === 'DELETE') {
    if (!originAllowed(req)) throw new HttpError(403, 'cross-origin request refused');
    const body = await readBody(req);
    let out;
    if (m === 'POST' && p === '/api/tickets') out = createTicket(body);
    else if (m === 'PATCH' && (match = p.match(/^\/api\/tickets\/([^/]+)$/))) out = patchTicket(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/log$/))) out = logTicket(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/artifacts$/))) out = addArtifact(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/escalate$/))) out = escalate(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/tickets\/([^/]+)\/answer$/))) out = answer(match[1], body);
    else if (m === 'POST' && (match = p.match(/^\/api\/agents\/([^/]+)$/))) out = setAgentState(match[1], body);
    else if (m === 'PATCH' && p === '/api/settings') out = patchSettings(body);
    else if (m === 'POST' && p === '/api/shutdown') {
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
    if (!hostAllowed(req)) throw new HttpError(403, 'host not allowed');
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
    url: `http://${HOST}:${activePort}`, port: activePort, pid: process.pid, dataDir: DATA_DIR, startedAt,
  }, null, 2));
}

function shutdown() {
  try {
    const info = JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8'));
    if (info.pid === process.pid) fs.unlinkSync(SERVER_FILE);
  } catch { /* already gone */ }
  for (const res of streams) res.end();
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
  server.listen(port, HOST, () => {
    if (!fs.existsSync(BOARD_FILE)) save();
    writeServerFile();
    console.log(`CTO Team board for "${board.project.name}" at http://${HOST}:${activePort}  (data: ${DATA_DIR})`);
  });
}
listen(BASE_PORT, 20);
