import assert from "node:assert/strict"
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { foldSnapshotRaw, loadRunStatus } from "../src/runtime/run-store.ts"
import { runWorkflow } from "../src/runtime/run.ts"
import { crewFixture } from "./crew-fixture.ts"
import { setTestEnv } from "./test-env.ts"
import { FakeWorker } from "../src/worker/fake.ts"
import { AgentError } from "../src/worker/index.ts"

test("a run launched inside bb records its original thread without leaking connection context", async () => {
  const root = mkdtempSync(join(tmpdir(), "omegacode-bb-origin-"))
  const workflow = join(root, "origin.workflow.js")
  writeFileSync(
    workflow,
    `export const meta = { name: "origin", description: "origin test" }\nreturn { ok: true }\n`,
    "utf8",
  )
  const saved = saveEnvironment([
    "OMEGACODE_HOME",
    "BB_THREAD_ID",
    "BB_PROJECT_ID",
    "BB_ENVIRONMENT_ID",
    "BB_SERVER_URL",
  ])

  try {
    process.env.OMEGACODE_HOME = join(root, "home")
    process.env.BB_THREAD_ID = "thr_origin"
    process.env.BB_PROJECT_ID = "proj_origin"
    process.env.BB_ENVIRONMENT_ID = "env_origin"
    process.env.BB_SERVER_URL = "https://must-not-be-persisted.example"

    const first = await runWorkflow({ file: workflow, fake: true, quiet: true })
    const originPath = join(process.env.OMEGACODE_HOME, "runs", first.runId, "bb-origin.json")
    const firstOrigin = JSON.parse(readFileSync(originPath, "utf8"))
    const firstEvents = readFileSync(join(process.env.OMEGACODE_HOME, "runs", first.runId, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.deepEqual(firstOrigin, {
      schemaVersion: 1,
      threadId: "thr_origin",
      projectId: "proj_origin",
      environmentId: "env_origin",
      capturedAt: firstOrigin.capturedAt,
    })
    assert.equal(typeof firstOrigin.capturedAt, "number")
    assert.equal("serverUrl" in firstOrigin, false)
    assert.equal(firstEvents[0]?.workflowName, "origin")
    assert.equal(foldSnapshotRaw(first.runId, firstEvents).name, "origin")

    process.env.BB_THREAD_ID = "thr_resume_elsewhere"
    await runWorkflow({
      file: workflow,
      fake: true,
      quiet: true,
      resumeRunId: first.runId,
    })
    assert.equal(JSON.parse(readFileSync(originPath, "utf8")).threadId, "thr_origin")

    delete process.env.BB_THREAD_ID
    const unattributed = await runWorkflow({ file: workflow, fake: true, quiet: true })
    assert.equal(
      existsSync(join(process.env.OMEGACODE_HOME, "runs", unattributed.runId, "bb-origin.json")),
      false,
    )
  } finally {
    restoreEnvironment(saved)
    rmSync(root, { recursive: true, force: true })
  }
})

function saveEnvironment(names: string[]): Map<string, string | undefined> {
  return new Map(names.map((name) => [name, process.env[name]]))
}

function restoreEnvironment(saved: Map<string, string | undefined>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}


function scenario(t: TestContext, body: string) {
  const root = mkdtempSync(join(tmpdir(), "omega-pause-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const crew = crewFixture(root)
  setTestEnv(t, { PATH: process.env.PATH, OMEGACODE_HOME: root, ...crew.env })
  const file = join(root, "test.workflow.js")
  writeFileSync(file, 'export const meta = { name: "fixture", description: "fixture" }\n' + body)
  return { crew, file, run: (resumeRunId?: string) => runWorkflow({ file, resumeRunId, fake: true, quiet: true, overrides: { concurrency: 1 } }) }
}

const gemini = '{ provider: "acp-antigravity", model: models.geminiNeon }'

test("queued hold survives a caught parallel failure and resume elsewhere; lift replays the completed sibling", async t => {
  const { crew, run } = scenario(t, `try { return await parallel([() => agent("first"), () => agent("queued", ${gemini})]) } catch { return "clean" }`)
  crew.set("open")
  const original = FakeWorker.prototype.runAgent
  const starts: string[] = []
  t.mock.method(FakeWorker.prototype, "runAgent", async function (spec, ctx) {
    starts.push(spec.prompt)
    if (spec.prompt === "first") crew.set("held", [])
    return original.call(this, spec, ctx)
  })
  const first = await run()
  assert.equal(first.errorCode, "provider_held")
  assert.equal(first.result, undefined)
  assert.equal((await loadRunStatus(first.runId))?.errorCode, "provider_held")
  assert.deepEqual(starts, ["first"])
  delete process.env.BB_THREAD_ID
  assert.equal((await run(first.runId)).errorCode, "provider_held")
  assert.deepEqual(starts, ["first"])
  assert.ok(crew.calls().every(c => c.threadId === "thr_original" && c.model !== null))
  assert.ok(crew.calls().some(c => c.providerId === "codex" && !("model" in c)))
  crew.set("open", [])
  assert.equal((await run(first.runId)).status, "completed")
  assert.deepEqual(starts, ["first", "queued"])
})

for (const retry of ["backoff", "schema"]) test(`Crew rechecks ${retry} retries before another worker call`, async t => {
  const { crew, run } = scenario(t, `return await agent("test", { ...${gemini}, schema: { type: "object" } })`)
  crew.set("open")
  const spy = t.mock.method(FakeWorker.prototype, "runAgent", async () => {
    crew.set("held")
    if (retry === "backoff") throw new AgentError({ provider: "acp-antigravity", code: "rate_limited", message: "busy", retryable: true })
    return { text: "invalid", usage: { inputTokens: 1, outputTokens: 2 } }
  })
  const out = await run()
  assert.equal(out.errorCode, "provider_held", out.error)
  assert.equal(spy.mock.callCount(), 1)
})

test("old/unavailable RPC or missing BB identity cannot authorize a Gemini alias; standalone and unrelated routes work", async t => {
  const { crew, run, file } = scenario(t, 'return await agent("test", {provider:"pi", model:"google/gemini-4-carbon"})')
  const starts = t.mock.method(FakeWorker.prototype, "runAgent")
  for (const mode of ["down", "old", "held"]) {
    crew.set(mode)
    assert.equal((await run()).errorCode, "provider_held")
  }
  delete process.env.BB_THREAD_ID
  process.env.BB_ENVIRONMENT_ID = "env_missing_thread"
  assert.equal((await run()).errorCode, "provider_held")
  assert.equal(starts.mock.callCount(), 0)
  delete process.env.BB_ENVIRONMENT_ID
  const exists = fs.existsSync
  t.mock.method(fs, "existsSync", (path: fs.PathLike) => path !== "/etc/thread-vm/base-verified" && exists(path))
  const before = crew.calls().length
  assert.equal((await run()).status, "completed")
  assert.equal(crew.calls().length, before)
  Object.assign(process.env, crew.env)
  crew.set("down")
  writeFileSync(file, 'export const meta = { name: "ok", description: "ok" }\nreturn await agent("test")')
  assert.equal((await run()).status, "completed")
})

test("Crew holds a thread VM missing its identity until a trusted resume supplies it", { skip: process.platform !== "linux" }, async t => {
  const { crew, run } = scenario(t, `return await agent("check", ${gemini})`)
  const exists = fs.existsSync
  t.mock.method(fs, "existsSync", (path: fs.PathLike) => path === "/etc/thread-vm/base-verified" || exists(path))
  delete process.env.BB_THREAD_ID
  const missing = await run()
  assert.equal(missing.errorCode, "provider_held")
  assert.equal(crew.calls().length, 0)
  Object.assign(process.env, crew.env)
  const paused = await run(missing.runId)
  assert.match(paused.error!, /paused in w-1001/)
  crew.set("open")
  assert.equal((await run(missing.runId)).status, "completed")
})

test("Crew cannot be bypassed by leaving the Pi or OpenCode model blank", async t => {
  const { run } = scenario(t, 'return await parallel(["pi", "opencode"].map(provider => () => agent("test", {provider, model:""})))')
  const starts = t.mock.method(FakeWorker.prototype, "runAgent")
  assert.equal((await run()).errorCode, "provider_held")
  assert.equal(starts.mock.callCount(), 0)
})

test("Crew denial with a null reason still carries the resolved scope across resume", async t => {
  const { crew, run } = scenario(t, `return await agent("check", ${gemini})`)
  crew.set("no-reason")
  const held = await run()
  assert.equal(held.errorCode, "provider_held")
  crew.set("held", [])
  const resumed = await run(held.runId)
  assert.equal(resumed.errorCode, "provider_held")
  assert.deepEqual(crew.calls().at(-1).originCrewIds, ["w-1001"])
})
