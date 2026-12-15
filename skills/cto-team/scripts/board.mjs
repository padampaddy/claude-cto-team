#!/usr/bin/env node
// CTO Team board CLI: how the PM and every agent read and update the kanban board.
// Zero dependencies (Node 18+). Run `node board.mjs help` for the command list.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ROSTER, ROLE_IDS, ACTORS, COLUMNS, STATUS_IDS, VERSION, parseArgs, resolveDataDir,
} from './common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'server.mjs');
const opts = parseArgs(process.argv.slice(2));
const [cmd = 'help', ...pos] = opts._;
const DATA_DIR = resolveDataDir(opts.data);
const SERVER_FILE = path.join(DATA_DIR, 'server.json');
const CURSOR_FILE = path.join(DATA_DIR, 'pm-cursor.json');
const ACTOR = opts.as || process.env.CTO_TEAM_ROLE || 'pm';

const HELP = `CTO Team board CLI

Global flags: --data <dir>   board folder (default: nearest .cto-team, else <git root>/.cto-team)
              --as <role>    who is acting: ${ACTORS.join(' | ')}  (default pm)

Server
  start [--port 4747] [--name "Project"] [--host 0.0.0.0]
                                           start the board (detached) if not running; prints the URL.
                                           --host 0.0.0.0 lets other devices on the network in with a token link (kept until --host 127.0.0.1)
  stop                                     stop the board server
  url                                      print the board URL

Reading
  ls [--status <col>] [--all] [--assignee role] [--type t] [--priority P1] [--mine]
                                           tickets by column, plus the team roster (--mine: --as role)
  show <id>                                one ticket in full (log, artifacts, escalation)
  inbox                                    new CTO activity since you last looked (non-blocking)
  wait [--timeout 1800]                    block until the CTO does something, then print it
  settings                                 print board settings
  report                                   plain status report for the CTO: what shipped, what didn't, what's next

Writing
  create "<title>" [--desc ..] [--type feature|bug|research|chore] [--priority P0-P3]
                   [--parent T-1] [--ac "criterion 1|criterion 2"] [--assignee <role>]
  update <id> [--summary ".."] [--title ..] [--desc ..] [--priority ..] [--type ..] [--ac ".."] [--branch ..]
                   --summary is the one plain sentence the CTO reads first: where the ticket stands
  move <id> <${STATUS_IDS.filter((s) => s !== 'blocked').join('|')}> [--note ".."]
  assign <id> <role|none>
  log <id> "<message>" [--progress N] [--kind note|progress|decision|handoff|result|blocker]
  progress <id> <N> ["<message>"]
  agent <role> <working|idle|blocked> [--ticket <id>] [--activity ".."]
  escalate <id> "<question>" [--context ..] [--options "A|B|C"] [--recommend ".."]   (PM only)
  review <id> "<what to review>" --reasons "Data change: ..|.." [--links "<path or url>|.."] [--context ..]
                                           ask the CTO to approve a design or PR (PM only)
  shot <id> <image.png> "<what it shows>"   attach a screenshot as evidence (shown on the card and ticket)
  mockup <id> "<screen, state and what it shows>" [--ref current.png,other.png] [--label ".."] [--aspect 16:9] [--model google/gemini-nano-banana-3] [--out file.png] [--no-attach]
                                           generate an image mockup with OpenRouter (key: OPENROUTER_API_KEY or OPEN_ROUTER_API_KEY, env or project .env) and attach it
  artifact <id> <path> "<label>" [--kind screenshot|evidence|qa|design|mockup|research|report] [--caption ".."]
                                           attach a deliverable; test/CI output saved as .txt or .log is evidence
  search "<words>" [--status done] [--type bug] [--assignee developer] [--archived] [--page N]
                                           search every ticket, including finished and archived ones not shown by ls
  pr <id> <github-pr-url>                  attach the ticket's pull request; the board tracks its state and checks
  answer <id> "<answer>" [--approve|--changes]   record a CTO answer given in chat (as cto)
  done <id> "<summary>" [--waive "<why>"]
                                           code tickets need an attached PR: they wait in Shipping and
                                           move to Done by themselves when CI passes. --waive only for a
                                           ticket with no code, or CI failures that also fail on the base branch
  archive <id>
  settings --wip N | --open-prs true|false  (as cto, relayed by the PM)

Wiki (documents are versioned and searchable; ticket artifacts land here too)
  docs [--kind k] [--ticket T-1]           list documents, newest first
  doc search "<words>"                     full-text search across every document
  doc show <D-1> [--version N]             print a document (text) with its links
  doc new "<title>" (--file <path> | --content "..") [--kind wiki|research|design|mockup|qa|runbook|decision|report] [--ticket T-1]
  doc update <D-1> (--file <path> | --content "..") [--note "what changed"] [--title ..] [--status current|draft|outdated]
  decisions                                every decision logged on any ticket, newest first

Remote access (run on this computer)
  remote --hostname board.example.com --team-domain <team>.cloudflareaccess.com --aud <application AUD tag> [--tunnel <name>]
  remote --off
`;

// ---------------------------------------------------------------- helpers

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

function readServerInfo() {
  try { return JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8')); } catch { return null; }
}

async function healthy(info) {
  if (!info?.url) return false;
  try {
    const r = await fetch(`${info.url}/api/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return false;
    const h = await r.json();
    if (path.resolve(h.dataDir) !== path.resolve(DATA_DIR)) return false;
    return h;
  } catch { return false; }
}

const base = () => readServerInfo()?.url || '';
const printDoc = (d) => console.log(`${d.id} · ${d.kind} · version ${d.version} · ${d.title}${d.ticket ? ` · ${d.ticket}` : ''}`);

async function api(method, p, body) {
  const info = readServerInfo();
  if (!info) die(`The board is not running for ${DATA_DIR}.\nStart it: node "${path.join(HERE, 'board.mjs')}" start`);
  let res;
  try {
    res = await fetch(info.url + p, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    die(`Cannot reach the board at ${info.url} (${e.cause?.code || e.message}). Start it: node "${path.join(HERE, 'board.mjs')}" start`);
  }
  const txt = await res.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = txt; }
  if (!res.ok) die(`Board error ${res.status}: ${data?.error || txt}`);
  return data;
}

const need = (v, what) => (v === undefined || v === true || v === '' ? die(`Missing ${what}. See: node board.mjs help`) : v);
const roleName = (id) => (id === 'cto' ? 'CTO' : ROSTER.find((r) => r.id === id)?.name || id || '—');
const colName = (id) => COLUMNS.find((c) => c.id === id)?.name || id;
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
const one = (s, n = 110) => {
  const x = String(s || '').replace(/\s+/g, ' ').trim();
  return x.length > n ? `${x.slice(0, n - 1)}…` : x;
};

function readCursor() {
  try { return JSON.parse(fs.readFileSync(CURSOR_FILE, 'utf8')).seq || 0; } catch { return 0; }
}
function writeCursor(seq) {
  fs.writeFileSync(CURSOR_FILE, JSON.stringify({ seq, at: new Date().toISOString() }));
}

function printEvents(events) {
  console.log(`${events.length} new CTO event(s):`);
  for (const e of events) {
    const where = e.ticket ? `${e.ticket} ` : '';
    switch (e.type) {
      case 'ticket.created': console.log(`  • NEW TICKET ${where}"${e.message}"`); break;
      case 'escalation.answered':
        if (e.kind === 'review') console.log(`  • REVIEW ${e.decision === 'approved' ? 'APPROVED' : 'CHANGES REQUESTED'} on ${where}— ${one(e.question, 160)}\n      CTO: ${e.message}`);
        else console.log(`  • ANSWER on ${where}— Q: ${one(e.question, 160)}\n      A: ${e.message}`);
        break;
      case 'cto.comment': console.log(`  • CTO NOTE on ${where}— ${e.message}`); break;
      case 'settings.changed': console.log(`  • SETTINGS — ${e.message}`); break;
      default: console.log(`  • ${e.type} ${where}— ${e.message}`);
    }
  }
  console.log('Next: `show <id>` for detail, then act. Run `wait` again (in the background) when idle.');
}

function addGitExclude(projectRoot) {
  const gitDir = path.join(projectRoot, '.git');
  try {
    if (!fs.statSync(gitDir).isDirectory()) return;
    const ex = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    const cur = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
    if (!/^\/?\.cto-team\/?$/m.test(cur)) fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}.cto-team/\n`);
  } catch { /* not a git repo */ }
}

// ---------------------------------------------------------------- commands

/** One start at a time per board: the PM and the CTO's terminal can both run `start` at the same moment. */
async function withStartLock(fn) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const lock = path.join(DATA_DIR, 'start.lock');
  const until = Date.now() + 30000;
  for (;;) {
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; } catch {
      let stale = true;
      try { const st = fs.statSync(lock); stale = Date.now() - st.mtimeMs > 30000 || !alive(Number(fs.readFileSync(lock, 'utf8'))); } catch { continue; }
      if (stale) { try { fs.unlinkSync(lock); } catch { /* another start took it */ } continue; }
      if (Date.now() > until) die(`Another start is still running (${lock}).`);
      await sleep(200);
    }
  }
  try { return await fn(); } finally { try { fs.unlinkSync(lock); } catch { /* gone */ } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { return !!pid && process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; } };

function start() { return withStartLock(startLocked); }
function printNetwork(info) {
  if (!info?.networkUrls) return;
  console.log(`On the network (${info.host}); open once on another device, the link signs it in:\n  ${info.networkUrls.join('\n  ') || '(no network address found)'}`);
}
async function startLocked() {
  const info = readServerInfo();
  const h = await healthy(info);
  const host = typeof opts.host === 'string' ? opts.host : info?.host && info.host !== '127.0.0.1' ? info.host : null;
  const sameHost = (info?.host || '127.0.0.1') === (host || '127.0.0.1');
  if (h && h.version === VERSION && sameHost) {
    console.log(`Board already running: ${info.url}`);
    printNetwork(info);
    return;
  }
  if (h) {
    console.log(h.version === VERSION ? `Restarting the board on ${host || '127.0.0.1'}…` : `Upgrading the running board (v${h.version || '1.0'} → v${VERSION})…`);
    await api('POST', '/api/shutdown', {});
    // Never start a second server beside the old one: wait until it has really gone.
    const gone = Date.now() + 10000;
    while ((await healthy(info)) || alive(info.pid)) {
      if (Date.now() > gone) die(`The old board (pid ${info.pid}) did not stop. Stop it, then run start again.`);
      await sleep(250);
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  addGitExclude(path.dirname(DATA_DIR));
  try { fs.unlinkSync(SERVER_FILE); } catch { /* stale or absent */ }
  const logFd = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a');
  const args = [SERVER, '--data', DATA_DIR, '--port', String(opts.port || info?.port || 4747)];
  if (typeof opts.name === 'string') args.push('--name', opts.name);
  if (host && host !== '127.0.0.1') args.push('--host', host);
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, cwd: path.dirname(DATA_DIR) });
  child.unref();
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    await sleep(200);
    const now = readServerInfo();
    if (now && (await healthy(now))) {
      console.log(`Board running: ${now.url}\nData: ${DATA_DIR}`);
      printNetwork(now);
      return;
    }
  }
  die(`Board did not start within 15s. See ${path.join(DATA_DIR, 'server.log')}`);
}

async function stop() {
  const info = readServerInfo();
  if (!(await healthy(info))) { console.log('Board is not running.'); return; }
  await api('POST', '/api/shutdown', {});
  console.log('Board stopped.');
}

async function ls() {
  const b = await api('GET', '/api/board');
  const inFlight = b.tickets.filter((t) => !t.archived && ['planning', 'design', 'in_progress', 'qa'].includes(t.status)).length;
  const shipping = b.tickets.filter((t) => !t.archived && t.status === 'shipping').length;
  console.log(`${b.project.name} — ${readServerInfo()?.url}   (in flight ${inFlight}/${b.settings.wipLimit}; Needs CTO and Shipping tickets don't count${shipping ? `; ${shipping} shipping` : ''}; pull requests ${b.settings.openPRs === false ? 'off' : 'on'})`);
  console.log('\nTeam:');
  for (const r of b.roster) {
    const a = b.agents[r.id];
    console.log(`  ${r.name.padEnd(28)} ${r.model.padEnd(7)} ${a.state.padEnd(8)} ${a.ticket || ''} ${one(a.activity, 70)}`);
  }
  const cols = typeof opts.status === 'string' ? [opts.status] : STATUS_IDS;
  for (const c of cols) {
    let ts = b.tickets.filter((t) => t.status === c && (opts.all || !t.archived)
      && (!opts.assignee || t.assignee === opts.assignee) && (!opts.mine || t.assignee === (opts.as || 'pm'))
      && (!opts.type || t.type === opts.type) && (!opts.priority || t.priority === opts.priority));
    if (!ts.length) continue;
    ts = ts.sort((x, y) => x.priority.localeCompare(y.priority) || Date.parse(y.updatedAt) - Date.parse(x.updatedAt));
    if (c === 'done' && !opts.all) ts = ts.slice(0, 10);
    console.log(`\n${colName(c)} (${ts.length})`);
    for (const t of ts) {
      const last = t.log[t.log.length - 1];
      console.log(`  ${t.id.padEnd(6)} ${t.priority} ${t.type.padEnd(8)} ${one(t.title, 60).padEnd(60)} ${roleName(t.assignee).padEnd(16)} ${String(t.progress).padStart(3)}%  ${last ? ago(last.at) : ''}`);
    }
  }
}

async function report() {
  const b = await api('GET', '/api/board');
  const live = b.tickets.filter((t) => !t.archived);
  const pend = (t) => t.escalation && !t.escalation.answer && !t.escalation.withdrawn && t.status === 'blocked';
  const line = (t, extra = '') => `  ${t.id}  ${one(t.title, 70)}${extra}\n      ${one(t.summary || ([...t.log].reverse().find((l) => !['update', 'created'].includes(l.kind)) || {}).message || '', 150)}`;
  const prTxt = (p) => {
    const c = p.checks;
    const ck = !c || !c.total ? 'no checks yet' : c.failed ? `${c.failed} checks failing` : c.pending ? 'checks running' : 'checks passing';
    return `PR #${p.number} ${p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : `open, ${ck}`} — ${p.url}`;
  };
  const groups = [
    ['NEEDS YOU', live.filter(pend), (t) => line(t, ` — ${t.escalation.kind === 'review' ? 'review' : 'decision'}: ${one(t.escalation.question, 90)}`)],
    ['SHIPPING (PR open, waiting for CI)', live.filter((t) => t.status === 'shipping'), (t) => line(t, `\n      ${prTxt(t.pr)}`)],
    ['DONE (PR open, CI passed)', live.filter((t) => t.pr && t.status === 'done' && !pend(t)), (t) => line(t, `\n      ${prTxt(t.pr)}${t.ship?.waived ? ` — CI gate waived: ${t.ship.waived}` : ''}`)],
    ['PR OPEN, STILL BEING WORKED ON', live.filter((t) => t.pr && !['done', 'shipping'].includes(t.status) && !pend(t)), (t) => line(t, `\n      ${prTxt(t.pr)}`)],
    ['FINISHED BUT NOT SHIPPED (no pull request yet)', live.filter((t) => t.status === 'done' && t.branch && !t.pr), (t) => line(t, ` — branch ${t.branch}`)],
    ['DONE WITHOUT CODE (research, runbooks)', live.filter((t) => t.status === 'done' && !t.branch && !t.pr), (t) => line(t)],
    ['IN PROGRESS', live.filter((t) => ['planning', 'design', 'in_progress', 'qa'].includes(t.status) && !t.pr), (t) => line(t, ` — ${colName(t.status)}, ${roleName(t.assignee)}, ${t.progress}%`)],
    ['QUEUED', live.filter((t) => t.status === 'backlog'), (t) => `  ${t.id}  ${t.priority} ${one(t.title, 80)}`],
  ];
  console.log(`Status for ${b.project.name} — ${new Date().toLocaleString()}`);
  for (const [name, ts, fmt] of groups) if (ts.length) console.log(`\n${name} (${ts.length})\n${ts.map(fmt).join('\n')}`);
}

async function show() {
  const t = await api('GET', `/api/tickets/${need(pos[0], 'ticket id')}`);
  console.log(`${t.id}  ${t.title}`);
  console.log(`  ${colName(t.status)} · ${t.priority} · ${t.type} · ${roleName(t.assignee)} · ${t.progress}%${t.branch ? ` · branch ${t.branch}` : ''}${t.parent ? ` · parent ${t.parent}` : ''}${t.archived ? ' · archived' : ''}`);
  console.log(`  created by ${roleName(t.createdBy)} ${ago(t.createdAt)}, updated ${ago(t.updatedAt)}`);
  if (t.summary) console.log(`\nWhere it stands: ${t.summary}`);
  if (t.pr) {
    const c = t.pr.checks;
    console.log(`\nPull request #${t.pr.number} ${t.pr.state || ''}${t.pr.draft ? ' (draft)' : ''}: ${t.pr.url}`);
    if (c) console.log(`  checks: ${c.passed} passed, ${c.failed} failed, ${c.pending} running${c.failing.length ? ` — failing: ${c.failing.join(', ')}` : ''}`);
    if (t.pr.files !== undefined) console.log(`  ${t.pr.files} files, +${t.pr.additions} −${t.pr.deletions}${t.pr.review ? `, review: ${t.pr.review}` : ''}`);
    if (t.pr.error) console.log(`  ${t.pr.error}`);
  }
  if (t.description) console.log(`\nDescription:\n${t.description}`);
  if (t.acceptance.length) console.log(`\nAcceptance criteria:\n${t.acceptance.map((a, i) => `  ${i + 1}. ${a}`).join('\n')}`);
  if (t.escalation) {
    const e = t.escalation;
    console.log(`\n${e.kind === 'review' ? 'CTO review' : 'CTO question'} (${e.answer ? 'answered' : e.withdrawn ? 'withdrawn' : 'OPEN'}): ${e.question}`);
    if (e.reasons?.length) console.log(`  why: ${e.reasons.join(' | ')}`);
    if (e.links?.length) console.log(`  review: ${e.links.join(' | ')}`);
    if (e.options?.length) console.log(`  options: ${e.options.join(' | ')}`);
    if (e.recommendation) console.log(`  PM recommends: ${e.recommendation}`);
    if (e.answer) console.log(`  CTO answer: ${e.answer}`);
  }
  if (t.artifacts.length) console.log(`\nArtifacts:\n${t.artifacts.map((a) => `  - ${a.label}: ${a.path}`).join('\n')}`);
  const n = Number(opts.n) || 20;
  console.log(`\nActivity (last ${Math.min(n, t.log.length)} of ${t.log.length}):`);
  for (const l of t.log.slice(-n)) console.log(`  ${ago(l.at).padEnd(8)} ${roleName(l.actor).padEnd(16)} [${l.kind}] ${l.message}`);
  const kids = (await api('GET', '/api/board')).tickets.filter((x) => x.parent === t.id);
  if (kids.length) console.log(`\nSub-tasks:\n${kids.map((k) => `  ${k.id} ${colName(k.status)} ${k.progress}% ${k.title}`).join('\n')}`);
}

async function inbox() {
  const b = await api('GET', '/api/board');
  const since = readCursor();
  const evs = b.events.filter((e) => e.inbox && e.seq > since);
  writeCursor(b.seq);
  if (!evs.length) console.log('No new CTO activity.');
  else printEvents(evs);
}

async function wait() {
  const total = Math.max(5, Number(opts.timeout) || 1800) * 1000;
  const deadline = Date.now() + total;
  while (Date.now() < deadline) {
    const chunk = Math.max(1, Math.min(240, Math.ceil((deadline - Date.now()) / 1000)));
    const r = await api('GET', `/api/wait?since=${readCursor()}&timeout=${chunk}`);
    if (r.events.length) {
      writeCursor(r.seq);
      printEvents(r.events);
      return;
    }
  }
  console.log(`TIMEOUT: no CTO activity in ${Math.round(total / 1000)}s. Check \`ls\` for stalled work, then wait again.`);
}

const print = (t) => console.log(`${t.id} · ${colName(t.status)} · ${roleName(t.assignee)} · ${t.progress}% · ${t.title}`);

async function run() {
  if (ACTOR && !ACTORS.includes(ACTOR)) die(`--as must be one of ${ACTORS.join(', ')}`);
  switch (cmd) {
    case 'help': case '--help': case '-h': console.log(HELP); return;
    case 'start': return start();
    case 'stop': return stop();
    case 'url': { const i = readServerInfo(); if (await healthy(i)) console.log(i.url); else die('Board is not running.'); return undefined; }
    case 'ls': case 'board': case 'list': return ls();
    case 'show': return show();
    case 'inbox': return inbox();
    case 'report': return report();
    case 'wait': return wait();
    case 'search': case 'find': {
      const p = new URLSearchParams({ limit: opts.limit || 20, offset: ((Number(opts.page) || 1) - 1) * (Number(opts.limit) || 20), archived: opts.archived ? 'all' : '' });
      if (pos[0]) p.set('q', pos[0]);
      for (const k of ['status', 'type', 'priority', 'assignee']) if (typeof opts[k] === 'string') p.set(k, opts[k]);
      const r = await api('GET', `/api/tickets?${p}`);
      for (const t of r.items) console.log(`  ${t.id.padEnd(7)}${colName(t.status).padEnd(12)}${t.priority}  ${t.title.slice(0, 80)}${t.pr ? `  PR #${t.pr.number}` : ''}`);
      console.log(`${r.total} match${r.total === 1 ? '' : 'es'}${r.total > r.items.length ? `; showing ${r.offset + 1}-${r.offset + r.items.length} (--page N for more)` : ''}`);
      return undefined;
    }
    case 'create': {
      const t = await api('POST', '/api/tickets', {
        actor: ACTOR, title: need(pos[0], 'title'), description: opts.desc, type: opts.type, priority: opts.priority,
        parent: opts.parent, acceptance: opts.ac, assignee: opts.assignee, status: opts.status,
      });
      return print(t);
    }
    case 'update': {
      const body = { actor: ACTOR };
      for (const [k, v] of [['summary', 'summary'], ['title', 'title'], ['desc', 'description'], ['priority', 'priority'], ['type', 'type'], ['ac', 'acceptance'], ['branch', 'branch'], ['note', 'note']]) {
        if (typeof opts[k] === 'string') body[v] = opts[k];
      }
      return print(await api('PATCH', `/api/tickets/${need(pos[0], 'ticket id')}`, body));
    }
    case 'move':
      return print(await api('PATCH', `/api/tickets/${need(pos[0], 'ticket id')}`, { actor: ACTOR, status: need(pos[1], 'column'), note: opts.note }));
    case 'assign': {
      const role = need(pos[1], 'role');
      if (role !== 'none' && !ROLE_IDS.includes(role)) die(`role must be one of ${ROLE_IDS.join(', ')} or none`);
      return print(await api('PATCH', `/api/tickets/${need(pos[0], 'ticket id')}`, { actor: ACTOR, assignee: role === 'none' ? null : role }));
    }
    case 'log':
      return print(await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/log`, {
        actor: ACTOR, message: need(pos[1], 'message'), progress: opts.progress, kind: opts.kind,
      }));
    case 'progress':
      return print(await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/log`, {
        actor: ACTOR, progress: need(pos[1], 'percent'), message: pos[2] || `Progress ${pos[1]}%`, kind: 'progress',
      }));
    case 'artifact':
      return print(await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/artifacts`, { actor: ACTOR, path: need(pos[1], 'path'), label: pos[2], kind: opts.kind, caption: opts.caption }));
    case 'mockup': {
      const { generateMockup, openRouterKey, MOCKUP_MODEL } = await import('./mockup.mjs');
      const id = need(pos[0], 'ticket id'), prompt = need(pos[1], 'prompt: the screen and state to draw');
      const root = path.dirname(DATA_DIR);
      const key = openRouterKey(root);
      if (!key) die('No OpenRouter key. Set OPENROUTER_API_KEY (or OPEN_ROUTER_API_KEY) in the environment or the project .env.');
      const refs = typeof opts.ref === 'string' ? opts.ref.split(',').map((x) => path.resolve(x.trim())).filter(Boolean) : [];
      const slug = String(opts.label || prompt).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
      const out = path.resolve(typeof opts.out === 'string' ? opts.out : path.join(DATA_DIR, 'mockups', id.toUpperCase(), `${slug}-${Date.now().toString(36)}.png`));
      console.log(`Generating with ${typeof opts.model === 'string' ? opts.model : MOCKUP_MODEL}…`);
      let r;
      try { r = await generateMockup({ prompt, refs, out, model: typeof opts.model === 'string' ? opts.model : undefined, aspect: typeof opts.aspect === 'string' ? opts.aspect : undefined, key }); } catch (e) { die(`Mockup failed: ${e.message}`); }
      const label = typeof opts.label === 'string' ? opts.label : prompt.slice(0, 80);
      if (!opts['no-attach']) await api('POST', `/api/tickets/${id}/artifacts`, { actor: ACTOR, path: out, label, kind: 'mockup', caption: typeof opts.caption === 'string' ? opts.caption : `Generated by ${r.model}` });
      console.log(`Mockup ${opts['no-attach'] ? 'saved' : `attached to ${id.toUpperCase()}`}: ${out} (${Math.round(r.bytes / 1024)} KB${r.cost ? `, ${Number(r.cost).toFixed(3)}` : ''})`);
      return undefined;
    }
    case 'shot': case 'screenshot': {
      const file = need(pos[1], 'image path');
      if (!/\.(png|jpe?g|gif|webp)$/i.test(file)) die('shot takes a .png, .jpg, .gif or .webp file');
      const caption = need(pos[2], 'caption: what the screenshot shows');
      const t = await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/artifacts`, { actor: ACTOR, path: file, label: opts.label || caption, kind: 'screenshot', caption });
      console.log(`Screenshot attached to ${t.id}: ${caption}`);
      return undefined;
    }
    case 'agent': {
      const role = need(pos[0], 'role');
      const a = await api('POST', `/api/agents/${role}`, { state: need(pos[1], 'state'), ticket: opts.ticket, activity: opts.activity });
      console.log(`${roleName(role)}: ${a.state}${a.ticket ? ` on ${a.ticket}` : ''}${a.activity ? ` — ${a.activity}` : ''}`);
      return undefined;
    }
    case 'escalate': {
      const t = await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/escalate`, {
        actor: ACTOR, question: need(pos[1], 'question'), context: opts.context, options: opts.options, recommendation: opts.recommend,
      });
      print(t);
      console.log('Escalated. The CTO sees it on the board under "Needs your decision". Tell them in chat too, then keep other tickets moving.');
      return undefined;
    }
    case 'review': {
      const t = await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/escalate`, {
        actor: ACTOR, kind: 'review', question: need(pos[1], 'what to review'), reasons: need(opts.reasons, '--reasons'), links: opts.links, context: opts.context,
      });
      print(t);
      console.log('Review requested. The CTO approves or asks for changes on the board. Tell them in chat in two lines, then keep other tickets moving.');
      return undefined;
    }
    case 'docs': {
      const ds = await api('GET', `/api/docs?${new URLSearchParams(Object.entries({ kind: opts.kind, ticket: opts.ticket }).filter(([, v]) => typeof v === 'string'))}`);
      for (const d of ds) console.log(`${d.id.padEnd(6)} ${d.kind.padEnd(9)} v${d.version}  ${one(d.title, 70).padEnd(70)} ${d.ticket || ''}  ${ago(d.updated_at)}`);
      if (!ds.length) console.log('No documents yet.');
      return undefined;
    }
    case 'decisions': {
      for (const d of await api('GET', '/api/decisions')) console.log(`${d.ticket.padEnd(6)} ${ago(d.at).padEnd(8)} ${one(d.message, 150)}`);
      return undefined;
    }
    case 'doc': {
      const sub = pos[0];
      if (sub === 'search') {
        const ds = await api('GET', `/api/docs?q=${encodeURIComponent(need(pos[1], 'search words'))}`);
        for (const d of ds) console.log(`${d.id.padEnd(6)} ${d.kind.padEnd(9)} ${one(d.title, 60)}${d.ticket ? ` (${d.ticket})` : ''}\n       ${one(d.snippet, 160)}`);
        if (!ds.length) console.log('No matches.');
        return undefined;
      }
      if (sub === 'show') {
        const id = need(pos[1], 'document id');
        const d = await api('GET', `/api/docs/${id}`);
        console.log(`${d.id}  ${d.title}  (${d.kind}, version ${d.version}, ${d.status})${d.ticket ? `  ticket ${d.ticket}` : ''}`);
        if (d.links.length) console.log(`Links to: ${d.links.join(', ')}`);
        if (d.backlinks.length) console.log(`Linked from: ${d.backlinks.join(', ')}`);
        const r = await fetch(`${base()}/api/docs/${id}/raw${opts.version ? `?v=${opts.version}` : ''}`);
        const type = r.headers.get('content-type') || '';
        console.log(`\n${/text|json|svg/.test(type) ? await r.text() : `(binary ${type}; open it on the board)`}`);
        return undefined;
      }
      if (sub === 'new') {
        return printDoc(await api('POST', '/api/docs', { actor: ACTOR, title: need(pos[1], 'title'), path: opts.file, content: opts.content, kind: opts.kind, ticket: opts.ticket, note: opts.note }));
      }
      if (sub === 'update') {
        return printDoc(await api('PATCH', `/api/docs/${need(pos[1], 'document id')}`, { actor: ACTOR, path: opts.file, content: opts.content, note: opts.note, title: opts.title, kind: opts.kind, status: opts.status }));
      }
      return die('doc needs: search | show | new | update');
    }
    case 'remote': {
      const body = opts.off ? { actor: 'cto', off: true } : { actor: 'cto', hostname: need(opts.hostname, '--hostname'), teamDomain: opts['team-domain'], aud: opts.aud, tunnel: opts.tunnel };
      console.log(JSON.stringify(await api('POST', '/api/remote', body), null, 2));
      return undefined;
    }
    case 'pr':
      return print(await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/pr`, { actor: ACTOR, url: need(pos[1], 'pull request URL') }));
    case 'answer': {
      const decision = opts.approve ? 'approved' : opts.changes ? 'changes' : undefined;
      const text = typeof pos[1] === 'string' ? pos[1] : '';
      if (!decision && !text) die('Missing answer. See: node board.mjs help');
      return print(await api('POST', `/api/tickets/${need(pos[0], 'ticket id')}/answer`, { actor: 'cto', answer: text, decision }));
    }
    case 'done': {
      const id = need(pos[0], 'ticket id');
      const summary = need(pos[1], 'summary');
      const t = await api('PATCH', `/api/tickets/${id}`, { actor: ACTOR, status: 'done', waive: opts.waive });
      await api('POST', `/api/tickets/${id}/log`, { actor: ACTOR, message: summary, kind: 'result', progress: 100 });
      if (t.status === 'shipping') {
        console.log(`${id} is in Shipping: waiting for CI on #${t.pr.number}. The board moves it to Done when the checks pass, and tells you (BOARD wait) if they fail. Move on to other work.`);
        return;
      }
      return print(t);
    }
    case 'archive':
      return print(await api('PATCH', `/api/tickets/${need(pos[0], 'ticket id')}`, { actor: ACTOR, archived: true }));
    case 'settings': {
      const body = { actor: ACTOR === 'pm' ? 'cto' : ACTOR };
      if (opts.wip !== undefined) body.wipLimit = opts.wip;
      if (opts['open-prs'] !== undefined) body.openPRs = opts['open-prs'];
      const s = Object.keys(body).length > 1 ? await api('PATCH', '/api/settings', body) : (await api('GET', '/api/board')).settings;
      console.log(JSON.stringify(s));
      return undefined;
    }
    default: die(`Unknown command "${cmd}".\n\n${HELP}`);
  }
  return undefined;
}

run().catch((e) => die(e.stack || e.message));
