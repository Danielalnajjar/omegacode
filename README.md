![omegacode](omega-logos/header.png)

# omegacode

[![CI](https://github.com/SawyerHood/omegacode/actions/workflows/ci.yml/badge.svg)](https://github.com/SawyerHood/omegacode/actions/workflows/ci.yml)

An **agent-agnostic implementation of Claude Code's Workflows**. omegacode runs JavaScript workflow
files that orchestrate fleets of coding agents with a small deterministic DSL — `agent()` /
`parallel()` / `pipeline()` / `phase()` — and the workers are pluggable: the same workflow can
drive **Claude Code**, **Codex**, **OpenCode**, **pi**, **Grok**, and **Muse** in a single run.

## Install

```bash
bun add -g omegacode
omegacode install-skill
```

`install-skill` teaches your agents how to author and run workflows by linking
`~/.claude/skills/omegacode` (Claude Code) and `~/.agents/skills/omegacode` (Codex and other agents)
to the installed package's `skill/` directory, so upgrading the package upgrades the skill; run it
from a global install, not a temporary `npx` copy. It replaces an earlier copy that holds only
omegacode's SKILL.md (or nothing) and refuses a directory holding anything else. Pass `--claude` or `--agents`
to link just one.

You'll need Node 20+ and at least one worker installed: `codex` (the default provider), `claude`,
`opencode` (≥ 1.16.2), `pi` (≥ 0.79.1, `bun add -g @earendil-works/pi-coding-agent`),
`grok` (≥ 0.2.112), `muse` (≥ 1.3.0), or `cursor-agent` (see Cursor ACP workers below). Run
`omegacode doctor` to check — it flags binaries below the minimum versions, which the workers
refuse at runtime.

> **Note on opencode/pi sandboxing:** neither CLI can enforce a confined sandbox, so omegacode
> accepts them **only** with an explicit `sandbox: "danger-full-access"` (per call or via
> `--sandbox`). The default `read-only` sandbox is rejected with an error naming the remedy —
> a deliberate fail-closed choice. Model strings pass through verbatim to the backend (e.g.
> `agent("…", { provider: "opencode", model: "openrouter/anthropic/claude-sonnet-4.5", sandbox: "danger-full-access" })`).

> **Note on Grok:** Grok maps all three OmegaCode sandbox modes onto its OS sandbox profiles. That sandbox hides gh's keychain login, so sandboxed Grok calls receive the caller's `gh auth token` as `GH_TOKEN`.
> Its one-shot subprocess cannot surface approval prompts, so calls use `approval: "never"`
> (the default). Structured output resumes the working session for a tool-less formatting turn.

## Use it

With the skill installed, just ask your agent:

> use omegacode to adversarially review this PR with both claude code and codex

It will author a workflow — finders fan out in parallel, a cross-provider skeptic pass tries to
refute each finding, a synthesizer merges what survives — then run it and report back. Runs are
journaled and resumable, and `omegacode serve` opens a live dashboard of every agent as it works.
When the Codex provider is used, the provider-side Codex worker threads are started as ephemeral
threads so they do not persist as normal Codex Desktop sidebar sessions; OmegaCode's own run
directory remains the durable record. Each provider thread releases its MCP processes when its
agent ends, while the app-server stays available for sibling agents.

## What a workflow looks like

```js
export const meta = { name: "adversarial-review", description: "find bugs, cross-examine them" }
// FINDINGS and VERDICT are plain JSON Schemas, elided here

phase("Find")
const findings = await parallel(
  ["correctness", "security", "performance"].map((lens) => () =>
    agent(`Review the diff through the ${lens} lens. List concrete issues.`, { schema: FINDINGS })),
)

phase("Verify")
return await pipeline(
  findings.filter(Boolean).flatMap((f) => f.issues),
  (issue) => agent(`Try to refute: ${issue.desc}`, { provider: "claude-code", model: models.fable, schema: VERDICT }),
)
```

Plain JavaScript, no imports — the DSL is injected. Each `agent()` spawns a real Codex, Claude
Code, OpenCode, pi, Grok, Muse, Cursor, or Antigravity agent; omit `provider`/`model` to inherit whatever the run was started with
(`--provider --model`, default `codex`), or pin them per call when you want cross-provider
diversity. Provider and model are **both-or-neither** at every site (per-call, meta defaults,
CLI flags): a lone `provider:` or `model:` is rejected, so a model meant for one provider can
never silently ride another provider's call.

### Model catalog (`models`)

Workflow files read pinned model IDs through the injected `models` global (owned by `src/dsl/models.ts`) instead of hardcoding provider strings, and CLI `--model models.<key>` resolves the same catalog:

| Provider | Constants | Notes |
| --- | --- | --- |
| `codex` | `models.astra`, `models.terra`, `models.luna` | Codex CLI (`gpt-*`) |
| `claude-code` | `models.opus`, `models.fable`, `models.sonnet` | Combine with `claudeProfile` for Subscription Picker profiles |
| `grok` | `models.grok`, `models.grokBuildFast` | Grok CLI (`grok`) |
| `acp-cursor` | `models.grok` | Cursor ACP (`cursor-agent acp`) |
| `muse` | `models.museEmber`, `models.museWonderFull`, `models.museWonderFullContributor`, `models.museSpark` | `museWonderFull` dispatches as contributor on Pro (`contributor_mode_enabled`) and Linux hub (`muse-hub`) |
| `acp-antigravity` | `models.geminiNeon`, `models.geminiHelium`, `models.geminiHydrogen`, `models.geminiCarbon`, `models.geminiOrchestratorNeon` | Antigravity ACP (`agy acp`) |

Provider-native options stay deliberately provider-specific:
- Claude Code: `claudeAgent` selects a user-level custom agent. OmegaCode loads only the user
  setting source for that call; ordinary calls continue to load no settings sources.
- Claude Code: a `read-only` agent's shell commands run in an OS sandbox (bubblewrap on Linux, Seatbelt
  on macOS): any program may run, the disk is read-only except a `$TMPDIR` emptied after each command,
  and there is no network. A plain `gh` read, alone or piped into readers such as `jq`, still reaches
  GitHub. On a host that cannot start the sandbox only plain read commands run. Such an agent calls no
  MCP tool unless the call names it: `claudeMcpTools: ["mcp__btca__ask"]`, exact names only.
- Antigravity: every `read-only` agent is limited by default to its `cwd` (OmegaCode launches `agy`
  with a hook that makes it ask before every tool call, and refuses any path that resolves elsewhere).
  `antigravityReadRoots: ["/abs/folder"]` adds extra absolute paths it may read, and
  `antigravityAllow: ["git" | "web"]` explicitly opens read-only `git` in the repository or web search/fetch.
- Grok: `grokAgent` selects a user-level agent by name (for example `"librarian"`), loading
  its prompt, tools, disallowed tools, and MCP servers. Isolated Grok runs reject this option.
- Claude Code: on macOS, a call without `claudeProfile` launches through
  `~/.local/libexec/claude-with-executor-mcp` when that launcher is installed. It is the launcher
  BB's Claude routes run and a profile's launcher chains to, so Claude workers reach Executor
  unless the run sets an explicit executable. Isolated calls keep the SDK default and no MCP servers.
- Claude Code: a call without `claudeProfile` gets an account from Subscription Picker, and a run's calls
  take turns over the accounts with room. A login in the environment (outside a BB thread, also
  `CLAUDE_CONFIG_DIR`) is used instead.
- Claude Code: `claudeProfile` selects a stable Subscription Picker profile ID for a new direct
  Agent SDK call. Resolve names with `bb subscription resolve-omega --reference ... --json`, persist
  only `profileId`, and never use an `acp-sub-*` route. At runtime the strict resolver also returns
  `configDir` and `claudeCodeExecutable`; OmegaCode binds both to that call without changing the
  parent process. A run resolves each profile once and shares the result across its local lanes
  (a lane on another machine resolves on that machine for its turn), and it retries a resolver
  timeout twice, after 1 s and 2 s, for the same profile. The profile joins cache identity so it can accompany `claudeAgent`; the named
  agent then loads from the selected home. The viewer shows that profile's authored subscription
  name, not the stable id.
- Claude Code: `claudeFallback: "<profileId>"` (or an ordered array), beside `claudeProfile`, names the
  accounts that take the call over when it hits its time limit or its account's usage or rate limit.
  The next worker starts in the same checkout with the stopped one's commits, a commit of what it had
  left uncommitted, and a handover text before the prompt; it gets a full new time limit. No other
  failure switches accounts. See "Another account takes over" in `omegacode guide`.
- Codex: `codexChildRole` verifies an exact native child role and completed turn without saving
  the provider threads. With Codex collaboration v2, pass `fork_turns: "none"` to `spawn_agent`
  and include the necessary context in the child message; there is no saved history to inherit.
  `codexWebSearch` is `"disabled"`, `"cached"`, or `"live"`, and `codexNetworkAccess` controls
  network access inside read-only/workspace-write sandboxes.
  `codexPermissions` selects a non-empty named permission profile in the caller-owned Codex
  configuration (Codex 0.153.4+). It replaces legacy sandbox fields on thread and every turn;
  the profile owns filesystem and network policy, so it cannot accompany `codexNetworkAccess`.
  Keep `sandbox` aligned with the profile: it still governs OmegaCode approval/write bookkeeping,
  not the named profile’s actual permissions. Omitting `codexPermissions` preserves legacy behavior.
  Integrations can require `omegacode capabilities --json` to return
  `{ "schemaVersion": 1, "codexPermissions": true }` before preparing credentials or running.
  This static check reports OmegaCode bridge support; it does not probe the installed Codex or profile.
  These options affect resume identity and are rejected when paired with another provider.
- Codex: `codexMcpServers: ["btca"]` enables named MCP servers from the agent cwd's Codex config for one
  thread; `codexPlugins: ["build-ios-apps@openai-curated"]` enables only the listed installed
  plugins for one thread and switches every other installed plugin off there. Plugin ids come
  from the host's inventory across every configured marketplace (`codex plugin marketplace list
  --json`, then `codex plugin list --marketplace <name> --json`), and differ between hosts.
  `computer-use@openai-bundled` also enables the `node_repl` server it runs through, and a plugin
  whose manifest hooks call an MCP server (`browser@openai-bundled` calls `node_repl`) enables that
  server. Unknown names, names containing `.` (Codex request overrides cannot address them), a hook
  server missing from that cwd's MCP inventory, unlisted remote plugins, and plugins whose manifest
  declares apps fail before `thread/start`: Codex's remote-plugin gate replaces the host's local
  curated plugins. `video-tool@openai-curated-remote` is the listed remote plugin: it turns on only
  the Video Understanding ChatGPT app (`get_metadata`, `video_view`) by enabling Codex apps with every
  app off by default and that one app on; the plugin's own skill does not load. The worker fails with
  `plugin_unavailable` before its first turn when Codex lists no tools for that app on the host (Codex
  not signed in with ChatGPT, or the account lacks the app). Without these options every MCP server and the process-spawning
  plugin/app/browser features are off; web search and image generation keep their host settings.
  Execution profiles keep their dedicated app-server boundary: MCP names must be
  profile-allowlisted, and plugins are rejected.
- Codex's `workflow-research-v1` execution profile exposes only `btca`, `executor_research`,
  and `grok_search`. It explicitly disables the full `executor` server and fails before
  worker launch if any allowlisted server is absent from the host inventory. Its app-server
  starts without `EXECUTOR_API_KEY`, so the worker's shell never holds the full-access Executor
  key; `executor_research` signs in with OAuth to a research-only connection.

## CLI

```
omegacode run <file.workflow.js | name>   # run a workflow (auto-starts the live viewer)
omegacode serve                           # read-only dashboard over all runs
omegacode run <name> --resume <runId>     # resume — replays completed agents (same file & args), re-runs unfinished
omegacode run <name> --detach --json      # launch in background and print run metadata immediately
omegacode status <runId> --json           # read native status from events.jsonl + heartbeat
omegacode wait <runId> --json             # wait for terminal native JSON
omegacode skip <runId> <label|index>      # end one agent; its agent() returns null, the rest go on
omegacode stop <runId>                    # end the whole run; returns once it is over
omegacode doctor                          # check all provider binaries + minimum versions
omegacode guide                           # print the full authoring guide
```

`run` also accepts saved workflow names. Ten built-ins ship with the package:
`deep-research`, `code-review`, four paired Codex/Claude workflows (`multi-provider-review`,
`bake-off`, `provider-debate`, `second-opinion`), and four parameterized multi-provider
workflows accepting JSON `--args` (`cross-family-review`, `finder-verifier`,
`fanout-audit`, `premise-check`). Try `omegacode run deep-research --args '"your
question"'`, or `omegacode workflows` to list them. See `omegacode guide` for the
complete authoring reference.

### Agent time limits and failures

Every started `agent()` call has a two-hour wall-clock limit across provider preparation,
backoff retries, and the corrective structured-output retry. Set `--agent-timeout-ms N`
for a run (`0` disables it); the value is journaled and inherited when a resume omits
the flag. On expiry OmegaCode aborts that provider call and raises non-retryable
`AgentError` code `agent_timeout`, naming the limit, unless the call's `claudeFallback` names another
Claude account to take over. Parallel and pipeline siblings
continue, and the failed agent is recorded in the journal, transcript, and events.
Run cancellation remains a distinct interruption.

An `agent()` call turned down before its worker starts, for example for an option its provider does not
support, counts as a failed agent. `run`, `status` and `wait` say how many were refused and why (`refused` in
their JSON). A run whose every agent was refused is `failed` and exits 1.

A run that returned its result but lost an agent on the way (failed or refused) ends as `incomplete`, not
`completed`, and exits 3, or 1 when no agent finished. Its result is printed and saved as usual, and
`--resume` runs only the lost agents again.

`omegacode skip <runId> <label|index>`, run on the machine that owns the run, ends one
agent: its processes stop (allow about ten seconds), its `agent()` returns null, and nothing retries it, including a
later `--resume`. Its edits are kept on its branch or worktree, as a failed agent's are. It
names a started agent; a queued one can be skipped once it starts.

`omegacode stop <runId>`, run on the machine that owns the run, ends the whole run as Ctrl-C does: its
agents are aborted, their commits and edits are kept, and the thread VMs it created are released. It
returns once the run is recorded as `interrupted` (exit 0), which can take a few minutes with remote agents; a run that has
already ended, or was killed, returns with the status it has. It sends no signal, so it cannot hit another process.
`--resume` continues a stopped run.

Claude Code also has a 30-minute no-message watchdog on its SDK query stream,
matching the Codex and Grok silence guards. It aborts the query and raises
`AgentError` code `turn_stalled`, naming the silence interval; each incoming SDK
message resets the interval. On any provider, a stalled agent is retried from the start
only if it is read-only or has reported no tool use; otherwise it fails and its edits stay. The programmatic `ClaudeWorker` option
`stallTimeoutMs` overrides it (`0` disables it). The wall-clock limit still applies
when messages keep arriving.

### Cursor ACP workers

```js
return await agent("Find the primary source for this claim and cite it.", {
  provider: "acp-cursor",
  model: models.grok,
  effort: "medium",
  sandbox: "read-only",
})
```

For run defaults, pass `--provider acp-cursor --model models.grok --effort medium` (CLI `--model` resolves `models.<family>` against `src/dsl/models.ts`, or accepts an exact model id).
The worker uses `cursor-agent acp` (protocol fixture pinned to CLI
`2026.11.19-f005e9d`; override the executable with `CURSOR_AGENT_BIN`). It
requires an explicit model and effort advertised by the connected Cursor
catalog. A missing or unconfirmed selection fails before the prompt. It
does not substitute model variants or call another provider.

Only Cursor's read-only Ask mode and unattended `approval: "never"` are
supported; `maxTurns` is not supported. The client approves Cursor's native web search and fetch once
per request, rejects other tool approvals, and provides no client filesystem,
terminal, or MCP tools. Ask mode is enforced by Cursor, not an OS sandbox.
Project CLI settings are disabled. Cursor can run native MCP and hooks outside
ACP approvals, so OmegaCode checks the launch home and applicable
machine-managed paths without reading or modifying config files. It refuses
native extensions on those paths and private-inference overrides. Use an
account without Cursor team-managed hooks; ACP cannot disable them.
A workspace (or its git root) that checks in `.cursor/mcp.json`,
`.cursor/hooks.json` or `.claude/settings{,.local}.json` is not refused:
Cursor runs in a scratch directory that links every entry of the workspace
except `.git`, `.cursor` and `.claude`, so it reads the same files and loads
none of that configuration. A workspace without those files is used as it is.

Each attempt keeps Cursor's session and model selection in private scratch
state. On persistent macOS and Linux hosts, only the Cursor subprocess uses
that scratch home. macOS links only the existing standard login keychain
file, when present. Linux retains the native absolute XDG config root (or the
original home's `.config`) for login; Cursor's own CLI config and data still
point to scratch. Marked Linux thread VMs keep the managed launcher's
original home, and other platforms retain the original-home check.
The CLI uses its existing host login or an inherited `CURSOR_API_KEY`;
OmegaCode does not authenticate or pass through `CURSOR_AUTH_TOKEN`, which
would write to the login store. Missing authentication is `auth_required`.
Cursor can stream backend errors as assistant text. OmegaCode verifies an
internal completion marker before publishing the answer and removes it from
the returned text. The normal schema validation and corrective retry apply to
JSON answers. The ACP prompt has a 30-minute request deadline in addition
to the workflow's agent timeout. Cursor does not report per-turn token usage
on this wire.

### Antigravity ACP workers

```js
return await agent("Review this diff for correctness risks.", {
  provider: "acp-antigravity",
  model: models.geminiNeon,
  effort: "high",
  sandbox: "read-only",
})
```

For run defaults, pass `--provider acp-antigravity --model models.geminiNeon --effort medium` (or pass an exact model id).
The worker uses `agy acp` (minimum CLI `1.5.13`, enforced at runtime with `provider_outdated`; override the executable with `AGY_BIN`)
and sets `AGY_CLI_DISABLE_AUTO_UPDATE=1` on every invocation. Agents must never run `agy`
from a shell with a terminal: OmegaCode always spawns `agy` without a TTY.

Supported models include every Antigravity routing model (`models.geminiNeon`,
`models.geminiHelium`, `models.geminiHydrogen`, `models.geminiCarbon`, `models.geminiOrchestratorNeon`) plus any exact
suffixed wire variant advertised by `agy acp`. Effort accepts `low`, `medium`, `high`,
and `xhigh` when advertised (e.g., `models.geminiCarbon` advertises `low|medium|high` only and
rejects `xhigh`). Unsuffixed models with no `thought_level` selector (such as
`models.geminiOrchestratorNeon`) accept omitted effort or neutral `medium`, and reject explicit
`low`, `high`, or `xhigh`.

Sandbox enforcement fails closed on permission requests and file paths: `read-only` maps to
ACP mode `default` with a hook overlay (`gemini-dirs-ask-v1`) that makes `agy` ask before every
tool call, confining reads and plain shell readers (`ls`, `find`, `fd`, `rg`, `grep`, `cat`, etc.)
to `cwd` (plus any `antigravityReadRoots`) including through symlinks and `..`, with no `git`, web
search, subagents, or MCP unless opened via `antigravityAllow: ["git"]` or `["web"]`.
`workspace-write` maps to `accept-edits` (enforcing `cwd` containment on file tools including
`~` expansion, rejecting `$HOME`/`${HOME}`/`~user` and symlink escapes, plus best-effort
outside-`cwd` Bash write detection without an OS sandbox), and `danger-full-access` alone
maps to `auto`. When multiple signed-in profiles exist (`default` under `~/.gemini` and extras
under `~/.gemini-profiles/<label>`), OmegaCode selects the profile with the most `/usage`
headroom, keeps a stable per-profile `--gemini-dir` under
`$OMEGACODE_HOME/antigravity/gemini-dirs-v1/<profile>` (or `gemini-dirs-ask-v1/<profile>` for
`read-only`) to preserve the prompt prefix cache,
and falls back to another profile before side effects begin. Background commands that outlive
`end_turn` are tracked until completion before continuing the session.

### Muse workers

Muse uses the existing CLI login and one `muse exec --json` process per attempt. Select `provider: "muse"` together with a catalog model such as `models.museEmber`, `models.museWonderFull` (or `models.museWonderFullContributor`), or `models.museSpark`. Effort values pass through unchanged; `maxTurns` sets the model-step limit. Read-only selects the private `omegacode-read-only` permission profile: shell reads remain enabled, direct writes are denied, and the OS sandbox enforces read-only filesystem and restricted network access; full access is explicit; workspace-write is rejected because confinement failed the spike. Per-run private settings remove MCP servers and symlink authentication without copying credentials. `museExecutionProfile: "workflow-research-v1"` instead keeps `btca`, `executor_research`, and `grok_search` from the caller's Muse settings, re-enables them, and expands `${VAR}` in their `headers` and `env` (Muse itself does not); a missing server or unset variable fails with `invalid_config` before launch. The worker starts without `EXECUTOR_API_KEY`, as Codex research workers do. Under read-only it also enables shell network (writes stay denied) and passes `gh auth token` as `GH_TOKEN`, since the sandbox hides gh's keychain login. This is the Muse librarian route: native Muse subagents stay unavailable because the workspace is untrusted. Token usage is reported from the session log; subscription cost remains unpriced (`costUsd: 0`). Muse’s sandbox denies the per-user cache, so read-only Muse workers cannot compile Swift or Clang projects; Node and Python test runs worked in live product runs. Each child gets `TBH_STREAM_IDLE_TIMEOUT_SECS` and `TBH_STREAM_FIRST_EVENT_TIMEOUT_SECS` of 3600 so max reasoning is not killed by Muse's 180s silent-stream default; OmegaCode's stdout stall watchdog uses the same one-hour bound. Set either variable to override. Schema calls always pass `exec --output-schema` (meta provider, terminal text). A remaining Ajv miss still runs one low-effort extraction exec of that answer; the runtime's full-task schema retry is last-resort. `MUSE_BIN` overrides the executable. Run `pnpm verify:muse-smoke -- --bin /path/to/muse` for the opt-in real-binary smoke; ordinary tests use fakes.
