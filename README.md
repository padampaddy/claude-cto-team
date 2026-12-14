# CTO Team — an AI product-engineering team on a kanban board, for Claude Code

You are the **CTO**. You add tickets to a live local kanban board, and an autonomous team takes them over:

| Role | Model | What they do |
|---|---|---|
| **Product Manager** (the orchestrator) | Opus | Triage, scope, acceptance criteria, staffing, acceptance. The only one who talks to you. |
| **Market Researcher** | Sonnet | Competitors, market sizing, user and demand evidence, pricing, build-vs-buy. Sourced. |
| **Systems Architect** | Opus | Design docs and ADRs grounded in your codebase, failure modes, file-level test-first plans. |
| **UI/UX Designer** | Sonnet | Flows, every screen state, real copy, WCAG 2.2 AA, self-contained HTML mockups. |
| **Senior Full-Stack Developer** | Sonnet | Test-first implementation on a ticket branch in an isolated git worktree. |
| **QA Engineer** | Sonnet | Independent verification against acceptance criteria, with evidence, plus regression tests. |

Every code ticket ends as a **pull request** on GitHub, tracked live on the board (state, checks, size, review). Merging stays your call.

Low-level design is the team's job: the architect designs, the PM approves, and each decision is logged with its reason. You're asked to **review** only a design or PR that makes a **data change** (schema, migrations, access policies, backfills, production data) or a **significant change** (new service or vendor, public API or contract, auth, billing or tenancy, cross-module architecture, anything hard to reverse, or a very large change), with Approve / Request changes buttons. You're asked a **question** only about money, security or legal exposure, strategy, missing access, or a ticket stuck after three failed QA rounds.

## The board

`http://127.0.0.1:4747`, updating live. Two views:

**Overview** answers four questions at a glance:
- **What has shipped?** A pull requests section with each PR's state, checks, size and review, refreshed from GitHub every minute (needs the `gh` CLI signed in).
- **What needs me?** The headline says it ("One decision needs you"), and the PM's questions sit at the top, each with context, options, the PM's recommendation and a note box. Pick an option and send.
- **Where is each ticket?** Every ticket in progress shows a six-stage track (Queued, Plan, Design, Build, Test, Done): finished stages filled, skipped stages dashed, and the current stage filling with its progress. Next to it: who is on it right now, how long it has been in this stage, and the latest update in their words.
- **Who is doing what?** A team panel with every member's live status and current ticket, and an activity feed of everything that happens, in plain sentences.

Below that are the queue (highest priority first) and finished work with its one-line result.

**Board** is the classic kanban, one column per stage, with tickets that need you marked in place.

Open any ticket for its full journey (who worked each stage and for how long), the decisions the team made, acceptance criteria, deliverables previewed inline (research, design docs, mockups, QA reports), the activity history, and a box for leaving a note to the PM. Press **N** for a new ticket, **/** to search. Works in light and dark mode, and on a phone.

It is a zero-dependency Node server bound to `127.0.0.1` that rejects cross-origin and foreign-host requests. Each project keeps its own board in `<project>/.cto-team/`, which is added to `.git/info/exclude` automatically.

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
