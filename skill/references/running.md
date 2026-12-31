# CLI commands, run results and limits

## CLI commands

```
omegacode run <file.workflow.js | name> [--args '<json>' | --args-file <f>]
                                       [--provider codex|claude-code|opencode|pi|grok|muse|acp-cursor|acp-antigravity --model m] [--effort e]
                                       [--sandbox read-only|workspace-write|danger-full-access] [--cwd dir]
                                       [--concurrency N] [--agent-timeout-ms N] [--budget N]
                                       [--codex-thread-start-concurrency <N>]
                                       [--resume <runId>] [--fake] [--json] [--detach] [--open]
omegacode status <runId> [--json]             Read native status from events.jsonl + heartbeat
omegacode wait <runId> [--json] [--poll-ms N] [--timeout-ms N] [--stale-debounce-ms N]   Wait for terminal native status
omegacode skip <runId> <label|index> [--json] End one agent of a live run; its agent() returns null
omegacode stop <runId> [--json] [--timeout-ms N]   End a run: abort its agents, keep their work, release its instaboxes; returns once it is over
omegacode serve [--port 4123] [--host h]      Live read-only web viewer of all runs
omegacode runs [--prune --keep <N>]           List runs (or prune old ones)
omegacode workflows [--json]                  List saved/named workflows (project, user, builtin)
omegacode save <file.workflow.js> [--project] [--force]   Save a workflow under its meta.name
omegacode validate <file.workflow.js | name>  Check meta and compile the body without running
omegacode doctor                              Check provider availability, versions, and data dir
omegacode install-skill [--claude] [--agents] Link agent skill dirs to this package's skill
```

`--fake` runs with a fake worker (no real agents) for a fast smoke test. Foreground `run --json` prints terminal `{runId, status, agentCounts, refused, agents, url, result, error}` JSON after completion; `agents` lists each agent's `index`, `label`, `state`, and, where it has them, `machine`, `branch`, `worktree` (the checkout kept with its uncommitted edits) and `error`. A call turned down before its worker starts (an option its provider does not support, a provider this machine cannot launch) is listed in `refused` with its label and reason and counted in `agentCounts.failed`; when no other agent ran, the run is `failed` and exits 1, otherwise it goes on. A run that returned its result but had a failed or refused agent ends as `incomplete`, not `completed`, and exits 3 (1 when no agent finished): the result is printed and saved, `lost` and `refused` name the agents, and unless the workflow handled the failure their results are null. With the original workflow and args, `--resume` retries failures and runs any unmatched calls (see [Resume](../SKILL.md#resume)). `run --detach --json` prints launch JSON after spawning (on resume, only after the new attempt starts): `runId`, `runDir`, `logPath`, `url`, `statusCommand`, `waitCommand`; use `omegacode wait <runId> --json` for terminal detached JSON and `omegacode status <runId> --json` for native lifecycle state. The viewer (`serve` / `run --open`, and auto-started by `run`) reads `~/.omegacode/runs` and shows a run list, a live phase/agent tree, and a per-agent chat-feed drilldown; it streams via SSE and never executes anything.

For high-fanout Codex runs, OmegaCode starts a fresh lean stdio app-server per OmegaCode run. It disables every MCP server in a project-neutral inventory at launch and project-only servers per thread, along with process-spawning plugin/app/browser features; web search and image generation keep their host behavior. An agent opts into its own thread's tools with `codexMcpServers` or `codexPlugins` (see `references/providers.md`). A named execution profile keeps its stricter MCP allowlist and rejects plugins. Thread creation is separately gated at 16 concurrent starts by default; tune with `--codex-thread-start-concurrency <N>`.

## Limits

On a machine enrolled with BB, each agent's memory is booked in BB's host-admission ledger before it starts, by what an agent of its provider really uses, and freed when it ends or its process dies; an agent waits, and the run log says so, only while the machine is short of memory. `bb host-admission status` lists the bookings. Elsewhere nothing is booked, so lower N on a small machine.

When an agent's two-hour time limit runs out:

Expiry aborts only that provider call and raises non-retryable `AgentError` code `agent_timeout` with the limit in its message, unless `claudeFallback` names an account to take over. Parallel/pipeline siblings continue; run cancellation remains `AgentInterrupted`. Claude Code also aborts an SDK query after 30 minutes without a message and raises `AgentError` code `turn_stalled` with the silence interval in its message; messages reset that watchdog. On any provider, a `turn_stalled` agent is retried from the start only if it is read-only or has reported no tool use (OpenCode and Muse report a tool call only when it finishes); otherwise it fails and its edits stay where they are. Programmatic `ClaudeWorker({ stallTimeoutMs: N })` changes the watchdog, and `0` disables it.

## Schema answers in a second turn

A codex, grok, opencode, pi or muse agent answers first and converts that answer to the schema in a second turn; the finished answer is saved at `agents/<index>.answer.md` in the run directory before that turn. From then on only the conversion is repeated, also on `--resume`, and an agent whose conversion fails for good names the file in its error. To have a resume do the agent's work again, delete the file.
