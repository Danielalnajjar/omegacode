---
name: omegacode
description: Author and run multi-agent workflows with the `omegacode` CLI. Use when a task needs many agents in parallel, independent perspectives or adversarial checks, or is too large for one context (audits, migrations, research, exhaustive reviews).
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
- agent(prompt: string, opts?: {provider?: 'codex' | 'claude-code' | 'opencode' | 'pi' | 'grok' | 'muse' | 'acp-cursor' | 'acp-antigravity', model?: string, effort?: string, schema?: object, label?: string, sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access', cwd?: string, instructions?: string, maxTurns?: number, worktree?: boolean | string, machine?: string, branches?: string[], key?: string, claudeAgent?: string, grokAgent?: string, claudeProfile?: string, claudeFallback?: string | string[], claudeMcpTools?: string[], codexChildRole?: string, codexWebSearch?: 'disabled' | 'cached' | 'live', codexNetworkAccess?: boolean, codexMcpServers?: string[], codexPlugins?: string[], museExecutionProfile?: 'workflow-research-v1'}): Promise<any> — spawn an agent. Without schema, returns its final text as a string. With schema (a JSON Schema), the agent is forced to return JSON matching it and agent() returns the validated object — no parsing needed. Returns null if someone ends the agent with `omegacode skip <runId> <label|index>` (filter with .filter(Boolean)); that is a decision to stop it, so do not launch it again. opts.provider / opts.model: choose them for each phase (see Providers below); with both omitted, the agent inherits the provider and model the workflow is being run with (set by `--provider`/`--model`, default `codex`). Set them **together**: provider and model are both-or-neither (a lone `provider:` or lone `model:` is an error, so a model meant for one provider can never silently ride a different provider's call). opts.label overrides the display label. opts.sandbox defaults to `read-only`; Codex read-only/workspace-write network is off unless `codexNetworkAccess: true`. opts.worktree: true runs the agent in a fresh git worktree, where a `read-only` sandbox becomes `workspace-write` and `danger-full-access` stays — EXPENSIVE (setup + disk per agent), use ONLY when agents mutate files in parallel and would otherwise conflict; the worktree is auto-removed if unchanged. opts.machine runs the agent on another BB machine, and opts.branches names the local branches it needs there (see `references/machines.md`). opts.key is a stable resume pin that survives prompt-wording/reordering edits.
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

Agents are told their final text IS the return value (not a human-facing message), so they return raw data. For structured output, use the schema option — validation happens at the worker layer and the agent retries once on a mismatch.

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

Concurrent agent() calls are capped at 100 per workflow by default (override with `--concurrency N`). Excess calls queue and run as slots free up. You can pass more items than the cap to parallel()/pipeline() and they all complete; only up to the cap run at any moment. Total agent count across a workflow's lifetime is capped at 1000 — a runaway-loop backstop set far above any real workflow. A single parallel()/pipeline() call accepts at most 4096 items; passing more is an explicit error, not a silent truncation. Each started `agent()` has a two-hour wall-clock limit including preparation, backoff, and corrective structured-output retry; `--agent-timeout-ms N` overrides it per run, `0` disables it, and an omitted resume flag inherits the journaled value. Memory booking per agent, and what a time limit or a stalled turn does, are in [references/running.md](references/running.md).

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

For loops, adversarial verification, judge panels and other quality patterns, and the single-phase shapes you can chain across runs, read [references/patterns.md](references/patterns.md) when you choose a workflow's shape.

Scale to what the user asked for. "find any bugs" → a few finders, single-vote verify. "thoroughly audit this" or "be comprehensive" → larger finder pool, 3–5 vote adversarial pass, synthesis stage. When unsure, lean toward thoroughness for research/review/audit requests and toward brevity for quick checks. When an agent produces the list you fan out over, first group or rank it and take the items with the most effect, and give a final synthesis step short summaries, not every worker's raw result.

Use a workflow for multi-step orchestration where control flow should be deterministic (loops, conditionals, fan-out) rather than model-driven.

## Resume

Every run has a runId (printed on completion). To resume after a script edit or interruption, re-run with `--resume <runId>` — the longest unchanged prefix of agent() calls returns cached results instantly; the first edited/new call and everything after it runs live. Same file + same args → 100% cache hit. `Date.now()`/`Math.random()`/`new Date()` are unavailable in scripts (they would break this) — use `now()`/`random()`, or pass timestamps via `args`. Pin an `agent()` call with `opts.key` to keep its cached result across reorders/edits. A resume is refused while the run's earlier process is still running: wait for it or stop it with `omegacode stop <runId>` first. Never kill a run's process to stop it. Give every agent that writes a `worktree`: after a run is killed, a command it had started in a shared directory can go on writing there beside the resumed agent.

## CLI commands

`omegacode run <file.workflow.js | name>` takes `--args`, `--provider` with `--model`, `--concurrency`, `--budget`, `--resume <runId>`, `--fake` (fake worker, for a smoke test) and `--json`; `omegacode validate` compiles a file without running it. Before you use another command or flag (`status`, `wait`, `skip`, `stop`, `save`, `--detach`), read a run's result JSON, or report a run that did not end `completed`, read [references/running.md](references/running.md).

## Saved / named workflows

`run` also takes a saved or built-in workflow by name: `deep-research`, `code-review`, `multi-provider-review`, `bake-off`, `provider-debate`, `second-opinion`, `cross-family-review`, `finder-verifier`, `fanout-audit`, `premise-check`. Before you run one, or save your own, read [references/workflows.md](references/workflows.md).

## Running a workflow for a user (from an agent)

When you (an agent such as Claude Code or Codex) run a workflow on a user's behalf, do two things:

- **Default to foreground/blocking.** A normal agent-driven run should use `omegacode run … --json`, wait for terminal JSON, then report the result. Do not create repeated chat turns just to say the run is still working; every extra tool/check turn replays context.
- **Use detached monitoring only when explicitly needed.** If the user/lead chooses monitoring mode, or the host runtime cannot safely hold the foreground command, use `omegacode run … --detach --json`, surface the returned viewer URL and run metadata, then stop. Follow up with `omegacode status <runId> --json` / `omegacode wait <runId> --json` only at coarse, quiet checkpoints, and speak only on terminal result, failure, blocked state, or explicit status request.
- **Link the viewer so the user can track progress.** Foreground terminal JSON and detached launch JSON both include `url: http://127.0.0.1:4123/#/run/<id>` when the viewer is available. Surface that URL to the user so they can watch live: the phase tree and per-agent chat feed stream in real time.

The viewer auto-starts on `run` (reused if already up) and idle-shuts-down once no run is active and no one is watching, so there's nothing to clean up.
