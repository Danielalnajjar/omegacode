import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { MODELS } from "../src/dsl/models.ts"
import type { WorkflowEvent } from "../src/runtime/events.ts"
import { listWorkflows, resolveWorkflowName } from "../src/runtime/registry.ts"
import { runWorkflow } from "../src/runtime/run.ts"
import { parseWorkflow } from "../src/runtime/sandbox.ts"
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
      findings: unknown[]
    }
    assert.equal(r.angles, 2)
    assert.equal(r.totalCandidates, 2)
    assert.equal(r.refutedCount, 0)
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
