# CTO Team — an AI product-engineering team on a kanban board, for Claude Code

You are the **CTO**. You add tickets to a live local kanban board, and an autonomous team takes them over:

| Role | Model | What they do |
|---|---|---|
| **Product Manager** (the orchestrator) | Opus | Triage, scope, acceptance criteria, staffing, acceptance. The only one who talks to you. |
| **Market Researcher** | Sonnet | Competitors, market sizing, user and demand evidence, pricing, build-vs-buy. Sourced. |
| **Systems Architect** | Opus | Design docs and ADRs grounded in your codebase, failure modes, file-level test-first plans. |
| **UI/UX Designer** | Sonnet | Flows, every screen state, real copy, WCAG 2.2 AA, mockups as images (PNG per screen and state, generated with Nano Banana 3 via OpenRouter). |
| **Senior Full-Stack Developer** | Sonnet | Test-first implementation on a ticket branch in an isolated git worktree. |
| **QA Engineer** | Sonnet | Independent verification against acceptance criteria, with evidence, plus regression tests. |

Every code ticket ends as a **pull request** on GitHub, tracked live on the board (state, checks, size, review). Merging stays your call.

Low-level design is the team's job: the architect designs, the PM approves, and each decision is logged with its reason. You're asked to **review** only a design or PR that makes a **data change** (schema, migrations, access policies, backfills, production data) or a **significant change** (new service or vendor, public API or contract, auth, billing or tenancy, cross-module architecture, anything hard to reverse, or a very large change), with Approve / Request changes buttons. You're asked a **question** only about money, security or legal exposure, strategy, missing access, or a ticket stuck after three failed QA rounds.

## The board

`http://127.0.0.1:4747`, updating live. A compact, quiet layout in the style of Linear, with three views in the sidebar:

- **Overview**: one status line (what needs you, in progress, open PRs, done this week), a **pipeline diagram** showing every ticket in its stage, then short lists: *Needs you*, *In progress*, *Pull requests*, *Queued*, *Done*. Each row is a title and one plain sentence, with a mini stage track, PR chip and who's on it. On the right, a 14-day **activity chart** and the latest events.
- **Board**: the kanban. The first column, **Needs you**, holds every ticket waiting on your review or decision; those tickets don't count against the team's work-in-progress limit, so the rest keeps moving. A filter bar (person, type, priority, PR state) narrows the board, and cards show type, priority, PR and who's on them. The team can filter too: `BOARD ls --assignee developer --priority P1`.
- **Pull requests**: every PR's state, checks and size from GitHub (needs the `gh` CLI signed in), plus finished work still missing a PR.

Click any ticket to open it in a **modal**: the one-line summary first, any review or decision with Approve / Request changes, a **stage journey** (who worked each stage and for how long) with a time-per-stage bar, then *Done when*, sub-tasks and decisions. The full brief, deliverables (previewed inline) and activity are behind tabs. Press **N** for a new ticket, **/** to search, **Esc** to close. Light and dark mode, and phones.

Ticket text stays short because the server enforces it: titles 80 characters, summaries 200, log lines 280, descriptions 1,500. Longer material goes in attached documents.

- **Shipping gate**: a code ticket reaches Done only when its pull request is open and CI has passed. Until then it sits in the **Ship** column with a live bar of passed, failing and running checks (refreshed every 20 seconds). When CI passes the board moves it to Done itself; when it fails, the ticket goes back to Queued (from Ship or Done) and the PM is woken to fix it. No ticket with failing PR checks stays in Done.
- **Assets**: every screenshot, test output, QA report, design, research note and link the team attached, filterable by kind and searchable, each with its ticket and the other tickets its document links to. Each ticket also lists its **related tickets**: parent, sub-tasks, tickets it mentions or that mention it, tickets linked through documents, and tickets on the same branch or pull request.
- **Evidence**: screenshots, test output and QA reports are attached to tickets as the team works. Cards show the latest screenshot and evidence counts, each ticket opens with its screenshots (click to enlarge, arrow keys to move), the feed shows thumbnails, and an **Evidence** view collects every screenshot by day and flags code tickets with nothing attached. A code ticket cannot reach Done without evidence.
- **Wiki**: every research note, design, mockup, QA report and runbook the team writes, versioned and full-text searchable, with links between pages and tickets (`[[Page title]]`, `T-12`) and a decision log of every decision on any ticket.
- **PM sessions**: start a new PM as a background Claude Code session (optionally focused, e.g. "Only work on T-12"), see every Claude session in the project, read its output, open it in a terminal, or stop it. Uses `claude --bg`; the project folder must already be trusted in Claude Code.

### Storage

The board is built to keep growing. Only active tickets, tickets finished in the last 7 days and tickets with an open pull request are kept in memory and sent to the page; everything else is read from the database a page at a time. The **All tickets** view searches and pages every ticket (50 per page, with status, type, person, priority, PR and archived filters); the Done column shows the latest 20 and links to the rest; Pull requests, Assets, the activity feed and the wiki all page from the server. Tested with 10,000 tickets and 20,000 assets: the page loads 131 tickets, and each page of results comes back in about 0.1 s.

Each project keeps its board in `<project>/.cto-team/board.db`, a SQLite database (Node's built-in `node:sqlite`, Node 22.13 or newer; still no dependencies). Changes write single rows, the page receives only what changed, and the full history of every ticket is kept. Document bytes live as content-addressed files in `.cto-team/blobs/`. A `board.json` from older versions is imported automatically on first start.

### Remote access (Cloudflare Tunnel + Access)

The board can be reached from anywhere behind a Cloudflare login:

1. `cloudflared tunnel login`, then `cloudflared tunnel create cto-team` and `cloudflared tunnel route dns cto-team board.example.com`.
2. In Cloudflare Zero Trust, add a self-hosted Access application for `board.example.com` with a policy allowing your email, and copy its **Application Audience (AUD) tag**.
3. `node board.mjs remote --hostname board.example.com --team-domain <team>.cloudflareaccess.com --aud <AUD> --tunnel cto-team`

The board server then runs the tunnel itself and checks the Cloudflare Access token on every remote request, so a request without a valid login is refused even if it reaches the tunnel. Until the AUD is set, remote requests are refused. Stopping the board, starting PM terminals and changing remote settings only work on the computer itself.

It is a zero-dependency Node server bound to `127.0.0.1` that rejects cross-origin and foreign-host requests. Each project keeps its own board in `<project>/.cto-team/`, which is added to `.git/info/exclude` automatically.

### On your network

`board.mjs start --host 0.0.0.0` makes the board reachable from other devices on your network. Start prints one link per network address with a token in it. Open it once on a phone or laptop and it signs that browser in with a cookie, then drops the token from the address. Without the token, devices get 401. Devices on the network act as the CTO, like the Cloudflare tunnel: they can't stop the board, open terminals or change remote access. The token lives in `.cto-team/network-token`: delete it and restart to sign every device out. `start --host 127.0.0.1` makes the board local-only again.

### Mockups (Nano Banana 3 via OpenRouter)

The designer generates its mockups as images: `board.mjs mockup <ticket> "<screen, state, copy>" --ref current-screen.png` sends the prompt and screenshots of the current product to `google/gemini-nano-banana-3` on OpenRouter, saves the PNG under `.cto-team/mockups/`, and attaches it to the ticket. It needs an OpenRouter key in `OPENROUTER_API_KEY` or `OPEN_ROUTER_API_KEY`, from the environment or the project's `.env`. `--model` picks another OpenRouter image model; without a key the designer falls back to annotated screenshots.

## Install

Requires [Claude Code](https://claude.com/claude-code) and Node.js 18+.

**Option A: as a plugin**

```
/plugin marketplace add padampaddy/claude-cto-team
/plugin install cto-team@claude-cto-team
```

**Option B: copy into `~/.claude`** (the skill goes in `~/.claude/skills/cto-team`, the five agents in `~/.claude/agents/`)

```bash
git clone https://github.com/padampaddy/claude-cto-team && cd claude-cto-team
./install.sh            # macOS / Linux / Git Bash
# or, in PowerShell:
.\install.ps1
```

Restart Claude Code (or start a new session) so it loads the skill and agents.

## Use

In any project, in a Claude Code session on **Opus** (the PM role is designed for it):

```
/cto-team
```

or just say *"start the CTO team"*. The PM starts the board, opens it, and reports what it sees. Then add tickets on the board (press **N**), or tell the PM in chat. The PM picks them up immediately: when it has nothing to do, it blocks on a long-poll that wakes it the moment you add a ticket, answer a question or leave a note.

### What a ticket goes through

| Type | Pipeline |
|---|---|
| feature | PM triage → researcher (if evidence matters) → architect ∥ designer → developer → QA → PM acceptance |
| bug | PM triage → developer (failing test first) → QA → PM acceptance |
| research | PM triage → researcher → PM synthesis |
| chore | PM triage → developer → light QA |

A ticket is **done** only when QA's report proves each acceptance criterion with evidence, the PM has read the diff, the project's own checks pass, and the deliverables are attached. The PM then pushes the `team/<id>-<slug>` branch and opens a pull request with what changed, why, how each criterion was verified, and any data changes. Nothing is merged or deployed without you.

The team follows your repository's own rules: every agent reads `CLAUDE.md` / `AGENTS.md` and the module docs for what it touches, and the PM quotes the relevant rules in every brief.

## The board CLI

The PM and agents drive the board with `skills/cto-team/scripts/board.mjs`, which you can use too:

```bash
node board.mjs start | stop | url | ls | report | show T-3 | inbox | wait
node board.mjs create "Add CSV export" --priority P1 --as cto
node board.mjs help
```

## Layout

```
.claude-plugin/          plugin + marketplace manifests
skills/cto-team/
  SKILL.md               the Product Manager's playbook (orchestration, escalation bar, definition of done)
  agents/                the five specialist agents (model, tools, standards, reporting protocol)
  scripts/server.mjs     board server (HTTP + SSE + long-poll), zero dependencies
  scripts/board.mjs      board CLI
  ui/index.html          the board UI
install.sh, install.ps1  copy the skill and agents into ~/.claude
```

## License

MIT
