// Shared constants and helpers for the CTO Team board server and CLI.
import fs from 'node:fs';
import path from 'node:path';

/** Bumped on any server change; `board.mjs start` restarts an older running server. */
export const VERSION = '1.11.0';

export const ROSTER = [
  { id: 'pm', name: 'Product Manager', model: 'Opus', initials: 'PM', color: '#a78bfa', agentType: null },
  { id: 'researcher', name: 'Market Researcher', model: 'Sonnet', initials: 'MR', color: '#38bdf8', agentType: 'cto-team-market-researcher' },
  { id: 'architect', name: 'Systems Architect', model: 'Opus', initials: 'SA', color: '#f472b6', agentType: 'cto-team-systems-architect' },
  { id: 'designer', name: 'UI/UX Designer', model: 'Sonnet', initials: 'UX', color: '#fb923c', agentType: 'cto-team-ux-designer' },
  { id: 'developer', name: 'Senior Full-Stack Developer', model: 'Sonnet', initials: 'FS', color: '#34d399', agentType: 'cto-team-fullstack-developer' },
  { id: 'qa', name: 'QA Engineer', model: 'Sonnet', initials: 'QA', color: '#facc15', agentType: 'cto-team-qa-engineer' },
];
export const ROLE_IDS = ROSTER.map((r) => r.id);
export const ACTORS = ['cto', ...ROLE_IDS];

export const COLUMNS = [
  { id: 'backlog', name: 'Backlog', hint: 'Added by the CTO, waiting for PM triage' },
  { id: 'planning', name: 'Planning', hint: 'PM scoping, market research' },
  { id: 'design', name: 'Design', hint: 'Architecture and UX' },
  { id: 'in_progress', name: 'In Progress', hint: 'Being built' },
  { id: 'qa', name: 'QA', hint: 'Independent verification' },
  { id: 'shipping', name: 'Shipping', hint: 'Pull request open, waiting for CI to pass' },
  { id: 'blocked', name: 'Needs CTO', hint: 'Waiting on your decision' },
  { id: 'done', name: 'Done', hint: 'Verified; code tickets also have an open PR with passing CI' },
];
export const STATUS_IDS = COLUMNS.map((c) => c.id);
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const TYPES = ['feature', 'bug', 'research', 'chore'];
export const DATA_DIR_NAME = '.cto-team';

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('--') && next.length > 2)) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

/** Nearest folder (walking up from `start`) that holds a `.git` entry, or null. */
export function findGitRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Resolve the board's data folder: --data, then $CTO_TEAM_DIR, then the nearest
 * existing `.cto-team/board.json` above the cwd, then `<git root or cwd>/.cto-team`.
 */
export function resolveDataDir(explicit) {
  if (explicit && explicit !== true) return path.resolve(String(explicit));
  if (process.env.CTO_TEAM_DIR) return path.resolve(process.env.CTO_TEAM_DIR);
  let dir = process.cwd();
  for (;;) {
    const cand = path.join(dir, DATA_DIR_NAME);
    if (fs.existsSync(path.join(cand, 'board.json'))) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(findGitRoot() || process.cwd(), DATA_DIR_NAME);
}

export const nowIso = () => new Date().toISOString();
