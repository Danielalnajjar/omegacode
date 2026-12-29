import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { MODELS } from "../src/dsl/models.ts"
import { DEFAULTS, emptyUsage, type AgentOpts, type AgentResult, type AgentSpec, type ProviderId, type WorkflowGlobals } from "../src/dsl/types.ts"
import type { EventSink, WorkflowEvent } from "../src/runtime/events.ts"
import { Journal, type LoadedJournal } from "../src/runtime/journal.ts"
import { Runtime } from "../src/runtime/primitives.ts"
import { listWorkflows, resolveWorkflowName } from "../src/runtime/registry.ts"
import { runWorkflow } from "../src/runtime/run.ts"
import { parseWorkflow, runInSandbox } from "../src/runtime/sandbox.ts"
import { FakeWorker } from "../src/worker/fake.ts"
import { AgentError, type Worker, type WorkerContext, type WorkerFactory } from "../src/worker/index.ts"
import { crewFixture } from "./crew-fixture.ts"
import { setTestEnv } from "./test-env.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const NEW_BUILTINS = [
  "cross-family-review",
  "finder-verifier",
  "fanout-audit",
  "premise-check",
] as const

function setupEnv(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), "omega-saved-wf-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  // git (used by gitDiff) needs PATH, and on Windows SystemRoot, to start at all.
  const keep = Object.fromEntries(
    ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "HOME", "USERPROFILE", "TEMP", "TMP"]
      .filter((k) => process.env[k] !== undefined)
      .map((k) => [k, process.env[k]]),
  )
  const crew = crewFixture(home)
  crew.set("open", [])
  setTestEnv(t, { ...keep, OMEGACODE_HOME: home, ...crew.env })
  return home
}

// A throwaway repository: main has one commit; HEAD is a feature branch two commits ahead.
function seedRepo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-review-repo-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "t")
  writeFileSync(join(dir, "a.ts"), "export const a = 1\n")
  git("add", "-A")
  git("commit", "-qm", "base")
  git("checkout", "-qb", "feature")
  writeFileSync(join(dir, "a.ts"), "export const a = 1\nexport const b = a / 0\n")
  git("commit", "-qam", "one")
  writeFileSync(join(dir, "c.ts"), "export const c = 3\n")
  git("add", "-A")
  git("commit", "-qm", "two")
  return dir
}

/** What a reviewer returns after reading the change. */
const READ = { diffRead: "read", filesRead: ["a.ts"] } as const

// A generic schema fake cannot attest which files it read. Supply the test repository's
// actual paths only in the tests, never as sample answers in a production reviewer schema.
function stubReviewReads(t: TestContext) {
  const original = FakeWorker.prototype.runAgent
  t.mock.method(FakeWorker.prototype, "runAgent", async function (this: FakeWorker, spec: AgentSpec, ctx: WorkerContext) {
    const result = await original.call(this, spec, ctx)
    if (spec.schema && Object.hasOwn(spec.schema.properties as object, "filesRead")) {
      const structured = { ...(result.structured as object), filesRead: ["a.ts", "c.ts"] }
      return { ...result, structured, text: JSON.stringify(structured) }
    }
    return result
  })
}

type AgentDispatch = Extract<WorkflowEvent, { type: "agent" }>

async function runBuiltinFake(name: string, args: unknown, cwd?: string): Promise<{
  status: string
  result: unknown
  error?: string
  dispatched: AgentDispatch[]
  logs: string[]
}> {
  const file = resolveWorkflowName(name, root)
  const dispatched: AgentDispatch[] = []
  const logs: string[] = []
  const outcome = await runWorkflow({
    file,
    args,
    overrides: cwd ? { cwd } : undefined,
    fake: true,
    quiet: true,
    onEvent: (ev) => {
      if (ev.type === "agent" && ev.state === "running" && ev.phaseTitle) {
        dispatched.push(ev)
      } else if (ev.type === "log") {
        logs.push(ev.message)
      }
    },
  })
  return { status: outcome.status, result: outcome.result, error: outcome.error, dispatched, logs }
}

describe("Phase 3 saved builtins", () => {
  test("registry discovers all 4 new builtins at tier builtin and parseWorkflow validates each", () => {
    const entries = listWorkflows(root)
    for (const name of NEW_BUILTINS) {
      const hit = entries.find((e) => e.name === name)
      assert.ok(hit, `expected ${name} in listWorkflows`)
      assert.equal(hit.tier, "builtin")
      const resolved = resolveWorkflowName(name, root)
      const parsed = parseWorkflow(readFileSync(resolved, "utf8"))
      assert.equal(parsed.meta.name, name)
      assert.equal(parsed.meta.defaultSandbox, "read-only")
    }
  })

  test("cross-family-review excludes authorFamily/skipProviders, skips synthesis on count=1, and passes claudeProfile safely", async (t) => {
    const repo = seedRepo(t)
    setupEnv(t)

    stubReviewReads(t)
    // Excluding codex leaves Neon + Claude, synthesizing with first surviving (Neon),
    // while forwarding claudeProfile to Claude only (not failing non-Claude calls).
    const two = await runBuiltinFake("cross-family-review", {
      target: "main..HEAD",
      authorFamily: "codex",
      claudeProfile: "icloud",
      count: 2,
    }, repo)
    assert.equal(two.status, "completed", two.error)
    const reviewDispatches = two.dispatched.filter((d) => d.phaseTitle === "Review")
    assert.deepEqual(
      reviewDispatches.map((d) => [d.provider, d.model]),
      [
        ["acp-antigravity", MODELS.geminiNeon],
        ["claude-code", MODELS.opus],
      ],
    )
    const synthDispatches = two.dispatched.filter((d) => d.phaseTitle === "Synthesize")
    assert.equal(synthDispatches.length, 1)
    assert.equal(synthDispatches[0]!.provider, "acp-antigravity")
    const out = two.result as { target: string; reviewers: Array<{ provider: string }>; verdict: string }
    assert.equal(out.target, "main..HEAD")
    assert.equal(out.reviewers.length, 2)
    // The schema fake pairs an approve vote with an introduced critical finding.
    assert.equal(out.verdict, "needs-changes")

    // Excluding 2 of the 3 automatic families with count=2 fails visibly (no automatic 4th family).
    const tooFew = await runBuiltinFake("cross-family-review", {
      target: "main..HEAD",
      authorFamily: "codex",
      skipProviders: ["gemini"],
      count: 2,
    }, repo)
    assert.equal(tooFew.status, "failed")
    assert.match(tooFew.error ?? "", /requested 2 distinct reviewer families, only 1 eligible/)
    assert.equal(tooFew.dispatched.length, 0)

    // count=1 skips Synthesize cleanly and forwards top-level claudeProfile only when claude-code runs
    const one = await runBuiltinFake("cross-family-review", {
      target: "HEAD~1..HEAD",
      excludeFamilies: ["codex", "antigravity", "muse"],
      claudeProfile: "icloud",
      count: 1,
    }, repo)
    assert.equal(one.status, "completed", one.error)
    assert.deepEqual(
      one.dispatched.map((d) => [d.phaseTitle, d.provider, d.model]),
      [["Review", "claude-code", MODELS.opus]],
    )
  })

  test("native Grok provider specs without a model do not inherit Cursor's model", async (t) => {
    setupEnv(t)
    const grok = { provider: "grok" }
    for (const [name, args] of [
      ["finder-verifier", { angles: ["bugs"], finder: grok, verifier: { provider: "muse" } }],
      ["fanout-audit", { prompt: "Audit", items: ["a.ts"], worker: grok }],
      ["premise-check", { plan: "Review the plan", challengers: [grok] }],
    ] as const) {
      const run = await runBuiltinFake(name, args)
      assert.equal(run.status, "completed", run.error)
      assert.equal(run.dispatched[0]!.provider, "grok", name)
      assert.equal(run.dispatched[0]!.model, MODELS.grokBuildFast, name)
    }
  })

  test("finder-verifier supports custom angles, cross-family finder/verifier, and models.* key names", async (t) => {
    setupEnv(t)
    const res = await runBuiltinFake("finder-verifier", {
      target: "src/dsl/models.ts",
      angles: ["correctness", "contracts"],
      finder: { provider: "acp-antigravity", model: "geminiHydrogen", effort: "low" },
      verifier: { provider: "muse", model: "museEmber", effort: "xhigh" },
      claudeProfile: "icloud",
    })
    assert.equal(res.status, "completed", res.error)
    const findDispatches = res.dispatched.filter((d) => d.phaseTitle === "Find")
    assert.equal(findDispatches.length, 2)
    for (const d of findDispatches) {
      assert.equal(d.provider, "acp-antigravity")
      assert.equal(d.model, MODELS.geminiHydrogen)
    }
    const verifyDispatches = res.dispatched.filter((d) => d.phaseTitle === "Verify")
    assert.equal(verifyDispatches.length, 2)
    for (const d of verifyDispatches) {
      assert.equal(d.provider, "muse")
      assert.equal(d.model, MODELS.museEmber)
    }
    const reportDispatches = res.dispatched.filter((d) => d.phaseTitle === "Report")
    assert.equal(reportDispatches.length, 1)
    assert.equal(reportDispatches[0]!.provider, "muse")
    assert.equal(reportDispatches[0]!.model, MODELS.museEmber)
    const r = JSON.parse(JSON.stringify(res.result)) as {
      angles: number
      totalCandidates: number
      refutedCount: number
      unverifiedCount: number
      findings: unknown[]
    }
    assert.equal(r.angles, 2)
    assert.equal(r.totalCandidates, 2)
    assert.equal(r.refutedCount, 0)
    assert.equal(r.unverifiedCount, 0)
    assert.equal(r.findings.length, 2)
  })

  test("fanout-audit processes items with structured results, supports synthesize=false, and validates required args", async (t) => {
    setupEnv(t)

    const multi = await runBuiltinFake("fanout-audit", {
      items: ["src/cli.ts", { id: "models", target: "src/dsl/models.ts", context: "Check family keys" }],
      prompt: "Audit invariants",
      worker: { provider: "acp-antigravity", model: "geminiNeon", effort: "low" },
    })
    assert.equal(multi.status, "completed", multi.error)
    assert.equal(multi.dispatched.filter((d) => d.phaseTitle === "Audit").length, 2)
    assert.equal(multi.dispatched.filter((d) => d.phaseTitle === "Synthesize").length, 1)
    assert.equal(multi.dispatched.find((d) => d.phaseTitle === "Synthesize")?.provider, "acp-antigravity")
    const mr = JSON.parse(JSON.stringify(multi.result)) as {
      totalItems: number
      completed: number
      failedItems: string[]
      items: Array<{ id: string }>
    }
    assert.equal(mr.totalItems, 2)
    assert.equal(mr.completed, 2)
    assert.deepEqual(mr.failedItems, [])
    assert.deepEqual(mr.items.map((x) => x.id), ["src/cli.ts", "models"])

    const single = await runBuiltinFake("fanout-audit", {
      items: ["one.ts"],
      prompt: "Check single item",
      synthesize: false,
    })
    assert.equal(single.status, "completed", single.error)
    assert.equal(single.dispatched.filter((d) => d.phaseTitle === "Synthesize").length, 0)

    const badEmpty = await runBuiltinFake("fanout-audit", { items: [], prompt: "Audit" })
    assert.equal(badEmpty.status, "failed")
    assert.match(badEmpty.error ?? "", /non-empty array/)

    const badNoPrompt = await runBuiltinFake("fanout-audit", { items: ["a.ts"] })
    assert.equal(badNoPrompt.status, "failed")
    assert.match(badNoPrompt.error ?? "", /prompt/)
  })

  test("premise-check honors authorFamily/skipProviders, enforces distinct families for count>1, and validates plan", async (t) => {
    setupEnv(t)

    const one = await runBuiltinFake("premise-check", {
      plan: "Move provider X to host Y",
      authorFamily: "codex",
      count: 1,
    })
    assert.equal(one.status, "completed", one.error)
    assert.deepEqual(
      one.dispatched.map((d) => [d.phaseTitle, d.provider, d.model]),
      [["Challenge", "acp-antigravity", MODELS.geminiNeon]],
    )

    // With count=2 and gemini excluded, the two remaining routed families fill the panel.
    const two = await runBuiltinFake("premise-check", {
      plan: "Rebuild cluster pool",
      excludeFamilies: ["gemini"],
      skipProviders: ["acp-cursor"],
      claudeProfile: "icloud",
      count: 2,
    })
    assert.equal(two.status, "completed", two.error)
    const challengers = two.dispatched.filter((d) => d.phaseTitle === "Challenge")
    assert.deepEqual(
      challengers.map((d) => [d.provider, d.model]),
      [
        ["claude-code", MODELS.opus],
        ["codex", MODELS.astra],
      ],
    )
    const synth = two.dispatched.filter((d) => d.phaseTitle === "Synthesize")
    assert.equal(synth.length, 1)
    assert.equal(synth[0]!.provider, "claude-code")

    const badPlan = await runBuiltinFake("premise-check", {})
    assert.equal(badPlan.status, "failed")
    assert.match(badPlan.error ?? "", /non-empty "plan" string/)
  })
})

const STUB_DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n export const a = 1\n+export const b = a / 0\n"
const STUB_CHANGE = {
  kind: "diff" as const,
  fingerprint: "stub-patch",
  label: "the change HEAD~1..HEAD",
  files: [{ path: "a.ts", additions: 1, deletions: 0 }],
  fileCount: 1,
  additions: 1,
  deletions: 0,
  bytes: STUB_DIFF.length,
  diff: STUB_DIFF,
  diffFile: null,
}

async function runBuiltinStubbed(
  name: string,
  args: unknown,
  handler: (prompt: string, opts: AgentOpts | undefined, callIndex: number) => unknown | Promise<unknown>,
  gitDiff: NonNullable<WorkflowGlobals["gitDiff"]> = async () => STUB_CHANGE,
): Promise<{
  result: unknown
  calls: Array<{ prompt: string; opts: AgentOpts | undefined }>
  logs: string[]
}> {
  const file = resolveWorkflowName(name, root)
  const { body } = parseWorkflow(readFileSync(file, "utf8"))
  const calls: Array<{ prompt: string; opts: AgentOpts | undefined }> = []
  const logs: string[] = []
  const globals: WorkflowGlobals = {
    agent: async <T = string>(prompt: string, opts?: AgentOpts): Promise<T> => {
      const idx = calls.length
      calls.push({ prompt, opts })
      return (await handler(prompt, opts, idx)) as T
    },
    parallel: async <T>(thunks: Array<() => Promise<T>>): Promise<T[]> =>
      Promise.all(
        thunks.map(async (fn) => {
          try {
            return await fn()
          } catch {
            return null as unknown as T
          }
        }),
      ),
    pipeline: async (items, ...stages) =>
      Promise.all(
        items.map(async (item, index) => {
          let prev: unknown = item
          try {
            for (const stage of stages) {
              if (prev === null) break
              prev = await stage(prev, item, index)
            }
            return prev
          } catch {
            return null
          }
        }),
      ),
    phase: () => {},
    log: (msg) => logs.push(msg),
    now: () => 0,
    random: () => 0.5,
    budget: { total: null, spent: () => 0, remaining: () => Infinity },
    args,
    gitDiff,
  }
  const result = JSON.parse(JSON.stringify(await runInSandbox({ body, filename: file, globals })))
  return { result, calls, logs }
}

describe("Phase 3 saved builtins (contract & failure-path coverage)", () => {
  test("cross-family-review enforces exclusions on explicit reviewers/synthesizer, dedupes names globally, forwards claudeProfile selectively, and handles partial/total failure", async () => {
    await assert.rejects(
      runBuiltinStubbed(
        "cross-family-review",
        { authorFamily: "codex", reviewers: [{ provider: "codex" }, { provider: "claude-code" }] },
        () => ({ verdict: "approve", assessment: "ok", findings: [] }),
      ),
      /conflicts with exclusions/,
    )

    await assert.rejects(
      runBuiltinStubbed(
        "cross-family-review",
        { authorFamily: "claude", synthesizer: { provider: "claude-code" } },
        () => ({ verdict: "approve", assessment: "ok", findings: [] }),
      ),
      /conflicts with exclusions/,
    )

    await assert.rejects(
      runBuiltinStubbed(
        "cross-family-review",
        { excludeFamilies: ["gemini", "claude", "codex"] },
        () => ({}),
      ),
      /left no eligible reviewers/,
    )

    // Duplicate names ["A", "A", "A #2"] must disambiguate cleanly with unique foundBy schema enums
    const dup = await runBuiltinStubbed(
      "cross-family-review",
      {
        target: "HEAD~1..HEAD",
        claudeProfile: "icloud",
        reviewers: [
          { provider: "muse", name: "A" },
          { provider: "claude-code", name: "A" },
          { provider: "acp-antigravity", name: "A #2" },
        ],
        synthesizer: { provider: "acp-antigravity", model: "geminiHydrogen", effort: "low" },
      },
      (_prompt, opts) => {
        if (opts?.phase === "Review") {
          if (opts.provider === "claude-code") assert.equal(opts.claudeProfile, "icloud")
          else assert.equal(opts?.claudeProfile, undefined)
          return { verdict: "comment", assessment: "a", findings: [], ...READ }
        }
        const enumValues = (opts?.schema as { properties: { findings: { items: { properties: { foundBy: { items: { enum: string[] } } } } } } })
          .properties.findings.items.properties.foundBy.items.enum
        assert.equal(new Set(enumValues).size, enumValues.length)
        assert.deepEqual(Array.from(enumValues), ["A", "A #2", "A #2 #2"])
        return { verdict: "comment", findings: [], report: "merged" }
      },
    )
    assert.deepEqual(
      dup.calls.map((c) => [c.opts?.phase, c.opts?.label, c.opts?.provider, c.opts?.claudeProfile]),
      [
        ["Review", "review: A", "muse", undefined],
        ["Review", "review: A #2", "claude-code", "icloud"],
        ["Review", "review: A #2 #2", "acp-antigravity", undefined],
        ["Synthesize", "synthesize", "acp-antigravity", undefined],
      ],
    )

    // Default-panel fallback: strictly Neon high -> Opus high -> Astra medium (no automatic 4th family).
    // When Neon fails on default count=2, backfill to Opus + Astra cleanly.
    const fallback = await runBuiltinStubbed("cross-family-review", "HEAD~2..HEAD", (_p, opts) => {
      if (opts?.phase === "Synthesize") {
        return { verdict: "approve", findings: [], report: "merged after fallback" }
      }
      if (opts?.provider === "acp-antigravity") throw new Error("You've hit your usage limit")
      return { verdict: "approve", assessment: "clean", findings: [], ...READ }
    })
    assert.deepEqual(
      fallback.calls.filter((c) => c.opts?.phase === "Review").map((c) => [c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [
        ["acp-antigravity", MODELS.geminiNeon, "high"],
        ["claude-code", MODELS.opus, "high"],
        ["codex", MODELS.astra, "medium"],
      ],
    )
    assert.equal(fallback.calls.filter((c) => c.opts?.phase === "Synthesize").length, 1)
    assert.deepEqual(
      (fallback.result as { reviewers: Array<{ provider: string }> }).reviewers.map((r) => r.provider),
      ["claude-code", "codex"],
    )

    // When 2 of the 3 automatic families fail on default count=2, fail visibly (never fall through to Muse/Cursor or dilute count).
    const attemptedExhausted: string[] = []
    await assert.rejects(
      runBuiltinStubbed("cross-family-review", "HEAD~2..HEAD", (_p, opts) => {
        attemptedExhausted.push(opts!.provider!)
        if (opts?.provider === "acp-antigravity") throw new Error("You've hit your usage limit")
        if (opts?.provider === "codex") throw new Error("API error 429: Subscription quota exhausted")
        return { verdict: "approve", assessment: "clean", findings: [], ...READ }
      }),
      /completed only 1 of 2 reviews/,
    )
    assert.deepEqual(attemptedExhausted, ["acp-antigravity", "claude-code", "codex"])

    // Explicit reviewers with count=1 walks the ordered list until one succeeds (stopping before later fallbacks)
    const orderedOne = await runBuiltinStubbed(
      "cross-family-review",
      {
        target: "HEAD~1..HEAD",
        count: 1,
        reviewers: [
          { provider: "muse", model: "museEmber" },
          { provider: "grok", model: "grok" },
          { provider: "claude-code", model: "opus" },
          { provider: "muse", model: "museWonderFull" },
        ],
      },
      (_p, opts) => {
        if (opts?.provider === "muse" && opts.model === MODELS.museEmber) throw new Error("API error 429: quota exhausted")
        if (opts?.provider === "grok") throw new Error("API error (status 402 Payment Required): balance exhausted")
        return { verdict: "approve", assessment: "clean", findings: [], ...READ }
      },
    )
    assert.deepEqual(
      orderedOne.calls.map((c) => [c.opts?.provider, c.opts?.model]),
      [
        ["muse", MODELS.museEmber],
        ["grok", MODELS.grok],
        ["claude-code", MODELS.opus],
      ],
    )
    assert.equal((orderedOne.result as { reviewers: Array<{ provider: string }> }).reviewers.length, 1)

    // With no count the supplied list is the requested panel, not permission to substitute outsiders.
    const attempted: string[] = []
    await assert.rejects(
      runBuiltinStubbed("cross-family-review", { reviewers: [{ provider: "codex" }, { provider: "acp-antigravity" }] },
        (_p, opts) => {
          attempted.push(opts!.provider!)
          if (opts?.provider === "codex") throw new Error("quota_exceeded")
          return { verdict: "approve", assessment: "clean", findings: [], ...READ }
        }),
      /1 of 2.*Codex/,
    )
    assert.deepEqual(attempted, ["codex", "acp-antigravity"])

    await assert.rejects(
      runBuiltinStubbed("cross-family-review", { target: "HEAD" }, () => {
        throw new Error("boom")
      }),
      /all reviewers failed/,
    )
  })

  test("cross-family-review requires distinct eligible seats and skips redundant alternatives", async () => {
    let calls = 0
    for (const args of [
      { authorFamily: "claude", reviewers: [{ provider: "acp-antigravity", model: "opus" }] },
      { authorFamily: "openai", reviewers: [{ provider: "opencode", model: "openai/" + MODELS.astra }] },
      { skipProviders: ["acp-antigravity"], reviewers: [{ provider: "acp-antigravity", model: "opus" }] },
      { authorFamily: "codex", synthesizer: { provider: "acp-cursor", model: "astra" } },
    ]) {
      await assert.rejects(runBuiltinStubbed("cross-family-review", args, () => calls++), /conflicts with exclusions/)
    }
    for (const args of [
      { count: 2, reviewers: [{ provider: "muse" }] },
      { count: 2, reviewers: [{ provider: "acp-cursor" }, { provider: "grok" }] },
      { count: 2, reviewers: [{ provider: "acp-antigravity", model: "opus" }, { provider: "claude-code" }] },
      { count: 2, authorFamily: "openai", skipProviders: ["antigravity"] },
    ]) {
      await assert.rejects(runBuiltinStubbed("cross-family-review", args, () => calls++), /2 distinct.*only 1/)
    }
    assert.equal(calls, 0)

    const result = await runBuiltinStubbed("cross-family-review", {
      count: 2, reviewers: [{ provider: "acp-cursor" }, { provider: "grok" }, { provider: "muse" }],
    }, (_p, opts) => opts?.phase === "Synthesize" ? { verdict: "approve", findings: [], report: "ok" }
      : { verdict: "approve", assessment: "ok", findings: [], ...READ })
    assert.deepEqual(result.calls.map(c => c.opts?.provider), ["acp-cursor", "muse", "acp-cursor"])
    assert.equal(result.calls[0]!.opts?.model, MODELS.grok)
  })

  test("cross-family-review routes Neon high -> Opus high -> Astra medium across authors, provider-only Codex, fallbacks, explicit overrides, and refuses retired Sol", async () => {
    const cleanReview = (_p: string, opts?: AgentOpts) =>
      opts?.phase === "Synthesize"
        ? { verdict: "approve", findings: [], report: "combined" }
        : { verdict: "approve", assessment: "ok", findings: [], ...READ }

    // Default panel order without author exclusions (count=3 proves full Neon -> Opus -> Astra order and efforts).
    const allThree = await runBuiltinStubbed("cross-family-review", { target: "HEAD~1..HEAD", count: 3 }, cleanReview)
    assert.deepEqual(
      allThree.calls.filter((c) => c.opts?.phase === "Review").map((c) => [c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [
        ["acp-antigravity", MODELS.geminiNeon, "high"],
        ["claude-code", MODELS.opus, "high"],
        ["codex", MODELS.astra, "medium"],
      ],
    )

    // Author exclusion matrix (Gemini, Claude, Codex) for count=1 and count=2.
    const authorMatrix: Array<[string, number, Array<[string, string, string]>]> = [
      ["gemini", 1, [["claude-code", MODELS.opus, "high"]]],
      ["gemini", 2, [["claude-code", MODELS.opus, "high"], ["codex", MODELS.astra, "medium"]]],
      ["claude", 1, [["acp-antigravity", MODELS.geminiNeon, "high"]]],
      ["claude", 2, [["acp-antigravity", MODELS.geminiNeon, "high"], ["codex", MODELS.astra, "medium"]]],
      ["codex", 1, [["acp-antigravity", MODELS.geminiNeon, "high"]]],
      ["codex", 2, [["acp-antigravity", MODELS.geminiNeon, "high"], ["claude-code", MODELS.opus, "high"]]],
    ]
    for (const [authorFamily, count, expected] of authorMatrix) {
      const run = await runBuiltinStubbed("cross-family-review", { target: "HEAD~1..HEAD", authorFamily, count }, cleanReview)
      assert.deepEqual(
        run.calls.filter((c) => c.opts?.phase === "Review").map((c) => [c.opts?.provider, c.opts?.model, c.opts?.effort]),
        expected,
        `authorFamily=${authorFamily} count=${count}`,
      )
    }

    // Fallback when Neon fails for Claude-authored count=1: cleanly falls back to Astra medium (never Sol or Muse/Cursor).
    const claudeAuthorCount1NeonDown = await runBuiltinStubbed(
      "cross-family-review",
      { target: "HEAD~1..HEAD", authorFamily: "claude", count: 1 },
      (_p, opts) => {
        if (opts?.provider === "acp-antigravity") throw new Error("quota exhausted")
        return { verdict: "approve", assessment: "ok", findings: [], ...READ }
      },
    )
    assert.deepEqual(
      claudeAuthorCount1NeonDown.calls.map((c) => [c.opts?.phase, c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [
        ["Review", "acp-antigravity", MODELS.geminiNeon, "high"],
        ["Review", "codex", MODELS.astra, "medium"],
      ],
    )
    assert.deepEqual(
      (claudeAuthorCount1NeonDown.result as { reviewers: Array<{ provider: string; model: string }> }).reviewers.map((r) => [r.provider, r.model]),
      [["codex", MODELS.astra]],
    )

    // When Neon fails for Claude-authored count=2, only Astra completes: must fail visibly rather than auto-selecting a 4th family or diluting count.
    const claudeCount2Attempts: Array<[string | undefined, string | undefined, string | undefined]> = []
    await assert.rejects(
      runBuiltinStubbed(
        "cross-family-review",
        { target: "HEAD~1..HEAD", authorFamily: "claude", count: 2 },
        (_p, opts) => {
          claudeCount2Attempts.push([opts?.provider, opts?.model, opts?.effort])
          if (opts?.provider === "acp-antigravity") throw new Error("quota exhausted")
          return { verdict: "approve", assessment: "ok", findings: [], ...READ }
        },
      ),
      /completed only 1 of 2 reviews/,
    )
    assert.deepEqual(claudeCount2Attempts, [
      ["acp-antigravity", MODELS.geminiNeon, "high"],
      ["codex", MODELS.astra, "medium"],
    ])

    // Deliberate explicit non-Sol overrides (including non-default providers Muse/Cursor) remain allowed.
    const explicitNonDefault = await runBuiltinStubbed(
      "cross-family-review",
      {
        target: "HEAD~1..HEAD",
        reviewers: [{ provider: "muse" }, { provider: "acp-cursor" }],
      },
      cleanReview,
    )
    assert.deepEqual(
      explicitNonDefault.calls.filter((c) => c.opts?.phase === "Review").map((c) => [c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [
        ["muse", MODELS.museEmber, "xhigh"],
        ["acp-cursor", MODELS.grok, "high"],
      ],
    )

    // Provider-only Codex requests (including exact w-2782 shape { provider: "codex", effort: "high" }) default to Astra, never Sol.
    const providerOnlyCodex = await runBuiltinStubbed(
      "cross-family-review",
      { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "codex", effort: "high" }] },
      cleanReview,
    )
    assert.deepEqual(
      providerOnlyCodex.calls.map((c) => [c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [["codex", MODELS.astra, "high"]],
    )
    const providerOnlyDefaultEffort = await runBuiltinStubbed(
      "cross-family-review",
      { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "codex" }] },
      cleanReview,
    )
    assert.deepEqual(
      providerOnlyDefaultEffort.calls.map((c) => [c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [["codex", MODELS.astra, "medium"]],
    )

    // Explicit non-Sol model overrides are preserved verbatim.
    const explicitOverrides = await runBuiltinStubbed(
      "cross-family-review",
      {
        target: "HEAD~1..HEAD",
        reviewers: [
          { provider: "codex", model: MODELS.terra, effort: "low" },
          { provider: "acp-antigravity", model: "geminiCarbon", effort: "high" },
        ],
        synthesizer: { provider: "codex" },
      },
      cleanReview,
    )
    assert.deepEqual(
      explicitOverrides.calls.map((c) => [c.opts?.phase, c.opts?.provider, c.opts?.model, c.opts?.effort]),
      [
        ["Review", "codex", MODELS.terra, "low"],
        ["Review", "acp-antigravity", MODELS.geminiCarbon, "high"],
        ["Synthesize", "codex", MODELS.astra, "medium"],
      ],
    )

    // Retired Sol model overrides are refused before launching any agent.
    let retiredCalls = 0
    for (const args of [
      { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "codex", model: "sol" }] },
      { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "codex", model: "gpt-6.2-sol" }] },
      { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "opencode", model: "openai/gpt-6.2-sol" }] },
      { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "codex", model: "gpt-6.1-sol" }] },
      { target: "HEAD~1..HEAD", count: 2, synthesizer: { provider: "codex", model: "sol" } },
    ]) {
      await assert.rejects(runBuiltinStubbed("cross-family-review", args, () => {
        retiredCalls++
        return {}
      }), /retired \(Sol\)/)
    }
    assert.equal(retiredCalls, 0)
  })

  test("cross-family-review falls back only among successful reviewers for implicit synthesis", async () => {
    const reviewers = [{ provider: "acp-antigravity" }, { provider: "claude-code" }]
    const args = { count: 2, reviewers: [...reviewers, { provider: "muse" }], claudeProfile: "icloud" }
    const failed = "Antigravity completed the ACP turn without assistant text"
    const attempts: string[] = []
    const run = (pin: boolean, allFail: boolean) => runBuiltinStubbed("cross-family-review",
      pin ? { ...args, synthesizer: reviewers[0] } : args, (_prompt, opts) => {
        if (opts?.phase === "Review") return { verdict: "comment", assessment: "ok", findings: [], ...READ }
        attempts.push(opts!.provider!)
        if (allFail || opts?.provider === "acp-antigravity") throw new Error(failed)
        return { verdict: "comment", report: "combined", findings: [] }
      })
    const recovered = await run(false, false)
    assert.deepEqual(attempts.splice(0), ["acp-antigravity", "claude-code"])
    assert.equal(recovered.calls[2]!.prompt, recovered.calls[3]!.prompt)
    assert.equal(recovered.calls[3]!.opts?.claudeProfile, "icloud")
    assert.ok(recovered.calls.every(c => c.opts?.sandbox === "read-only"))
    await assert.rejects(run(true, false), /without assistant text/)
    assert.deepEqual(attempts.splice(0), ["acp-antigravity"])
    await assert.rejects(run(false, true), /synthesis failed/)
    assert.deepEqual(attempts, ["acp-antigravity", "claude-code"])
  })

  test("synthesis fallback preserves a compatible Antigravity variant and effort", async () => {
    const variant = { provider: "acp-antigravity", model: MODELS.geminiNeon + "-high", effort: "high" }
    const run = await runBuiltinStubbed("cross-family-review", { reviewers: [{ provider: "muse" }, variant] }, (_, opts) => {
      if (opts?.phase === "Review") return { verdict: "approve", assessment: "ok", findings: [], ...READ }
      if (opts?.provider === "muse") throw new Error("failed synthesis")
      return { verdict: "approve", report: "combined", findings: [] }
    })
    const last = run.calls.at(-1)!.opts!
    assert.equal(last.model, variant.model)
    assert.equal(last.effort, variant.effort)
  })

  test("cross-family-review CLI recovers denied/empty ACP, Cursor refusal and an unknown native Grok pin; wait rejects a partial panel",
    { skip: process.platform === "win32" }, (t) => {
      const cwd = seedRepo(t)
      const home = setupEnv(t)
      const grok = join(home, "grok.cjs")
      writeFileSync(grok, `#!/usr/bin/env node
        const args = process.argv.slice(2)
        const flag = name => args[args.indexOf(name) + 1]
        if (args[0] === "--version") { console.log("1.0.106"); process.exit(0) }
        if (flag("-m") !== "${MODELS.grokBuildFast}") {
          console.error("unknown model id " + flag("-m"))
          process.exit(2)
        }
        const prompt = require("node:fs").readFileSync(flag("--prompt-file"), "utf8")
        if (flag("--sandbox") !== "read-only" || !prompt.includes("+export const c = 3")) process.exit(3)
        const review = { verdict: "comment", assessment: "reviewed", findings: [], diffRead: "read", filesRead: ["a.ts", "c.ts"] }
        console.log(JSON.stringify({ type: "text", data: JSON.stringify(review) }))
        console.log(JSON.stringify({ type: "end", stopReason: "end_turn" }))
      `, { mode: 0o755 })
      // The Cursor binary resolves, so the worker's own private-inference refusal is what stops it; launching it would leave a marker.
      const cursorLaunched = join(home, "cursor-launched")
      writeFileSync(join(home, "must-not-launch"), `#!/bin/sh\ntouch ${JSON.stringify(cursorLaunched)}\nexit 1\n`, { mode: 0o755 })
      const log = join(home, "agy-log.jsonl")
      const env = {
        ...process.env, HOME: home, AGY_BIN: join(root, "test/fixtures/antigravity-acp/agy.cjs"),
        FAKE_AGY_SCENARIO: "permissions-empty", FAKE_AGY_LOG: log,
        FAKE_AGY_PERM_PROBES: JSON.stringify([{ id: "edit", toolCall: { kind: "edit", rawInput: { TargetFile: "c.ts" } } }]),
        CURSOR_AGENT_BIN: join(home, "must-not-launch"), CURSOR_PRIVATE_INFERENCE_CONFIG: "fixture",
        GROK_BIN: grok, GH_TOKEN: "unused-fixture",
      }
      const cli = (...args: string[]) => spawnSync(process.execPath,
        ["--import", join(root, "test/register.mjs"), join(root, "src/cli.ts"), ...args, "--json"],
        { cwd, env, encoding: "utf8", timeout: 20_000 })
      const run = (count: number, reviewers: unknown[]) => {
        const args = { target: "main..HEAD", authorFamily: "codex", skipProviders: ["muse", "claude-code"], count, reviewers }
        const launch = cli("run", "cross-family-review", "--no-serve", "--detach", "--sandbox", "workspace-write", "--args", JSON.stringify(args))
        assert.equal(launch.status, 0, launch.stderr)
        return cli("wait", JSON.parse(launch.stdout).runId, "--poll-ms", "50", "--timeout-ms", "15000")
      }

      const gemini = { provider: "acp-antigravity" }
      const recovered = run(1, [gemini, { provider: "acp-cursor" }, { provider: "grok", model: "grok" }, { provider: "grok" }])
      assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr)
      const done = JSON.parse(recovered.stdout)
      assert.equal(done.status, "completed")
      assert.deepEqual(done.agentCounts, { done: 1, failed: 3, unfinished: 0, skipped: 0 })
      assert.match(readFileSync(log, "utf8"), /"optionId":"do-not-run"/)
      assert.match(done.agents[0].error, /without assistant text/)
      assert.match(done.agents[1].error, /private-inference/)
      assert.equal(existsSync(cursorLaunched), false)
      assert.ok(done.agents[2].error.includes("unknown model id " + MODELS.grok))
      assert.equal(done.result.reviewers[0].model, MODELS.grokBuildFast)

      const partial = run(2, [gemini, { provider: "grok", model: "grokBuildFast" }])
      const failed = JSON.parse(partial.stdout)
      assert.equal(partial.status, 1, partial.stdout + partial.stderr)
      assert.equal(failed.status, "failed")
      assert.match(failed.error, /1 of 2/)
      assert.deepEqual(failed.agentCounts, { done: 1, failed: 1, unfinished: 0, skipped: 0 })
      assert.equal(failed.result, undefined)
    })

  test("cross-family-review fallback and resume preserve journal slots through real Runtime.parallel", async (t) => {
    const repo = seedRepo(t)
    setupEnv(t)
    const file = resolveWorkflowName("cross-family-review", root)
    const { body } = parseWorkflow(readFileSync(file, "utf8"))
    const runId = "wf_cross_family_resume_test"
    const args = {
      target: "HEAD~1..HEAD",
      count: 2,
      reviewers: [
        { provider: "muse", model: "museEmber", name: "R1" },
        { provider: "claude-code", model: "opus", name: "R2" },
        { provider: "claude-code", model: "opus", name: "R3" },
        { provider: "grok", model: "grok", name: "R4" },
      ],
    }

    const executeRun = async (
      resume: boolean,
      onRun: (spec: AgentSpec, label: string) => AgentResult,
    ) => {
      const executed: Array<{ provider: ProviderId; model: string | undefined; phase: string }> = []
      const events: WorkflowEvent[] = []
      const sink: EventSink = {
        emit: (e) => {
          events.push({ ...e, t: Date.now() } as WorkflowEvent)
        },
        close: async () => {},
      }
      const factory: WorkerFactory = {
        get(id: ProviderId): Worker {
          return {
            id,
            async runAgent(spec: AgentSpec, _ctx: WorkerContext): Promise<AgentResult> {
              const phase = spec.prompt.includes("synthesizing") ? "Synthesize" : "Review"
              executed.push({ provider: id, model: spec.model, phase })
              return onRun(spec, phase)
            },
            async shutdown() {},
          }
        },
        async shutdownAll() {},
      }
      const loaded: LoadedJournal = resume ? Journal.load(runId) : { results: new Map(), indexByKey: new Map() }
      const runtime = new Runtime({
        runId,
        defaults: { ...DEFAULTS, localConcurrency: 4, cwd: repo, sandbox: "read-only" },
        factory,
        journal: new Journal(runId),
        loaded,
        events: sink,
        args,
        seed: 7,
        baseTimeMs: 1_000_000,
        signal: new AbortController().signal,
      })
      try {
        const out = JSON.parse(JSON.stringify(await runInSandbox({ body, filename: file, globals: runtime.globals() })))
        return { out, executed, events }
      } finally {
        await runtime.settle()
      }
    }

    // Attempt 1: Wave 1 [R1(muse), R2(claude)] both fail; Wave 2 [R3(claude), R4(grok)] -> R3 succeeds, R4 fails (402).
    let claudeCalls1 = 0
    await assert.rejects(executeRun(false, (spec) => {
      if (spec.provider === "muse") {
        throw new AgentError({ provider: "muse", code: "turn_failed", message: "API error 429: Subscription quota exhausted" })
      }
      if (spec.provider === "grok") {
        throw new AgentError({ provider: "grok", code: "provider_error", message: "API error (status 402 Payment Required)" })
      }
      claudeCalls1 += 1
      if (claudeCalls1 === 1) {
        throw new AgentError({ provider: "claude-code", code: "provider_error", message: "transient R2 failure" })
      }
      const payload = { verdict: "approve", assessment: "from-R3", findings: [], diffRead: "read", filesRead: ["c.ts"] }
      return { text: JSON.stringify(payload), structured: payload, status: "completed", usage: emptyUsage() }
    }), /1 of 2/)

    // Attempt 2 (resume): R1 now recovers while R2 still fails, shrinking Wave 2 from 2 slots to 1 ([R3]).
    // R3 must replay from its own journal slot (cached, never re-billed or cross-replayed under R2).
    const second = await executeRun(true, (spec, phase) => {
      if (phase === "Synthesize") {
        const payload = { verdict: "approve", findings: [], report: "merged R1+R3" }
        return { text: JSON.stringify(payload), structured: payload, status: "completed", usage: emptyUsage() }
      }
      if (spec.provider === "muse") {
        const payload = { verdict: "approve", assessment: "from-R1", findings: [], diffRead: "read", filesRead: ["c.ts"] }
        return { text: JSON.stringify(payload), structured: payload, status: "completed", usage: emptyUsage() }
      }
      // Only R2 should invoke claude-code during Review; R3 must hit the journal cache.
      throw new AgentError({ provider: "claude-code", code: "provider_error", message: "R2 still down" })
    })
    assert.deepEqual(
      second.out.reviewers.map((r: { reviewer: string; assessment: string }) => [r.reviewer, r.assessment]),
      [
        ["R1", "from-R1"],
        ["R3", "from-R3"],
      ],
    )
    const cachedR3 = second.events.find((e) => e.type === "agent" && e.label === "review: R3" && e.cached === true)
    assert.ok(cachedR3, "expected R3 to replay from cache on resume despite changed wave length")
    assert.deepEqual(
      second.executed.filter((e) => e.phase === "Review").map((e) => e.provider),
      ["muse", "claude-code"],
    )

    // Same ref expression, size and line counts, different patch: the old reviews cannot fill any seat.
    writeFileSync(join(repo, "d.ts"), "export const d = 4\n")
    execFileSync("git", ["add", "d.ts"], { cwd: repo })
    execFileSync("git", ["commit", "-qm", "three"], { cwd: repo })
    const changed = await executeRun(true, (_spec, phase) => {
      const payload = phase === "Synthesize"
        ? { verdict: "comment", findings: [], report: "new patch" }
        : { verdict: "comment", assessment: "new patch", findings: [], diffRead: "read", filesRead: ["d.ts"] }
      return { text: JSON.stringify(payload), structured: payload, status: "completed", usage: emptyUsage() }
    })
    assert.deepEqual(changed.executed.filter(e => e.phase === "Review").map(e => e.provider), ["muse", "claude-code"])
  })

  for (const target of ["main..HEAD", "."]) {
    test(`resume invalidates both reviews and synthesis for changed contents of ${target} even with identical findings`, async (t) => {
      const cwd = seedRepo(t)
      setupEnv(t)
      stubReviewReads(t)
      const file = resolveWorkflowName("cross-family-review", root)
      const run = async (resumeRunId?: string) => {
        const fresh: string[] = []
        const outcome = await runWorkflow({
          file, args: { target }, overrides: { cwd }, fake: true, quiet: true, resumeRunId,
          onEvent(event) {
            if (event.type === "agent" && event.state === "running" && !event.cached) fresh.push(event.phaseTitle!)
          },
        })
        assert.equal(outcome.status, "completed", outcome.error)
        return { runId: outcome.runId, fresh }
      }
      const { runId } = await run()
      assert.deepEqual((await run(runId)).fresh, [])
      // Reviewers see working bytes even when Git is told not to check for changes.
      if (target === ".") execFileSync("git", ["update-index", "--assume-unchanged", "c.ts"], { cwd })
      const edits = ["4", "40"]
      if (target !== ".") edits.push("1".repeat(121_000), "2".repeat(121_000))
      for (const value of edits) {
        writeFileSync(join(cwd, "c.ts"), `export const c = ${value}\n`)
        if (target !== ".") execFileSync("git", ["commit", "-qam", "changed"], { cwd })
        assert.deepEqual((await run(runId)).fresh, ["Review", "Review", "Synthesize"])
      }
      assert.deepEqual((await run(runId)).fresh, [])
    })
  }

  test("cross-family-review blocks only confirmed introduced or newly reached high/critical defects", async () => {
    const introduced = { file: "a.ts", title: "bad input", why: "new caller reaches the bad path", severity: "high", origin: "introduced" }
    const existing = { ...introduced, origin: "pre-existing", why: "already reachable", baseEvidence: "abc123:a.ts:1 has the same caller and failure" }
    for (const count of [1, 2]) {
      for (const [finding, expected] of [
        [introduced, "needs-changes"],
        [{ ...introduced, severity: "critical" }, "needs-changes"],
        [{ ...introduced, severity: "medium" }, "comment"],
        [existing, "comment"],
      ] as const) {
        const { result, calls } = await runBuiltinStubbed("cross-family-review", { count }, (_, opts) => {
          // A contradictory model vote must not override the retained findings.
          const verdict = expected === "comment" ? "needs-changes" : "approve"
          return opts?.phase === "Review"
            ? { ...READ, assessment: "reviewed", verdict, findings: [finding] }
            : { report: "merged", verdict, findings: [{ ...finding, foundBy: ["A"] }] }
        })
        for (const { prompt, opts } of calls) {
          const schema = opts?.schema as { properties: { findings: { items: { required: string[]; properties: Record<string, { enum?: string[] }> } } } }
          const item = schema.properties.findings.items
          assert.ok(item.required.includes("origin"))
          assert.deepEqual(Array.from(item.properties.origin!.enum!), ["introduced", "pre-existing"])
          assert.ok(item.properties.baseEvidence)
          assert.match(prompt, /newly reached/)
          assert.match(prompt, /base commit/)
          assert.match(prompt, /non-blocking notes/)
        }
        const review = result as { verdict: string; findings: typeof existing[]; report: string }
        assert.equal(review.verdict, expected)
        if (finding.origin === "pre-existing") {
          assert.equal(review.findings[0]?.baseEvidence, existing.baseEvidence)
          assert.match(review.report, /non-blocking note.*abc123/)
        }
      }
    }
    const { result } = await runBuiltinStubbed("cross-family-review", {}, (_, opts) =>
      opts?.phase === "Review"
        ? { ...READ, assessment: "suspected", verdict: "needs-changes", findings: [introduced] }
        : { report: "dropped false positive", verdict: "approve", findings: [] })
    assert.equal((result as { verdict: string }).verdict, "approve")

    for (const count of [1, 2]) {
      for (const [kind, finding] of [
        ["diff", { ...introduced, origin: "pre-existing" }],
        ["diff", { ...existing, baseEvidence: " " }],
        ["path", existing],
      ] as const) {
        const { result } = await runBuiltinStubbed(
          "cross-family-review",
          { count, target: kind === "path" ? "a.ts" : "HEAD~1..HEAD" },
          (_, opts) => opts?.phase === "Review"
            ? { ...READ, assessment: "reviewed", verdict: "comment", findings: [finding] }
            : { report: "merged", verdict: "comment", findings: [{ ...finding, foundBy: ["A"] }] },
          async () => ({ ...STUB_CHANGE, kind }),
        )
        const review = result as { verdict: string; reviewers: { verdict: string }[]; findings: typeof existing[]; report: string }
        for (const reviewer of review.reviewers) assert.equal(reviewer.verdict, "needs-changes")
        assert.equal(review.verdict, "needs-changes")
        assert.equal(review.findings[0]?.origin, "introduced")
        assert.ok(!Object.hasOwn(review.findings[0]!, "baseEvidence"))
        assert.doesNotMatch(review.report, /non-blocking note/)
      }
    }
  })

  test("cross-family-review gives every reviewer the real diff and requires a read attestation", async () => {
    const targets: Array<string | undefined> = []
    const res = await runBuiltinStubbed(
      "cross-family-review",
      { target: "HEAD~1..HEAD", count: 2, reviewers: [{ provider: "acp-cursor" }, { provider: "codex" }] },
      (prompt, opts) => {
        if (opts?.phase === "Synthesize") return { verdict: "needs-changes", findings: [], report: "merged" }
        // Both providers get the diff in the prompt and are not told to run git.
        assert.ok(prompt.includes(STUB_DIFF), "prompt carries the whole diff")
        assert.doesNotMatch(prompt, /git merge-base/)
        const schema = opts?.schema as { required: string[]; properties: Record<string, unknown> }
        assert.ok(schema.required.includes("diffRead") && schema.required.includes("filesRead"))
        assert.ok(schema.properties.diffRead)
        assert.ok(!Object.hasOwn(schema.properties.filesRead as object, "examples"))
        return { verdict: "needs-changes", assessment: "divides by zero", findings: [], ...READ }
      },
      async (o) => {
        targets.push(o?.target)
        return STUB_CHANGE
      },
    )
    assert.deepEqual(targets, ["HEAD~1..HEAD"])
    assert.equal((res.result as { change: { fileCount: number } }).change.fileCount, 1)

    // No target: the host resolves the default-branch comparison, not the reviewers.
    targets.length = 0
    await runBuiltinStubbed(
      "cross-family-review",
      { count: 1, reviewers: [{ provider: "acp-cursor" }] },
      () => ({ verdict: "approve", assessment: "ok", findings: [], ...READ }),
      async (o) => {
        targets.push(o?.target)
        return STUB_CHANGE
      },
    )
    assert.deepEqual(targets, [undefined])
  })

  test("cross-family-review points reviewers at the diff file and lists every file when the diff is over the cap", async () => {
    const files = Array.from({ length: 400 }, (_, i) => ({ path: `src/f${i}.ts`, additions: i + 1, deletions: 0 }))
    const res = await runBuiltinStubbed(
      "cross-family-review",
      { count: 1, reviewers: [{ provider: "acp-cursor" }] },
      (prompt) => {
        assert.ok(prompt.includes("/repo/.git/omegacode-review/review-abc.diff"))
        assert.ok(prompt.includes("too large to inline"))
        for (const f of files) assert.ok(prompt.includes(f.path), f.path)
        assert.ok(!prompt.includes("<diff>"))
        return { verdict: "approve", assessment: "ok", findings: [], diffRead: "read", filesRead: files.map(f => f.path) }
      },
      async (opts) => {
        assert.equal(opts?.listAllFiles, true)
        return { ...STUB_CHANGE, files, fileCount: files.length, diff: null, diffFile: "/repo/.git/omegacode-review/review-abc.diff" }
      },
    )
    assert.equal(res.calls.length, 1)
    assert.ok(res.calls[0]!.prompt.includes("400 files"))
  })

  test("cross-family-review fails the run when any reviewer could not read the change, and never reads as clean", async () => {
    const files = ["a.ts", "b.ts"].map(path => ({ path, additions: 1, deletions: 0 }))
    for (const filesRead of [["unrelated.ts"], ["a.ts"], ["a.ts", "a.ts"], ["a.ts", "not-b.ts"]]) {
      await assert.rejects(runBuiltinStubbed("cross-family-review", { count: 1 },
        () => ({ verdict: "approve", assessment: "clean", findings: [], diffRead: "read", filesRead }),
        async () => ({ ...STUB_CHANGE, files, fileCount: files.length }),
      ), /did not list/)
    }

    // One reviewer reads, the other cannot: the run still fails rather than reporting the survivor.
    await assert.rejects(
      runBuiltinStubbed(
        "cross-family-review",
        { target: "HEAD~1..HEAD", count: 2, reviewers: [{ provider: "codex" }, { provider: "acp-cursor", name: "Grok" }, { provider: "muse" }] },
        (_prompt, opts) =>
          opts?.provider === "acp-cursor"
            ? { verdict: "comment", assessment: "no terminal", findings: [], diffRead: "could_not_read", unreadableReason: "no terminal to run git", filesRead: [] }
            : { verdict: "approve", assessment: "ok", findings: [], ...READ },
      ),
      /Grok \(acp-cursor\/.*\): no terminal to run git.*could not read/,
    )

    // A reviewer that claims it read the diff but names no file is not trusted.
    await assert.rejects(
      runBuiltinStubbed("cross-family-review", { target: "HEAD~1..HEAD", count: 1, reviewers: [{ provider: "acp-cursor" }] }, () => ({
        verdict: "comment",
        assessment: "clean",
        findings: [],
        diffRead: "read",
        filesRead: [],
      })),
      /listed no files/,
    )

    // A target the host cannot resolve fails before any reviewer is launched.
    let launched = 0
    await assert.rejects(
      runBuiltinStubbed(
        "cross-family-review",
        { target: "nope" },
        () => {
          launched++
          return {}
        },
        async () => {
          throw new Error("gitDiff: target \"nope\" is not a ref range")
        },
      ),
      /gitDiff: target "nope"/,
    )
    assert.equal(launched, 0)
  })

  test("finder-verifier reconciles unverifiedCount, inherits finder into verifier/report, and warns on ignored claudeProfile", async () => {
    let verifyIdx = 0
    const res = await runBuiltinStubbed(
      "finder-verifier",
      {
        target: "HEAD~1..HEAD",
        angles: ["correctness"],
        finder: { provider: "acp-antigravity", model: "geminiHydrogen", effort: "low" },
        claudeProfile: "icloud",
      },
      (_prompt, opts) => {
        if (opts?.phase === "Find") {
          assert.equal(opts.provider, "acp-antigravity")
          assert.equal(opts.model, MODELS.geminiHydrogen)
          assert.equal(opts.claudeProfile, undefined)
          return {
            findings: [
              { file: "a.ts", title: "f1", why: "w1", severity: "high" },
              { file: "b.ts", title: "f2", why: "w2", severity: "low" },
              { file: "c.ts", title: "f3", why: "w3", severity: "medium" },
            ],
          }
        }
        if (opts?.phase === "Verify") {
          assert.equal(opts.provider, "acp-antigravity")
          assert.equal(opts.model, MODELS.geminiHydrogen)
          const idx = verifyIdx++
          if (idx === 0) return { verdict: "CONFIRMED", reason: "verified" }
          if (idx === 1) return { verdict: "REFUTED", reason: "false positive" }
          throw new Error("verifier timeout")
        }
        assert.equal(opts?.phase, "Report")
        assert.equal(opts?.provider, "acp-antigravity")
        assert.equal(opts?.effort, "medium")
        return "final report"
      },
    )
    assert.ok(res.logs.some((l) => /top-level "claudeProfile"/.test(l)))
    assert.ok(res.logs.some((l) => /1 candidate\(s\) could not be verified/.test(l)))
    assert.deepEqual(
      res.result,
      {
        target: "HEAD~1..HEAD",
        angles: 1,
        totalCandidates: 3,
        refutedCount: 1,
        unverifiedCount: 1,
        findings: [
          { file: "a.ts", title: "f1", why: "w1", severity: "high", angle: "correctness", verdict: "CONFIRMED", verdictReason: "verified" },
        ],
        report: "final report",
      },
    )

    await assert.rejects(
      runBuiltinStubbed("finder-verifier", { angles: ["correctness"] }, () => {
        throw new Error("finder crash")
      }),
      /all finder agents failed/,
    )
  })

  test("finder-verifier names every unfinished angle in partial runs, with or without findings, and leaves full runs unchanged", async () => {
    const run = (failing: string[], findings: unknown[]) =>
      runBuiltinStubbed(
        "finder-verifier",
        { target: "HEAD~1..HEAD", angles: ["correctness — logic", "security — injection", "tests — coverage"] },
        (prompt, opts) => {
          if (opts?.phase === "Find") {
            if (failing.some((angle) => prompt.includes(angle))) throw new Error("finder crash")
            return { findings: prompt.includes("correctness — logic") ? findings : [] }
          }
          if (opts?.phase === "Verify") {
            if (prompt.includes("unchecked")) throw new Error("verifier timeout")
            return { verdict: "CONFIRMED", reason: "verified" }
          }
          return "final report"
        },
      )
    const bug = { file: "a.ts", title: "f1", why: "w1", severity: "high" }
    const unchecked = { file: "b.ts", title: "unchecked", why: "w2", severity: "low" }
    const failed = ["security — injection", "tests — coverage"]
    const notice =
      "Incomplete coverage: 1/3 review angles completed. These angles did not finish, so nothing was checked " +
      "or ruled out for them (separate from unverified candidates, whose verifier failed):\n" +
      "- security — injection\n- tests — coverage"
    const confirmed = { ...bug, angle: "correctness", verdict: "CONFIRMED", verdictReason: "verified" }
    const base = { target: "HEAD~1..HEAD", angles: 3, refutedCount: 0 }

    const withFindings = await run(failed, [bug, unchecked])
    assert.deepEqual(withFindings.result, {
      ...base,
      completedAngles: 1,
      failedAngles: failed,
      totalCandidates: 2,
      unverifiedCount: 1,
      findings: [confirmed],
      report: `${notice}\n\nfinal report`,
    })
    assert.ok(withFindings.calls.at(-1)!.prompt.includes(notice))

    const noFindings = await run(failed, [])
    assert.deepEqual(noFindings.result, {
      ...base,
      completedAngles: 1,
      failedAngles: failed,
      totalCandidates: 0,
      unverifiedCount: 0,
      findings: [],
      report: `${notice}\n\nChecked HEAD~1..HEAD across 1/3 angles: 0 candidate(s), 0 refuted, 0 unverified, 0 surviving findings.`,
    })

    const full = await run([], [bug])
    assert.deepEqual(full.result, { ...base, totalCandidates: 1, unverifiedCount: 0, findings: [confirmed], report: "final report" })
    assert.ok(!full.calls.at(-1)!.prompt.includes("Incomplete coverage"))
    const fullEmpty = await run([], [])
    assert.deepEqual(fullEmpty.result, {
      ...base,
      totalCandidates: 0,
      unverifiedCount: 0,
      findings: [],
      report: "Checked HEAD~1..HEAD across 3/3 angles: 0 candidate(s), 0 refuted, 0 unverified, 0 surviving findings.",
    })
  })

  test("fanout-audit surfaces partial failures in failedItems, warns on ignored claudeProfile, and throws when all workers fail", async () => {
    const partial = await runBuiltinStubbed(
      "fanout-audit",
      {
        items: ["a.ts", "b.ts"],
        prompt: "Audit file",
        claudeProfile: "icloud",
      },
      (_prompt, opts) => {
        if (opts?.phase === "Audit" && opts.label === "audit: b.ts") throw new Error("worker failed")
        if (opts?.phase === "Audit") return { status: "ok", summary: "ok", evidence: ["e1"], findings: [] }
        return "rollup"
      },
    )
    assert.ok(partial.logs.some((l) => /top-level "claudeProfile"/.test(l)))
    const out = partial.result as { totalItems: number; completed: number; failedItems: string[]; items: Array<{ id: string; status: string }> }
    assert.equal(out.totalItems, 2)
    assert.equal(out.completed, 1)
    assert.deepEqual(out.failedItems, ["b.ts"])
    assert.equal(out.items[1]!.status, "failed")

    await assert.rejects(
      runBuiltinStubbed("fanout-audit", { items: ["a.ts"], prompt: "Audit" }, () => {
        throw new Error("all bad")
      }),
      /all 1 audit workers failed/,
    )
  })

  test("premise-check enforces exclusions on explicit challengers/synthesizer, supports string shorthand, returns synthesizer verdict, and handles all-failed", async () => {
    await assert.rejects(
      runBuiltinStubbed(
        "premise-check",
        { plan: "p", authorFamily: "codex", challengers: [{ provider: "codex" }] },
        () => ({}),
      ),
      /conflicts with exclusions/,
    )

    await assert.rejects(
      runBuiltinStubbed(
        "premise-check",
        { plan: "p", skipProviders: ["claude-code"], synthesizer: { provider: "claude-code" } },
        () => ({}),
      ),
      /conflicts with exclusions/,
    )

    const strRes = await runBuiltinStubbed("premise-check", "Ship change X cleanly", (_prompt, opts) => {
      assert.equal(opts?.provider, "acp-antigravity")
      return { verdict: "needs-revision", summary: "risk", challengedPremises: [], missingConstraints: [], alternatives: [] }
    })
    assert.equal((strRes.result as { verdict: string }).verdict, "needs-revision")

    const multi = await runBuiltinStubbed(
      "premise-check",
      { plan: "p", count: 2, authorFamily: "gemini" },
      (_prompt, opts) => {
        if (opts?.phase === "Challenge") {
          return {
            verdict: opts.provider === "codex" ? "flawed" : "sound",
            summary: "s",
            challengedPremises: [],
            missingConstraints: [],
            alternatives: [],
          }
        }
        return {
          verdict: "needs-revision",
          challengedPremises: [],
          missingConstraints: [],
          alternatives: [],
          report: "consolidated",
        }
      },
    )
    assert.equal((multi.result as { verdict: string }).verdict, "needs-revision")

    await assert.rejects(
      runBuiltinStubbed("premise-check", { plan: "p" }, () => {
        throw new Error("crash")
      }),
      /all challengers failed/,
    )

    // A default challenger that cannot start (no agy on this host) gives its seat to the next family.
    const fallback = await runBuiltinStubbed("premise-check", { plan: "p" }, (_prompt, opts) => {
      if (opts?.provider === "acp-antigravity") throw new Error("spawn agy ENOENT")
      return { verdict: "sound", summary: "s", challengedPremises: [], missingConstraints: [], alternatives: [] }
    })
    assert.equal((fallback.result as { verdict: string }).verdict, "sound")
    const providers = fallback.calls.map((call) => call.opts?.provider)
    assert.deepEqual(providers, ["acp-antigravity", "claude-code"])
    assert.deepEqual((fallback.result as { fellBackFrom: string[] }).fellBackFrom, ["Gemini Neon"])
  })
})

test("Crew holds: null reviewers/count=1 and Neon/Carbon before Grok skip paused choices, not explicit seats", async t => {
  const cwd = seedRepo(t)
  const crew = crewFixture(setupEnv(t))
  Object.assign(process.env, crew.env)
  stubReviewReads(t)
  const review = (args: object) => runBuiltinFake("cross-family-review", { target: "main..HEAD", count: 1, authorFamily: "codex", ...args }, cwd)
  for (const args of [{ reviewers: null }, {}]) {
    const out = await review(args)
    assert.equal(out.status, "completed", out.error)
    assert.deepEqual(out.dispatched.map(d => d.provider), ["claude-code"])
  }
  const premise = await runBuiltinFake("premise-check", { plan: "Check a plan", count: 1 }, cwd)
  assert.deepEqual(premise.dispatched.map(d => d.provider), ["claude-code"])
  assert.ok(crew.calls().map(c => c.model).includes(MODELS.geminiNeon))
  const ordered = await review({ reviewers: [
    { provider: "acp-antigravity", model: "geminiNeon" },
    { provider: "acp-antigravity", model: "geminiCarbon" },
    { provider: "acp-cursor" },
  ] })
  assert.deepEqual(ordered.dispatched.map(d => d.provider), ["acp-cursor"])
  const pin = await review({ reviewers: [{ provider: "acp-antigravity" }] })
  assert.equal(pin.status, "failed")
  assert.match(pin.error!, /paused in w-1001/)
  assert.equal(pin.result, undefined)
  const only = await review({ excludeFamilies: ["grok", "muse", "claude"] })
  assert.equal(only.status, "failed")
  assert.match(only.error!, /paused in w-1001/)
})

test("Crew pause after explicit selection cannot start a stale reviewer or synthesize; resume does not redo the first seat", async t => {
  const cwd = seedRepo(t)
  const crew = crewFixture(setupEnv(t))
  Object.assign(process.env, crew.env)
  crew.set("open")
  stubReviewReads(t)
  const file = resolveWorkflowName("cross-family-review", root)
  const fresh: string[] = []
  const run = (resumeRunId?: string) => runWorkflow({
    file, resumeRunId, fake: true, quiet: true, overrides: { cwd, concurrency: 1 },
    args: { target: "main..HEAD", reviewers: [{ provider: "codex" }, { provider: "acp-antigravity" }] },
    onEvent(event) {
      if (event.type !== "agent") return
      if (!resumeRunId && event.state === "queued" && event.provider === "acp-antigravity") crew.set("held")
      if (event.state === "done" && !event.cached) fresh.push(event.label)
    },
  })
  const first = await run()
  assert.equal(first.errorCode, "provider_held", first.error)
  assert.deepEqual(fresh, ["review: Codex"])
  crew.set("open")
  const second = await run(first.runId)
  assert.equal(second.status, "completed", second.error)
  assert.deepEqual(fresh, ["review: Codex", "review: Gemini", "synthesize"])
})

test("Crew lift after a pinned synthesis hold reuses the completed default panel", async t => {
  const crew = crewFixture(setupEnv(t))
  const starts: string[] = []
  const original = FakeWorker.prototype.runAgent
  t.mock.method(FakeWorker.prototype, "runAgent", async function (spec, ctx) {
    starts.push(spec.provider)
    return original.call(this, spec, ctx)
  })
  const run = (resumeRunId?: string) => runWorkflow({
    file: resolveWorkflowName("premise-check", root), resumeRunId, fake: true, quiet: true,
    args: { plan: "A plan", count: 2, synthesizer: { provider: "acp-antigravity" } },
  })
  const paused = await run()
  assert.equal(paused.errorCode, "provider_held", paused.error)
  assert.deepEqual(starts.slice().sort(), ["claude-code", "codex"])
  crew.set("open")
  const resumed = await run(paused.runId)
  assert.equal(resumed.status, "completed", resumed.error)
  assert.deepEqual([...(resumed.result as { fellBackFrom: string[] }).fellBackFrom], ["Gemini Neon"])
  assert.deepEqual(starts.slice().sort(), ["acp-antigravity", "claude-code", "codex"])
})

test("Crew lift before synthesis keeps a filled panel from an explicit fallback list", async t => {
  const cwd = seedRepo(t)
  const crew = crewFixture(setupEnv(t))
  stubReviewReads(t)
  const fresh: string[] = []
  const run = (resumeRunId?: string) => runWorkflow({
    file: resolveWorkflowName("cross-family-review", root), resumeRunId, fake: true, quiet: true,
    overrides: { cwd, concurrency: 1 },
    args: {
      target: "main..HEAD", count: 2,
      reviewers: [{ provider: "codex" }, { provider: "acp-antigravity" }, { provider: "muse" }],
      synthesizer: { provider: "acp-antigravity" },
    },
    onEvent(event) {
      if (event.type === "agent" && event.state === "done" && !event.cached) fresh.push(event.label)
    },
  })
  const paused = await run()
  assert.equal(paused.errorCode, "provider_held", paused.error)
  assert.deepEqual(fresh, ["review: Codex", "review: Muse"])
  crew.set("open")
  const resumed = await run(paused.runId)
  assert.equal(resumed.status, "completed", resumed.error)
  assert.deepEqual(fresh, ["review: Codex", "review: Muse", "synthesize"])
})

describe("saved builtins disclose failed agents and capped results", () => {
  type Handler = Parameters<typeof runBuiltinStubbed>[2]
  const run = async (name: string, args: unknown, handler: Handler) => {
    const { result, calls, logs } = await runBuiltinStubbed(name, args, handler)
    return { result: result as any, calls, logs }
  }
  const crash = (): never => {
    throw new Error("agent crash")
  }
  const bugs = (n: number, title = "bug") =>
    Array.from({ length: n }, (_, i) => ({ file: "a.ts", title: `${title} ${i}`, why: "w", severity: "high" }))

  test("code-review separates refuted, unverified and capped candidates from failed angles", async () => {
    const review = (level: string, find: Handler) =>
      run("code-review", { target: "HEAD", level }, (prompt, opts, i) => {
        if (opts?.phase === "Review" || opts?.phase === "Sweep") return find(prompt, opts, i)
        if (opts?.phase === "Verify") {
          if (prompt.includes("crash")) crash()
          return { verdict: prompt.includes("refute 0") ? "REFUTED" : "CONFIRMED", reason: "r" }
        }
        return "written report"
      })

    const partial = await review("high", (_prompt, opts) => {
      if (opts?.label === "find: security") crash()
      if (opts?.label !== "find: correctness") return { findings: [] }
      return { findings: [...bugs(1, "refute"), ...bugs(1, "crash"), ...bugs(8)] }
    })
    assert.deepEqual(partial.result.failedAngles, ["security"])
    const { anglesCompleted, anglesTotal, totalCandidates, droppedCandidates, refutedCount, unverifiedCount } = partial.result
    assert.deepEqual(
      { anglesCompleted, anglesTotal, totalCandidates, droppedCandidates, refutedCount, unverifiedCount },
      { anglesCompleted: 3, anglesTotal: 4, totalCandidates: 8, droppedCandidates: 2, refutedCount: 1, unverifiedCount: 1 },
    )
    assert.equal(partial.result.findings.length, 6)
    assert.match(
      partial.result.report,
      /^Coverage caveats: failed angles \(1\/4\): security; 1 candidate\(s\) unverified .*; 2 candidate\(s\) dropped .*\n\nwritten report$/,
    )

    const unverified = await review("high", (_prompt, opts) => ({ findings: opts?.label === "find: correctness" ? bugs(1, "crash") : [] }))
    assert.deepEqual(unverified.result.findings, [])
    assert.match(unverified.result.report, /^Coverage caveats: 1 candidate\(s\) unverified/)

    const sweep = await review("xhigh", (_prompt, opts) => ({
      findings: opts?.phase === "Sweep" ? [...bugs(1, "crash"), ...bugs(1, "refute"), ...bugs(10)] : [],
    }))
    assert.equal(sweep.result.totalCandidates, 10)
    assert.equal(sweep.result.droppedCandidates, 2)
    assert.equal(sweep.result.refutedCount, 1)
    assert.equal(sweep.result.unverifiedCount, 1)
    assert.equal(sweep.result.findings.length, 8)

    const capped = await review("high", () => ({ findings: bugs(3) }))
    assert.equal(capped.result.truncatedFindings, 2)
    assert.match(capped.result.report, /2 surviving finding\(s\) omitted by report cap \(10\)/)

    const clean = await review("high", () => ({ findings: bugs(1) }))
    assert.equal(clean.result.report, "written report")
    await assert.rejects(review("high", crash), /all 4 finder angle\(s\) failed/)
  })

  test("deep-research reports failed searches, fetches, votes and caps, and fails when a whole stage fails", async () => {
    type Fail = { search?: (label: string) => boolean; fetch?: (prompt: string) => boolean; vote?: (label: string, i: number) => boolean }
    const research = (fail: Fail, refuted = false, perSearch = 1, claimsPerSource = 1) => {
      let votes = 0
      return run("deep-research", "q", (prompt, opts) => {
        const label = opts?.label ?? ""
        const props = Object.keys((opts?.schema as any)?.properties ?? {})
        if (props.includes("directives")) return { directives: ["d1", "d2", "d3", "d4", "d5"] }
        if (props.includes("sources")) {
          if (fail.search?.(label)) crash()
          const n = label.match(/search (\d)/)![1]
          return { sources: Array.from({ length: perSearch }, (_, i) => ({ url: `https://s${n}.test/${i}`, title: "t", relevance: 3 })) }
        }
        if (props.includes("claims")) {
          if (fail.fetch?.(prompt)) crash()
          return { claims: Array.from({ length: claimsPerSource }, (_, i) => ({ claim: `c${i}`, quote: "quote", evidence: "e" })) }
        }
        if (props.includes("refuted")) {
          if (fail.vote?.(label, votes++)) crash()
          return { refuted, reason: "r" }
        }
        return "written report"
      })
    }

    const clean = await research({})
    assert.equal(clean.result, "written report")

    const partial = await research({ search: (l) => l.startsWith("search 1"), fetch: (p) => p.includes("s2.test"), vote: (_l, i) => i === 0 })
    assert.equal(
      partial.result,
      "written report\n\nCoverage caveats:\n- 1/5 search directive(s) failed\n- 1/4 source fetch(es) failed\n" +
        "- 1 verification vote(s) errored and counted as refutes",
    )

    const capped = await research({}, false, 4, 2)
    assert.match(capped.result, /- 5 lower-relevance source\(s\) dropped by MAX_FETCH \(15\)\n- 5 extracted claim\(s\) not verified/)

    const refutedAll = await research({ search: (l) => l.startsWith("search 1") }, true)
    assert.match(refutedAll.result, /do not treat this as a clean negative result/)
    assert.match((await research({}, true)).result, /available sourcing was too weak/)

    await assert.rejects(research({ search: () => true }), /all 5 search agent\(s\) failed/)
    await assert.rejects(research({ fetch: () => true }), /all 5 source fetch agent\(s\) failed/)
    await assert.rejects(research({ vote: () => true }), /all verification agents failed/)
  })

  test("bake-off never treats one judge as unanimous or a missing contender as judged", async () => {
    const bake = (failing: string[], winners: Record<string, string> = {}) =>
      run("bake-off", "task", (_prompt, opts) => {
        const label = opts?.label ?? ""
        if (failing.includes(label)) crash()
        if (opts?.phase === "Implement") return { approach: "a", tested: "t" }
        if (opts?.phase === "Judge") return { winner: winners[label] ?? "A", scoreA: 9, scoreB: 5, reasoning: "r" }
        return "written report"
      })
    const labels = (await bake([])).calls.map((c) => c.opts!.label!)
    const [firstImpl] = labels.filter((l) => l.startsWith("implement: "))
    const judges = labels.filter((l) => l.startsWith("judge: "))
    assert.equal(judges.length, 2)
    const name = (label: string) => label.split(": ")[1]!

    const full = await bake([])
    assert.equal(full.result.report, "written report")
    assert.equal(full.result.defaultWin, false)
    assert.equal(full.calls.length, 5)

    const oneJudge = await bake([judges[0]!])
    assert.equal(oneJudge.calls.length, 6, "a tie-break ran")
    assert.deepEqual(oneJudge.result.failedJudges, [name(judges[0]!)])
    assert.equal(oneJudge.result.report, `Failed judge(s): ${name(judges[0]!)}.\n\nwritten report`)

    const byDefault = await bake([firstImpl!])
    assert.equal(byDefault.result.defaultWin, true)
    assert.deepEqual(byDefault.result.failedContenders, [name(firstImpl!)])
    assert.match(byDefault.result.report, /^Failed contender\(s\): .*no competing branch was produced/)
    assert.doesNotMatch(byDefault.calls.at(-1)!.prompt, /grafting/)

    await assert.rejects(bake(judges), /all judges failed .* preserved on bake-off\/\S+-a and bake-off\/\S+-b/)
  })

  test("second-opinion keeps a failed side's initial answer and names it", async () => {
    const ask = (failing: (label: string) => boolean) =>
      run("second-opinion", "q", (_prompt, opts) => {
        const label = opts?.label ?? ""
        if (failing(label)) crash()
        if (opts?.phase === "Ask") return { answer: `initial ${label}`, keyPoints: ["k"] }
        if (opts?.phase === "Compare") return { agree: false, disagreements: ["d"] }
        if (opts?.phase === "Escalate") return { answer: "reconsidered", changed: false }
        return { answer: "final", resolution: "adjudicated", unresolved: ["open point"] }
      })

    const single = await ask((l) => l === "ask: Codex")
    assert.deepEqual(single.result.failedProviders, ["Codex"])

    const partial = await ask((l) => l === "reconsider: Codex")
    assert.deepEqual(partial.result.failedEscalations, ["Codex"])
    assert.deepEqual(partial.result.unresolved, ["Codex failed to reconsider; only its initial answer was weighed", "open point"])
    assert.match(partial.calls.at(-1)!.prompt, /Codex \(escalation failed — initial answer only\):\ninitial ask: Codex/)

    assert.deepEqual((await ask(() => false)).result.unresolved, ["open point"])
    await assert.rejects(ask((l) => l.startsWith("reconsider: ")), /all providers failed during escalation/)
  })

  test("multi-provider-review names a failed reviewer and counts capped findings", async () => {
    const review = (failing: string | null, count: number) =>
      run("multi-provider-review", { target: "HEAD" }, (_prompt, opts) => {
        if (opts?.label === failing) crash()
        if (opts?.phase === "Review") return { assessment: "ok", findings: bugs(count) }
        return { report: "written report", findings: [] }
      })
    const partial = await review("review: Codex", 17)
    assert.deepEqual(partial.result.failedReviewers, ["Codex"])
    assert.equal(partial.result.droppedFindings, 2)
    assert.match(
      partial.result.report,
      /^Coverage caveats: Reviewer\(s\) failed: Codex — only 1\/2 .* 2 finding\(s\) were omitted .*\n\nwritten report$/,
    )
    assert.equal((await review(null, 15)).result.report, "written report")
  })

  test("premise-check reports an incomplete explicit or default panel", async () => {
    const check = (args: object, failing: string[]) =>
      run("premise-check", { plan: "p", ...args }, (_prompt, opts) => {
        const empty = { challengedPremises: [], missingConstraints: [], alternatives: [] }
        if (opts?.phase !== "Challenge") return { verdict: "sound", report: "written report", ...empty }
        if (failing.includes(opts.provider!)) crash()
        return { verdict: "sound", summary: "s", ...empty }
      })
    const challengers = [{ provider: "codex", name: "One" }, { provider: "claude-code", name: "Two" }, { provider: "acp-antigravity", name: "Three" }]

    const explicit = await check({ challengers }, ["codex"])
    assert.equal(explicit.result.requestedCount, 3)
    assert.deepEqual(explicit.result.failedChallengers, ["One"])
    assert.equal(
      explicit.result.report,
      "Challenger(s) failed: One. Incomplete panel: 2 of 3 requested challenger(s) completed.\n\nwritten report",
    )

    const short = await check({ count: 2 }, ["codex", "claude-code"])
    assert.equal(short.result.requestedCount, 2)
    assert.match(short.result.report, /Incomplete panel: 1 of 2 requested challenger\(s\) completed\./)

    assert.equal((await check({ challengers }, [])).result.report, "written report")
  })

  test("cross-family-review counts capped findings and never lets the cap hide a blocking one", async () => {
    const finding = (title: string, severity: string, origin: string) => ({ file: "a.ts", title, why: "w", severity, origin, baseEvidence: "b" })
    const found = [finding("old", "critical", "pre-existing"), finding("nit", "low", "introduced"), finding("blocker", "high", "introduced")]
    const review = (count: number, maxFindings: number) =>
      run("cross-family-review", { target: "HEAD~1..HEAD", count, maxFindings }, (_prompt, opts) =>
        opts?.phase === "Review"
          ? { ...READ, verdict: "comment", assessment: "a", findings: found }
          : { verdict: "comment", report: "written report", findings: [] },
      )
    const single = await review(1, 1)
    assert.equal(single.result.verdict, "needs-changes")
    assert.deepEqual(single.result.findings.map((f: { title: string }) => f.title), ["blocker"])
    assert.equal(single.result.droppedFindings, 2)
    assert.match(single.result.report, /2 additional finding\(s\) were omitted by the per-reviewer cap \(1\)\.$/)

    const panel = await review(2, 2)
    assert.equal(panel.result.droppedFindings, 2)
    assert.deepEqual(panel.result.reviewers.map((r: { droppedFindings: number }) => r.droppedFindings), [1, 1])
    assert.match(panel.result.report, /^written report\n\nNote: 2 additional finding/)

    assert.equal("droppedFindings" in (await review(1, 3)).result, false)
  })
})
