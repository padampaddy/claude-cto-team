# Copy the cto-team skill and its five agents into ~/.claude (or $env:CLAUDE_CONFIG_DIR).
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$dest = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
New-Item -ItemType Directory -Force (Join-Path $dest 'skills'), (Join-Path $dest 'agents') | Out-Null
$skill = Join-Path $dest 'skills\cto-team'
if (Test-Path $skill) { Remove-Item -Recurse -Force $skill }
Copy-Item -Recurse (Join-Path $here 'skills\cto-team') $skill
Copy-Item (Join-Path $here 'skills\cto-team\agents\cto-team-*.md') (Join-Path $dest 'agents')
Write-Host "Installed the cto-team skill to $skill and 5 agents to $(Join-Path $dest 'agents')."
Write-Host 'Start a new Claude Code session (on Opus) and run /cto-team.'
