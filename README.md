# pi-web-subagent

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
- **Progress display**: Chain step/agent/completed progress, message counts, role breakdowns, grouped tool counts, and latest running activity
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
- Status icon (✓/✗/⏳/?), agent name, and consistent status badges across single, chain, and parallel children; agent source is shown in single-agent headers
- Chain progress: current step of the configured total, current agent, and completed count
- Per-child and aggregate message counts (`3 msgs`, distinct from `turns` in usage stats) and compact grouped tool counts (`tools: read×2, grep×1`)
- Latest running activity for active children (pending/starting/waiting/waiting for tool results, requested/executing tool calls, or the latest assistant text), with active history calls annotated `[requested]`/`[executing]`
- Last 5-10 items (tool calls and text; history limits are unchanged)
- Usage stats where applicable: `3 turns ↑input ↓output RcacheRead WcacheWrite $cost ctx:contextTokens model`

**Expanded view** (Ctrl+O):
- Full task text
- Expanded message role breakdown (`3 msgs (1 user, 1 assistant, 1 tool result)`) and grouped tool counts, both per child and in aggregate
- Running activity for children that are still pending or running, including while parallel tasks stream
- All tool calls with formatted arguments
- Final output rendered as Markdown
- Per-task usage (for chain/parallel)

**Progress display examples**:
```text
# Collapsed chain with step 2 of 3 running (totalSteps from the chain definition)
⏳ chain Step 2/3: planner (running) · 1/3 completed · 7 msgs · tools: read×2, grep×2

─── Step 1/3: scout ✓ · 5 msgs · tools: read×1, grep×1
...
─── Step 2/3: planner ⏳ [running] · 2 msgs · tools: read×1, grep×1
Activity: executing read×1 · requested grep×1
→ read ~/repo/src/auth.ts:1-40 [executing]
→ grep /session/ in src [requested]

# Collapsed failed or aborted chain
✗ chain Step 2/3: planner (failed) · 1/3 completed · 7 msgs · tools: read×2, grep×2
✗ chain Step 2/3: planner (aborted) · 1/3 completed · 2 msgs ...

# Expanded aggregate and per-child breakdowns
⏳ chain Step 2/3: planner (running) · 1/3 completed
7 msgs (2 user, 3 assistant, 2 tool results) · tools: read×2, grep×2
─── Step 1/3: scout ✓
5 msgs (1 user, 2 assistant, 2 tool results) · tools: read×1, grep×1

# Running activity states
Activity: pending                   # child is queued and has not started
Activity: starting                  # process started, no finalized message yet
Activity: waiting for model         # tool result/user message received, next response pending
Activity: waiting for tool results  # tool_execution_end seen, finalized toolResult message pending
Activity: requested $ ...           # assistant requested a call not visible in history, no execution start seen
Activity: executing $ ...           # call not visible in history, matched its tool_execution_start by id
```

**Progress data rules**:
- Message counts use `messages.length` (captured user, assistant, and tool-result messages from `message_end`) and stay distinct from `usage.turns` (assistant turns). Message counts are always shown; usage stats (including turns) are rendered where available: per child in single mode, per child and total in expanded chain/parallel views, as a total in collapsed chain mode, and as a total in collapsed parallel mode once no task is still pending or running.
- Tool counts group assistant `toolCall` blocks by tool name. Tool result content is never shown or counted as activity.
- Outstanding tool calls are matched to `toolResult` messages by tool call ID, so completed calls are not shown as running and duplicate call IDs are counted once (though full tool-call history still shows every display item). Tool state is isolated per child.
- Activity is derived from finalized `message_end` messages; thinking blocks, whitespace-only text, and raw tool results are ignored. `tool_execution_start`/`tool_execution_end` events only refine activity state: start marks an outstanding call `executing`, end removes it from requested/executing activity while its finalized `toolResult` message is still pending, and the result message marks it complete for activity. Execution end and receipt of the tool-result message are separate events and can be separated by a meaningful interval; during that interval only ended calls show `waiting for tool results`.
- Activity text is deduplicated against the visible history window using the same collapsed text previews (last 10 items in single mode, last 5 per child in chain/parallel), and against rendered final output in expanded view. When a call's arguments are already visible in history, activity uses compact `tool×count` labels and the history line carries `[executing]`/`[requested]`; calls outside the visible window still show their formatted arguments in activity.
- Chain details store `totalSteps` from the configured chain length, so running, failed, and aborted chains show the current step out of the full total. Legacy details without `totalSteps` fall back to the number of known results.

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

- Output truncated to last 10 items in collapsed view (expand to see all); parallel/chain collapsed views keep the last 5 items per child
- Single and chain output is capped at 50 KB/2,000 lines; full results remain in tool details
- Parallel output keeps a separate 50 KB budget per task, allowing up to roughly 400 KB across eight tasks
- Child usage is displayed in tool details but is not added to the calling session's usage totals
- Agents are snapshotted from each task's effective cwd when the tool invocation starts; relative task cwd values resolve from the session cwd
- Parallel mode limited to 8 tasks, 4 concurrent
- Progress activity is based on finalized `message_end` messages, not streaming token deltas, so it updates per completed message rather than per token; thinking and raw tool output are intentionally excluded
- Tool counts count assistant tool-call requests by name, not execution outcomes. An outstanding request is matched to a tool result by ID; without `tool_execution_start` metadata it is shown as `requested` rather than `executing`. A call whose execution ended but whose finalized tool result has not arrived is not shown as requested or executing; it is counted as an unfinished request until the result arrives or the run ends
- Legacy persisted details without `totalSteps` can only show the steps known from `results`; a chain that stopped early in an older version cannot recover its original total from details alone. Legacy child results without a recognizable status derive `completed`/`failed`/`aborted` from exit, signal, and error evidence when possible, otherwise render with a neutral `unknown` icon and badge
