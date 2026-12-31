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
- agent(prompt: string, opts?: {provider?: 'codex' | 'claude-code' | 'opencode' | 'pi' | 'grok' | 'muse' | 'acp-cursor' | 'acp-antigravity', model?: string, effort?: string, schema?: object, label?: string, sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access', cwd?: string, instructions?: string, maxTurns?: number, worktree?: boolean | string, machine?: string, branches?: string[], key?: string, claudeAgent?: string, grokAgent?: string, claudeProfile?: string, claudeFallback?: string | string[], claudeMcpTools?: string[], codexChildRole?: string, codexWebSearch?: 'disabled' | 'cached' | 'live', codexNetworkAccess?: boolean, codexMcpServers?: string[], codexPlugins?: string[], museExecutionProfile?: 'workflow-research-v1'}): Promise<any> — spawn an agent. Without schema, returns its final text as a string. With schema (a JSON Schema), the agent is forced to return JSON matching it and agent() returns the validated object — no parsing needed. Returns null if someone ends the agent with `omegacode skip <runId> <label|index>` (filter with .filter(Boolean)); that is a decision to stop it, so do not launch it again. opts.provider / opts.model: choose them for each phase (see Providers below); with both omitted, the agent inherits the provider and model the workflow is being run with (set by `--provider`/`--model`, default `codex`). Set them **together**: provider and model are both-or-neither (a lone `provider:` or lone `model:` is an error, so a model meant for one provider can never silently ride a different provider's call). `claudeAgent` selects a user-level Claude Code agent. `grokAgent` selects a user-level Grok agent by name; isolated Grok runs reject it. `claudeProfile` selects a stable Subscription Picker profile for a new direct Claude SDK call; resolve human references first with `bb subscription resolve-omega`, persist only the returned `profileId`, and never substitute a BB ACP provider route. It joins resume/cache identity so it can accompany `claudeAgent`; the named agent then loads from the selected home. `claudeFallback` names the profile, or ordered profiles, that take the call over at its time limit or its account's usage limit (see `references/providers.md`). The `codex*` options configure Codex native child-role proof, web search, sandbox network access, and the MCP servers and plugins one agent's thread gets (see `references/providers.md`). `museExecutionProfile: 'workflow-research-v1'` gives a Muse call the librarian research servers (see `references/providers.md`). Provider-native options are rejected on other providers and participate in resume keys. opts.label overrides the display label. opts.sandbox defaults to `read-only`; Codex read-only/workspace-write network is off unless `codexNetworkAccess: true`. opts.worktree: true runs the agent in a fresh git worktree, where a `read-only` sandbox becomes `workspace-write` and `danger-full-access` stays — EXPENSIVE (setup + disk per agent), use ONLY when agents mutate files in parallel and would otherwise conflict; the worktree is auto-removed if unchanged. opts.machine runs the agent on another BB machine, and opts.branches names the local branches it needs there (see `references/machines.md`). opts.key is a stable resume pin that survives prompt-wording/reordering edits.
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
  - Antigravity (`provider: 'acp-antigravity'`): `models.geminiNeon`, `models.geminiHelium`, `models.geminiHydrogen`, `models.geminiCarbon`, `models.geminiOrchestratorNeon`

Agents are told their final text IS the return value (not a human-facing message), so they return raw data. For structured output, use the schema option — validation happens at the worker layer and the agent retries once on a mismatch. A codex, grok, opencode, pi or muse agent answers first and converts that answer to the schema in a second turn; the finished answer is saved at `agents/<index>.answer.md` in the run directory before that turn. From then on only the conversion is repeated, also on `--resume`, and an agent whose conversion fails for good names the file in its error. To have a resume do the agent's work again, delete the file.

## Providers

Choose `provider` and `model` for each phase by what it needs. A common shape is Sonnet (`models.sonnet`) or Helium (`models.geminiHelium`) at high effort for the wide phases (reading, finding, first drafts, settled edits), flowing into Neon or Opus for synthesis, hard technical choices and the verdict; both tiers are capable, so give them real questions. Leave `provider` and `model` out, so that each agent inherits the run's, only when one model suits every phase; when you set one, set both. Before you set a provider or any provider-specific option (`claudeProfile`, `claudeFallback`, `claudeMcpTools`, `codexMcpServers`, `codexPlugins`, `museExecutionProfile`), or give Claude Opus work to a workflow, read [references/providers.md](references/providers.md).

## Running agents on other machines

Before you use `machine`, `meta.machines` or an instabox, read [references/machines.md](references/machines.md).

## Writing the script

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

For high-fanout Codex runs, OmegaCode starts a fresh lean stdio app-server per OmegaCode run. It disables every MCP server in a project-neutral inventory at launch and project-only servers per thread, along with process-spawning plugin/app/browser features; web search and image generation keep their host behavior. An agent opts into its own thread's tools with `codexMcpServers` or `codexPlugins` (see `references/providers.md`). A named execution profile keeps its stricter MCP allowlist and rejects plugins. Thread creation is separately gated at 16 concurrent starts by default; tune with `--codex-thread-start-concurrency <N>`.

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
