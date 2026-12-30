import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { MemoryLedger } from "../src/runtime/memory-ledger.ts"
import { Runtime, type RuntimeOpts } from "../src/runtime/primitives.ts"
import { ensureRunDir, Journal, type JournalEntry, type JournalStarted, type LoadedJournal } from "../src/runtime/journal.ts"
import { FileEventSink } from "../src/runtime/event-sink.ts"
import { agentAnswerPath, agentTranscriptPath } from "../src/runtime/transcript.ts"
import { runInSandbox } from "../src/runtime/sandbox.ts"
import { explicitKey } from "../src/runtime/keys.ts"
import type { EventSink, WorkflowEventInput } from "../src/runtime/events.ts"
import type { PreparedAgentCall, Worker, WorkerContext, WorkerFactory } from "../src/worker/index.ts"
import { AgentError, AgentInterrupted } from "../src/worker/index.ts"
import { MachinePlan } from "../src/remote/machines.ts"
import { DEFAULTS, emptyUsage, type AgentResult, type AgentSpec, type RunDefaults } from "../src/dsl/types.ts"

// ---- test harness ----------------------------------------------------------------------------

interface WorkerHooks {
  /** Per-call behavior keyed by the worker's view of the spec. Default: echo the prompt. */
  run?: (spec: AgentSpec, ctx: WorkerContext, callIndex: number) => Promise<AgentResult>
  prepare?: (spec: AgentSpec, ctx: WorkerContext) => Promise<PreparedAgentCall>
}

class TestWorker implements Worker {
  readonly id = "codex" as const
  calls: AgentSpec[] = []
  private n = 0
  constructor(private readonly hooks: WorkerHooks = {}) {}
  async runAgent(spec: AgentSpec, ctx: WorkerContext): Promise<AgentResult> {
    if (ctx.signal.aborted) throw new AgentInterrupted()
    this.calls.push(spec)
    const i = this.n++
    if (this.hooks.run) return this.hooks.run(spec, ctx, i)
    return { text: `echo:${spec.prompt}`, status: "completed", usage: { ...emptyUsage(), outputTokens: 1 } }
  }
  async prepareAgentCall(spec: AgentSpec, ctx: WorkerContext): Promise<PreparedAgentCall> {
    return this.hooks.prepare?.(spec, ctx) ?? ((attemptSpec, attemptCtx) => this.runAgent(attemptSpec, attemptCtx))
  }
  async shutdown(): Promise<void> {}
}

class SingleFactory implements WorkerFactory {
  constructor(private readonly worker: Worker) {}
  get(): Worker {
    return this.worker
  }
  async shutdownAll(): Promise<void> {}
}

class RecordingFactory implements WorkerFactory {
  readonly calls: Array<Parameters<WorkerFactory["get"]>> = []
  constructor(private readonly worker: Worker) {}
  get(...args: Parameters<WorkerFactory["get"]>): Worker {
    this.calls.push(args)
    return this.worker
  }
  async shutdownAll(): Promise<void> {}
}

class MemSink implements EventSink {
  events: WorkflowEventInput[] = []
  emit(e: WorkflowEventInput): void {
    this.events.push(e)
  }
  async close(): Promise<void> {}
}

function defaults(over: Partial<RunDefaults> = {}): RunDefaults {
  return {
    provider: "codex",
    sandbox: "read-only",
    approval: "never",
    cwd: process.cwd(),
    concurrency: DEFAULTS.concurrency,
    maxAgents: DEFAULTS.maxAgents,
    maxFanout: DEFAULTS.maxFanout,
    agentTimeoutMs: DEFAULTS.agentTimeoutMs,
    budget: null,
    ...over,
  }
}

interface Built {
  runtime: Runtime
  sink: MemSink
  journal: Journal
  worker: TestWorker
  home: string
  signal: AbortSignal
  cleanup: () => void
}

function build(opts: {
  runId?: string
  loaded?: LoadedJournal
  defaults?: Partial<RunDefaults>
  hooks?: WorkerHooks
  worker?: TestWorker
  factory?: WorkerFactory
  ac?: AbortController
  declaredPhases?: Array<{ title: string; detail?: string }>
  machines?: MachinePlan
  memoryLedger?: RuntimeOpts["memoryLedger"]
} = {}): Built {
  const home = mkdtempSync(join(tmpdir(), "omega-prim-"))
  const prev = process.env.OMEGACODE_HOME
  process.env.OMEGACODE_HOME = home
  const runId = opts.runId ?? "run_test"
  const worker = opts.worker ?? new TestWorker(opts.hooks)
  const sink = new MemSink()
  const journal = new Journal(runId)
  const ac = opts.ac ?? new AbortController()
  const runtime = new Runtime({
    runId,
    defaults: defaults(opts.defaults),
    factory: opts.factory ?? new SingleFactory(worker),
    journal,
    loaded: opts.loaded ?? { results: new Map(), indexByKey: new Map() },
    events: sink,
    args: undefined,
    seed: 12345,
    baseTimeMs: 1_000_000,
    signal: ac.signal,
    declaredPhases: opts.declaredPhases,
    machines: opts.machines,
    memoryLedger: opts.memoryLedger,
    stopWaits: { graceMs: 200, limitMs: 1000 },
  })
  return {
    runtime,
    sink,
    journal,
    worker,
    home,
    signal: ac.signal,
    cleanup: () => {
      if (prev === undefined) delete process.env.OMEGACODE_HOME
      else process.env.OMEGACODE_HOME = prev
      rmSync(home, { recursive: true, force: true })
    },
  }
}

/** Run a workflow body string through the sandbox against a built runtime. */
async function runBody(b: Built, body: string): Promise<unknown> {
  const out = await runInSandbox({ body, filename: "test.js", globals: b.runtime.globals() })
  await b.runtime.settle()
  return out
}

// ---- tests -----------------------------------------------------------------------------------

test("happy path: a single agent returns its text and journals a completed result", async () => {
  const b = build()
  try {
    const out = await runBody(b, `return await agent("hi")`)
    assert.equal(out, "echo:hi")
    const loaded = Journal.load("run_test")
    assert.equal(loaded.results.size, 1)
    const [entry] = [...loaded.results.values()]
    assert.equal(entry.status, "completed")
    assert.equal(entry.result, "echo:hi")
  } finally {
    b.cleanup()
  }
})

test("declared phases announce pending up front; phase() re-announces the same index on entry", async () => {
  // Malformed/duplicate declared entries are skipped (meta.phases is display-only, not validated).
  const b = build({ declaredPhases: [{ title: "Scan" }, { title: "Fix" }, { title: "" }, { title: "Scan" }] })
  try {
    assert.deepEqual(
      b.sink.events.filter((e) => e.type === "phase"),
      [
        { type: "phase", index: 1, title: "Scan", pending: true },
        { type: "phase", index: 2, title: "Fix", pending: true },
      ],
    )

    // Entering a declared phase keeps its declared index and emits the non-pending event;
    // an undeclared title gets the next index after the declared block.
    await runBody(b, `phase("Fix"); phase("Extra"); phase("Fix")`)
    const announced = b.sink.events.filter((e) => e.type === "phase").slice(2)
    assert.deepEqual(announced, [
      { type: "phase", index: 2, title: "Fix" },
      { type: "phase", index: 3, title: "Extra" },
    ])

    // An agent under a declared-but-unentered phase announces it too (opts.phase path).
    await runBody(b, `await agent("hi", { phase: "Scan" })`)
    const scan = b.sink.events.filter((e) => e.type === "phase" && !("pending" in e) && e.title === "Scan")
    assert.deepEqual(scan, [{ type: "phase", index: 1, title: "Scan" }])
  } finally {
    b.cleanup()
  }
})

test("now()/random() are per-branch deterministic across two runs", async () => {
  const make = () => {
    const b = build()
    return b
  }
  const b1 = make()
  let r1: unknown
  try {
    r1 = await runBody(b1, `return [now(), now(), random(), random()]`)
  } finally {
    b1.cleanup()
  }
  const b2 = make()
  let r2: unknown
  try {
    r2 = await runBody(b2, `return [now(), now(), random(), random()]`)
  } finally {
    b2.cleanup()
  }
  // values cross the vm boundary, so compare structurally via JSON (not reference-equal arrays)
  assert.equal(JSON.stringify(r1), JSON.stringify(r2))
  const arr = r1 as number[]
  assert.equal(arr[0], 1_000_000)
  assert.equal(arr[1], 1_000_001)
})

test("parallel() runs each thunk in its own branch and fans out", async () => {
  const b = build({ hooks: { run: async (s) => ({ text: s.prompt.toUpperCase(), status: "completed", usage: emptyUsage() }) } })
  try {
    const out = await runBody(b, `return await parallel([() => agent("a"), () => agent("b"), () => agent("c")])`)
    assert.deepEqual(out, ["A", "B", "C"])
  } finally {
    b.cleanup()
  }
})

test("parallel branches get distinct journal keys (no collision)", async () => {
  const b = build()
  try {
    await runBody(b, `return await parallel([() => agent("same"), () => agent("same")])`)
    const loaded = Journal.load("run_test")
    // two identical prompts in different branches → two distinct keys
    assert.equal(loaded.results.size, 2)
  } finally {
    b.cleanup()
  }
})

test("pipeline() threads stages and keys by (item, stage) position", async () => {
  const b = build({ hooks: { run: async (s) => ({ text: `[${s.prompt}]`, status: "completed", usage: emptyUsage() }) } })
  try {
    const out = await runBody(
      b,
      `return await pipeline([1, 2], async (prev) => await agent("s1:" + prev), async (prev) => await agent("s2:" + prev))`,
    )
    assert.deepEqual(out, ["[s2:[s1:1]]", "[s2:[s1:2]]"])
    const loaded = Journal.load("run_test")
    assert.equal(loaded.results.size, 4) // 2 items x 2 stages
  } finally {
    b.cleanup()
  }
})

test("parallel() swallows ordinary agent failures as null but keeps siblings", async () => {
  const b = build({
    hooks: {
      run: async (s) => {
        if (s.prompt === "bad") throw new AgentError({ provider: "codex", code: "x", message: "nope" })
        return { text: s.prompt, status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    const out = (await runBody(b, `return await parallel([() => agent("ok"), () => agent("bad"), () => agent("ok2")])`)) as unknown[]
    assert.equal(out[0], "ok")
    assert.equal(out[1], null)
    assert.equal(out[2], "ok2")
  } finally {
    b.cleanup()
  }
})

test("pipeline() nulls a failed item (skipping its later stages) but keeps siblings", async () => {
  const b = build({
    hooks: {
      run: async (s) => {
        if (s.prompt.includes("bad")) throw new AgentError({ provider: "codex", code: "x", message: "nope" })
        return { text: `[${s.prompt}]`, status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    const out = (await runBody(
      b,
      `return await pipeline(["ok", "bad"], async (p) => await agent("s1:" + p), async (p) => await agent("s2:" + p))`,
    )) as unknown[]
    assert.equal(out[0], "[s2:[s1:ok]]")
    assert.equal(out[1], null)
    // the failed item's second stage never ran
    assert.ok(!b.worker.calls.some((s) => s.prompt.startsWith("s2:") && s.prompt.includes("bad")))
  } finally {
    b.cleanup()
  }
})

test("agent wall clock aborts only the timed-out provider call and records its failure", async () => {
  let stopped = false
  const b = build({
    defaults: { agentTimeoutMs: 30, concurrency: 2 },
    hooks: { run: async (spec, ctx) => {
      if (spec.prompt !== "stuck") return { text: "healthy", status: "completed", usage: emptyUsage() }
      return new Promise((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => { stopped = true; reject(new AgentInterrupted()) }, { once: true })
      })
    } },
  })
  try {
    const out = await runBody(b, `return await parallel([() => agent("stuck"), () => agent("healthy")])`)
    assert.deepEqual(out, [null, "healthy"])
    assert.equal(stopped, true)
    assert.deepEqual([...Journal.load("run_test").results.values()].map((e) => e.status).sort(), ["completed", "failed"])
    assert.ok(b.sink.events.some((e) => e.type === "agent" && e.state === "failed" && e.error?.includes("30ms")))
    const transcript = readFileSync(agentTranscriptPath("run_test", 1), "utf8")
    assert.match(transcript, /"state":"failed"/)
    assert.match(transcript, /30ms/)
  } finally { b.cleanup() }
})

test("agent timeout stops retry backoff and does not retry", async () => {
  const b = build({
    defaults: { agentTimeoutMs: 25 },
    hooks: { run: async () => { throw new AgentError({ provider: "codex", code: "overloaded", message: "retry me", retryable: true }) } },
  })
  try {
    await assert.rejects(b.runtime.globals().agent("retry"), (err: unknown) =>
      err instanceof AgentError && err.code === "agent_timeout" && !err.retryable && /25ms/.test(err.message))
    assert.equal(b.worker.calls.length, 1)
  } finally { b.cleanup() }
})

test("agent deadline settles even if a provider ignores abort", async () => {
  let providerSignal: AbortSignal | undefined
  const b = build({ defaults: { agentTimeoutMs: 25 }, hooks: { run: async (_spec, ctx) => {
    providerSignal = ctx.signal
    return new Promise<AgentResult>(() => {})
  } } })
  try {
    await assert.rejects(b.runtime.globals().agent("unresponsive"),
      (err: unknown) => err instanceof AgentError && err.code === "agent_timeout")
    assert.equal(providerSignal?.aborted, true)
    assert.equal([...Journal.load("run_test").results.values()][0]?.status, "failed")
  } finally { b.cleanup() }
})

test("an agent setup failure clears its deadline before any provider call", async () => {
  const b = build({ defaults: { agentTimeoutMs: 500 } })
  const originalEmit = b.sink.emit.bind(b.sink)
  b.sink.emit = (event) => {
    if (event.type === "agent" && event.state === "running") throw new Error("running event failed")
    originalEmit(event)
  }
  const activeTimers = () => process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length
  const before = activeTimers()
  try {
    await assert.rejects(b.runtime.globals().agent("pre-provider failure"), /running event failed/)
    assert.equal(b.worker.calls.length, 0)
    assert.equal(activeTimers(), before, "the agent deadline must not survive a pre-provider failure")
  } finally { b.cleanup() }
})

test("agent timeout covers a corrective structured-output attempt", async () => {
  const b = build({
    defaults: { agentTimeoutMs: 35 },
    hooks: { run: async (_spec, ctx, call) => call === 0
      ? { text: "not json", status: "completed", usage: emptyUsage() }
      : new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new AgentInterrupted()), { once: true })) },
  })
  try {
    await assert.rejects(b.runtime.globals().agent("structured", { schema: { type: "object" } }),
      (err: unknown) => err instanceof AgentError && err.code === "agent_timeout")
    assert.equal(b.worker.calls.length, 2)
  } finally { b.cleanup() }
})

test("run abort remains an interruption, not an agent timeout", async () => {
  const ac = new AbortController()
  const b = build({ ac, defaults: { agentTimeoutMs: 200 }, hooks: { run: async (_spec, ctx) =>
    new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new AgentInterrupted()), { once: true })) } })
  try {
    const pending = b.runtime.globals().agent("cancel")
    setTimeout(() => ac.abort(), 10)
    await assert.rejects(pending, AgentInterrupted)
    assert.equal([...Journal.load("run_test").results.values()][0]?.status, "interrupted")
  } finally { b.cleanup() }
})

test("agent timeout 0 disables the wall-clock guard", async () => {
  const b = build({ defaults: { agentTimeoutMs: 0 }, hooks: { run: async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
    return { text: "late success", status: "completed", usage: emptyUsage() }
  } } })
  try {
    assert.equal(await b.runtime.globals().agent("slow"), "late success")
  } finally { b.cleanup() }
})

test("H6: pipeline() RETHROWS AgentInterrupted instead of nulling it", async () => {
  const ac = new AbortController()
  const b = build({
    ac,
    hooks: {
      run: async () => {
        ac.abort()
        throw new AgentInterrupted()
      },
    },
  })
  try {
    await assert.rejects(
      runBody(b, `return await pipeline([1, 2], async (p) => await agent("s:" + p))`),
      (e: unknown) => e instanceof AgentInterrupted || (e as Error).message.includes("interrupt"),
    )
  } finally {
    b.cleanup()
  }
})

test("H6: parallel() RETHROWS AgentInterrupted instead of nulling it", async () => {
  const ac = new AbortController()
  const b = build({
    ac,
    hooks: {
      run: async (s, ctx) => {
        // abort mid-flight, then surface interruption
        ac.abort()
        throw new AgentInterrupted()
      },
    },
  })
  try {
    await assert.rejects(
      runBody(b, `return await parallel([() => agent("x"), () => agent("y")])`),
      (e: unknown) => e instanceof AgentInterrupted || (e as Error).message.includes("interrupt"),
    )
  } finally {
    b.cleanup()
  }
})

test("H6: parallel() RETHROWS WorkflowError (budget/cap) instead of nulling it", async () => {
  // concurrency 1 so the second thunk is queued while the first spends the whole budget; when it
  // gets the slot the in-slot budget check throws a WorkflowError that must propagate (not null).
  const b = build({
    defaults: { budget: 1, concurrency: 1 },
    hooks: { run: async (s) => ({ text: s.prompt, status: "completed", usage: { ...emptyUsage(), outputTokens: 100 } }) },
  })
  try {
    await assert.rejects(
      runBody(b, `return await parallel([() => agent("a"), () => agent("b")])`),
      (e: unknown) => e instanceof Error && (e as Error).message.includes("budget"),
    )
  } finally {
    b.cleanup()
  }
})

test("M11: budget is re-checked inside the semaphore slot", async () => {
  // concurrency 1 so the second agent is queued while the first spends the whole budget.
  const b = build({
    defaults: { budget: 50, concurrency: 1 },
    hooks: { run: async (s) => ({ text: s.prompt, status: "completed", usage: { ...emptyUsage(), outputTokens: 60 } }) },
  })
  try {
    await assert.rejects(runBody(b, `await agent("a"); return await agent("b")`), /budget/)
    // the first agent ran, the second was rejected by the in-slot check (worker never saw it)
    assert.equal(b.worker.calls.length, 1)
  } finally {
    b.cleanup()
  }
})

test("M10: corrective-retry usage accumulates across both attempts", async () => {
  let call = 0
  const b = build({
    hooks: {
      run: async (s) => {
        call++
        if (call === 1) {
          // first attempt: wrong shape (number instead of string) → fails validation
          return { text: "1", structured: 123, status: "completed", usage: { ...emptyUsage(), outputTokens: 10 } }
        }
        return { text: '"ok"', structured: "ok", status: "completed", usage: { ...emptyUsage(), outputTokens: 5 } }
      },
    },
  })
  try {
    const out = await runBody(b, `return await agent("p", { schema: { type: "string" } })`)
    assert.equal(out, "ok")
    assert.equal(call, 2)
    const loaded = Journal.load("run_test")
    const [entry] = [...loaded.results.values()]
    // 10 (first attempt) + 5 (retry) = 15 output tokens journaled
    assert.equal(entry.usage.outputTokens, 15)
    assert.equal(b.runtime.totalUsage.outputTokens, 15)
  } finally {
    b.cleanup()
  }
})

test("missing structured output gets the single corrective retry with named permissions", async () => {
  let call = 0
  const b = build({
    hooks: {
      run: async (spec) => {
        assert.equal(spec.codexPermissions, "research")
        assert.equal(spec.sandbox, "read-only")
        call++
        if (call === 1) {
          return { text: "extraction prose without JSON", status: "completed", usage: emptyUsage() }
        }
        return { text: '"recovered"', structured: "recovered", status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    const out = await runBody(b, `return await agent("p", { codexPermissions: "research", schema: { type: "string" } })`)
    assert.equal(out, "recovered")
    assert.equal(call, 2)
    const retryLogs = b.sink.events.filter((e) => e.type === "log" && e.message.includes("structured output retry"))
    assert.equal(retryLogs.length, 1)
    assert.match(retryLogs[0]!.message, /output text \(29 chars\): "extraction prose without JSON"/)
  } finally {
    b.cleanup()
  }
})

test("persistent structured-output failures retain bounded output diagnostics", async () => {
  const extractionText = `HEAD-${"x".repeat(2_100)}-TAIL`
  const b = build({
    hooks: {
      run: async () => ({ text: extractionText, status: "completed", usage: emptyUsage() }),
    },
  })
  try {
    await assert.rejects(
      runBody(b, `return await agent("p", { schema: { type: "string" } })`),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /output text \(2110 chars\)/)
        assert.match(error.message, /HEAD-/)
        assert.match(error.message, /\[truncated\]/)
        assert.match(error.message, /-TAIL/)
        assert.doesNotMatch(error.message, /x{1500}/)
        return true
      },
    )
  } finally {
    b.cleanup()
  }
})

test("M4: a retryable AgentError is retried via withRetry, then succeeds", async () => {
  let call = 0
  const b = build({
    hooks: {
      run: async (s) => {
        call++
        if (call === 1) throw new AgentError({ provider: "codex", code: "overload", message: "429", retryable: true })
        return { text: "recovered", status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    const out = await runBody(b, `return await agent("p")`)
    assert.equal(out, "recovered")
    assert.equal(call, 2)
    const retryLogs = b.sink.events.filter((e) => e.type === "log" && e.message.includes("retrying after"))
    assert.deepEqual(retryLogs, [
      {
        type: "log",
        message: "[p] retrying after overload (attempt 2/4, backoff 1000ms): 429",
      },
    ])
  } finally {
    b.cleanup()
  }
})

test("M4: a non-retryable AgentError is NOT retried", async () => {
  let call = 0
  const b = build({
    hooks: {
      run: async () => {
        call++
        throw new AgentError({ provider: "codex", code: "fatal", message: "boom", retryable: false })
      },
    },
  })
  try {
    await assert.rejects(runBody(b, `return await agent("p")`))
    assert.equal(call, 1)
  } finally {
    b.cleanup()
  }
})

test("H7: duplicate explicit opts.key fails fast", async () => {
  const b = build()
  try {
    await assert.rejects(
      runBody(b, `await agent("a", { key: "K" }); return await agent("b", { key: "K" })`),
      /duplicate explicit agent key/,
    )
  } finally {
    b.cleanup()
  }
})

test("L12: transcripts live at agents/<index>.jsonl for the index the agent's events advertise", async () => {
  // The server/viewer resolve a drilldown via the event's index (GET /api/runs/<id>/agents/<index>),
  // so the transcript MUST be written to exactly that address.
  const b = build()
  try {
    await runBody(b, `await agent("first"); return await agent("second")`)
    const done = b.sink.events.filter((e) => e.type === "agent" && e.state === "done") as Array<{ index: number; label: string }>
    assert.equal(done.length, 2)
    const { readFileSync } = await import("node:fs")
    for (const e of done) {
      const file = join(b.home, "runs", "run_test", "agents", `${e.index}.jsonl`)
      const meta = JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { kind: string; prompt: string }
      assert.equal(meta.kind, "meta")
      assert.equal(meta.prompt, e.label, `agents/${e.index}.jsonl holds a different agent's transcript`)
    }
  } finally {
    b.cleanup()
  }
})

test("maxAgents cap throws a WorkflowError", async () => {
  const b = build({ defaults: { maxAgents: 2 } })
  try {
    await assert.rejects(runBody(b, `await agent("1"); await agent("2"); return await agent("3")`), /call cap reached/)
  } finally {
    b.cleanup()
  }
})

test("maxFanout cap throws for parallel()", async () => {
  const b = build({ defaults: { maxFanout: 1 } })
  try {
    await assert.rejects(runBody(b, `return await parallel([() => agent("a"), () => agent("b")])`), /fan-out cap/)
  } finally {
    b.cleanup()
  }
})

test("parallel() rejects a non-function entry", async () => {
  const b = build()
  try {
    await assert.rejects(runBody(b, `return await parallel([agent("a")])`), /array of functions/)
  } finally {
    b.cleanup()
  }
})

test("a journaled FAILED result does NOT replay as success (rec #4)", async () => {
  // pre-seed a failed result under the key the agent will compute.
  const b0 = build()
  let key: string
  try {
    // run once to discover the deterministic key, capture it, then tear down.
    await runBody(b0, `return await agent("task")`)
    key = [...Journal.load("run_test").results.keys()][0]!
  } finally {
    b0.cleanup()
  }
  const loaded: LoadedJournal = {
    results: new Map([
      [key, { type: "result", key, index: 1, status: "failed", result: null, usage: emptyUsage(), provider: "codex", durationMs: 1 }],
    ]),
    indexByKey: new Map([[key, 1]]),
  }
  const b = build({ loaded })
  try {
    const out = await runBody(b, `return await agent("task")`)
    // it must re-run the worker (which now succeeds), not replay the failure
    assert.equal(out, "echo:task")
    assert.equal(b.worker.calls.length, 1)
  } finally {
    b.cleanup()
  }
})

test("a journaled COMPLETED result DOES replay (cache hit, worker not called)", async () => {
  const b0 = build()
  let key: string
  try {
    await runBody(b0, `return await agent("task")`)
    key = [...Journal.load("run_test").results.keys()][0]!
  } finally {
    b0.cleanup()
  }
  const loaded: LoadedJournal = {
    results: new Map([
      [key, { type: "result", key, index: 1, status: "completed", result: "cached!", usage: emptyUsage(), provider: "codex", durationMs: 1 }],
    ]),
    indexByKey: new Map([[key, 1]]),
  }
  const b = build({ loaded })
  try {
    const out = await runBody(b, `return await agent("task")`)
    assert.equal(out, "cached!")
    assert.equal(b.worker.calls.length, 0) // replayed, worker never invoked
  } finally {
    b.cleanup()
  }
})

test("H8: changing the DEFAULT provider invalidates the resume cache (resolved-spec keying)", async () => {
  // First run with default provider codex; journal a result under the codex-resolved key.
  const b0 = build({ defaults: { provider: "codex" } })
  let codexKey: string
  try {
    await runBody(b0, `return await agent("task")`)
    codexKey = [...Journal.load("run_test").results.keys()][0]!
  } finally {
    b0.cleanup()
  }
  // Resume with a DIFFERENT default provider — the resolved spec differs, so the key differs and the
  // cached codex result must NOT be replayed (it would mis-attribute results to the wrong provider).
  const loaded: LoadedJournal = {
    results: new Map([
      [codexKey, { type: "result", key: codexKey, index: 1, status: "completed", result: "STALE", usage: emptyUsage(), provider: "codex", durationMs: 1 }],
    ]),
    indexByKey: new Map([[codexKey, 1]]),
  }
  const b = build({ loaded, defaults: { provider: "claude-code" } })
  try {
    const out = await runBody(b, `return await agent("task")`)
    assert.equal(out, "echo:task") // re-ran, did not replay STALE
    assert.equal(b.worker.calls.length, 1)
  } finally {
    b.cleanup()
  }
})

test("a resumed agent that had started is told its earlier edits may be in place", async () => {
  const key = explicitKey("unfinished")
  for (const [sandbox, told] of [["workspace-write", true], ["read-only", false]] as const) {
    const b = build({ defaults: { sandbox }, loaded: { results: new Map(), indexByKey: new Map([[key, 1]]) } })
    try {
      await runBody(b, `return await agent("p", { key: "unfinished" })`)
      assert.equal(/before the run was stopped and resumed/.test(b.worker.calls[0]!.instructions ?? ""), told)
    } finally {
      b.cleanup()
    }
  }
})

test("L11: a fire-and-forget agent() rejection does not escape after the body returns", async () => {
  const b = build({
    hooks: {
      run: async () => {
        throw new AgentError({ provider: "codex", code: "x", message: "late failure", retryable: false })
      },
    },
  })
  // Any unhandledRejection here would normally crash the test process — trap it to fail the test
  // with a useful message instead.
  let unhandled: unknown
  const trap = (reason: unknown) => {
    unhandled = reason
  }
  process.on("unhandledRejection", trap)
  try {
    // body launches an agent WITHOUT awaiting or catching, then returns immediately
    const out = await runBody(b, `agent("fire"); return "done"`)
    assert.equal(out, "done")
    // give the rejection a macrotask to surface if it was going to
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(unhandled, undefined, `fire-and-forget agent() rejection escaped: ${unhandled}`)
  } finally {
    process.removeListener("unhandledRejection", trap)
    b.cleanup()
  }
})

test("random() varies with the run seed but is stable for the same seed", async () => {
  const run = async (seed: number) => {
    const home = mkdtempSync(join(tmpdir(), "omega-seed-"))
    const prev = process.env.OMEGACODE_HOME
    process.env.OMEGACODE_HOME = home
    try {
      const runtime = new Runtime({
        runId: "run_seed",
        defaults: defaults(),
        factory: new SingleFactory(new TestWorker()),
        journal: new Journal("run_seed"),
        loaded: { results: new Map(), indexByKey: new Map() },
        events: new MemSink(),
        args: undefined,
        seed,
        baseTimeMs: 1,
        signal: new AbortController().signal,
      })
      const out = await runInSandbox({ body: `return [random(), random()]`, filename: "t.js", globals: runtime.globals() })
      return JSON.stringify(out)
    } finally {
      if (prev === undefined) delete process.env.OMEGACODE_HOME
      else process.env.OMEGACODE_HOME = prev
      rmSync(home, { recursive: true, force: true })
    }
  }
  assert.equal(await run(7), await run(7)) // resume-stable
  assert.notEqual(await run(7), await run(8)) // run-distinct
})

test("agent() validates Codex tool opt-ins before any worker runs", async () => {
  const b = build()
  try {
    await assert.rejects(runBody(b, `return await agent("x", { codexMcpServers: "btca" })`), /codexMcpServers must be an array of non-empty names/)
    await assert.rejects(runBody(b, `return await agent("x", { codexPlugins: [""] })`), /codexPlugins must be an array of non-empty names/)
    await assert.rejects(
      runBody(b, `return await agent("x", { provider: "claude-code", model: "claude-fable-5", codexMcpServers: ["btca"] })`),
      (error: unknown) => error instanceof AgentError && error.code === "unsupported_option" && /codexMcpServers, and codexPlugins are codex-only/.test(error.message),
    )
    await assert.rejects(
      runBody(b, `return await agent("x", { codexExecutionProfile: "workflow-research-v1", codexPlugins: ["computer-use@openai-bundled"] })`),
      /codexPlugins cannot be used with Codex execution profile workflow-research-v1/,
    )
    await assert.rejects(
      runBody(b, `return await agent("x", { codexExecutionProfile: "workflow-research-v1", codexMcpServers: ["btca", "executor"] })`),
      /workflow-research-v1 does not allow codexMcpServers "executor"/,
    )
    await assert.rejects(
      runBody(b, `return await agent("x", { codexExecutionProfile: "workflow-plan-v1", codexMcpServers: ["btca"] })`),
      /workflow-plan-v1 does not allow codexMcpServers "btca"/,
    )
    assert.equal(b.worker.calls.length, 0)
    await runBody(b, `return await agent("ok", { codexMcpServers: ["btca"], codexPlugins: ["computer-use@openai-bundled"] })`)
    // Workflow arrays come from the sandbox realm; copy them before comparing structure.
    assert.deepEqual([...b.worker.calls.at(-1)!.codexMcpServers!], ["btca"])
    assert.deepEqual([...b.worker.calls.at(-1)!.codexPlugins!], ["computer-use@openai-bundled"])
    await runBody(b, `return await agent("research", { codexExecutionProfile: "workflow-research-v1", codexMcpServers: ["btca"] })`)
    assert.deepEqual([...b.worker.calls.at(-1)!.codexMcpServers!], ["btca"])
    // The worker runs after an await; a later mutation must not change the tools the key hashed.
    await runBody(b, `const tools = ["btca"]; const pending = agent("reused", { codexMcpServers: tools, codexPlugins: tools }); tools.push("executor"); return await pending`)
    assert.deepEqual([...b.worker.calls.at(-1)!.codexMcpServers!], ["btca"])
    assert.deepEqual([...b.worker.calls.at(-1)!.codexPlugins!], ["btca"])
  } finally {
    b.cleanup()
  }
})

test("claudeMcpTools takes exact tool names on a read-only Claude call", async () => {
  const b = build()
  try {
    const claude = `provider: "claude-code", model: "claude-fable-5"`
    await assert.rejects(runBody(b, `return await agent("x", { claudeMcpTools: ["mcp__btca__ask"] })`), /claudeMcpTools applies to read-only claude-code agents/)
    await assert.rejects(runBody(b, `return await agent("x", { ${claude}, sandbox: "workspace-write", claudeMcpTools: ["mcp__btca__ask"] })`), /claudeMcpTools applies to read-only claude-code agents/)
    await assert.rejects(runBody(b, `return await agent("x", { ${claude}, worktree: true, claudeMcpTools: [] })`), /`worktree` makes an agent writable/)
    await assert.rejects(runBody(b, `return await agent("x", { ${claude}, claudeMcpTools: "mcp__btca__ask" })`), /claudeMcpTools must be an array of non-empty names/)
    for (const name of ["mcp__btca__*", "mcp__btca", "Bash"]) {
      await assert.rejects(runBody(b, `return await agent("x", { ${claude}, claudeMcpTools: ["${name}"] })`), /claudeMcpTools takes exact tool names/)
    }
    assert.equal(b.worker.calls.length, 0)
    await runBody(b, `return await agent("x", { ${claude}, claudeMcpTools: ["mcp__btca__ask"] })`)
    assert.deepEqual([...b.worker.calls.at(-1)!.claudeMcpTools!], ["mcp__btca__ask"])
  } finally {
    b.cleanup()
  }
})

test("antigravityReadRoots takes absolute paths on a read-only Antigravity call", async () => {
  const b = build()
  try {
    const agy = `provider: "acp-antigravity", model: "gemini-4-neon"`
    await assert.rejects(runBody(b, `return await agent("x", { antigravityReadRoots: ["/a"] })`), /applies to read-only acp-antigravity agents/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, sandbox: "workspace-write", antigravityReadRoots: ["/a"] })`), /applies to read-only acp-antigravity agents/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, worktree: true, antigravityReadRoots: [] })`), /without `worktree`/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, antigravityReadRoots: ["a"] })`), /takes absolute paths/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, antigravityReadRoots: "/a" })`), /must be an array/)
    assert.equal(b.worker.calls.length, 0)
    await runBody(b, `return await agent("x", { ${agy}, antigravityReadRoots: ["/a"] })`)
    assert.deepEqual([...b.worker.calls.at(-1)!.antigravityReadRoots!], ["/a"])
  } finally {
    b.cleanup()
  }
})

test("antigravityAllow validates openings and drops them when inheriting another provider", async () => {
  const b = build()
  try {
    const agy = `provider: "acp-antigravity", model: "gemini-4-neon"`
    await assert.rejects(runBody(b, `return await agent("x", { provider: "codex", model: "gpt-5", antigravityAllow: ["git"] })`), /applies to read-only acp-antigravity agents/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, sandbox: "workspace-write", antigravityAllow: ["git"] })`), /applies to read-only acp-antigravity agents/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, worktree: true, antigravityAllow: ["git"] })`), /without `worktree`/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, antigravityAllow: ["shell"] })`), /antigravityAllow accepts git, web/)
    await assert.rejects(runBody(b, `return await agent("x", { antigravityAllow: ["shell"] })`), /antigravityAllow accepts git, web/)
    await assert.rejects(runBody(b, `return await agent("x", { ${agy}, antigravityAllow: "git" })`), /must be an array/)
    assert.equal(b.worker.calls.length, 0)
    // Inheriting non-antigravity default (codex) drops the opening cleanly for provider-agnostic workflows.
    await runBody(b, `return await agent("x", { antigravityAllow: ["git"] })`)
    assert.equal(b.worker.calls.at(-1)!.antigravityAllow, undefined)
    await runBody(b, `return await agent("x", { ${agy}, antigravityAllow: ["git", "web", "git"] })`)
    assert.deepEqual([...b.worker.calls.at(-1)!.antigravityAllow!], ["git", "web"])
  } finally {
    b.cleanup()
  }
})

test("H14: agent() rejects invalid provider/sandbox/effort/approval/serviceTier/profile values at spec resolution", async () => {
  // Workflow bodies are untyped JS: an unvalidated `sandbox: "readonly"` (typo for "read-only")
  // falls off the worker policy switches and is treated as writable — read-only silently bypassed.
  // Provider must be validated here too: an unknown provider would otherwise only fail at the
  // factory, and not at all under --fake (it silently routes to the FakeWorker).
  const b = build()
  try {
    await assert.rejects(runBody(b, `return await agent("x", { provider: "open-code" })`), /invalid provider "open-code"/)
    await assert.rejects(runBody(b, `return await agent("x", { sandbox: "readonly" })`), /invalid sandbox "readonly"/)
    await assert.rejects(runBody(b, `return await agent("x", { effort: "hyper" })`), /invalid effort "hyper"/)
    await assert.rejects(runBody(b, `return await agent("x", { approval: "always" })`), /invalid approval "always"/)
    await assert.rejects(runBody(b, `return await agent("x", { serviceTier: "turbo" })`), /invalid serviceTier "turbo"/)
    await assert.rejects(runBody(b, `return await agent("x", { codexExecutionProfile: "workflow-unknown" })`), /invalid codexExecutionProfile "workflow-unknown"/)
    await assert.rejects(
      runBody(b, `return await agent("x", { provider: "claude-code", model: "claude-fable-5", serviceTier: "fast" })`),
      (error: unknown) => error instanceof AgentError && error.code === "unsupported_option",
    )
    await assert.rejects(
      runBody(b, `return await agent("x", { provider: "claude-code", model: "claude-fable-5", codexExecutionProfile: "workflow-plan-v1" })`),
      (error: unknown) => error instanceof AgentError && error.code === "unsupported_option" && /codexExecutionProfile is codex-only/.test(error.message),
    )
    await assert.rejects(runBody(b, `return await agent("x", { provider: "muse", model: "m", museExecutionProfile: "workflow-unknown" })`), /invalid museExecutionProfile "workflow-unknown"/)
    await assert.rejects(
      runBody(b, `return await agent("x", { museExecutionProfile: "workflow-research-v1" })`),
      (error: unknown) => error instanceof AgentError && error.code === "unsupported_option" && /museExecutionProfile is muse-only/.test(error.message),
    )
    // the worker never saw an unvalidated policy
    assert.equal(b.worker.calls.length, 0)
    // valid values still resolve and run — including the new provider ids
    const ok = await runBody(b, `return await agent("y", { sandbox: "read-only", effort: "high", approval: "never" })`)
    assert.equal(ok, "echo:y")
    const profiled = await runBody(b, `return await agent("profiled", { codexExecutionProfile: "workflow-plan-v1" })`)
    assert.equal(profiled, "echo:profiled")
    assert.equal(b.worker.calls.at(-1)?.codexExecutionProfile, "workflow-plan-v1")
    await runBody(b, `return await agent("research", { provider: "muse", model: "m", museExecutionProfile: "workflow-research-v1" })`)
    assert.equal(b.worker.calls.at(-1)?.museExecutionProfile, "workflow-research-v1")
    const pi = await runBody(b, `return await agent("z", { provider: "pi", model: "openrouter/moonshotai/kimi-k2.6", sandbox: "danger-full-access" })`)
    assert.equal(pi, "echo:z")
    assert.equal(b.worker.calls.at(-1)?.provider, "pi")
  } finally {
    b.cleanup()
  }
})

test("agent() forwards codexExecutionProfile to the worker factory", async () => {
  const worker = new TestWorker()
  const factory = new RecordingFactory(worker)
  const b = build({ worker, factory })
  try {
    assert.equal(await runBody(b, `return await agent("profiled", { codexExecutionProfile: "workflow-plan-v1" })`), "echo:profiled")
    assert.deepEqual(factory.calls, [["codex", undefined, "workflow-plan-v1"]])
  } finally {
    b.cleanup()
  }
})

test("provider/model are both-or-neither in agent() opts (a lone half must not mix with run defaults)", async () => {
  // A lone provider used to inherit the run-default model — a model meant for a DIFFERENT provider
  // (a real run passed a run-wide gpt-5.5 to a per-call claude-code escalation this way).
  const b = build({ defaults: { provider: "codex", model: "gpt-5.5" } })
  try {
    await assert.rejects(
      runBody(b, `return await agent("x", { provider: "claude-code" })`),
      /provider "claude-code" without model — provider and model must be specified together/,
    )
    await assert.rejects(
      runBody(b, `return await agent("x", { model: "claude-fable-5" })`),
      /model "claude-fable-5" without provider — provider and model must be specified together/,
    )
    // the worker never saw a half-specified pair
    assert.equal(b.worker.calls.length, 0)
    // a typo'd lone provider still reports as an invalid provider, not a pairing error
    await assert.rejects(runBody(b, `return await agent("x", { provider: "open-code" })`), /invalid provider "open-code"/)
    // the full pair overrides both halves of the run defaults together
    const out = await runBody(b, `return await agent("y", { provider: "claude-code", model: "claude-fable-5" })`)
    assert.equal(out, "echo:y")
    assert.equal(b.worker.calls.at(-1)?.provider, "claude-code")
    assert.equal(b.worker.calls.at(-1)?.model, "claude-fable-5")
    // omitting both inherits the run-default pair
    await runBody(b, `return await agent("z")`)
    assert.equal(b.worker.calls.at(-1)?.provider, "codex")
    assert.equal(b.worker.calls.at(-1)?.model, "gpt-5.5")
  } finally {
    b.cleanup()
  }
})

test("provider-native options are rejected at the public boundary even with a fake worker", async () => {
  const b = build()
  try {
    for (const body of [
      `return await agent("x", { claudeAgent: "librarian" })`,
      `return await agent("x", { claudeProfile: "profile-a" })`,
      `return await agent("x", { provider: "claude-code", model: "claude-fable-5", claudeProfile: "   " })`,
      `return await agent("x", { provider: "claude-code", model: "claude-fable-5", claudeProfile: null })`,
      `return await agent("x", { provider: "claude-code", model: "claude-fable-5", claudeProfile: 42 })`,
      `return await agent("x", { provider: "claude-code", model: "claude-fable-5", codexChildRole: "librarian" })`,
      `return await agent("x", { provider: "claude-code", model: "claude-fable-5", codexWebSearch: "live" })`,
      `return await agent("x", { provider: "claude-code", model: "claude-fable-5", codexNetworkAccess: true })`,
    ]) {
      await assert.rejects(runBody(b, body), (error: unknown) => error instanceof AgentError && error.code === "unsupported_option")
    }
    await assert.rejects(
      runBody(b, `return await agent("x", { codexWebSearch: "sometimes" })`),
      /invalid codexWebSearch "sometimes"/,
    )
    assert.equal(b.worker.calls.length, 0)
  } finally {
    b.cleanup()
  }
})

test("grokAgent requires a non-empty string and the grok provider", async () => {
  const b = build()
  try {
    for (const value of ["", "   ", null, 42]) {
      await assert.rejects(
        runBody(b, `return await agent("x", { provider: "grok", model: "grok-4.7", grokAgent: ${JSON.stringify(value)} })`),
        (err: unknown) => err instanceof AgentError && err.code === "unsupported_option" && /grokAgent must be a non-empty string/.test(err.message),
      )
    }
    await assert.rejects(
      runBody(b, `return await agent("x", { grokAgent: "librarian" })`),
      (err: unknown) => err instanceof AgentError && err.code === "unsupported_option" && /grokAgent is grok-only; omit it or use the grok provider/.test(err.message),
    )
    assert.equal(b.worker.calls.length, 0)
    await runBody(b, `return await agent("x", { provider: "grok", model: "grok-4.7", grokAgent: "librarian" })`)
    assert.equal(b.worker.calls.at(-1)?.grokAgent, "librarian")
  } finally {
    b.cleanup()
  }
})

test("a resolved Claude profile name is shown on agent events without leaking the profile id", async () => {
  const b = build({
    defaults: { provider: "claude-code", model: "claude-fable-5" },
    hooks: {
      prepare: async (_spec, ctx) => {
        ctx.onProgress({ kind: "claude-profile", label: "Work Max" })
        return async () => ({ text: "ok", status: "completed", usage: emptyUsage() })
      },
    },
  })
  try {
    assert.equal(await runBody(b, `return await agent("x", { claudeProfile: "PROFILE-MUST-STAY-PRIVATE", label: "retrieve:Q1" })`), "ok")
    const named = b.sink.events.filter((event) => event.type === "agent" && "claudeProfileLabel" in event)
    assert.ok(named.length >= 1)
    for (const event of named) {
      assert.equal(event.type, "agent")
      if (event.type === "agent") assert.equal(event.claudeProfileLabel, "Work Max")
    }
    const journal = readFileSync(join(b.home, "runs", "run_test", "journal.jsonl"), "utf8")
    assert.match(journal, /"claudeProfileLabel":"Work Max"/)
    assert.equal(journal.includes("PROFILE-MUST-STAY-PRIVATE"), false)
    assert.equal(readFileSync(agentTranscriptPath("run_test", 1), "utf8").includes("PROFILE-MUST-STAY-PRIVATE"), false)
    assert.equal(readFileSync(agentTranscriptPath("run_test", 1), "utf8").includes("Work Max"), false)
  } finally {
    b.cleanup()
  }
})

test("the journaled started entry records the resolved model, effort, and service tier", async () => {
  const b = build({ defaults: { effort: "medium" } })
  try {
    await runBody(b, `return await agent("x", { provider: "codex", model: "model-sol-1", effort: "high", serviceTier: "default" })`)
    await runBody(b, `return await agent("y", { provider: "codex", model: "model-sol-1" })`)
    const started = readFileSync(join(b.home, "runs", "run_test", "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JournalEntry)
      .filter((entry): entry is JournalStarted => entry.type === "started")
    assert.equal(started.length, 2)
    assert.deepEqual(
      started.map(({ model, effort, serviceTier }) => ({ model, effort, serviceTier })),
      [
        { model: "model-sol-1", effort: "high", serviceTier: "default" },
        // Defaults resolve into the record; an unset service tier is absent, not null.
        { model: "model-sol-1", effort: "medium", serviceTier: undefined },
      ],
    )
    assert.equal("serviceTier" in started[1]!, false)
  } finally {
    b.cleanup()
  }
})

test("cached Claude agents replay the journaled subscription name", async () => {
  const key = explicitKey("profile-cache")
  const loaded: LoadedJournal = {
    results: new Map([[key, {
      type: "result", key, index: 1, status: "completed", result: "cached", usage: emptyUsage(),
      provider: "claude-code", durationMs: 1, claudeProfileLabel: "Work Max",
    }]]),
    indexByKey: new Map([[key, 1]]),
  }
  const b = build({
    loaded,
    defaults: { provider: "claude-code", model: "claude-fable-5" },
    hooks: { prepare: async () => { throw new Error("must not prepare") } },
  })
  try {
    assert.equal(await runBody(b, `return await agent("x", { key: "profile-cache", claudeProfile: "PROFILE-MUST-STAY-PRIVATE" })`), "cached")
    const done = b.sink.events.find((event) => event.type === "agent" && event.state === "done")
    assert.equal(done?.type, "agent")
    if (done?.type === "agent") {
      assert.equal(done.cached, true)
      assert.equal(done.claudeProfileLabel, "Work Max")
    }
  } finally {
    b.cleanup()
  }
})

test("claudeProfile can accompany claudeAgent on a Claude call", async () => {
  const seen: AgentSpec[] = []
  const b = build({
    defaults: { provider: "claude-code", model: "claude-fable-5" },
    hooks: {
      prepare: async (preparedSpec) => {
        seen.push(preparedSpec)
        return async () => ({ text: "ok", structured: {}, status: "completed", usage: emptyUsage() })
      },
    },
  })
  try {
    assert.equal(await runBody(b, `return await agent("x", { provider: "claude-code", model: "claude-fable-5", claudeProfile: "profile-a", claudeAgent: "librarian" })`), "ok")
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.claudeProfile, "profile-a")
    assert.equal(seen[0]?.claudeAgent, "librarian")
  } finally {
    b.cleanup()
  }
})

test("a valid Claude profile is trimmed and prepared exactly once for a corrective retry", async () => {
  let preparations = 0
  const attempts: AgentSpec[] = []
  const b = build({
    defaults: { provider: "claude-code", model: "claude-fable-5" },
    hooks: {
      prepare: async (preparedSpec) => {
        preparations += 1
        assert.equal(preparedSpec.claudeProfile, "profile-a")
        return async (attemptSpec) => {
          attempts.push(attemptSpec)
          return attempts.length === 1
            ? { text: "bad", structured: {}, status: "completed", usage: emptyUsage() }
            : { text: "good", structured: { answer: 1 }, status: "completed", usage: emptyUsage() }
        }
      },
    },
  })
  try {
    const out = await runBody(b, `return await agent("x", { claudeProfile: "  profile-a  ", schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] } })`)
    assert.deepEqual(JSON.parse(JSON.stringify(out)), { answer: 1 })
    assert.equal(preparations, 1)
    assert.equal(attempts.length, 2)
    assert.match(attempts[1]!.instructions ?? "", /did not match the required JSON schema/)
    assert.doesNotMatch(attempts[1]!.instructions ?? "", /output text \(/) // the earlier output is not repeated as instructions
    assert.equal(readFileSync(join(b.home, "runs", "run_test", "journal.jsonl"), "utf8").includes("profile-a"), false)
    assert.equal(readFileSync(agentTranscriptPath("run_test", 1), "utf8").includes("profile-a"), false)
  } finally {
    b.cleanup()
  }
})

test("ordinary provider retries reuse one prepared Claude profile call", async () => {
  let preparations = 0
  let attempts = 0
  const b = build({
    defaults: { provider: "claude-code", model: "claude-fable-5" },
    hooks: {
      prepare: async () => {
        preparations += 1
        return async () => {
          attempts += 1
          if (attempts === 1) throw new AgentError({ provider: "claude-code", code: "transient", message: "try again", retryable: true })
          return { text: "ok", status: "completed", usage: emptyUsage() }
        }
      },
    },
  })
  try {
    assert.equal(await runBody(b, `return await agent("x", { claudeProfile: "profile-a" })`), "ok")
    assert.equal(preparations, 1)
    assert.equal(attempts, 2)
  } finally {
    b.cleanup()
  }
})

test("a profile cache hit skips preparation and profile identity stays outside artifacts", async () => {
  let preparations = 0
  const key = explicitKey("profile-cache")
  const loaded: LoadedJournal = {
    results: new Map([[key, {
      type: "result", key, index: 1, status: "completed", result: "cached", usage: emptyUsage(), provider: "claude-code", durationMs: 1,
    }]]),
    indexByKey: new Map([[key, 1]]),
  }
  const b = build({
    loaded,
    defaults: { provider: "claude-code", model: "claude-fable-5" },
    hooks: { prepare: async () => { preparations += 1; throw new Error("must not prepare") } },
  })
  try {
    assert.equal(await runBody(b, `return await agent("x", { key: "profile-cache", claudeProfile: "PROFILE-MUST-STAY-PRIVATE" })`), "cached")
    assert.equal(preparations, 0)
    assert.equal(JSON.stringify(b.sink.events).includes("PROFILE-MUST-STAY-PRIVATE"), false)
  } finally {
    b.cleanup()
  }
})

test("concurrent A/B/A profiles start independently, including two calls sharing one profile", async () => {
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  let allStartedResolve!: () => void
  const allStarted = new Promise<void>((resolve) => { allStartedResolve = resolve })
  const started: string[] = []
  const b = build({
    defaults: { provider: "claude-code", model: "claude-fable-5", concurrency: 3 },
    hooks: {
      prepare: async (preparedSpec) => async () => {
        started.push(preparedSpec.claudeProfile!)
        if (started.length === 3) allStartedResolve()
        await released
        return { text: preparedSpec.claudeProfile!, status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    const pending = runBody(b, `return await parallel([
      () => agent("a1", { claudeProfile: "a" }),
      () => agent("b", { claudeProfile: "b" }),
      () => agent("a2", { claudeProfile: "a" }),
    ])`)
    await allStarted
    assert.deepEqual(started.sort(), ["a", "a", "b"])
    release()
    assert.deepEqual(JSON.parse(JSON.stringify(await pending)).sort(), ["a", "a", "b"])
  } finally {
    release()
    b.cleanup()
  }
})

test("a worker without profile preparation fails closed", async () => {
  const worker = new TestWorker()
  Object.defineProperty(worker, "prepareAgentCall", { value: undefined })
  const b = build({ worker, defaults: { provider: "claude-code", model: "claude-fable-5" } })
  try {
    await assert.rejects(
      runBody(b, `return await agent("x", { claudeProfile: "profile-a" })`),
      (error: unknown) => error instanceof AgentError && error.code === "claude_profile_unavailable",
    )
    assert.equal(worker.calls.length, 0)
  } finally {
    b.cleanup()
  }
})

test("H6: a persistent schema miss nulls only ITS parallel item — siblings and the fan-out survive", async () => {
  // The AgentFailedError wrap must NOT count as control flow: failing schema validation on both
  // attempts is a per-agent failure (null that item, baseline semantics), not a run-level abort.
  const b = build({
    hooks: {
      run: async (s) =>
        s.prompt === "bad"
          ? { text: "1", structured: 123, status: "completed", usage: emptyUsage() } // never a string
          : { text: JSON.stringify(s.prompt), structured: s.prompt, status: "completed", usage: emptyUsage() },
    },
  })
  try {
    const out = (await runBody(
      b,
      `return await parallel([
        () => agent("a", { schema: { type: "string" } }),
        () => agent("bad", { schema: { type: "string" } }),
        () => agent("c", { schema: { type: "string" } }),
      ])`,
    )) as unknown[]
    assert.deepEqual(JSON.parse(JSON.stringify(out)), ["a", null, "c"])
    // the bad item burned its original attempt AND the corrective retry before nulling
    assert.equal(b.worker.calls.filter((s) => s.prompt === "bad").length, 2)
  } finally {
    b.cleanup()
  }
})

test("L6: a failed turn's provider-reported usage reaches totalUsage and the journal", async () => {
  const b = build({
    hooks: {
      run: async (_spec, ctx) => {
        ctx.onProgress({
          kind: "usage",
          usage: { inputTokens: 3, outputTokens: 7, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 },
        })
        throw new AgentError({
          provider: "codex",
          code: "boom",
          message: "failed turn",
          usage: { inputTokens: 3, outputTokens: 7, costUsd: 0.01, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 },
        })
      },
    },
  })
  try {
    await assert.rejects(runBody(b, `return await agent("p")`), /failed turn/)
    // failed turns still bill: the usage must reach the budget-bearing run total …
    assert.equal(b.runtime.totalUsage.inputTokens, 3)
    assert.equal(b.runtime.totalUsage.outputTokens, 7)
    // … and the journal, so a resumed run's accounting doesn't silently forget the spend
    const [entry] = [...Journal.load("run_test").results.values()]
    assert.equal(entry.status, "failed")
    assert.equal(entry.usage.outputTokens, 7)
    assert.equal(entry.usage.cacheReadInputTokens, 2)
    assert.equal(entry.usage.cacheCreationInputTokens, 1)
    const usageEvents = b.sink.events.filter((e) => e.type === "agent" && e.inputTokens !== undefined)
    assert.equal(usageEvents.length, 2)
    for (const event of usageEvents) {
      assert.equal(event.type, "agent")
      assert.equal(event.cacheReadInputTokens, 2)
      assert.equal(event.cacheCreationInputTokens, 1)
    }
  } finally {
    b.cleanup()
  }
})

test("L6: usage from a retried attempt is kept when a later attempt succeeds", async () => {
  let calls = 0
  const b = build({
    hooks: {
      run: async () => {
        if (calls++ === 0) {
          throw new AgentError({ provider: "codex", code: "turn_stalled", message: "stalled", retryable: true, usage: { inputTokens: 3, outputTokens: 7, costUsd: 0 } })
        }
        return { text: "ok", status: "completed", usage: { inputTokens: 5, outputTokens: 1, costUsd: 0 } }
      },
    },
  })
  try {
    await runBody(b, `return await agent("p")`)
    assert.equal(calls, 2)
    // The stalled attempt billed before the retry succeeded; both attempts reach the totals and the journal.
    assert.equal(b.runtime.totalUsage.inputTokens, 8)
    assert.equal(b.runtime.totalUsage.outputTokens, 8)
    const [entry] = [...Journal.load("run_test").results.values()]
    assert.equal(entry.status, "completed")
    assert.equal(entry.usage.inputTokens, 8)
    assert.equal(entry.usage.outputTokens, 8)
  } finally {
    b.cleanup()
  }
})

test("a stalled agent that has used tools is not restarted, unless it is read-only", async () => {
  for (const [sandbox, attempts] of [["workspace-write", 1], ["read-only", 2]] as const) {
    let calls = 0
    const b = build({
      defaults: { sandbox },
      hooks: {
        run: async (_spec, ctx) => {
          if (calls++ > 0) return { text: "ok", status: "completed", usage: emptyUsage() }
          ctx.onProgress({ kind: "tool", name: "Edit" })
          throw new AgentError({ provider: "claude-code", code: "turn_stalled", message: "stalled", retryable: true })
        },
      },
    })
    try {
      const run = runBody(b, `return await agent("p")`)
      if (attempts === 1) await assert.rejects(run, /not retried, because it had already used tools/)
      else await run
      assert.equal(calls, attempts)
    } finally {
      b.cleanup()
    }
  }
})

test("a retry after a provider error is told about the cut-off session, if that one may have changed files", async () => {
  for (const [sandbox, told] of [["workspace-write", true], ["read-only", false]] as const) {
    const attempts: AgentSpec[] = []
    const b = build({
      defaults: { sandbox },
      hooks: {
        run: async (attemptSpec, ctx) => {
          attempts.push(attemptSpec)
          if (attempts.length > 1) return { text: "ok", status: "completed", usage: emptyUsage() }
          ctx.onProgress({ kind: "tool", name: "Edit" })
          throw new AgentError({ provider: "claude-code", code: "transient", message: "529 overloaded", retryable: true })
        },
      },
    })
    try {
      await runBody(b, `return await agent("p")`)
      assert.equal(/cut off by a provider error/.test(attempts[1]!.instructions ?? ""), told)
    } finally {
      b.cleanup()
    }
  }
})

test("L6: failed-turn usage counts against the budget ceiling end-to-end", async () => {
  const b = build({
    defaults: { budget: 5 },
    hooks: {
      run: async (s) => {
        if (s.prompt === "a")
          throw new AgentError({ provider: "codex", code: "boom", message: "nope", usage: { ...emptyUsage(), outputTokens: 10 } })
        return { text: s.prompt, status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    // the body tolerates the first failure; the second agent must hit the ceiling the failure spent
    await assert.rejects(
      runBody(b, `try { await agent("a") } catch (e) {} return await agent("b")`),
      /budget/,
    )
    assert.equal(b.worker.calls.length, 1, "the budget check never saw the failed turn's usage (L6)")
  } finally {
    b.cleanup()
  }
})

// ---- worktree teardown integration (H10 base threading + L14 preservation events) --------------

/** A throwaway git repo with one commit, for worktree integration tests. */
function makeGitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "omega-wt-repo-"))
  const g = (...args: string[]) => execFileSync("git", args, { cwd: repo })
  g("init", "-q")
  g("config", "user.email", "omega@test")
  g("config", "user.name", "omega")
  writeFileSync(join(repo, "f.txt"), "hello\n")
  g("add", "-A")
  g("commit", "-q", "-m", "init")
  return repo
}

test("L14: a preserved worktree emits worktreeBranch/worktreePath into events.jsonl", async () => {
  // Full integration: teardown → trailing agent event → events.jsonl, the file the terminal
  // renderer and viewer read. Without it, users never learn where their preserved edits live.
  const repo = makeGitRepo()
  const home = mkdtempSync(join(tmpdir(), "omega-prim-"))
  const prev = process.env.OMEGACODE_HOME
  process.env.OMEGACODE_HOME = home
  const runId = "run_wt"
  try {
    ensureRunDir(runId)
    const events = new FileEventSink(runId)
    const worker = new TestWorker({
      run: async (spec) => {
        writeFileSync(join(spec.cwd, "dirty.txt"), "x\n") // dirty the worktree → teardown preserves
        return { text: "ok", status: "completed", usage: emptyUsage() }
      },
    })
    const runtime = new Runtime({
      runId,
      defaults: defaults({ cwd: repo }),
      factory: new SingleFactory(worker),
      journal: new Journal(runId),
      loaded: { results: new Map(), indexByKey: new Map() },
      events,
      args: undefined,
      seed: 1,
      baseTimeMs: 1,
      signal: new AbortController().signal,
    })
    const out = await runInSandbox({ body: `return await agent("edit", { worktree: true })`, filename: "t.js", globals: runtime.globals() })
    await runtime.settle()
    await events.close()
    assert.equal(out, "ok")
    const lines = readFileSync(join(home, "runs", runId, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const wt = lines.find((e) => e.type === "agent" && e.worktreeBranch)
    assert.ok(wt, "no agent event carried the preserved-worktree fields (L14)")
    assert.equal(wt.state, "done") // the trailing event re-states the terminal state
    assert.equal(wt.worktreeBranch, `aw/${runId}-1`)
    assert.ok(
      typeof wt.worktreePath === "string" && wt.worktreePath.endsWith(join(".omegacode", "worktrees", `${runId}-1`)),
      `worktreePath should point at the preserved checkout, got: ${wt.worktreePath}`,
    )
  } finally {
    if (prev === undefined) delete process.env.OMEGACODE_HOME
    else process.env.OMEGACODE_HOME = prev
    rmSync(home, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test("H10: teardown trusts the THREADED creation base when the shared-config fallback is gone", async () => {
  // The git-config fallback lives in the SHARED .git/config — last-writer-wins across parallel
  // worktrees. Simulate the clobber by deleting the key: only a base threaded through the teardown
  // call site can still prove this clean worktree clean (else it is wrongly preserved).
  const repo = makeGitRepo()
  const b = build({
    defaults: { cwd: repo },
    hooks: {
      run: async (spec) => {
        execFileSync("git", ["config", "--unset", "omegacode.base"], { cwd: spec.cwd })
        return { text: "clean", status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    const out = await runBody(b, `return await agent("noop", { worktree: true })`)
    assert.equal(out, "clean")
    // no preservation event — the threaded base proved the worktree clean …
    const wt = b.sink.events.find((e) => e.type === "agent" && (e as { worktreeBranch?: string }).worktreeBranch)
    assert.equal(wt, undefined, "clean worktree was preserved — teardown lost the creation base (H10)")
    // … and the worktree checkout was actually removed
    const wtDir = join(repo, ".omegacode", "worktrees")
    assert.deepEqual(existsSync(wtDir) ? readdirSync(wtDir) : [], [])
  } finally {
    b.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("parallelSettled gives each failure's reason where parallel gives null", async () => {
  const b = build({ hooks: { run: async (spec) => {
    if (spec.prompt === "bad") throw new AgentError({ provider: "codex", code: "x", message: "it broke", retryable: false })
    return { text: "fine", status: "completed", usage: emptyUsage() }
  } } })
  try {
    const out = await runBody(b, `
      const thunks = [() => agent("good"), () => agent("bad")]
      return { plain: await parallel(thunks), settled: await parallelSettled(thunks) }`)
    assert.deepEqual(JSON.parse(JSON.stringify(out)), { plain: ["fine", null], settled: [{ ok: true, value: "fine" }, { ok: false, error: "it broke" }] })
  } finally {
    b.cleanup()
  }
})

test("booked agents are held back by memory alone, and each booking ends with its agent", async () => {
  const booked = new Set<string>()
  let most = 0
  const ledger = new MemoryLedger("host_x", assert.fail, async ([command, ...args]) => {
    const op = args[args.indexOf("--op") + 1]!
    if (command === "release") return { released: booked.delete(op) }
    if (booked.size >= 3) return { admitted: false, reason: "short", retryAfterMs: 5 }
    booked.add(op)
    most = Math.max(most, booked.size)
    return { admitted: true, reason: null, retryAfterMs: null }
  })
  const b = build({ memoryLedger: async () => ledger, hooks: { run: async (spec) => {
    await new Promise((r) => setTimeout(r, 20))
    if (spec.prompt === "a2") throw new Error("killed")
    return { text: "ok", status: "completed", usage: emptyUsage() }
  } } })
  try {
    await runBody(b, `return await parallel([1, 2, 3, 4, 5, 6].map((n) => () => agent("a" + n)))`)
    assert.equal(most, 3)
    assert.equal(b.worker.calls.length, 6)
    assert.equal(booked.size, 0)
    assert.ok(b.sink.events.some((e) => e.type === "log" && /waiting for memory: short/.test(e.message)))
  } finally {
    await ledger.close()
    b.cleanup()
  }
})

test("an agent its machine refuses to book ends as refused, not as queued", async () => {
  const ledger = new MemoryLedger("host_x", assert.fail, async () => ({ admitted: false, reason: "takes no work", retryAfterMs: null }))
  const b = build({ memoryLedger: async () => ledger })
  try {
    assert.deepEqual(await runBody(b, `return await parallel([() => agent("a")])`), [null])
    const last = b.sink.events.filter((e) => e.type === "agent").at(-1)!
    assert.deepEqual([last.index, last.state, last.refused, last.error], [1, "failed", true, "takes no work"])
    assert.equal(b.worker.calls.length, 0)
  } finally {
    await ledger.close()
    b.cleanup()
  }
})

test("a worktree makes a read-only agent writable and leaves full access as it is", async () => {
  const repo = makeGitRepo()
  try {
    for (const [asked, given] of [["read-only", "workspace-write"], ["danger-full-access", "danger-full-access"]] as const) {
      const b = build({ defaults: { cwd: repo } })
      try {
        await runBody(b, `return await agent("x", { worktree: true, sandbox: "${asked}" })`)
        assert.equal(b.worker.calls[0]!.sandbox, given)
      } finally {
        b.cleanup()
      }
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("an agent naming the run's own machine still gets its own worktree and branch, keeping its sandbox", async () => {
  // A workflow that places agents on machines must behave the same from whichever machine runs it.
  const repo = makeGitRepo()
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()
  const seen: AgentSpec[] = []
  const b = build({
    defaults: { cwd: repo },
    machines: new MachinePlan(new Map([["here", "local"]])),
    hooks: {
      run: async (spec) => {
        seen.push({ ...spec })
        writeFileSync(join(spec.cwd, "here.txt"), "x\n")
        execFileSync("git", ["add", "here.txt"], { cwd: spec.cwd })
        execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "here"], { cwd: spec.cwd })
        return { text: "ok", status: "completed", usage: emptyUsage() }
      },
    },
  })
  try {
    assert.equal(await runBody(b, `return await agent("edit", { machine: "Here" })`), "ok")
    assert.notEqual(seen[0]!.cwd, repo)
    assert.equal(seen[0]!.sandbox, DEFAULTS.sandbox)
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
    assert.equal(git("show", "aw/run_test-1:here.txt"), "x")
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.equal(git("status", "--porcelain", "--untracked-files=no"), "")
  } finally {
    b.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("parallel branches draw from distinct random() substreams deterministically", async () => {
  const body = `return await parallel([() => [random(), random()], () => [random(), random()]])`
  const b1 = build()
  let r1: unknown
  try {
    r1 = JSON.parse(JSON.stringify(await runBody(b1, body)))
  } finally {
    b1.cleanup()
  }
  const b2 = build()
  try {
    const r2 = JSON.parse(JSON.stringify(await runBody(b2, body)))
    assert.deepEqual(r1, r2) // deterministic across runs with the same seed
    const [a, c] = r1 as [number[], number[]]
    assert.notDeepEqual(a, c) // but branch substreams differ from each other
  } finally {
    b2.cleanup()
  }
})


test("named Codex permissions validate before dispatch and preserve logical sandbox", async () => {
  const b = build()
  try {
    for (const options of [
      { codexPermissions: "" }, { codexPermissions: "   " },
      { codexPermissions: null }, { codexPermissions: 42 },
      { codexPermissions: "research", codexNetworkAccess: false },
      { codexPermissions: "research", codexNetworkAccess: true },
      { provider: "claude-code", model: "claude-fable-5", codexPermissions: "research" },
    ]) {
      await assert.rejects(runBody(b, `return await agent("x", ${JSON.stringify(options)})`),
        (error: unknown) => error instanceof AgentError && error.code === "unsupported_option")
    }
    assert.equal(b.worker.calls.length, 0)
    await runBody(b, `return await agent("x", { codexPermissions: "research", sandbox: "read-only" })`)
    assert.equal(b.worker.calls[0]?.codexPermissions, "research")
    assert.equal(b.worker.calls[0]?.sandbox, "read-only")
  } finally { b.cleanup() }
})

// ---- claudeFallback: another account takes a stopped worker's call over ------------------------

const PINNED = `provider: "claude-code", model: "opus", claudeProfile: "first"`

function handoverRepo(): { repo: string; git: (...args: string[]) => string } {
  const repo = makeGitRepo()
  execFileSync("git", ["branch", "-M", "main"], { cwd: repo })
  return { repo, git: (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim() }
}

function commitFile(cwd: string, name: string): void {
  writeFileSync(join(cwd, name), `${name}\n`)
  execFileSync("git", ["add", name], { cwd })
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `add ${name}`], { cwd })
}

const tokens = (outputTokens: number) => ({ ...emptyUsage(), outputTokens })
const quota = () => new AgentError({ provider: "claude-code", code: "success", message: "You've hit your session limit", accountLimit: true, usage: tokens(3) })

test("claudeFallback: a timed-out worker's commit and uncommitted file reach the next account, and both are counted", async () => {
  const { repo, git } = handoverRepo()
  let left: ChildProcess | undefined
  const b = build({
    defaults: { cwd: repo, agentTimeoutMs: 1500 },
    hooks: { run: async (spec, ctx, call) => {
      ctx.onProgress({ kind: "claude-profile", label: call === 0 ? "First Max" : "Second Max" })
      if (call === 0) {
        commitFile(spec.cwd, "one.txt")
        writeFileSync(join(spec.cwd, "two.txt"), "half")
        // A command in a session of its own, as Claude's are, outlives the worker.
        left = spawn("sleep", ["300"], { cwd: spec.cwd, detached: true, stdio: "ignore" })
        return new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new AgentInterrupted(undefined, tokens(7))), { once: true }))
      }
      assert.equal(readFileSync(join(spec.cwd, "one.txt"), "utf8"), "one.txt\n")
      assert.equal(readFileSync(join(spec.cwd, "two.txt"), "utf8"), "half")
      assert.equal(left?.signalCode, "SIGKILL")
      commitFile(spec.cwd, "three.txt")
      return { text: "finished", status: "completed", usage: tokens(5) }
    } },
  })
  try {
    assert.equal(await runBody(b, `return await agent("build it", { ${PINNED}, claudeFallback: "second", worktree: true })`), "finished")
    assert.deepEqual(b.worker.calls.map((c) => c.claudeProfile), ["first", "second"])
    assert.equal(b.worker.calls[0]!.prompt, "build it")
    const prompt = b.worker.calls[1]!.prompt
    assert.match(prompt, /time limit of 1\.5s/)
    assert.match(prompt, /add one\.txt[\s\S]*omegacode: uncommitted changes left by agent 1/)
    assert.match(prompt, /build it$/)
    assert.equal(git("log", "--format=%s", "main..aw/run_test-1"), "add three.txt\nomegacode: uncommitted changes left by agent 1\nadd one.txt")
    // Contained in the finished branch, so the safety ref is gone.
    assert.equal(git("for-each-ref", "refs/omegacode/"), "")

    const [handover] = b.sink.events.flatMap((e) => e.type === "agent" && e.handover ? [e.handover] : [])
    assert.ok(handover)
    assert.equal(handover.reason, "time-limit")
    assert.equal(handover.claudeProfileLabel, "First Max")
    assert.equal(handover.usage.outputTokens, 7)
    const result = [...Journal.load("run_test").results.values()][0]!
    assert.equal(result.usage.outputTokens, 12)
    assert.equal(result.claudeProfileLabel, "Second Max")
    assert.equal(b.runtime.totalUsage.outputTokens, 12)
    const logged = b.sink.events.flatMap((e) => e.type === "log" ? [e.message] : []).join("\n")
    assert.match(logged, /handover 1: First Max stopped .*fallback account 1 of 1 takes over from/)
    assert.match(logged, /Second Max took over/)
    assert.match(readFileSync(agentTranscriptPath("run_test", 1), "utf8"), /"kind":"handover"/)
  } finally {
    b.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("claudeFallback: only a limit switches accounts, and the last account's limit is the call's failure", async () => {
  const outcomes: Record<string, () => Error> = {
    task: () => new AgentError({ provider: "claude-code", code: "error_max_turns", message: "Reached maximum number of turns" }),
    quota,
  }
  const b = build({ hooks: { run: async (spec) => { throw outcomes[spec.prompt.split("\n").at(-1)!]!() } } })
  try {
    await assert.rejects(runBody(b, `return await agent("task", { ${PINNED}, claudeFallback: ["second", "third"] })`), /maximum number of turns/)
    assert.equal(b.worker.calls.length, 1)
    await assert.rejects(runBody(b, `return await agent("quota", { ${PINNED}, claudeFallback: ["second", "third"], sandbox: "workspace-write" })`), /session limit/)
    assert.deepEqual(b.worker.calls.slice(1).map((c) => c.claudeProfile), ["first", "second", "third"])
    // No checkout of its own: the next worker is sent to the files, and nothing is committed for the user.
    assert.match(b.worker.calls[2]!.prompt, /usage or rate limit[\s\S]*same directory/)
    assert.equal(b.worker.calls[3]!.prompt.match(/You are taking over/g)?.length, 1)
    const failed = b.sink.events.find((e) => e.type === "agent" && e.index === 2 && e.state === "failed")
    assert.match(String(failed?.type === "agent" && failed.error), /every fallback account \(2\) has been used/)
    assert.equal(b.runtime.totalUsage.outputTokens, 9)
    for (const bad of [`{ ${PINNED}, claudeFallback: "first" }`, `{ ${PINNED}, claudeFallback: [""] }`, `{ provider: "claude-code", model: "opus", claudeFallback: "second" }`, `{ claudeFallback: "second" }`]) {
      await assert.rejects(runBody(b, `return await agent("x", ${bad})`), (err: unknown) => err instanceof AgentError && err.code === "unsupported_option")
    }
  } finally { b.cleanup() }
})

test("claudeFallback: a resume after a switch carries on from the saved work, and rewritten commits stay on a ref", async () => {
  const { repo, git } = handoverRepo()
  const body = `return await agent("build it", { ${PINNED}, claudeFallback: "second", worktree: true })`
  const ac = new AbortController()
  const first = build({ ac, defaults: { cwd: repo }, hooks: { run: async (spec, _ctx, call) => {
    commitFile(spec.cwd, call === 0 ? "one.txt" : "two.txt")
    if (call === 0) throw quota()
    ac.abort()
    throw new AgentInterrupted()
  } } })
  let loaded: LoadedJournal
  try {
    await assert.rejects(runBody(first, body), AgentInterrupted)
    loaded = Journal.load("run_test")
  } finally { first.cleanup() }
  const second = build({ loaded, defaults: { cwd: repo }, hooks: { run: async (spec) => {
    assert.ok(existsSync(join(spec.cwd, "one.txt")) && existsSync(join(spec.cwd, "two.txt")))
    execFileSync("git", ["reset", "-q", "--hard", "main"], { cwd: spec.cwd })
    commitFile(spec.cwd, "other.txt")
    return { text: "finished", status: "completed", usage: tokens(1) }
  } } })
  try {
    assert.equal(await runBody(second, body), "finished")
    // The whole list is available again, from the first account.
    assert.equal(second.worker.calls[0]!.claudeProfile, "first")
    assert.match(second.worker.calls[0]!.prompt, /the run ended before it finished[\s\S]*add one\.txt[\s\S]*add two\.txt/)
    const kept = git("for-each-ref", "--format=%(refname)", "refs/omegacode/handover/").split("\n")
    assert.equal(git("show", `${kept.at(-1)}:two.txt`), "two.txt")
  } finally {
    second.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("claudeFallback: a stopped worker's late usage counts before the budget check and on the last account", async () => {
  const hang = (out: number) => (_spec: AgentSpec, ctx: { signal: AbortSignal }) => new Promise<never>((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new AgentInterrupted(undefined, tokens(out))), { once: true }))
  for (const [budget, calls] of [[5, 1], [100, 2]] as const) {
    const b = build({ defaults: { agentTimeoutMs: 100, budget }, hooks: { run: hang(7) } })
    try {
      await assert.rejects(runBody(b, `return await agent("x", { ${PINNED}, claudeFallback: "second" })`), /wall-clock limit/)
      assert.equal(b.worker.calls.length, calls)
      assert.equal(b.runtime.totalUsage.outputTokens, 7 * calls)
    } finally { b.cleanup() }
  }
})

test("claudeFallback: no account takes over from a worker that has not ended", async () => {
  const { repo } = handoverRepo()
  const b = build({ defaults: { cwd: repo, agentTimeoutMs: 500 }, hooks: { run: (spec) => {
    writeFileSync(join(spec.cwd, "half.txt"), "half")
    return new Promise(() => {})
  } } })
  try {
    await assert.rejects(runBody(b, `return await agent("x", { ${PINNED}, claudeFallback: "second", worktree: true })`), /wall-clock limit/)
    assert.equal(b.worker.calls.length, 1)
    assert.equal(readFileSync(join(b.worker.calls[0]!.cwd, "half.txt"), "utf8"), "half")
  } finally {
    b.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("claudeFallback: commits missing from the reported branch stay on a ref, wherever the last worker left HEAD", async () => {
  const { repo, git } = handoverRepo()
  const b = build({ defaults: { cwd: repo }, hooks: { run: async (spec, _ctx, call) => {
    if (call === 0) {
      commitFile(spec.cwd, "one.txt")
      throw quota()
    }
    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: spec.cwd })
    execFileSync("git", ["branch", "-f", "aw/run_test-1", "main"], { cwd: spec.cwd })
    return { text: "finished", status: "completed", usage: tokens(1) }
  } } })
  try {
    assert.equal(await runBody(b, `return await agent("build it", { ${PINNED}, claudeFallback: "second", worktree: true })`), "finished")
    assert.equal(git("show", "refs/omegacode/handover/run_test-1/1:one.txt"), "one.txt")
  } finally {
    b.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("claudeFallback: a resume keeps a checkout Git cannot read and starts from the branch", async () => {
  const { repo } = handoverRepo()
  const body = `return await agent("build it", { ${PINNED}, claudeFallback: "second", worktree: true })`
  const ac = new AbortController()
  const first = build({ ac, defaults: { cwd: repo }, hooks: { run: async (spec) => {
    commitFile(spec.cwd, "one.txt")
    writeFileSync(join(spec.cwd, "half.txt"), "half")
    ac.abort()
    throw new AgentInterrupted()
  } } })
  let loaded: LoadedJournal
  try {
    await assert.rejects(runBody(first, body), AgentInterrupted)
    loaded = Journal.load("run_test")
  } finally { first.cleanup() }
  const worktrees = join(repo, ".omegacode", "worktrees")
  writeFileSync(join(worktrees, "run_test-1", ".git"), "gitdir: /nowhere\n")
  const second = build({ loaded, defaults: { cwd: repo }, hooks: { run: async (spec) => {
    assert.ok(existsSync(join(spec.cwd, "one.txt")))
    return { text: "finished", status: "completed", usage: tokens(1) }
  } } })
  try {
    assert.equal(await runBody(second, body), "finished")
    const aside = readdirSync(worktrees).find((name) => name.startsWith("run_test-1-unreadable-"))
    assert.equal(readFileSync(join(worktrees, aside!, "half.txt"), "utf8"), "half")
  } finally {
    second.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test("W2-omegacode-5: resuming a worktree agent without fallbacks preserves dirty uncommitted files", async () => {
  const { repo } = handoverRepo()
  const body = `return await agent("build it", { worktree: true })`
  const ac = new AbortController()
  const first = build({ ac, defaults: { cwd: repo }, hooks: { run: async (spec) => {
    writeFileSync(join(spec.cwd, "wip.txt"), "keep-me")
    ac.abort()
    throw new AgentInterrupted()
  } } })
  let loaded: LoadedJournal
  try {
    await assert.rejects(runBody(first, body), AgentInterrupted)
    loaded = Journal.load("run_test")
  } finally { first.cleanup() }

  let sawWip = false
  let sawNote = false
  const second = build({ loaded, defaults: { cwd: repo }, hooks: { run: async (spec) => {
    sawWip = existsSync(join(spec.cwd, "wip.txt")) && readFileSync(join(spec.cwd, "wip.txt"), "utf8") === "keep-me"
    sawNote = /Any file changes it made are still in place/.test(spec.instructions ?? "")
    return { text: "finished", status: "completed", usage: tokens(1) }
  } } })
  try {
    assert.equal(await runBody(second, body), "finished")
    assert.equal(sawWip, true, "dirty worktree edits must survive --resume without fallbacks")
    assert.equal(sawNote, true, "resumed worktree agent must be told earlier edits are in place")
  } finally {
    second.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

// ---- a finished answer survives its failed conversion -----------------------------------------

const STALLED = () => new AgentError({ provider: "codex", code: "extraction_stall", message: "no output", retryable: true, usage: { ...emptyUsage(), outputTokens: 3 } })

test("a failed conversion is repeated from the saved answer, not the agent's work", async () => {
  const b = build({
    defaults: { sandbox: "workspace-write" },
    hooks: {
      run: async (s, ctx, call) => {
        if (call === 0) {
          ctx.onProgress({ kind: "tool", name: "shell" })
          ctx.onProgress({ kind: "answer", text: "# the long answer" })
          throw STALLED()
        }
        if (call === 1) return { text: "7", structured: 7, status: "completed", usage: { ...emptyUsage(), outputTokens: 2 } }
        return { text: '"ok"', structured: "ok", status: "completed", usage: { ...emptyUsage(), outputTokens: 1 } }
      },
    },
  })
  try {
    assert.equal(await runBody(b, `return await agent("p", { instructions: "mine", schema: { type: "string" } })`), "ok")
    assert.equal(b.worker.calls[0]!.conversion, undefined)
    assert.deepEqual(b.worker.calls[1]!.conversion, { answer: "# the long answer" })
    assert.equal(b.worker.calls[2]!.conversion!.answer, "# the long answer")
    assert.equal(b.worker.calls[2]!.conversion!.rejected!.text, "7")
    assert.match(b.worker.calls[2]!.conversion!.rejected!.problem, /must be string/)
    assert.ok(b.worker.calls.every((call) => call.instructions === "mine"), "a conversion gets no note about repeating work")
    assert.equal(b.runtime.totalUsage.outputTokens, 6)
  } finally {
    b.cleanup()
  }
})

test("a conversion that fails for good names the saved answer, and a resume converts that answer", async () => {
  const key = explicitKey("long")
  const body = `return await agent("p", { key: "long", schema: { type: "string" } })`
  const failing = build({
    hooks: {
      run: async (_s, ctx) => {
        ctx.onProgress({ kind: "answer", text: "# the long answer" })
        throw new AgentError({ provider: "codex", code: "codex_error", message: "refused", retryable: false })
      },
    },
  })
  try {
    const path = agentAnswerPath("run_test", 1)
    await assert.rejects(runBody(failing, body), (err: Error) => err instanceof AgentError && err.message.includes(path))
    assert.equal(readFileSync(path, "utf8"), "# the long answer")
    const failed = failing.sink.events.find((e) => e.type === "agent" && e.state === "failed") as { error?: string }
    assert.ok(failed.error?.includes(path))
  } finally {
    failing.cleanup()
  }

  const resumed = build({
    loaded: { results: new Map(), indexByKey: new Map([[key, 1]]) },
    hooks: { run: async () => ({ text: '"ok"', structured: "ok", status: "completed", usage: emptyUsage() }) },
  })
  try {
    const path = agentAnswerPath("run_test", 1)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "# the long answer")
    assert.equal(await runBody(resumed, body), "ok")
    assert.deepEqual(resumed.worker.calls.map((call) => call.conversion), [{ answer: "# the long answer" }])
  } finally {
    resumed.cleanup()
  }
})
