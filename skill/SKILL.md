---
name: omegacode
description: Author and run multi-agent workflows with the `omegacode` CLI — JavaScript files that orchestrate Codex and Claude Code agents deterministically via agent()/parallel()/pipeline()/phase(). Use when a task is big enough to decompose and run in parallel, when you want independent perspectives and adversarial checks before committing, or when the work is too large for one context (broad audits, migrations, multi-source research, exhaustive reviews). Covers the file shape, the DSL, mixing providers, structured output, worktree isolation, determinism, resume, the live viewer, and every CLI command.
metadata:
  type: reference
---

# omegacode

For workflow authoring, load `building-dynamic-workflows` if it is not already loaded
(`~/.agents/skills/building-dynamic-workflows/SKILL.md`) for outcome, lane,
handoff, and completion design. This reference owns the OmegaCode API and
execution lifecycle. If the authoring skill is unavailable, derive each stage's
contribution and downstream consumer from the requested outcome before using the
runtime patterns below.

Run a workflow file that orchestrates multiple agents deterministically. `omegacode run <file.workflow.js>` executes the file; it persists to `~/.omegacode/runs/<id>/` and prints a runId. Use `omegacode serve` (or `run --open`) to watch live progress. Each `agent()` call spawns a real **Codex** or **Claude Code** agent — you pick the provider per call. Codex provider worker threads are started as ephemeral Codex threads, so the durable audit trail is the OmegaCode run directory, not normal Codex Desktop sidebar sessions.

A workflow structures work across many agents — to be comprehensive (decompose and cover in parallel), to be confident (independent perspectives and adversarial checks before committing), or to take on scale one context can't hold (migrations, audits, broad sweeps). The file is where you encode that structure: what fans out, what verifies, what synthesizes.

When you write one, the right move is often **hybrid**: scout first (list the files, find the channels, scope the diff) to discover the work-list, then write a workflow to pipeline over it. You don't need to know the shape before the *task* — only before the *orchestration step*.

Common single-phase workflows you can chain across runs:
- **Understand** — parallel readers over relevant subsystems → structured map
- **Design** — judge panel of N independent approaches → scored synthesis
- **Review** — dimensions → find → adversarially verify (example below)
- **Research** — multi-modal sweep → deep-read → synthesize
- **Migrate** — discover sites → transform each (worktree isolation) → verify

These are stage shapes, not a requirement to launch separate runs. Keep dependent
phases in one workflow when runtime boundaries permit; otherwise carry the scope,
accepted results, and next-stage inputs across explicit bounded handoffs. Routine
continuation belongs to the execution design, not repeated manual reconstruction.

Every script must begin with `export const meta = {...}`:
```js
export const meta = {
  name: 'find-flaky-tests',
  description: 'Find flaky tests and propose fixes',   // one-line summary
  phases: [                                            // one entry per phase() call
    { title: 'Scan', detail: 'grep test logs for retries' },
    { title: 'Fix', detail: 'one agent per flaky test' },
  ],
}
// script body starts here — use agent()/parallel()/pipeline()/phase()/log()
phase('Scan')
const flaky = await agent('grep CI logs for retry markers', { schema: FLAKY_SCHEMA })
// ...
```

The `meta` object must be a PURE LITERAL — no variables, function calls, spreads, or template interpolation. Required fields: `name`, `description`. Optional: `phases`, `machines`. Use the SAME phase titles in meta.phases as in phase() calls — titles are matched exactly; a phase() call with no matching meta entry just gets its own progress group.

Script body hooks:
- agent(prompt: string, opts?: {provider?: 'codex' | 'claude-code' | 'opencode' | 'pi' | 'grok' | 'muse' | 'acp-cursor' | 'acp-antigravity', model?: string, effort?: string, schema?: object, label?: string, sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access', cwd?: string, instructions?: string, maxTurns?: number, worktree?: boolean | string, machine?: string, branches?: string[], key?: string, claudeAgent?: string, grokAgent?: string, claudeProfile?: string, claudeFallback?: string | string[], claudeMcpTools?: string[], codexChildRole?: string, codexWebSearch?: 'disabled' | 'cached' | 'live', codexNetworkAccess?: boolean, codexMcpServers?: string[], codexPlugins?: string[], museExecutionProfile?: 'workflow-research-v1'}): Promise<any> — spawn an agent. Without schema, returns its final text as a string. With schema (a JSON Schema), the agent is forced to return JSON matching it and agent() returns the validated object — no parsing needed. Returns null if someone ends the agent with `omegacode skip <runId> <label|index>` (filter with .filter(Boolean)); that is a decision to stop it, so do not launch it again. opts.provider / opts.model: **default to omitting both** — the agent inherits the provider and model the workflow is being run with (set by `--provider`/`--model`, default `codex`), which is almost always correct. Only set them when the user explicitly asks for a specific provider/model, or you're highly confident a particular step needs a different one — and then set them **together**: provider and model are both-or-neither (a lone `provider:` or lone `model:` is an error, so a model meant for one provider can never silently ride a different provider's call). `claudeAgent` selects a user-level Claude Code agent. `grokAgent` selects a user-level Grok agent by name; isolated Grok runs reject it. `claudeProfile` selects a stable Subscription Picker profile for a new direct Claude SDK call; resolve human references first with `bb subscription resolve-omega`, persist only the returned `profileId`, and never substitute a BB ACP provider route. It joins resume/cache identity so it can accompany `claudeAgent`; the named agent then loads from the selected home. `claudeFallback` names the profile, or ordered profiles, that take the call over at its time limit or its account's usage limit (see Another account takes over). The `codex*` options configure Codex native child-role proof, web search, sandbox network access, and the MCP servers and plugins one agent's thread gets (see Codex tools per stage). `museExecutionProfile: 'workflow-research-v1'` gives a Muse call the librarian research servers (see the Muse section). Provider-native options are rejected on other providers and participate in resume keys. opts.label overrides the display label. opts.sandbox defaults to `read-only`; Codex read-only/workspace-write network is off unless `codexNetworkAccess: true`. opts.worktree: true runs the agent in a fresh git worktree, where a `read-only` sandbox becomes `workspace-write` and `danger-full-access` stays — EXPENSIVE (setup + disk per agent), use ONLY when agents mutate files in parallel and would otherwise conflict; the worktree is auto-removed if unchanged. opts.machine runs the agent on another BB machine, and opts.branches names the local branches it needs there (see Running agents on other machines). opts.key is a stable resume pin that survives prompt-wording/reordering edits.
- pipeline(items, stage1, stage2, ...): Promise<any[]> — run each item through all stages independently, NO barrier between stages. Item A can be in stage 3 while item B is still in stage 1. This is the DEFAULT for multi-stage work. Wall-clock = slowest single-item chain, not sum-of-slowest-per-stage. Every stage callback receives (prevResult, originalItem, index) — use originalItem/index in later stages to label work without threading context through stage 1's return value. A stage that throws drops that item to `null` and skips its remaining stages.
- parallel(thunks: Array<() => Promise<any>>): Promise<any[]> — run tasks concurrently. This is a BARRIER: awaits all thunks before returning. A thunk that throws (or whose agent errors) resolves to `null` in the result array — the call itself never rejects, so `.filter(Boolean)` before using the results. Use ONLY when you genuinely need all results together.
- parallelSettled(thunks: Array<() => Promise<any>>): Promise<Array<{ok: true, value: any} | {ok: false, error: string}>> — `parallel()` that says why a task failed instead of returning `null`. Use it when the script acts on or reports failures.
- log(message: string): void — emit a progress message to the user (shown as a narrator line above the progress tree)
- phase(title: string): void — start a new phase; subsequent agent() calls are grouped under this title in the progress display
- args: any — the value passed via `--args '<json>'` / `--args-file <f>`, verbatim (undefined if not provided). Use this to parameterize a workflow — e.g. pass a research question, target path, or config object.
- budget: {total: number|null, spent(): number, remaining(): number} — the run's output-token target, set with `--budget N`. `budget.total` is null if no target was set. `budget.spent()` returns output tokens spent this run. `budget.remaining()` returns `max(0, total - spent())`, or `Infinity` if no target. The target is a HARD ceiling, not advisory: once `spent()` reaches `total`, further `agent()` calls throw. Use for dynamic loops: `while (budget.total && budget.remaining() > 50_000) { ... }`, or static scaling: `const FLEET = budget.total ? Math.floor(budget.total / 100_000) : 5`.
- gitDiff({ target?, maxInlineBytes?, listAllFiles? }): Promise<{ kind, label, fingerprint, files, fileCount, additions, deletions, bytes, diff, diffFile }> — resolves a review target (ref range, commit, path; omitted = current branch vs the default branch plus uncommitted changes) with git in the host process. `fingerprint` identifies the patch or tracked path state for replay. `files` lists up to 300 paths unless `listAllFiles: true`. `diff` holds the whole patch up to the inline cap (120000 bytes); past it `diff` is null and `diffFile` is the absolute path of a file inside the repository's git metadata. Throws, failing the run, when the target does not resolve or the change is empty. Use it instead of telling an agent to run git: Cursor read-only reviewers have no terminal.
- now(): number / random(): number — journal-seeded deterministic time/RNG. Use these instead of `Date.now()`/`Math.random()` (which throw — see below).
- models — the current model id of each routing family owned by the installed omegacode version (`src/dsl/models.ts`). Write `model: models.<key>` rather than retyping an id (CLI `--model models.<key>` resolves the same catalog), so a workflow follows the next model move without an edit:
  - Codex (`provider: 'codex'`): `models.astra`, `models.terra`, `models.luna`
  - Claude Code (`provider: 'claude-code'`): `models.opus`, `models.fable`, `models.sonnet` (combine with `claudeProfile` for Subscription Picker profiles)
  - Grok (`provider: 'grok'`): `models.grok`, `models.grokBuildFast`
  - Cursor (`provider: 'acp-cursor'`): `models.grok`
  - Muse (`provider: 'muse'`): `models.museEmber`, `models.museWonderFull`, `models.museWonderFullContributor`, `models.museSpark` (Wonder Full dispatches as contributor on Pro via `contributor_mode_enabled` and on Linux via `muse-hub`)
  - Antigravity (`provider: 'acp-antigravity'`): `models.geminiNeon`, `models.geminiHydrogen`, `models.geminiCarbon`, `models.geminiOrchestratorNeon`

Agents are told their final text IS the return value (not a human-facing message), so they return raw data. For structured output, use the schema option — validation happens at the worker layer and the agent retries once on a mismatch. A codex, grok, opencode, pi or muse agent answers first and converts that answer to the schema in a second turn; the finished answer is saved at `agents/<index>.answer.md` in the run directory before that turn. From then on only the conversion is repeated, also on `--resume`, and an agent whose conversion fails for good names the file in its error. To have a resume do the agent's work again, delete the file.

## Providers

Every agent() runs under a provider/model. **By default, do NOT set `provider` or `model` per agent** — each agent inherits the provider/model the workflow is being run with (`--provider` / `--model`, default `codex`), which is almost always what you want. Most workflows (including the canonical example and the patterns above) omit them entirely. Pin them only when the user explicitly asks for a specific provider/model, or you're confident a particular step needs a different one.

**Provider and model are both-or-neither** — at every site (per-call opts, `meta.defaultProvider`/`defaultModel`, `--provider`/`--model`): set both, or omit both to inherit the run defaults. A lone `provider:` (or lone `model:`) is rejected before the agent spawns. This exists because a lone provider override used to inherit the run-default model — a model belonging to a *different* provider. When you pin a provider, name the model explicitly, through the injected `models` global for the families it covers (e.g. `{ provider: "codex", model: models.astra }`, `{ provider: "claude-code", model: models.fable }`). `omegacode doctor` shows which providers are installed/authed.

Available providers:
- **codex** (OpenAI) — the default. `opts.effort` tunes reasoning depth: `"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "persistent"`. `"persistent"` (models.astra only) keeps the turn working toward a verified result under Codex's long-running turn budget, so give it a task with a clear stopping point. `"ultra"` is intentionally not exposed because OmegaCode already owns orchestration and must not trigger a nested automatic fleet. Requires the `codex` CLI authenticated (ChatGPT login); its built-in tools (incl. hosted image generation) come from that auth, and it ignores `OPENAI_API_KEY`. Native structured output via a free-form working turn then a schema-constrained extraction turn.
- **claude-code** (Anthropic) — via the Claude Agent SDK; requires the `claude` CLI / SDK available. `opts.effort` accepts `"low" | "medium" | "high" | "xhigh" | "max"` (`max` is Opus-tier; the model silently downgrades unsupported levels). Structured output is delivered on the final result only (intermediate messages stay free-form). Without a `claudeProfile`, Subscription Picker chooses an account for each call, and a run's calls take turns over the accounts that have room; a login set in the environment (or, outside a BB thread, `CLAUDE_CONFIG_DIR`) is used instead. For an explicitly named Max account, resolve it at authoring time with `bb subscription resolve-omega --reference <name-or-email> --json`, then set the returned stable `profileId` as `claudeProfile` on that call. This remains a direct SDK call with call-local `CLAUDE_CONFIG_DIR`; it never traverses BB ACP. Combine it with `claudeAgent` when the worker needs that home's named agent, skills, or MCP roster. A `read-only` Claude agent may run any shell command, but in an OS sandbox: nothing outside `$TMPDIR` can be written and there is no network, except for a plain `gh` read (alone or piped into `jq`, `head`, `grep`). It can call no MCP tool unless you name each one: `claudeMcpTools: ["mcp__btca__ask", "mcp__executor__search"]`. Name only tools that read, because the sandbox does not cover them.
- **opencode** (OpenCode CLI ≥ 1.16.2) — spawn-per-call subprocess backend. `model` is an open `provider/model` string routed by opencode (e.g. `"openrouter/anthropic/claude-sonnet-4.5"`), required whenever `provider: "opencode"` is set (both-or-neither). **Requires `sandbox: "danger-full-access"`** — opencode has no enforceable confinement, so the default `read-only` sandbox is rejected with an actionable error. `effort` maps directly to OpenCode's provider-specific `--variant` flag. `maxTurns` is rejected. Structured output via a silent extraction turn that reuses the working session.
- **pi** (`@earendil-works/pi-coding-agent` ≥ 0.79.1) — spawn-per-call subprocess backend. `model` is an open pi model reference (e.g. `"openrouter/moonshotai/kimi-k2.6"`). **Requires `sandbox: "danger-full-access"`** — pi's tool allowlists are not OS confinement, so `read-only`/`workspace-write` are rejected. `effort` maps onto pi's full thinking range (`none`→off … `max`→xhigh); `maxTurns` is rejected. Structured output via a silent tool-less extraction turn.
- **grok** (xAI Grok CLI ≥ 0.2.112) — spawn-per-call `grok --prompt-file`. `model` is a Grok catalog id (`models.grok` or `models.grokBuildFast`). Honors every `sandbox` mode (`read-only` → `--sandbox read-only`, `workspace-write` → `--sandbox workspace`, `danger-full-access` → `--sandbox off`). Every headless Grok call also gets `--always-approve` — Omega cannot answer permission prompts, and plan mode cancels the turn after ~30s. `effort` maps onto the Grok menu (`none`/`minimal`→`low`, `max`/`ultra`→`xhigh`) for both `models.grok` and `models.grokBuildFast`. `maxTurns` maps to `--max-turns`. Nested Grok subagents are disabled. The OS sandbox hides gh's keychain login, so sandboxed calls (not `danger-full-access`) get the caller's `gh auth token` as `GH_TOKEN` unless `GH_TOKEN`/`GITHUB_TOKEN` is already set; without it gh runs anonymously (401 on search, anonymous rate limit). Structured output via a silent resume extraction turn — do not put `--json-schema` on the tool-using pass. `serviceTier` is rejected. Override the binary with `GROK_BIN`.
- **muse** (Muse CLI ≥ 1.3.0) — spawn-per-call `muse exec --json` (set `model: models.museEmber`, `models.museWonderFull`, `models.museWonderFullContributor`, or `models.museSpark`; Pro uses `contributor_mode_enabled` and Linux hosts route Wonder Full to contributor via `muse-hub`). Supports `read-only` and `danger-full-access`, not `workspace-write`; effort passes through unchanged and usage is unreported. Override the binary with `MUSE_BIN`. See the Muse section below.
- **acp-cursor** (Cursor CLI) — unattended read-only research in Ask mode. For Grok through Cursor, set `{ provider: "acp-cursor", model: models.grok, effort: "medium", sandbox: "read-only" }`. The connected Cursor catalog must advertise the exact model and effort. Use existing Cursor CLI authentication without Cursor team-managed hooks, in a launch home and workspace without native MCP, hooks, or private-inference config. `CURSOR_AGENT_BIN` overrides the executable.
- **acp-antigravity** (Antigravity CLI `agy acp` ≥ 1.5.13) — supports `models.geminiNeon`, `models.geminiHydrogen`, `models.geminiCarbon`, and `models.geminiOrchestratorNeon` (plus advertised effort variants `low | medium | high | xhigh`; unsuffixed no-variant models accept omitted/`medium` only and fail closed on other efforts). Maps `read-only` to `default`, `workspace-write` to `accept-edits` (strict file `cwd` containment; Claude-parity best-effort Bash confinement without an OS sandbox), and `danger-full-access` alone to `auto`. Keeps a stable per-profile `--gemini-dir`, disables auto-updates (`AGY_CLI_DISABLE_AUTO_UPDATE=1`), selects/falls back across signed-in profiles before side effects, and waits for background commands past `end_turn`. Every `read-only` call is confined by default to `cwd` (with a hook that makes `agy` ask before every tool call): it gets `read_file` and plain `ls`/`find`/`fd`/`rg`/`grep`/`cat`-style commands whose paths resolve inside `cwd` (including through links and `..`), with no `git`, web search, subagents, or MCP. Pass `antigravityReadRoots: ["/abs/folder", "/abs/file"]` (absolute, `read-only` only, no `worktree`) to add extra readable paths, and `antigravityAllow: ["git" | "web"]` to open read-only `git` in the repository or web search/HTTP(S) fetch. A refused call costs a turn and the run stops after 8 refusals; a call that ran without asking fails the run. Agents never run `agy` from a shell with a terminal. Override with `AGY_BIN`.

(`opts.effort` is a single union — `"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "persistent"` — and each worker maps only unsupported levels: `minimal`→`low` on claude, `max`→`xhigh` on pi, and Codex-only `persistent`→`xhigh` on claude, pi and grok, as `ultra` does. Codex and opencode pass `max` through.)

codex, claude-code, and grok honor every `sandbox` mode (read-only by default); **opencode and pi are full-access-only** — every call on them needs an explicit `sandbox: "danger-full-access"` (per call or via `--sandbox`), a deliberate fail-closed choice because neither CLI can honestly enforce confinement. All providers honor `cwd`; `worktree: true` isolates parallel file edits regardless of provider. Outdated opencode/pi/grok/muse/acp-antigravity binaries are refused at runtime (`provider_outdated`); `omegacode doctor` flags them up front.

### Codex tools per stage

A Codex agent starts with no MCP servers and no plugins. It has the built-in shell, file, web search, and image tools and nothing else unless its `agent()` call asks for more. Give each stage only the tools it uses:

- `codexMcpServers: ["name", ...]` turns on MCP servers from that agent's cwd's Codex config for its thread, including trusted project-only servers. Run `codex -c features.plugins=false mcp list --json` from the agent cwd to list accepted names; plain `codex mcp list --json` also reports servers that plugins provide, which `codexMcpServers` cannot select; select those through `codexPlugins`.
- `codexPlugins: ["plugin@marketplace", ...]` turns on installed plugins for that thread and keeps every other plugin off. Take ids from this host's plugin inventory: `codex plugin marketplace list --json` names the marketplaces, and `codex plugin list --marketplace <name> --json` lists each one's installed plugins (plain `codex plugin list --json` can omit whole marketplaces). Ids differ between hosts, so read them there rather than copying one: on one host `build-ios-apps@openai-curated` is installed, on another it is missing. A plugin also gets the MCP servers it runs through: `computer-use@openai-bundled` gets `node_repl`, and a plugin whose manifest hooks call an MCP server, such as `browser@openai-bundled` calling `node_repl`, gets that server.
- A name that is not in the agent cwd's inventory fails that agent before its thread starts. So does a project-only server name containing `.`, a plugin whose hooks call a server missing from that MCP list, a remote plugin (`@openai-curated-remote`), and a plugin whose manifest declares apps, such as `vercel@openai-curated` or `linear@openai-curated`: turning on apps for one agent would give it every app connected to the ChatGPT account. Plugins that bring skills or MCP servers, such as `build-ios-apps@openai-curated`, work. Both options are Codex-only and part of the resume key.
- Under `codexExecutionProfile`, `codexMcpServers` may name only the profile's allowlisted servers, and `codexPlugins` is an error.

Every server or plugin an agent names starts its own processes for that agent before its first turn, so a 25-way `parallel()` that names a plugin starts 25 copies of it. That is the reason agents get nothing by default. Each agent's copies stop when that agent ends, so running tool stages one after another holds one copy at a time.

Some tools are exclusive: the screen (computer use), a simulator, and an open Paper or Pencil document. Two agents on one of these click over each other or edit the same document, so only one agent may hold each at a time. Parallel Xcode agents are safe only when each prompt names its own simulator and build output path. Otherwise run the stages that use an exclusive tool in sequence, with `await` in a `for` loop rather than `parallel()` or `pipeline()`, and keep the other stages parallel:

```js
// Copy stages need no tools.
const copy = await parallel(PAGES.map(page => () => agent(`Write the hero copy for ${page}`)))
// One agent at a time drives the simulator.
const qa = []
for (const page of PAGES) {
  qa.push(await agent(`Open ${page} in the iOS simulator and report layout bugs`, {
    codexPlugins: ["build-ios-apps@openai-curated"],
  }))
}
// A research stage names only the MCP server it queries.
const docs = await agent("Check the current Next.js caching docs for this change", { codexMcpServers: ["btca"] })
```

**Dynamic Opus** covers Opus work launched by a Fable lead inside BB when the owner has not named a subscription, or by any lead when the owner says dynamic Opus.

For a direct OmegaCode workflow, run `bb subscription resolve-omega --auto --job opus --json` while authoring, before writing the Opus calls, and write the returned `.profileId` as the `claudeProfile` value on every Claude Opus `agent()` call, as for a named account. If the run defaults are Claude Opus, `agent(prompt, { claudeProfile: "<profileId>" })` is enough; otherwise set `provider: "claude-code"` and `model: models.opus` together on each call. Do not pass the id through `--args` or `--args-file`: run args are journaled verbatim, while `claudeProfile` is kept out of journals and transcripts. A `--resume` reruns the same file and keeps its pick; resolve again only when authoring a new workflow. `claudeProfile` binds the stable profile id to the direct Claude SDK call; never persist a label, email, or config path, and never substitute a BB ACP provider route. A subscription the owner names always wins.

Exit 4 means route the work to Codex instead. Exit 3, or any other nonzero exit, means tell the owner "I can't check the subscriptions right now: <message>" and then route the work to Codex. Routing to Codex here means writing those calls without `provider: "claude-code"`, an Opus `model`, or `claudeProfile`. Never answer a picker failure by choosing a profile yourself with `--reference` or `--profile-id`.

**Another account takes over.** Give a long Claude call one fallback profile id, or an ordered list, beside its `claudeProfile`; do not hand-write the retry:
```js
await agent("Build the seating area. Commit as you go.", {
  provider: "claude-code", model: models.opus, worktree: true,
  claudeProfile: "<profileId>", claudeFallback: ["<second profileId>", "<third profileId>"],
})
```
- *When.* The call moves to the next profile when it hits its time limit (`agent_timeout`), or when its Claude account reports a usage limit (5-hour, weekly, credits) or a rate limit that outlasted the ordinary retries. Any other failure is the task's own and never switches: an error, a turn cap, a schema miss, a stalled turn, a lost machine, `omegacode skip`, a run abort. It also does not switch once `--budget` is spent, or when the stopped worker's work could not be saved or a local worker has not ended after 20 seconds: the call then fails with its own error, the log says why, and the checkout stays.
- *What the next worker gets.* The same model, effort, sandbox and checkout, and a handover text before the prompt: why the earlier worker stopped, its commits, the `omegacode: uncommitted changes` commit made from what it left uncommitted, and the instruction to carry on where that work is sound. Ask long workers to commit as they go.
- *Time.* Each worker gets the full `--agent-timeout-ms` again, so a call can take (1 + fallbacks) times the limit. The stopped worker gets 8 seconds to end first; then every process still working in its checkout without a terminal is killed, such as a command or dev server it started.
- *Without a `worktree` or `machine`* there is no commit to hand over, and OmegaCode makes none, because the directory may hold the user's or other agents' changes. The edits stay in the files and the text says to look there. A command the stopped worker started may go on running there. Prefer `worktree: true` for a call with fallbacks.
- *Committed work is kept.* Each handover holds the stopped worker's last commit on `refs/omegacode/handover/<runId>-<index>/<n>`. The ref goes when the finished branch contains it; if the next worker dropped those commits, it stays and the log names it.
- *Every account used up.* The call fails with the last limit's error, and its branch, worktree and refs stay.
- *Resume.* A finished call replays. An unfinished one starts again at its `claudeProfile` with the whole list, in the work it left, with the same handover text; without `claudeFallback` it gets the task again in a new checkout, on top of what its branch already has. A worktree Git cannot read any more is set aside, not deleted. `claudeFallback` is not part of the resume key.
- *What you see.* A log line per handover, a line under the agent in the viewer and the new prompt in its transcript, and a `handover` record in `events.jsonl` with that worker's account name, usage, duration and commit. The call's own usage is the total of all its workers; for a worker stopped by its time limit it is a lower bound, often with no cost.
- Every named profile gets the sign-in check before the agent starts, so an expired fallback login stops the run then, not hours later. `claudeFallback` needs `claudeProfile` and refuses a repeated profile.
- *Proof.* Live on 2026-12-23, a worker that committed one file, left another uncommitted and was stopped; its replacement finished both without redoing either: a time limit in a local worktree (`wf_21878943ffaf`) and on a `small` instabox (`wf_af2f8c70783e`), and a simulated usage limit locally (`wf_c4f55e190b3c`). Fake-tested only: a usage limit on another machine, resume, and more than one fallback.

Governed Omega skills own their profile bindings and failure handling; follow those skills when launching their workflows rather than replacing their binding with this direct `agent()` recipe.

The default case — omit provider, so fan-out and synthesis run on whatever provider the workflow was invoked with:
```js
const findings = await parallel(AREAS.map(area => () =>
  agent(`Inspect ${area} and list concrete issues.`, { schema: FINDINGS_SCHEMA })))   // inherits the run's provider
const report = await agent(`Synthesize into a prioritized report:\n${JSON.stringify(findings.filter(Boolean), null, 2)}`)
return report
```
Pin a provider only when you mean to — e.g. a deliberate cross-provider verify pass (propose on the run's provider, refute on a different one) when the user has asked for that diversity:
```js
const verified = await pipeline(
  suspects,
  s => agent(`Is this a real bug? ${s.desc}`, { schema: VERDICT }),                          // run's provider
  (v, s) => agent(`Try to REFUTE that ${s.desc} is a bug; default to refuted if unsure.`,
    { provider: "claude-code", model: models.fable, schema: VERDICT }).then(r => ({ ...s, real: v.real && !r.refuted })))
```

Scripts are plain JavaScript, NOT TypeScript — type annotations (`: string[]`), interfaces, and generics fail to parse. The script body runs in an async context — use await directly. Standard JS built-ins (JSON, Math, Array, etc.) are available — EXCEPT `Date.now()`/`Math.random()`/argless `new Date()`, which throw (they would break resume) and are rejected by a submit-time lint; use the injected `now()`/`random()` instead, or pass timestamps in via `args`. No filesystem, network, or relative import/require in the workflow body (the agents do the I/O).

DEFAULT TO pipeline(). Only reach for a barrier (parallel between stages) when you genuinely need ALL prior-stage results together.

A barrier is correct ONLY when stage N needs cross-item context from all of stage N-1:
- Dedup/merge across the full result set before expensive downstream work
- Early-exit if the total count is zero ("0 bugs found → skip verification entirely")
- Stage N's prompt references "the other findings" for comparison

A barrier is NOT justified by:
- "I need to flatten/map/filter first" — do it inside a pipeline stage: pipeline(items, stageA, r => transform([r]).flat(), stageB)
- "The stages are conceptually separate" — that's what pipeline() models. Separate stages ≠ synchronized stages.
- "It's cleaner code" — barrier latency is real. If 5 finders run and the slowest takes 3× the fastest, a barrier wastes 2/3 of the fast finders' idle time.

Smell test: if you wrote
```js
const a = await parallel(...)
const b = transform(a)        // flatten, map, filter — no cross-item dependency
const c = await parallel(b.map(...))
```
that middle transform doesn't need the barrier. Rewrite as a pipeline with the transform inside a stage. When in doubt: pipeline.

Concurrent agent() calls are capped at 100 per workflow by default (override with `--concurrency N`). On a machine enrolled with BB, each agent's memory is booked in BB's host-admission ledger before it starts, by what an agent of its provider really uses, and freed when it ends or its process dies; an agent waits, and the run log says so, only while the machine is short of memory. `bb host-admission status` lists the bookings. Elsewhere nothing is booked, so lower N on a small machine. Excess calls queue and run as slots free up. You can pass more items than the cap to parallel()/pipeline() and they all complete; only up to the cap run at any moment. Total agent count across a workflow's lifetime is capped at 1000 — a runaway-loop backstop set far above any real workflow. A single parallel()/pipeline() call accepts at most 4096 items; passing more is an explicit error, not a silent truncation. Each started `agent()` has a two-hour wall-clock limit including preparation, backoff, and corrective structured-output retry; `--agent-timeout-ms N` overrides it per run, `0` disables it, and an omitted resume flag inherits the journaled value. Expiry aborts only that provider call and raises non-retryable `AgentError` code `agent_timeout` with the limit in its message, unless `claudeFallback` names an account to take over. Parallel/pipeline siblings continue; run cancellation remains `AgentInterrupted`. Claude Code also aborts an SDK query after 30 minutes without a message and raises `AgentError` code `turn_stalled` with the silence interval in its message; messages reset that watchdog. On any provider, a `turn_stalled` agent is retried from the start only if it is read-only or has reported no tool use (OpenCode and Muse report a tool call only when it finishes); otherwise it fails and its edits stay where they are. Programmatic `ClaudeWorker({ stallTimeoutMs: N })` changes the watchdog, and `0` disables it.

The canonical multi-stage pattern — pipeline by default, each dimension verifies as soon as its review completes:
```js
export const meta = {
  name: 'review-changes',
  description: 'Review changed files across dimensions, verify each finding',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}
const DIMENSIONS = [{ key: 'bugs', prompt: '...' }, { key: 'perf', prompt: '...' }]
const results = await pipeline(
  DIMENSIONS,
  d => agent(d.prompt, { label: `review:${d.key}`, phase: 'Review', schema: FINDINGS_SCHEMA }),
  review => parallel(review.findings.map(f => () =>
    agent(`Adversarially verify: ${f.title}`, { label: `verify:${f.file}`, phase: 'Verify', schema: VERDICT_SCHEMA })
      .then(v => ({ ...f, verdict: v }))
  ))
)
const confirmed = results.flat().filter(Boolean).filter(f => f.verdict?.isReal)
return { confirmed }
// Dimension 'bugs' findings verify while dimension 'perf' is still reviewing. No wasted wall-clock.
```

When a barrier IS correct — dedup across all findings before expensive verification:
```js
const all = await parallel(DIMENSIONS.map(d => () => agent(d.prompt, { schema: FINDINGS_SCHEMA })))
const deduped = dedupeByFileAndLine(all.filter(Boolean).flatMap(r => r.findings))  // <-- genuinely needs ALL at once
const verified = await parallel(deduped.map(f => () => agent(verifyPrompt(f), { schema: VERDICT_SCHEMA })))
```

Loop-until-count pattern — accumulate to a target:
```js
const bugs = []
while (bugs.length < 10) {
  const result = await agent("Find bugs in this codebase.", { schema: BUGS_SCHEMA })
  bugs.push(...result.bugs)
  log(`${bugs.length}/10 found`)
}
```

Loop-until-budget pattern — scale depth to `--budget`. Guard on budget.total: with no target set, remaining() is Infinity and the loop would run straight to the 1000-agent cap.
```js
const bugs = []
while (budget.total && budget.remaining() > 50_000) {
  const result = await agent("Find bugs in this codebase.", { schema: BUGS_SCHEMA })
  bugs.push(...result.bugs)
  log(`${bugs.length} found, ${Math.round(budget.remaining() / 1000)}k remaining`)
}
```

Composing patterns — exhaustive review (find → dedup vs seen → diverse-lens panel → loop-until-dry):
```js
const seen = new Set(), confirmed = []
let dry = 0
while (dry < 2) {                                              // loop-until-dry
  const found = (await parallel(FINDERS.map(f => () =>          // barrier: collect all finders this round
    agent(f.prompt, { phase: 'Find', schema: BUGS })))).filter(Boolean).flatMap(r => r.bugs)
  const fresh = found.filter(b => !seen.has(key(b)))           // dedup vs ALL seen — plain code, not an agent
  if (!fresh.length) { dry++; continue }
  dry = 0; fresh.forEach(b => seen.add(key(b)))
  const judged = await parallel(fresh.map(b => () =>           // every fresh bug judged concurrently...
    parallel(['correctness', 'security', 'repro'].map(lens => () =>   // ...each by 3 distinct lenses
      agent(`Judge "${b.desc}" via the ${lens} lens — real?`, { phase: 'Verify', schema: VERDICT })))
      .then(vs => ({ b, real: vs.filter(Boolean).filter(v => v.real).length >= 2 }))))
  confirmed.push(...judged.filter(v => v.real).map(v => v.b))
}
return confirmed
// dedup vs `seen`, NOT `confirmed` — else judge-rejected findings reappear every round and it never converges.
```

Quality patterns — common shapes; pick by task and compose freely:
- Adversarial verify: spawn N independent skeptics per finding, each prompted to REFUTE. Kill if ≥majority refute. Prevents plausible-but-wrong findings from surviving.
  ```js
  const votes = await parallel(Array.from({ length: 3 }, () => () =>
    agent(`Try to refute: ${claim}. Default to refuted=true if uncertain.`, { schema: VERDICT })))
  const survives = votes.filter(Boolean).filter(v => !v.refuted).length >= 2
  ```
- Perspective-diverse verify: when a finding can fail in more than one way, give each verifier a distinct lens (correctness, security, perf, does-it-reproduce) instead of N identical refuters — diversity catches failure modes redundancy can't.
- Judge panel: generate N independent attempts from different angles (e.g. MVP-first, risk-first, user-first), score with parallel judges, synthesize from the winner while grafting the best ideas from runners-up. Beats one-attempt-iterated when the solution space is wide.
- Loop-until-dry: for unknown-size discovery (bugs, issues, edge cases), keep spawning finders until K consecutive rounds return nothing new. Simple counters (while count < N) miss the tail.
- Multi-modal sweep: parallel agents each searching a different way (by-container, by-content, by-entity, by-time). Each is blind to what the others surface; useful when one search angle won't find everything.
- Completeness critic: a final agent that asks "what's missing — modality not run, claim unverified, source unread?" What it finds becomes the next round of work.
- No silent caps: if a workflow bounds coverage (top-N, no-retry, sampling), `log()` what was dropped — silent truncation reads as "covered everything" when it didn't.

Scale to what the user asked for. "find any bugs" → a few finders, single-vote verify. "thoroughly audit this" or "be comprehensive" → larger finder pool, 3–5 vote adversarial pass, synthesis stage. When unsure, lean toward thoroughness for research/review/audit requests and toward brevity for quick checks. When an agent produces the list you fan out over, first group or rank it and take the items with the most effect, and give a final synthesis step short summaries, not every worker's raw result.

These patterns aren't exhaustive — compose novel harnesses when the task calls for it (tournament brackets, self-repair loops, staged escalation, whatever fits).

Use a workflow for multi-step orchestration where control flow should be deterministic (loops, conditionals, fan-out) rather than model-driven.

## Running agents on other machines

`agent(prompt, { machine: "Pro" })` runs that agent's provider, and its checkout, on another BB machine over SSH — for capacity, or for a machine's own logins. Declare every machine the workflow uses in `meta.machines` (`machines: ["WSL", "Pro"]`); the run checks each one before the first agent starts and fails up front if a name is unknown, the machine is not connected in BB, has no `ssh` entry in Crew's machine table, or does not answer over SSH. An `agent()` naming a machine missing from `meta.machines` aborts the run. Names are BB host ids, Crew table labels or short labels (`MacBook Pro`, `Pro`), or BB machine names; no `machine` is an ordinary local agent, and naming the run's own machine runs it locally in its own worktree and branch, as on any other machine.

A remote agent always gets an isolated checkout, like `worktree: true`, started from this repository's `HEAD` (which may exist only here; nothing goes through GitHub), or from its `worktree: "<branch>"` when that branch has commits `HEAD` lacks, and nothing else: name the local branches it must read by name in `branches`, e.g. `agent("Merge feat/a and feat/b", { machine: "WSL", worktree: "merged", branches: ["feat/a", "feat/b"] })`. A branch it was not given, including `main`, does not resolve there, and a name that is not a local branch here fails the agent before anything is sent (an agent that changed nothing leaves no branch). When it finishes, its commits, plus a labelled snapshot commit of anything it left uncommitted, come back to this repository on `aw/<runId>-<index>` or the `worktree: "<branch>"` you name, before its result is recorded; later steps see that branch, and an agent on a machine sees it when `branches` names it. Give parallel remote agents distinct branch names. An implied checkout keeps the call's `sandbox` (so a read-only reviewer stays read-only); an explicit `worktree` makes it `workspace-write`, as locally. Each machine uses its own provider logins and config; a `claudeProfile` id must exist on that machine. A remote agent returns committed and tracked work only: its commits and the snapshot of files Git does not ignore; ignored output (build products, `.context/` reports) stays on the machine and is deleted with the checkout, so commit anything a later step needs. While the agent works, its new commits also arrive here about every 30 seconds, on `refs/omegacode/progress/<runId>-<index>`, until its branch is published. A dropped connection fails the agent (`remote_connection_lost`), except on an instabox (below); the commits that had arrived are then put on its branch. If the run itself dies and the agent is never collected, the machine's next setup, a day later, keeps its work at `refs/omegacode/salvage/<runId>-<index>-<nonce>` in `~/.omegacode/remote/repos/<cache>.git` there (fetch it with `git fetch <ssh target>:.omegacode/remote/repos/<cache>.git refs/omegacode/salvage/<name>:refs/heads/<branch>`); a failed agent's commits are still brought back when the machine is reachable. `machine` is not part of the resume key, so moving an agent between machines on `--resume` replays it.

Needs: the run reaches BB (inside a BB thread, where `bb machine list` works), Crew's table at `~/Code/skills/shared/plugins/crew/src/machines.json` (or `$OMEGACODE_MACHINE_TABLE`) has an `ssh` field for each machine, and `node` and `bun` are on the PATH of a non-interactive SSH session there. Which OmegaCode is installed there does not matter: the run sends a machine its own build the first time (about 1 MB, kept in `~/.omegacode/builds/<build id>`), so machines may hold different ones. `$OMEGACODE_REMOTE_COMMAND` runs another command there instead. A provider works remotely only if that machine's login for it is readable from a non-interactive SSH session: Codex is, on WSL and the Pro; Claude Code is not today (the Pro's login is in the Keychain, WSL's default Claude home is not logged in). Not supported: submodules, Git LFS, uncommitted local files, and machines without SSH (pc-box-1). Design: `docs/adr/0003-remote-machine-agents.md`.

**Instabox machines.** A name `instabox-1` … `instabox-999` in `meta.machines` is a fresh BB thread VM this run creates and releases, used with `agent(p, { machine: "instabox-1" })` like any machine. It is off unless the run allows it: `omegacode run wf.js --instabox-max 2 --instabox-ttl 1h` (both required, TTL at most 24h; `--instabox-project <id>` picks the BB project, default `bb status`'s). The run also needs a default provider (`codex` or `claude-code`) and model, from `--provider` and `--model` or `meta.defaultProvider`/`defaultModel`, because BB needs a model for each VM's holder thread. It refuses before any `bb` call when either flag or that model is missing, when more instabox names are declared than `--instabox-max`, in a `--fake` run, in a nested run (an agent's own `omegacode run`, marked by `OMEGACODE_CHILD` or `OMEGACODE_BB_ORIGIN`) and on a remote turn; the flags are never read from the environment. A top-level run inside a BB thread VM creates instaboxes like any other. Each VM is a hidden holder thread on `boat-thread-vm-worktree`; its one turn ("Reply with the single word OK.") only gives the thread work, so a failed turn is logged and the sign-in check below decides whether agents can run there. The run keeps the VM awake until 5 minutes past the TTL (salvage time), reaches it with `tailscale ssh` (from inside a thread VM, which the tailnet does not admit to another, through BB terminals: `omegacode remote-relay`, about 100 KB/s upload), and archives the holder threads when it ends; a detached reaper does the same if the run's process is killed, or 5 minutes past the TTL if it is still alive. If the run and the reaper are both gone, the VM can suspend about 30 minutes later, with its disk kept. The TTL runs from the start of provisioning; at the TTL the run stops (`interrupted`). The workflow body starts at once and each agent waits only for the machine it names, so a slow VM delays only its own agents. A VM that fails to come up, or is not up after 12 minutes, is replaced once; if that fails too, the name is left out and its agents run on an instabox that is up (the largest one, then the one standing in for the fewest names), with one log line saying so. The run fails only when no instabox can be had. If the connection to a VM is lost because BB suspended it (say, your machine slept for over 30 minutes), the run resumes it and its agents go on in the same checkouts, uncommitted work included. If a VM cannot be resumed, or does not answer again within a minute, the run archives it, waits until BB has removed it, creates a replacement under the same name, and runs its agents again there from the last commits that had arrived; uncommitted work is lost, so have long agents commit as they go. Replacing keeps the same number of VMs, the same TTL and the agent's time limit; an agent is restarted at most twice. The run sends the VM its own OmegaCode build, as it does any machine. A VM that already holds a BB checkout of the repository receives only the commits that checkout lacks; its agent shows `sending-checkout` meanwhile, and a log line gives the bytes sent. Only `HEAD` and the branches the agent names travel, and a commit the VM has held before is not sent again. They travel with their whole unpushed history, so pictures and recordings committed there are sent to every VM even when a later commit deletes them (1.06 GB in 380 s in one run): keep media off the branches you name.

**Instabox layouts and sizes.** Each `agent()` on an instabox gets its own isolated checkout and branch, as on any machine, so agents sharing one VM never share a working tree. Three layouts:

- *Shared*: several agents name one instabox (`machines: ["instabox-1"]`, every agent `machine: "instabox-1"`). One VM, one sign-in check per route, agents in parallel on it.
- *Dedicated*: one name per agent (`instabox-1`, `instabox-2`, …), one VM each; `--instabox-max` must cover every name.
- *Mixed*: instaboxes beside local agents (no `machine`) and named machines (`"WSL"`, `"Pro"`), all declared in `meta.machines`.

```js
export const meta = {
  name: "mixed-fanout", description: "local, WSL and two instaboxes",
  machines: ["WSL", "instabox-1", "instabox-2"],
  instaboxSizes: { "instabox-2": "large" },
}
const [a, b, c, d] = await parallel([
  () => agent("Fix lint in pkg/a", { worktree: "fix-a" }),             // local
  () => agent("Fix lint in pkg/b", { machine: "WSL", worktree: "fix-b" }),
  () => agent("Run the slow suite", { machine: "instabox-1" }),        // project default size
  () => agent("Build and profile", { machine: "instabox-2" }),         // large
])
return { a, b, c, d }
```
Run it with `omegacode run mixed.workflow.js --provider codex --model models.terra --instabox-max 2 --instabox-ttl 2h` (the holder threads need that default provider and model).

*Sizing.* `meta.instaboxSizes` maps an instabox name to one of the thread-VM provider's sizes. A name with no size passes no size, so its VM gets the BB project's default (on InstaBox, `small` once the selected release has its small boot proof). `omegacode validate` and the run refuse, before any `bb` call, a key that `meta.machines` does not declare as an instabox and a size not in the table. Each VM's size is written to the attempt's `instabox-<nonce>.json` record (`sizes`, `null` for the default) and, once the VM is ready, logged in the run's events. The size reaches BB as `--machine-inputs '{"size":"large"}'` on the holder spawn (the environment provider's own inputs take no size).

| Size | vCPU / memory | Note |
| --- | --- | --- |
| `small` | 2 / 4 GiB | InstaBox project default (after a small boot proof) |
| `default` | 4 / 8 GiB | |
| `large` | 8 / 16 GiB | |
| `xlarge` | 16 / 32 GiB | Team release only |

Size adds cost per hour of the TTL, so ask for more than the default only when an agent needs it. For `xlarge` the run first asks the thread-vm plugin's read-only `availability` check for the project; if it answers unavailable (no admitted Team release with an `xlarge` snapshot, or the compute floor fails), that VM's holder thread is never spawned and the run fails. A fresh run checks before any agent starts. A resume creates each VM only when a non-replayed agent needs it, so it checks then, and only for the VMs it creates; agents already running are stopped, as for any VM that cannot be created.

*Limits.* At most `--instabox-max` VMs; `--instabox-ttl` of at most 24h, counted from the start of provisioning; top-level runs only (not nested or remote); never in a `--fake` run.

*Provider caveats.* Codex agents could not `git commit` inside the VM in the live run, so their work comes back as the labelled snapshot commit, not their own commits. Claude Code on an instabox signs in with the call's `claudeProfile`, or with the profile Subscription Picker picks when the call names none; the VM has no default Claude login. `xlarge` is Team-only.

*Proof.* Live-proven: only run `wf_43281f59b38f`, one local agent plus one `small` `instabox-1` with one agent on it; and, on 2026-12-22 from the Pro, two dedicated instaboxes with one Claude Code Opus agent each (one pinned `claudeProfile`, one picked), whose commits came back; and, on 2026-12-23, four `small` instaboxes from the Pro with one agent each, two Codex and two Claude Code (`wf_1df7537951a9`), and a run whose second VM was held in provisioning until it was replaced (`wf_333785b41afe`). Fake-tested only (fake `bb` and `tailscale ssh`): the shared layout, several agents on one VM, every `instaboxSizes` path (default unchanged, a size passed through, the size and name refusals, the `xlarge` refusal and pass-through, a resume that replays an `xlarge` VM's agents without the check), resume, the TTL and the reaper. A mixed run with a named machine, and any size other than the default are not live-proven.

**Sign-in check.** Before any agent starts (before it is queued, takes a concurrency slot, is journaled or gets a checkout), the run makes one tiny real call per route (provider, model, `claudeProfile`, machine): "Reply with OK", in a scratch directory, retried once on a retryable error. Agents in a fan-out wait until every route their siblings named has been checked, except routes on an instabox that is still coming up: those are checked when it is, and a sign-in failure there stops the run then. If it fails for a sign-in reason (a missing or expired login, a refresh token, 401/unauthorized, `auth_required`), the whole run stops with `errorCode: "signin_failed"` naming the route, the machine and the provider's first error line, instead of failing every agent in turn. This includes panel workflows such as `cross-family-review`: a family whose login has expired stops the run instead of falling back to another family. Any other failure (quota, rate limit, overload, 402, anything unrecognised) does not stop the run: the agents meet it under their normal error handling, so panel fallbacks keep working. A BB server restart is no sign-in reason either: while BB or its connection to the machine is down, looking up a Claude profile, asking Crew about a held provider and creating an instabox ask again for up to 2 minutes. If BB is still down then, the sign-in check lets the agent try its own lookup for up to 2 more minutes, and the agent then fails with `bb_disconnected`, which names the disconnect. The check carries only the route's provider, model, effort, `claudeProfile`, sandbox and approval; on another machine, Crew's provider hold is checked there before the call. `--fake` runs make no check; a fully cached resume makes none either.

**Local launch check.** Before a local agent's sign-in check, the run checks once per provider that this machine can start it: when Crew's machine table has a row for this machine (inside a thread VM, the thread-VM row) and the provider is one the table models (`codex`, `claude-code`, `acp-cursor`, `acp-antigravity`, `muse`), the row must list it, and the worker's executable (`agy`, `cursor-agent` or a thread VM's managed Cursor launcher, `codex`, `muse`, `grok`, `pi`, `opencode`, or the `*_BIN` override) must resolve on PATH. Otherwise that agent fails with `provider_unavailable` before any checkout or launch, and the error names the hosts the table sets up for the provider (Antigravity on a thread VM: "Hosts set up for acp-antigravity: MacBook Pro, MacBook Air, WSL, pc-box-1"). Nothing moves the agent or changes its provider or model: run it on one of those hosts, or choose another provider. `--fake` runs make no check.

## Resume

Every run has a runId (printed on completion). To resume after a script edit or interruption, re-run with `--resume <runId>` — the longest unchanged prefix of agent() calls returns cached results instantly; the first edited/new call and everything after it runs live. Same file + same args → 100% cache hit. `Date.now()`/`Math.random()`/`new Date()` are unavailable in scripts (they would break this) — use `now()`/`random()`, or pass timestamps via `args`. Pin an `agent()` call with `opts.key` to keep its cached result across reorders/edits. A resume is refused while the run's earlier process is still running: wait for it or stop it with `omegacode stop <runId>` first. Never kill a run's process to stop it. Give every agent that writes a `worktree`: after a run is killed, a command it had started in a shared directory can go on writing there beside the resumed agent.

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

`--fake` runs with a fake worker (no real agents) for a fast smoke test. Foreground `run --json` prints terminal `{runId, status, agentCounts, refused, agents, url, result, error}` JSON after completion; `agents` lists each agent's `index`, `label`, `state`, and, where it has them, `machine`, `branch`, `worktree` (the checkout kept with its uncommitted edits) and `error`. A call turned down before its worker starts (an option its provider does not support, a provider this machine cannot launch) is listed in `refused` with its label and reason and counted in `agentCounts.failed`; when no other agent ran, the run is `failed` and exits 1, otherwise it goes on. A run that returned its result but had a failed or refused agent ends as `incomplete`, not `completed`, and exits 3 (1 when no agent finished): the result is printed and saved, `lost` and `refused` name the agents, and unless the workflow handled the failure their results are null. `--resume` runs only those again. `run --detach --json` prints launch JSON after spawning (on resume, only after the new attempt starts): `runId`, `runDir`, `logPath`, `url`, `statusCommand`, `waitCommand`; use `omegacode wait <runId> --json` for terminal detached JSON and `omegacode status <runId> --json` for native lifecycle state. The viewer (`serve` / `run --open`, and auto-started by `run`) reads `~/.omegacode/runs` and shows a run list, a live phase/agent tree, and a per-agent chat-feed drilldown; it streams via SSE and never executes anything.

For high-fanout Codex runs, OmegaCode starts a fresh lean stdio app-server per OmegaCode run. It disables every MCP server in a project-neutral inventory at launch and project-only servers per thread, along with process-spawning plugin/app/browser features; web search and image generation keep their host behavior. An agent opts into its own thread's tools with `codexMcpServers` or `codexPlugins` (see Codex tools per stage). A named execution profile keeps its stricter MCP allowlist and rejects plugins. Thread creation is separately gated at 16 concurrent starts by default; tune with `--codex-thread-start-concurrency <N>`.

## Saved / named workflows

`run` and `validate` accept a bare name instead of a path (anything with a path separator or `.js` suffix is treated as a file). A name is the workflow's **`meta.name`** — not its filename — and resolves across three tiers, highest precedence first: **project** (every `.omegacode/workflows/` from cwd up to the repo root; nearer shadows farther), **user** (`~/.omegacode/workflows/`), and the package **built-ins**. `omegacode save <file>` copies a validated workflow into the user tier (`--project` for the project tier; `--force` to overwrite); `omegacode workflows` lists everything visible.

Ten built-ins ship with the package. Two are ports of Claude Code's bundled workflows:
- **`deep-research`** — `omegacode run deep-research --args '"<question>"'`: scope → 5 parallel web searches → fetch/dedup top sources → 3-vote adversarial verification per claim → cited report. The report ends with coverage caveats when searches, fetches or votes failed or a cap dropped material; the run fails when every agent of a stage failed.
- **`code-review`** — `omegacode run code-review [--args '{"target": "...", "level": "high|xhigh|max"}']`: one finder per review angle, an independent verifier per finding (CONFIRMED/PLAUSIBLE/REFUTED), a gap-sweep at xhigh/max, ranked report. The result counts refuted, unverified and capped candidates and lists `failedAngles`; the report opens with those gaps. The run fails when every angle failed.

Four original multi-provider workflows target paired Codex + Claude exploration/debate:
- **`multi-provider-review`** — `omegacode run multi-provider-review [--args '{"target": "..."}']`: Codex and Claude each review the entire feature/branch independently (identical prompts, blind to each other), then a synthesis agent merges both — consensus findings ranked first, unique catches attributed, disagreements called out. `failedReviewers` and `droppedFindings` record a missing reviewer or capped findings, and the report opens by saying so. Target defaults to the current branch vs its merge-base with the default branch.
- **`bake-off`** — `omegacode run bake-off --args '"<task>"'`: both providers implement the same task in isolated worktrees (committed work only), blind A/B judges from both providers score the diffs, a tie-break settles splits and single-judge results, and the report names what to graft from the loser. If one implementation fails, the other wins with `defaultWin: true`; the run fails if both judges do. `failedContenders` and `failedJudges` name failures. Both branches are preserved.
- **`provider-debate`** — `omegacode run provider-debate --args '"<question>"'` (or `'{"question": "...", "rounds": 2, "proposer": "codex"}'`): one provider proposes, the other attacks, N rounds of rebuttal, then a judge rules — recommendation, survived/conceded points, open questions.
- **`second-opinion`** — `omegacode run second-opinion --args '"<question>"'`: Codex answers at medium effort and Claude at low effort; if they agree the merged answer returns cheap, if they disagree both escalate to xhigh effort with the other's answer in hand and an adjudicator decides. `failedProviders` or `failedEscalations` names a side that failed; the run fails when both do.

Four parameterized workflows accept `models.*` key names (such as `"museEmber"` or `"geminiHydrogen"`) or literal model ids. When a provider spec omits the model, native `grok` uses `models.grokBuildFast`, `acp-cursor` uses `models.grok`, and `cross-family-review` defaults `codex` to `models.astra` at `medium` effort. Explicit models are preserved, except `cross-family-review` refuses retired Sol ids.

- **`cross-family-review`** — `omegacode run cross-family-review --args '{"target": "origin/main..HEAD", "authorFamily": "codex", "count": 2}'`: requires `count` blind, read-only reviews from distinct eligible families (default order: Gemini Neon high, Claude Opus high, Codex Astra medium; no automatic fourth choice and no Sol auto-selection). After a provider failure it tries the next eligible reviewer. An explicit `reviewers` list replaces the default pool; without `count`, every listed reviewer is required. Set `count: 1` to try the list in order and skip synthesis. Otherwise a successful reviewer synthesizes the results, with the other successful reviewers as backups unless `synthesizer` is pinned. Every reviewer gets the same diff (inline or as a file with a file list past 120 KB) and must attest it read the entire change (`diffRead`) and name every changed repository-relative path in `filesRead`. Only confirmed high or critical defects introduced or newly reached by the change block merging, including in single-reviewer mode. Pre-existing findings are non-blocking notes with evidence of unchanged behavior and reachability from the base commit. The generic `--fake` worker cannot attest real paths; use a fixture provider for an end-to-end smoke test. A change to the patch or tracked path state invalidates both review and synthesis on resume. An unreadable change, incomplete panel or failed synthesis fails the workflow; both `run` and `wait` exit 1. Also accepts `focus`, `excludeFamilies`, `skipProviders`, `claudeProfile`, and `maxFindings` (blocking findings are kept first; `droppedFindings` and a report note count the rest).
- **`finder-verifier`** — `omegacode run finder-verifier --args '{"target": "origin/main..HEAD", "finder": {"provider": "acp-antigravity"}, "verifier": {"provider": "claude-code", "claudeProfile": "icloud"}}'`: streams parallel angle finders directly into per-finding skeptical verifiers (`CONFIRMED` / `PLAUSIBLE` / `REFUTED`), drops refuted candidates, counts failed verifications separately (`unverifiedCount`), and writes a deduplicated ranked report. When some angles fail, the run still completes: the result adds `completedAngles` and `failedAngles`, and the report opens by naming the unfinished angles. Accepts custom `angles`, `focus`, `maxPerAngle`, `maxReport`, `synthesizer`, and `claudeProfile` (applied when an explicit `claude-code` spec is passed).
- **`fanout-audit`** — `omegacode run fanout-audit --args '{"items": ["src/a.ts", "src/b.ts"], "prompt": "Audit error paths", "worker": {"provider": "acp-antigravity", "model": "geminiHydrogen"}}'`: runs one read-only worker per item in parallel (`status`, `summary`, `evidence`, `findings`), tracks failures explicitly in `failedItems`, and rolls up a synthesis when `items.length > 1` (override with `synthesize: false`). Accepts `rubric`, `worker`, `synthesizer`, and `claudeProfile` (applied when an explicit `claude-code` spec is passed).
- **`premise-check`** — `omegacode run premise-check --args '{"plan": "docs/plan.md", "authorFamily": "claude", "count": 1}'`: challenges a plan's implicit premises against live code using non-author challengers (`routes.json` second-opinion order: Gemini, Claude, Codex) and synthesizes challenged premises, missing constraints, and alternatives when `count > 1`. `fellBackFrom` in the result lists default challengers that were held or failed; `requestedCount` and `failedChallengers` show an incomplete panel. Accepts `context`/`scope`, `excludeFamilies`, `skipProviders`, `challengers`, `synthesizer`, and `claudeProfile`.

## Running a workflow for a user (from an agent)

When you (an agent such as Claude Code or Codex) run a workflow on a user's behalf, do two things:

- **Default to foreground/blocking.** A normal agent-driven run should use `omegacode run … --json`, wait for terminal JSON, then report the result. Do not create repeated chat turns just to say the run is still working; every extra tool/check turn replays context.
- **Use detached monitoring only when explicitly needed.** If the user/lead chooses monitoring mode, or the host runtime cannot safely hold the foreground command, use `omegacode run … --detach --json`, surface the returned viewer URL and run metadata, then stop. Follow up with `omegacode status <runId> --json` / `omegacode wait <runId> --json` only at coarse, quiet checkpoints, and speak only on terminal result, failure, blocked state, or explicit status request.
- **Link the viewer so the user can track progress.** Foreground terminal JSON and detached launch JSON both include `url: http://127.0.0.1:4123/#/run/<id>` when the viewer is available. Surface that URL to the user so they can watch live: the phase tree and per-agent chat feed stream in real time.

The viewer auto-starts on `run` (reused if already up) and idle-shuts-down once no run is active and no one is watching, so there's nothing to clean up.

Muse (`provider: "muse"`, CLI ≥ 1.3.0) supports read-only and danger-full-access only; workspace-write fails before launch. Efforts pass through unchanged. Usage is unreported. Each attempt uses private settings without MCP servers and symlinked login state, never copied credentials.

Muse librarians: `museExecutionProfile: "workflow-research-v1"` keeps exactly `btca`, `executor_research`, and `grok_search` from the user's Muse `settings.json`, re-enables them (they may be `enabled: false` for interactive Muse), and expands `${VAR}` in their `headers`/`env` from OmegaCode's environment, because Muse does not. The worker's shell starts without `EXECUTOR_API_KEY`, the full-access Executor key, and no retained server may reference it: `executor_research` is a scoped connection that accepts only its OAuth sign-in and refuses a bearer. A missing server or unset variable fails `invalid_config` before launch. Native Muse subagents are unavailable in OmegaCode's untrusted workspaces, so a librarian is its own `agent()` call whose Context Pack feeds later workers; `muse-librarian` (user workflow) carries the librarian prompt. The profile also opens shell network in the read-only sandbox (writes stay denied) and passes `gh auth token` as `GH_TOKEN`, because the sandbox hides gh's keychain login; a logged-out `gh` fails `invalid_config`. Read-only Claude workers accept read-only `gh` commands (`gh api` GETs and GraphQL queries, `view`/`list`/`search`), so librarians on every provider can use `gh`.
