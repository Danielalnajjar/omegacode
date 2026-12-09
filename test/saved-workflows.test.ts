import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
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
import { AgentError, type Worker, type WorkerContext, type WorkerFactory } from "../src/worker/index.ts"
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
  setTestEnv(t, { OMEGACODE_HOME: home })
  return home
}

type AgentDispatch = Extract<WorkflowEvent, { type: "agent" }>

async function runBuiltinFake(name: string, args: unknown): Promise<{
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
    setupEnv(t)

    // Excluding codex & gemini should pick Muse + Claude, synthesizing with first surviving (Muse),
    // while forwarding claudeProfile to Claude only (not failing non-Claude calls).
    const two = await runBuiltinFake("cross-family-review", {
      target: "origin/main..HEAD",
      authorFamily: "codex",
      skipProviders: ["gemini"],
      claudeProfile: "icloud",
      count: 2,
    })
    assert.equal(two.status, "completed", two.error)
    const reviewDispatches = two.dispatched.filter((d) => d.phaseTitle === "Review")
    assert.deepEqual(
      reviewDispatches.map((d) => [d.provider, d.model]),
      [
        ["muse", MODELS.museEmber],
        ["claude-code", MODELS.opus],
      ],
    )
    const synthDispatches = two.dispatched.filter((d) => d.phaseTitle === "Synthesize")
    assert.equal(synthDispatches.length, 1)
    assert.equal(synthDispatches[0]!.provider, "muse")
    const out = two.result as { target: string; reviewers: Array<{ provider: string }>; verdict: string }
    assert.equal(out.target, "origin/main..HEAD")
    assert.equal(out.reviewers.length, 2)
    assert.equal(out.verdict, "approve")

    // count=1 skips Synthesize cleanly and forwards top-level claudeProfile only when claude-code runs
    const one = await runBuiltinFake("cross-family-review", {
      target: "HEAD~1..HEAD",
      excludeFamilies: ["codex", "antigravity", "muse"],
      claudeProfile: "icloud",
      count: 1,
    })
    assert.equal(one.status, "completed", one.error)
    assert.deepEqual(
      one.dispatched.map((d) => [d.phaseTitle, d.provider, d.model]),
      [["Review", "claude-code", MODELS.opus]],
    )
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

    // With count=2 and gemini+grok skipped, must pick Muse (one per family) and Codex (NOT two Muse variants)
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
        ["muse", MODELS.museEmber],
        ["codex", MODELS.sol],
      ],
    )
    const synth = two.dispatched.filter((d) => d.phaseTitle === "Synthesize")
    assert.equal(synth.length, 1)
    assert.equal(synth[0]!.provider, "muse")

    const badPlan = await runBuiltinFake("premise-check", {})
    assert.equal(badPlan.status, "failed")
    assert.match(badPlan.error ?? "", /non-empty "plan" string/)
  })
})

async function runBuiltinStubbed(
  name: string,
  args: unknown,
  handler: (prompt: string, opts: AgentOpts | undefined, callIndex: number) => unknown | Promise<unknown>,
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
        { excludeFamilies: ["codex", "gemini", "muse", "claude", "grok"] },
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
          return { verdict: "comment", assessment: "a", findings: [] }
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

    // Default-panel fallback: when Codex (usage limit) and Muse (429) fail, backfill in panel order to reach count=2
    const fallback = await runBuiltinStubbed("cross-family-review", "HEAD~2..HEAD", (_p, opts) => {
      if (opts?.phase === "Synthesize") {
        return { verdict: "approve", findings: [], report: "merged after fallback" }
      }
      if (opts?.provider === "codex") throw new Error("You've hit your usage limit")
      if (opts?.provider === "muse") throw new Error("API error 429: Subscription quota exhausted")
      return { verdict: "approve", assessment: "clean", findings: [] }
    })
    assert.deepEqual(
      fallback.calls.filter((c) => c.opts?.phase === "Review").map((c) => [c.opts?.provider, c.opts?.model]),
      [
        ["codex", MODELS.sol],
        ["acp-antigravity", MODELS.geminiNeon],
        ["muse", MODELS.museEmber],
        ["claude-code", MODELS.opus],
      ],
    )
    assert.equal(fallback.calls.filter((c) => c.opts?.phase === "Synthesize").length, 1)
    assert.deepEqual(
      (fallback.result as { reviewers: Array<{ provider: string }> }).reviewers.map((r) => r.provider),
      ["acp-antigravity", "claude-code"],
    )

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
        return { verdict: "approve", assessment: "clean", findings: [] }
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

    // Partial failure with no fallback left (explicit 2-reviewer list, 1 throws, 1 survives) skips synthesis cleanly
    const partial = await runBuiltinStubbed(
      "cross-family-review",
      {
        target: "HEAD~2..HEAD",
        reviewers: [{ provider: "codex" }, { provider: "acp-antigravity" }],
      },
      (_p, opts) => {
        if (opts?.provider === "codex") throw new Error("quota_exceeded")
        return { verdict: "approve", assessment: "clean", findings: [] }
      },
    )
    assert.equal(partial.calls.filter((c) => c.opts?.phase === "Synthesize").length, 0)
    assert.equal((partial.result as { reviewers: unknown[] }).reviewers.length, 1)

    await assert.rejects(
      runBuiltinStubbed("cross-family-review", { target: "HEAD" }, () => {
        throw new Error("boom")
      }),
      /all reviewers failed/,
    )
  })

  test("cross-family-review fallback and resume preserve journal slots through real Runtime.parallel", async (t) => {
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
        defaults: { ...DEFAULTS, cwd: root, sandbox: "read-only" },
        factory,
        journal: new Journal(runId),
        loaded,
        events: sink,
        args,
        seed: 7,
        baseTimeMs: 1_000_000,
        signal: new AbortController().signal,
      })
      const out = JSON.parse(JSON.stringify(await runInSandbox({ body, filename: file, globals: runtime.globals() })))
      await runtime.settle()
      return { out, executed, events }
    }

    // Attempt 1: Wave 1 [R1(muse), R2(claude)] both fail; Wave 2 [R3(claude), R4(grok)] -> R3 succeeds, R4 fails (402).
    let claudeCalls1 = 0
    const first = await executeRun(false, (spec) => {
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
      const payload = { verdict: "approve", assessment: "from-R3", findings: [] }
      return { text: JSON.stringify(payload), structured: payload, status: "completed", usage: emptyUsage() }
    })
    assert.deepEqual(
      first.out.reviewers.map((r: { reviewer: string; assessment: string }) => [r.reviewer, r.assessment]),
      [["R3", "from-R3"]],
    )

    // Attempt 2 (resume): R1 now recovers while R2 still fails, shrinking Wave 2 from 2 slots to 1 ([R3]).
    // R3 must replay from its own journal slot (cached, never re-billed or cross-replayed under R2).
    const second = await executeRun(true, (spec, phase) => {
      if (phase === "Synthesize") {
        const payload = { verdict: "approve", findings: [], report: "merged R1+R3" }
        return { text: JSON.stringify(payload), structured: payload, status: "completed", usage: emptyUsage() }
      }
      if (spec.provider === "muse") {
        const payload = { verdict: "approve", assessment: "from-R1", findings: [] }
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
            verdict: opts.provider === "muse" ? "flawed" : "sound",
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
  })
})
