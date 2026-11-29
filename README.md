# pi-web-subagents

Subagent tool as a [Pi](https://pi.dev) package: delegate tasks to specialized
subagents with isolated context windows. Works in the Pi TUI **and** in
[pi-web](https://github.com/jmfederico/pi-web) sessions (see
[pi-web compatibility](#pi-web-compatibility)).

Based on the `subagent` example extension shipped with Pi 1.7.0
(`packages/coding-agent/examples/extensions/subagent`), packaged for reuse and
patched so child `pi` processes resolve to the real CLI inside pi-web.

## Features

- **Isolated context**: Each subagent runs in a separate `pi` process
- **Streaming output**: See tool calls and progress as they happen
- **Parallel streaming**: All parallel tasks stream updates simultaneously
- **Markdown rendering**: Final output rendered with proper formatting (expanded view)
- **Usage display**: Shows turns, tokens, cost, and context usage inside each subagent result
- **Abort support**: Ctrl+C propagates to kill subagent processes

## Structure

```
pi-web-subagents/
├── package.json         # Pi package manifest (peerDependencies on host packages)
├── tsconfig.json        # Editor/typecheck support only — no build step
├── extensions/
│   └── subagent/
│       ├── index.ts     # The extension (entry point)
│       ├── agents.ts    # Agent discovery logic
│       └── agents/      # Sample agent definitions (copy to ~/.pi/agent/agents)
│           ├── scout.md         # Fast recon, returns compressed context
│           ├── planner.md       # Creates implementation plans
│           ├── reviewer.md      # Code review
│           └── worker.md        # General-purpose (full capabilities)
└── prompts/             # Workflow presets (prompt templates)
    ├── implement.md     # scout -> planner -> worker
    ├── scout-and-plan.md    # scout -> planner (no implementation)
    └── implement-and-review.md  # worker -> reviewer -> worker
```

## Installation

Install the package from git or a local checkout:

```bash
# From git (pin a tag/commit for stability)
pi install git:github.com/kairibu/pi-web-subagents

# Or from a local checkout
pi install ./pi-web-subagents
```

The extension and workflow prompts are discovered from the conventional
`extensions/` and `prompts/` directories.

Agent definitions are *not* package resources: copy (or symlink) the sample
agents into the user agent directory so `agentScope: "user"` (the default) can
find them:

```bash
mkdir -p ~/.pi/agent/agents
for f in extensions/subagent/agents/*.md; do
  ln -sf "$(pwd)/$f" ~/.pi/agent/agents/$(basename "$f")
done
```

## Security Model

This tool executes a separate `pi` subprocess with a delegated system prompt and tool/model configuration.

**Project-local agents** (`.pi/agents/*.md`) are repo-controlled prompts that can instruct the model to read files, run bash commands, etc.

**Default behavior:** Only loads **user-level agents** from `~/.pi/agent/agents`.

To enable project-local agents, pass `agentScope: "both"` (or `"project"`). Only do this for repositories you trust.

When running interactively, the tool prompts for confirmation before running project-local agents unless the session trust context reports trusted and the agents come from that session project's `.pi/agents` directory. Agents loaded from another task `cwd` still require confirmation. Set `confirmProjectAgents: false` to disable confirmation.

## Usage

### Single agent
```
Use scout to find all authentication code
```

### Parallel execution
```
Run 2 scouts in parallel: one to find models, one to find providers
```

### Chained workflow
```
Use a chain: first have scout find the read tool, then have planner suggest improvements
```

### Workflow prompts
```
/implement add Redis caching to the session store
/scout-and-plan refactor auth to support OAuth
/implement-and-review add input validation to API endpoints
```

## Tool Modes

| Mode | Parameter | Description |
|------|-----------|-------------|
| Single | `{ agent, task }` | One agent, one task |
| Parallel | `{ tasks: [...] }` | Multiple agents run concurrently (max 8, 4 concurrent) |
| Chain | `{ chain: [...] }` | Sequential with `{previous}` placeholder |

## Output Display

**Collapsed view** (default):
- Status icon (✓/✗/⏳) and agent name
- Last 5-10 items (tool calls and text)
- Usage stats: `3 turns ↑input ↓output RcacheRead WcacheWrite $cost ctx:contextTokens model`

**Expanded view** (Ctrl+O):
- Full task text
- All tool calls with formatted arguments
- Final output rendered as Markdown
- Per-task usage (for chain/parallel)

**Parallel mode streaming**:
- Shows all tasks with live status (⏳ running, ✓ done, ✗ failed)
- Updates as each task makes progress
- Distinguishes pending, running, completed, failed, and aborted tasks
- Returns each completed task summary to the parent model with its own 50 KB limit
- Returns failure diagnostics from stderr/error messages when a child exits before producing output

**Tool call formatting** (mimics built-in tools):
- `$ command` for bash
- `read ~/path:1-10` for read
- `grep /pattern/ in ~/path` for grep
- etc.

## Agent Definitions

Agents are markdown files with YAML frontmatter:

```markdown
---
name: my-agent
description: What this agent does
tools: read, grep, find, ls
model: claude-haiku-4-5
---

System prompt for the agent goes here.
```

When `model` is omitted, the subagent inherits the dispatching session's active model and thinking level.

**Locations:**
- `~/.pi/agent/agents/*.md` - User-level (with `agentScope: "user"` or `"both"`)
- `.pi/agents/*.md` - Project-level (only with `agentScope: "project"` or `"both"`)

Project agents override user agents with the same name when `agentScope: "both"`.

## Sample Agents

| Agent | Purpose | Model | Tools |
|-------|---------|-------|-------|
| `scout` | Fast codebase recon | Haiku | read, grep, find, ls, bash |
| `planner` | Implementation plans | Sonnet | read, grep, find, ls |
| `reviewer` | Code review | Sonnet | read, grep, find, ls, bash |
| `worker` | General-purpose | Sonnet | (all default) |

## Workflow Prompts

| Prompt | Flow |
|--------|------|
| `/implement <query>` | scout → planner → worker |
| `/scout-and-plan <query>` | scout → planner |
| `/implement-and-review <query>` | worker → reviewer → worker |

## pi-web compatibility

**Problem.** The stock `subagent` example delegates by spawning a separate
`pi` CLI process (`--mode json -p --no-session`). It locates that CLI with the
heuristic *"`process.argv[1]` is a real file ⇒ the current process is the pi
CLI ⇒ re-run it"*. That holds in the Pi TUI (`argv[1]` is the pi CLI bundle,
`dist/bundle/cli.js`). In pi-web, sessions run **in-process inside the session
daemon**, so `argv[1]` is `.../pi-web/dist/server/sessiond.js` — also a real
file. The extension therefore spawns a *second session daemon* as the
"subagent". The child inherits the same data directory, hits the live daemon's
state-ownership marker, waits out the ~15 s grace window, and exits with:

```
SessiondStateOwnershipConflictError: another pi-web session daemon already owns this state
```

Symptom: every subagent call hangs ~15–17 s, then fails with that message.

**Fix.** `getPiInvocation()` in `extensions/subagent/index.ts` now checks
`PI_WEB_PI_PACKAGE_DIR` *before* the `argv[1]` heuristic. pi-web sets that
variable for agent processes to the managed `@earendil-works/pi-coding-agent`
package directory, so the extension runs the real CLI:

```ts
const piPackageDir = process.env["PI_WEB_PI_PACKAGE_DIR"];
if (piPackageDir) {
  const cliJs = path.join(piPackageDir, "dist", "bundle", "cli.js");
  if (fs.existsSync(cliJs)) {
    return { command: process.execPath, args: [cliJs, ...args] };
  }
}
```

The `fs.existsSync` guard is important: when the variable is unset (plain Pi
TUI, dev runs) or the file is missing, control falls through to the original
heuristics, so TUI behavior is unchanged. This keeps the patch generic and
upstream-friendly — it keys on the documented env var, not on any
repo-specific path.

Background and reproduction steps: `notes/subagent-extension-pi-web.md` in the
`opendoor` research workspace (a separate checkout alongside this repo, not
part of this package).

**Testing in pi-web:** open a *fresh* session after installing/updating the
package (extensions load per session). No daemon restart required, though a
restart is the safe option.

## Error Handling

- **Exit code != 0 or signal termination**: Tool returns an error with preserved stderr/output
- **Spawn errors**: Tool returns the spawn diagnostic
- **stopReason "error"**: LLM error is propagated with its error message
- **Abort**: Ctrl+C sends SIGTERM, escalates to SIGKILL after five seconds if needed, and preserves partial details/usage
- **Chain mode**: Stops at the first failing step and reports which step failed

## Limitations

- Output truncated to last 10 items in collapsed view (expand to see all)
- Single and chain output is capped at 50 KB/2,000 lines; full results remain in tool details
- Parallel output keeps a separate 50 KB budget per task, allowing up to roughly 400 KB across eight tasks
- Child usage is displayed in tool details but is not added to the calling session's usage totals
- Agents are snapshotted from each task's effective cwd when the tool invocation starts; relative task cwd values resolve from the session cwd
- Parallel mode limited to 8 tasks, 4 concurrent
