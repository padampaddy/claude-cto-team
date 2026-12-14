#!/usr/bin/env sh
# Copy the cto-team skill and its five agents into ~/.claude (or $CLAUDE_CONFIG_DIR).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
DEST=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
mkdir -p "$DEST/skills" "$DEST/agents"
rm -rf "$DEST/skills/cto-team"
cp -R "$HERE/skills/cto-team" "$DEST/skills/cto-team"
cp "$HERE"/skills/cto-team/agents/cto-team-*.md "$DEST/agents/"
echo "Installed the cto-team skill to $DEST/skills/cto-team and 5 agents to $DEST/agents."
echo "Start a new Claude Code session (on Opus) and run /cto-team."
