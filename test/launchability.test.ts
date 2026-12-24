import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { launchProblem, readLocalPlace, resolvesHere } from "../src/runtime/launchability.ts"
import { Runtime } from "../src/runtime/primitives.ts"
import { Journal } from "../src/runtime/journal.ts"
import { runInSandbox } from "../src/runtime/sandbox.ts"
import type { EventSink, WorkflowEventInput } from "../src/runtime/events.ts"
import { AgentError, type Worker, type WorkerFactory } from "../src/worker/index.ts"
import { DEFAULTS, emptyUsage, type AgentResult, type AgentSpec } from "../src/dsl/types.ts"
import type { MachineSources } from "../src/remote/machines.ts"

const AIR = "host_mg5eqcfdi6"
const BOX = "host_jvr88hk3tz"
const ALL = ["claude-code", "codex", "acp-grok", "acp-grok-fleet", "acp-cursor", "acp-antigravity", "muse"]

/** Crew's table as it stands after w-2952: Antigravity stays off thread VMs; Cursor and Grok Fleet run on the Air and pc-box-1. */
const TABLE = {
  machines: [
    { hostId: "host_dmmpcn4wuu", label: "MacBook Pro", shortLabel: "Pro", providers: ALL },
    { hostId: AIR, label: "MacBook Air", shortLabel: "Air", providers: ALL },
    { hostId: "host_9zep9suevn", label: "WSL", shortLabel: "WSL", providers: ALL },
    { hostId: BOX, label: "pc-box-1", shortLabel: "Box", providers: ALL },
    { hostId: "thread-vm", label: "thread VM", shortLabel: "VM", providers: ["claude-code", "codex", "acp-grok", "acp-grok-fleet", "acp-cursor", "muse"], threadVm: { environmentProviderId: "boat-thread-vm-worktree", placement: "vm-first" } },
    { hostId: "incus-thread", label: "Incus thread", shortLabel: "Incus", providers: ["codex", "acp-antigravity"], threadVm: { environmentProviderId: "incus-thread-worktree", ready: false } },
  ],
}

function fixture(t: { after(fn: () => void): void }): { tablePath: string; bin: string; sources: (hostId: string | undefined) => MachineSources } {
  const dir = mkdtempSync(join(tmpdir(), "omega-launch-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tablePath = join(dir, "machines.json")
  writeFileSync(tablePath, JSON.stringify(TABLE))
  const bin = join(dir, "bin")
  mkdirSync(bin)
  for (const name of ["agy", "cursor-agent", "codex"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n")
    chmodSync(join(bin, name), 0o755)
  }
  const sources = (hostId: string | undefined): MachineSources => ({
    tablePath: () => tablePath,
    liveMachines: async () => [],
    localHostId: async () => hostId,
  })
  return { tablePath, bin, sources }
}

test("a thread VM refuses acp-antigravity before launch and names the hosts set up for it", async (t) => {
  const f = fixture(t)
  // agy on PATH does not make a thread VM eligible: the table keeps Antigravity off thread VMs.
  const place = await readLocalPlace(f.sources("host_xzjbvbpe45"), "boat-thread-vm-worktree")
  assert.equal(place?.entry?.label, "thread VM")
  const problem = launchProblem("acp-antigravity", place, "agy", { PATH: f.bin })
  assert.equal(problem, `acp-antigravity cannot run on thread VM: the machine table ${f.tablePath} does not set thread VM up for it. Hosts set up for acp-antigravity: MacBook Pro, MacBook Air, WSL, pc-box-1; run this agent on one of them.`)
})

test("an Incus thread reads its own template row, not the boat thread VM's", async (t) => {
  const f = fixture(t)
  const place = await readLocalPlace(f.sources("host_incus_guest"), "incus-thread-worktree")
  assert.equal(place?.entry?.label, "Incus thread")
  assert.equal(launchProblem("codex", place, "codex", { PATH: f.bin }), undefined)
  assert.equal(
    launchProblem("claude-code", place, undefined, { PATH: f.bin }),
    `claude-code cannot run on Incus thread: the machine table ${f.tablePath} does not set Incus thread up for it. Hosts set up for claude-code: MacBook Pro, MacBook Air, WSL, pc-box-1, thread VM; run this agent on one of them.`,
  )
})

test("the executable lookup takes files only, and leaves a relative override to the agent's directory", (t) => {
  const f = fixture(t)
  assert.equal(resolvesHere(f.bin, { PATH: "" }), false)
  assert.equal(resolvesHere("bin", { PATH: join(f.bin, "..") }), false)
  assert.equal(resolvesHere(join(f.bin, "agy"), { PATH: "" }), true)
  assert.equal(resolvesHere("./agent.cjs", { PATH: "" }), true)
  // Windows: spawn finds codex.exe for "codex", as libuv does without a shell.
  writeFileSync(join(f.bin, "tool.exe"), "")
  chmodSync(join(f.bin, "tool.exe"), 0o755)
  assert.equal(resolvesHere("tool", { PATH: f.bin }, "win32"), true)
  assert.equal(resolvesHere("tool", { PATH: f.bin }, "linux"), false)
})

test("Cursor runs locally on the Air and pc-box-1 when the table lists it and its executable resolves", async (t) => {
  const f = fixture(t)
  for (const hostId of [AIR, BOX]) {
    const place = await readLocalPlace(f.sources(hostId), undefined)
    assert.equal(place?.entry?.hostId, hostId)
    assert.equal(launchProblem("acp-cursor", place, "cursor-agent", { PATH: f.bin }), undefined)
    assert.equal(launchProblem("acp-cursor", place, join(f.bin, "cursor-agent"), { PATH: "" }), undefined)
  }
})

test("a listed provider whose executable is missing fails before launch and names the other hosts", async (t) => {
  const f = fixture(t)
  const place = await readLocalPlace(f.sources(BOX), undefined)
  assert.equal(
    launchProblem("acp-antigravity", place, "agy", { PATH: join(f.bin, "missing") }),
    "acp-antigravity cannot run on pc-box-1: agy is not installed here (not found on PATH). Hosts set up for acp-antigravity: MacBook Pro, MacBook Air, WSL; run this agent on one of them.",
  )
})

test("outside the table only the executable decides, and a provider the table does not model names no hosts", async (t) => {
  const f = fixture(t)
  const place = await readLocalPlace(f.sources("host_unlisted"), undefined)
  assert.equal(place?.entry, undefined)
  assert.equal(launchProblem("acp-antigravity", place, "agy", { PATH: f.bin }), undefined)
  assert.equal(launchProblem("pi", place, "pi", { PATH: f.bin }), "pi cannot run on this machine: pi is not installed here (not found on PATH).")
  // No readable table: the executable check still runs.
  const missing: MachineSources = { tablePath: () => join(f.bin, "absent.json"), liveMachines: async () => [], localHostId: async () => AIR }
  const none = await readLocalPlace(missing, undefined)
  assert.equal(none, undefined)
  assert.equal(launchProblem("codex", none, "codex", { PATH: f.bin }), undefined)
  assert.match(launchProblem("codex", none, "codex", { PATH: "" }) ?? "", /^codex cannot run on this machine: codex is not installed here/)
})

class RecordingSink implements EventSink {
  readonly events: WorkflowEventInput[] = []
  emit(event: WorkflowEventInput): void { this.events.push(event) }
  async close(): Promise<void> {}
}

test("the runtime refuses a local agent before any launch and checks each provider once", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-launch-run-"))
  const prev = process.env.OMEGACODE_HOME
  process.env.OMEGACODE_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.OMEGACODE_HOME
    else process.env.OMEGACODE_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  const launched: string[] = []
  const worker: Worker = {
    id: "codex",
    async runAgent(spec: AgentSpec): Promise<AgentResult> {
      launched.push(spec.provider)
      return { text: "ran", status: "completed", usage: emptyUsage() }
    },
    async shutdown() {},
  }
  const factory: WorkerFactory = { get: () => worker, async shutdownAll() {} }
  const checked: string[] = []
  const sink = new RecordingSink()
  const runtime = new Runtime({
    runId: "run_launch",
    defaults: { ...DEFAULTS, localConcurrency: 4, cwd: home },
    factory,
    journal: new Journal("run_launch"),
    loaded: { results: new Map(), indexByKey: new Map() },
    events: sink,
    args: undefined,
    seed: 1,
    baseTimeMs: 1,
    signal: new AbortController().signal,
    localLaunch: async (spec) => {
      checked.push(spec.provider)
      return spec.provider === "acp-antigravity" ? "acp-antigravity cannot run on thread VM: fixture" : undefined
    },
  })
  const body = `
    const refused = []
    for (const i of [1, 2]) {
      try { await agent("review " + i, { provider: "acp-antigravity", model: "gemini-4-neon" }) }
      catch (err) { refused.push(err.code + ": " + err.message) }
    }
    return { refused, ok: await agent("build") }`
  const out = await runInSandbox({ body, filename: "t.js", globals: runtime.globals() })
  await runtime.settle()
  // The sandbox's objects come from another realm; compare their JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(out)), {
    refused: ["provider_unavailable: acp-antigravity cannot run on thread VM: fixture", "provider_unavailable: acp-antigravity cannot run on thread VM: fixture"],
    ok: "ran",
  })
  assert.deepEqual(launched, [DEFAULTS.provider])
  assert.deepEqual(checked, ["acp-antigravity", DEFAULTS.provider])
  // Each refusal is a failed agent in the run's record, with the reason, not a silent drop.
  const failed = sink.events.filter((e) => e.type === "agent" && e.state === "failed") as Array<WorkflowEventInput & { provider?: string; error?: string }>
  assert.deepEqual(failed.map((e) => [e.provider, e.error]), [
    ["acp-antigravity", "acp-antigravity cannot run on thread VM: fixture"],
    ["acp-antigravity", "acp-antigravity cannot run on thread VM: fixture"],
  ])
})

test("a sibling waits for a slow local launch check, so a sign-in failure behind it stops the run before any agent starts", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-launch-barrier-"))
  const prev = process.env.OMEGACODE_HOME
  process.env.OMEGACODE_HOME = home
  t.after(() => {
    if (prev === undefined) delete process.env.OMEGACODE_HOME
    else process.env.OMEGACODE_HOME = prev
    rmSync(home, { recursive: true, force: true })
  })
  const started: string[] = []
  const worker: Worker = {
    id: "codex",
    async runAgent(spec: AgentSpec): Promise<AgentResult> {
      if (spec.prompt === "Reply with OK") {
        if (spec.provider === "muse") throw new AgentError({ provider: "muse", code: "auth_required", message: "muse is not logged in" })
        return { text: "OK", status: "completed", usage: emptyUsage() }
      }
      started.push(spec.provider)
      return { text: "ran", status: "completed", usage: emptyUsage() }
    },
    async shutdown() {},
  }
  const ac = new AbortController()
  let signinFailure: string | undefined
  const runtime = new Runtime({
    runId: "run_launch_barrier",
    defaults: { ...DEFAULTS, localConcurrency: 4, cwd: home },
    factory: { get: () => worker, async shutdownAll() {} },
    journal: new Journal("run_launch_barrier"),
    loaded: { results: new Map(), indexByKey: new Map() },
    events: new RecordingSink(),
    args: undefined,
    seed: 1,
    baseTimeMs: 1,
    signal: ac.signal,
    signinChecks: true,
    onSigninFailure: (message) => {
      signinFailure = message
      ac.abort()
    },
    // Muse's lookup is slow (a cold `bb status`); the default provider's answers at once.
    localLaunch: async (spec) => {
      if (spec.provider === "muse") await new Promise((resolve) => setTimeout(resolve, 100))
      return undefined
    },
  })
  const body = `return await parallel([() => agent("fast"), () => agent("slow", { provider: "muse", model: "muse-ember-1.0" })])`
  await assert.rejects(runInSandbox({ body, filename: "t.js", globals: runtime.globals() }))
  await runtime.settle().catch(() => {})
  assert.match(signinFailure ?? "", /sign-in check failed for muse/)
  assert.deepEqual(started, [])
})
