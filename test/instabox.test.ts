// Instabox machines end to end against a fake `bb` (BB_CLI) and a fake `tailscale ssh` on PATH
// whose "VMs" are local directories: holder threads, the keep-awake terminal, commits back,
// release, refusals, sign-in failures, the TTL, and the reaper after the run is killed.

import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runWorkflow } from "../src/runtime/run.ts"
import { instaboxNames, instaboxSizes, parseTtl, reaperMain, RENEW_EVERY_MS } from "../src/remote/instabox.ts"
import { setTestEnv } from "./test-env.ts"
import { signinFailure } from "../src/runtime/preflight.ts"
import { AgentError } from "../src/worker/index.ts"
// These tests also run on thread VMs, where a run reaches its instaboxes through BB terminals.
import "./fixtures/not-thread-vm.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const register = join(here, "register.mjs")
const cli = join(here, "..", "src", "cli.ts")
const notThreadVm = join(here, "fixtures", "not-thread-vm.mjs")

interface Fixture {
  root: string
  repo: string
  home: string
  bbDir: string
}

interface FakeThread {
  id: string
  title: string
  archivedAt: number | null
  vm: { hostId: string; home: string }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
}

function setup(t: TestContext, env: Record<string, string> = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omega-instabox-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, "repo")
  mkdirSync(repo)
  git(repo, ["init", "-q", "-b", "main"])
  writeFileSync(join(repo, "a.txt"), "a\n")
  git(repo, ["add", "."])
  git(repo, ["commit", "-q", "-m", "init"])
  const bbDir = join(root, "bb")
  mkdirSync(bbDir)
  const table = join(root, "machines.json")
  writeFileSync(table, JSON.stringify({ machines: [{ hostId: "thread-vm", label: "thread VM", providers: ["codex", "claude-code"] }] }))
  const home = join(root, "home")
  setTestEnv(t, {
    ...process.env,
    OMEGACODE_HOME: home,
    OMEGACODE_MACHINE_TABLE: table,
    OMEGACODE_REMOTE_COMMAND: `${process.execPath} --import ${register} ${join(here, "fixtures", "remote-entry.ts")}`,
    BB_CLI: join(here, "fixtures", "fake-bb.mjs"),
    FAKE_BB_DIR: bbDir,
    PATH: `${join(here, "fixtures", "fake-ssh")}:${process.env.PATH}`,
    ...env,
  })
  return { root, repo, home, bbDir }
}

function workflow(f: Fixture, body: string, machines = `["instabox-1", "instabox-2"]`, sizes?: Record<string, string>): string {
  const file = join(f.root, `w-${Math.random().toString(36).slice(2)}.workflow.js`)
  const sized = sizes ? `, instaboxSizes: ${JSON.stringify(sizes)}` : ""
  writeFileSync(file, `export const meta = { name: "instabox-test", description: "test", defaultProvider: "codex", defaultModel: "gpt-6.1-terra", machines: ${machines}${sized} };\n${body}`)
  return file
}

function bbCalls(f: Fixture): string[][] {
  const log = join(f.bbDir, "calls.log")
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : []
}

function threads(f: Fixture): FakeThread[] {
  const path = join(f.bbDir, "state.json")
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { threads: FakeThread[] }).threads : []
}

function vmLog(thread: FakeThread, name: "calls.log" | "signin.log"): string[] {
  const log = join(thread.vm.home, ".omegacode", name)
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
}

const spawns = (f: Fixture) => bbCalls(f).filter((c) => c[0] === "thread" && c[1] === "spawn")
const allowed = { max: 2, ttlMs: 600_000 }

test("instabox names are refused unless both flags allow them, and count once per name", () => {
  assert.deepEqual(instaboxNames(["Far", "Pro"]), [])
  assert.throws(() => instaboxNames(["instabox-1"]), /needs both --instabox-max and --instabox-ttl/)
  assert.throws(() => instaboxNames(["instabox-1"], { max: 1 }), /needs both/)
  assert.throws(() => instaboxNames(["instabox-1", "instabox-2"], { max: 1, ttlMs: 60_000 }), /more than --instabox-max 1/)
  assert.deepEqual(instaboxNames(["instabox-1", "INSTABOX-1 "], { max: 1, ttlMs: 60_000 }), ["instabox-1"])
  assert.equal(parseTtl("30m"), 1_800_000)
  assert.equal(parseTtl("3600s"), 3_600_000)
  assert.throws(() => parseTtl("25h"), /over the 24h limit/)
  assert.throws(() => parseTtl("10"), /duration like/)
})

test("a run without the flags, with too low a max, or without a default model fails before any thread is spawned", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`)
  await assert.rejects(runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo } }), /needs both --instabox-max and --instabox-ttl/)
  await assert.rejects(runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: { max: 1, ttlMs: 600_000 } }), /more than --instabox-max 1/)
  const bare = join(f.root, "bare.workflow.js")
  writeFileSync(bare, `export const meta = { name: "instabox-test", description: "test", machines: ["instabox-1"] };\nreturn await agent("commit:one.txt", { machine: "instabox-1" })`)
  await assert.rejects(runWorkflow({ file: bare, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed }), /needs the run's default provider \(codex or claude-code\) and model/)
  assert.equal(spawns(f).length, 0)
})

test("each declared instabox gets one holder VM, agents' commits come back, and every VM is released", async (t) => {
  const f = setup(t, { BB_THREAD_ID: "thr_parent" })
  const file = workflow(f, `return await parallel([
    () => agent("commit:one.txt", { machine: "instabox-1" }),
    () => agent("commit:three.txt", { machine: "instabox-1" }),
    () => agent("commit:two.txt", { machine: "instabox-2" }),
  ])`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "completed", outcome.error)
  assert.equal(spawns(f).length, 2)
  for (const call of spawns(f)) {
    assert.deepEqual(call.slice(call.indexOf("--environment-provider"), call.indexOf("--environment-provider") + 2), ["--environment-provider", "boat-thread-vm-worktree"])
    assert.ok(call.includes("hidden"))
    assert.ok(!call.includes("--lifecycle-owner-thread"))
  }
  const held = threads(f)
  assert.deepEqual(held.map((h) => h.title.replace(/^omegacode-wf_[0-9a-f]+-[0-9a-f]+-/, "")).sort(), ["instabox-1", "instabox-2"])
  assert.ok(held.every((h) => h.title.startsWith(`omegacode-${outcome.runId}-`)))
  assert.ok(held.every((h) => h.archivedAt !== null), "every holder thread is archived")
  const keepAwake = bbCalls(f).filter((c) => c[0] === "terminal" && c[1] === "create")
  assert.equal(keepAwake.length, 2)
  assert.equal(bbCalls(f).filter((c) => c[0] === "terminal" && c[1] === "close").length, 2)
  // Three agents, three branches, each with its own commit; the agents ran on the VMs.
  const branches = git(f.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/aw/"]).split("\n")
  assert.equal(branches.length, 3)
  const files = branches.map((b) => git(f.repo, ["diff", "--name-only", "main", b])).sort()
  assert.deepEqual(files, ["one.txt", "three.txt", "two.txt"])
  const vm1 = held.find((h) => h.title.endsWith("instabox-1"))!
  assert.deepEqual(vmLog(vm1, "calls.log").sort(), ["commit:one.txt", "commit:three.txt"])
  // Two agents on one route share a single sign-in check.
  assert.deepEqual(vmLog(vm1, "signin.log"), ["codex Reply with OK"])
  // Real `tailscale ssh` takes the destination and the remote command, nothing else.
  const ssh = readFileSync(join(f.bbDir, "ssh.log"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { argv: string[] }).argv)
  assert.ok(ssh.length > 0 && ssh.every((argv) => argv.length === 2 && / remote [a-z]+$/.test(argv[1]!)), JSON.stringify(ssh))
})

/** Resolves once the run's repository holds a commit the agent made on its VM and has not finished with. */
async function commitArrived(f: Fixture): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (git(f.repo, ["for-each-ref", "refs/omegacode/progress/"])) return
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.fail("no commit arrived while the agent worked")
}

test("a lost VM is removed and replaced, and its agents continue from the commits they had sent", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await parallel([
    () => agent("resumable:one.txt", { machine: "instabox-1", worktree: "feat/one" }),
    () => agent("resumable:two.txt", { machine: "instabox-1", worktree: "feat/two" }),
  ])`, `["instabox-1"]`)
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: { max: 1, ttlMs: 600_000 }, lostGraceMs: 0 })
  await commitArrived(f)
  while (git(f.repo, ["for-each-ref", "refs/omegacode/progress/"]).split("\n").length < 2) await new Promise((r) => setTimeout(r, 50))
  assert.equal(git(f.repo, ["branch", "--list", "feat/*"]), "", "the branch waits for the agent to finish")
  writeFileSync(join(threads(f)[0]!.vm.home, "lost"), "")
  const outcome = await running
  assert.equal(outcome.status, "completed", outcome.error)
  assert.deepEqual(outcome.agentCounts, { done: 2, failed: 0, unfinished: 0, skipped: 0 })
  // One replacement for both agents, created only after the lost VM was archived and gone.
  assert.equal(threads(f).length, 2)
  const order = bbCalls(f).filter((c) => c[0] === "thread" && (c[1] === "spawn" || c[1] === "archive")).map((c) => c[1])
  assert.deepEqual(order, ["spawn", "archive", "spawn", "archive"])
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
  assert.deepEqual(vmLog(threads(f)[1]!, "calls.log").sort(), ["resumable:one.txt", "resumable:two.txt"])
  assert.deepEqual(git(f.repo, ["log", "--format=%s", "main..feat/one"]).split("\n"), ["add second-one.txt", "add one.txt"])
  assert.match(git(f.repo, ["show", "feat/one:second-one.txt"]), /An earlier session of this task was cut off/)
  assert.equal(git(f.repo, ["for-each-ref", "refs/omegacode/"]), "")
})

test("a VM that answers again keeps its agent and checkout; only the turn is repeated", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("resumable:one.txt", { machine: "instabox-1", worktree: "feat/one" })`, `["instabox-1"]`)
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  await commitArrived(f)
  writeFileSync(join(threads(f)[0]!.vm.home, "dropped"), "")
  const outcome = await running
  assert.equal(outcome.status, "completed", outcome.error)
  assert.equal(threads(f).length, 1)
  assert.deepEqual(vmLog(threads(f)[0]!, "calls.log"), ["resumable:one.txt", "resumable:one.txt"])
  assert.deepEqual(git(f.repo, ["log", "--format=%s", "main..feat/one"]).split("\n"), ["add second-one.txt", "add one.txt"])
})

/** Suspend the run's VM while its agent has an uncommitted file there. */
async function suspendWithWork(f: Fixture): Promise<void> {
  await commitArrived(f)
  const { home } = threads(f)[0]!.vm
  const worktrees = join(home, ".omegacode", "remote", "worktrees")
  const checkout = readdirSync(worktrees, { withFileTypes: true }).find((e) => e.isDirectory())!.name
  writeFileSync(join(worktrees, checkout, "uncommitted.txt"), "work\n")
  writeFileSync(join(home, "suspended"), "")
}

test("a suspended VM is resumed, not replaced, and its agent goes on with its uncommitted work", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("resumable:one.txt", { machine: "instabox-1", worktree: "feat/one" })`, `["instabox-1"]`)
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed, lostGraceMs: 0 })
  await suspendWithWork(f)
  const outcome = await running
  assert.equal(outcome.status, "completed", outcome.error)
  assert.equal(threads(f).length, 1, "no replacement")
  assert.equal(git(f.repo, ["show", "feat/one:uncommitted.txt"]), "work")
  assert.deepEqual(git(f.repo, ["log", "--format=%s", "main..feat/one"]).split("\n"), ["add second-one.txt", "add one.txt"])
  assert.deepEqual(bbCalls(f).filter((c) => c[1] === "tell").map((c) => c[2]), [threads(f)[0]!.id], "BB resumes a VM for a message to its thread")
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("a suspended VM that BB cannot resume is replaced, and its agent continues from the commits it had sent", async (t) => {
  const f = setup(t, { FAKE_BB_RESUME_FAIL: "1" })
  const file = workflow(f, `return await agent("resumable:one.txt", { machine: "instabox-1", worktree: "feat/one" })`, `["instabox-1"]`)
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: { max: 1, ttlMs: 600_000 }, lostGraceMs: 0, wakeLimitMs: 0 })
  await suspendWithWork(f)
  const outcome = await running
  assert.equal(outcome.status, "completed", outcome.error)
  assert.equal(threads(f).length, 2)
  assert.deepEqual(git(f.repo, ["log", "--format=%s", "main..feat/one"]).split("\n"), ["add second-one.txt", "add one.txt"])
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("when a lost VM cannot be replaced, the agent fails and its commits are still on its branch", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("resumable:one.txt", { machine: "instabox-1", worktree: "feat/one" })`, `["instabox-1"]`)
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed, lostGraceMs: 0 })
  await commitArrived(f)
  process.env.FAKE_BB_SPAWN_FAIL = "instabox-1"
  writeFileSync(join(threads(f)[0]!.vm.home, "lost"), "")
  const outcome = await running
  execFileSync("pkill", ["-f", `instabox-reap ${outcome.runId}`])
  assert.equal(outcome.status, "failed")
  assert.match(outcome.error!, /instabox-1 could not be replaced: .*spawn failed/)
  assert.deepEqual(git(f.repo, ["log", "--format=%s", "main..feat/one"]).split("\n"), ["add one.txt"])
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("a resume creates a VM only for an instabox whose agents are not replayed from the journal", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await parallel([
    () => agent("commit:one.txt", { machine: "instabox-1" }),
    () => agent("commit:two.txt", { machine: "instabox-2" }),
  ])`)
  const run = (resumeRunId?: string) => runWorkflow({ file, fake: false, quiet: true, resumeRunId, overrides: { cwd: f.repo }, instabox: allowed })
  const spawned = (before: number) => spawns(f).slice(before).map((c) => c[c.indexOf("--title") + 1]!.replace(/^omegacode-wf_[0-9a-f]+-[0-9a-f]+-/, ""))

  const fresh = await run()
  assert.equal(fresh.status, "completed", fresh.error)
  assert.deepEqual(spawned(0).sort(), ["instabox-1", "instabox-2"])

  // Fully cached: both agents replay, and no VM is created.
  let before = spawns(f).length
  const cached = await run(fresh.runId)
  assert.equal(cached.status, "completed", cached.error)
  assert.equal(JSON.stringify(cached.result), JSON.stringify(["did commit:one.txt", "did commit:two.txt"]))
  assert.deepEqual(spawned(before), [])

  // Mixed: instabox-2's agent has no journaled result, so only instabox-2 gets a VM.
  const journalPath = join(f.home, "runs", fresh.runId, "journal.jsonl")
  const kept = readFileSync(journalPath, "utf8").trim().split("\n").filter((line) => {
    const entry = JSON.parse(line) as { type: string; result?: unknown }
    return !(entry.type === "result" && entry.result === "did commit:two.txt")
  })
  writeFileSync(journalPath, kept.join("\n") + "\n")
  before = spawns(f).length
  const mixed = await run(fresh.runId)
  assert.equal(mixed.status, "completed", mixed.error)
  assert.equal(JSON.stringify(mixed.result), JSON.stringify(["did commit:one.txt", "did commit:two.txt"]))
  assert.deepEqual(spawned(before), ["instabox-2"])
  assert.ok(threads(f).every((h) => h.archivedAt !== null), "every holder thread is archived")
})

test("a resume fails when it cannot create a VM, even for an agent the body does not await", async (t) => {
  const f = setup(t)
  const file = workflow(f, `agent("commit:two.txt", { machine: "instabox-2" })
    return "launched"`)
  const run = (resumeRunId?: string) => runWorkflow({ file, fake: false, quiet: true, resumeRunId, overrides: { cwd: f.repo }, instabox: allowed })
  const fresh = await run()
  assert.equal(fresh.status, "completed", fresh.error)
  const journalPath = join(f.home, "runs", fresh.runId, "journal.jsonl")
  writeFileSync(journalPath, readFileSync(journalPath, "utf8").trim().split("\n").filter((line) => (JSON.parse(line) as { type: string }).type !== "result").join("\n") + "\n")
  process.env.FAKE_BB_SPAWN_FAIL = "instabox-2"
  const resumed = await run(fresh.runId)
  execFileSync("pkill", ["-f", `instabox-reap ${fresh.runId}`])
  assert.equal(resumed.status, "failed")
  assert.match(resumed.error!, /instabox instabox-2: .*spawn failed/)
})

test("a 369-agent fan-out on a route without a login fails after one check, with no agent started", async (t) => {
  const f = setup(t, { FAKE_BB_NO_LOGIN: "1" })
  const file = workflow(f, `return await parallel(Array.from({ length: 369 }, (_, i) => () => agent("commit:f" + i + ".txt", { machine: "instabox-1" })))`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "failed")
  assert.equal(outcome.errorCode, "signin_failed")
  assert.match(outcome.error!, /sign-in check failed for codex \(gpt-6\.1-terra\) on instabox-1: Not logged in/)
  const [vm] = threads(f)
  assert.deepEqual(vmLog(vm!, "calls.log"), [])
  assert.deepEqual(vmLog(vm!, "signin.log"), ["codex Reply with OK"])
  const journal = readFileSync(join(f.home, "runs", outcome.runId, "journal.jsonl"), "utf8")
  assert.doesNotMatch(journal, /"type":"started"/)
  assert.equal(spawns(f).length, 1)
  assert.ok(vm!.archivedAt !== null)
})

test("a holder thread whose turn fails still gives a VM; the per-route check decides sign-in", async (t) => {
  const f = setup(t, { FAKE_BB_HOLDER_FAIL: "1" })
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "completed", outcome.error)
  const [vm] = threads(f)
  assert.deepEqual(vmLog(vm!, "signin.log"), ["codex Reply with OK"])
  assert.deepEqual(vmLog(vm!, "calls.log"), ["commit:one.txt"])
  assert.ok(vm!.archivedAt !== null)
})

test("a quota failure in the sign-in check does not stop the run; the agent meets it itself", async (t) => {
  const f = setup(t, { FIXTURE_QUOTA: "1" })
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.notEqual(outcome.errorCode, "signin_failed")
  assert.equal(outcome.agentCounts.failed, 1)
  const [vm] = threads(f)
  assert.deepEqual(vmLog(vm!, "calls.log"), ["commit:one.txt"])
})

test("a VM stuck in provisioning holds up only its own agents, and is replaced at its deadline", async (t) => {
  const f = setup(t, { FAKE_BB_STUCK: "instabox-2" })
  const file = workflow(f, `return await parallel([
    () => agent("commit:one.txt", { machine: "instabox-1" }),
    () => agent("commit:two.txt", { machine: "instabox-2" }),
  ])`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed, instaboxReadyMs: 40_000 })
  assert.equal(outcome.status, "completed", outcome.error)
  assert.deepEqual(outcome.agentCounts, { done: 2, failed: 0, unfinished: 0, skipped: 0 })
  const events = eventLog(f, outcome.runId).trim().split("\n").map((line) => JSON.parse(line) as { state?: string; machine?: string; message?: string })
  const firstDone = events.findIndex((e) => e.machine === "instabox-1" && e.state === "done")
  const replaced = events.findIndex((e) => /instabox-2: thread VM of thr_\w+ was not ready within 40 s; removing it and creating a replacement/.test(e.message ?? ""))
  const replacementUp = events.findIndex((e) => /instabox-2: thread VM host_/.test(e.message ?? ""))
  assert.ok(replaced > 0 && replaced < replacementUp, `${replaced} ${replacementUp}`)
  assert.ok(firstDone > 0 && firstDone < replacementUp, `${firstDone} ${replacementUp}`)
  const second = threads(f).filter((h) => h.title.endsWith("instabox-2"))
  assert.deepEqual(second.map((h) => vmLog(h, "calls.log")), [[], ["commit:two.txt"]])
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("a spawn BB took without answering is archived before the name is created again", async (t) => {
  const f = setup(t, { FAKE_BB_SPAWN_UNANSWERED: "instabox-1" })
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "completed", outcome.error)
  const order = bbCalls(f).filter((c) => c[0] === "thread" && (c[1] === "spawn" || c[1] === "archive")).map((c) => c[1])
  assert.deepEqual(order, ["spawn", "archive", "spawn", "archive"])
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("an agent on a lost VM that cannot be removed fails instead of running again on another", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("resumable:one.txt", { machine: "instabox-1", worktree: "feat/one" })`)
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed, lostGraceMs: 0 })
  await commitArrived(f)
  process.env.FAKE_BB_ARCHIVE_FAIL = "1"
  const lost = threads(f).find((h) => h.title.endsWith("instabox-1"))!
  writeFileSync(join(lost.vm.home, "lost"), "")
  const outcome = await running
  execFileSync("pkill", ["-f", `instabox-reap ${outcome.runId}`])
  assert.equal(outcome.status, "failed")
  assert.match(outcome.error!, /instabox-1 could not be replaced: .*archive failed/)
  assert.deepEqual(threads(f).filter((h) => h !== lost && h.title.endsWith("instabox-2")).flatMap((h) => vmLog(h, "calls.log")), [])
})

test("a run whose every VM fails twice ends, naming each one", async (t) => {
  const f = setup(t, { FAKE_BB_SPAWN_FAIL: "1" })
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1", "instabox-11"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  execFileSync("pkill", ["-f", `instabox-reap ${outcome.runId}`])
  assert.equal(outcome.status, "failed")
  assert.match(outcome.error!, /instabox instabox-1: .*spawn failed; instabox instabox-11: .*spawn failed/)
  assert.equal(spawns(f).length, 4)
})

test("an instabox that BB refuses is left out, and does not keep the run unreleased", async (t) => {
  const f = setup(t, { FAKE_BB_SPAWN_FAIL: "instabox-2" })
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-2" })`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "completed", outcome.error)
  assert.match(eventLog(f, outcome.runId), /instabox instabox-2: left out, its agents run on instabox-1: .*spawn failed/)
  assert.deepEqual(vmLog(threads(f)[0]!, "calls.log"), ["commit:one.txt"])
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
  const dir = join(f.home, "runs", outcome.runId)
  const record = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => /^instabox-[0-9a-f]+\.json$/.test(n))!), "utf8")) as { released?: boolean }
  assert.equal(record.released, true)
})

test("the TTL stops the run and releases its VMs", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("hang", { machine: "instabox-1" })`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: { max: 1, ttlMs: 4_000 } })
  assert.equal(outcome.status, "interrupted")
  assert.match(outcome.error!, /instabox TTL/)
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("a VM stays awake only while its run renews it, through the salvage grace after the TTL", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("hang", { machine: "instabox-1" })`, `["instabox-1"]`)
  let renew: (() => void) | undefined
  const every = globalThis.setInterval
  t.mock.method(globalThis, "setInterval", ((run: () => void, ms: number) => {
    if (ms === RENEW_EVERY_MS) renew = run
    return every(run, ms)
  }) as typeof setInterval)
  const now = Date.now.bind(Date)
  const started = now()
  const running = runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: { max: 1, ttlMs: 20_000 } })
  for (let i = 0; i < 300 && !renew; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(renew, "the run renews the hold")
  const holds = () => bbCalls(f).filter((c) => c[0] === "terminal" && c[1] === "create").map((c) => c[c.indexOf("--command") + 1]!)
  const command = holds()[0]!
  // The guest's own side: a line renews the wait, without one it ends, and the TTL and its grace bound it.
  const [, seconds] = /^timeout --foreground (\d+) /.exec(command)!
  assert.ok(Number(seconds) > 20 && Number(seconds) <= 320, command)
  // The guest is Linux; macOS has no `timeout`.
  if (process.platform === "linux") {
    const guest = spawn("sh", ["-c", command.replace(/-rt \d+/, "-rt 1")], { stdio: ["pipe", "ignore", "ignore"] })
    t.after(() => guest.kill())
    const held = now()
    setTimeout(() => guest.stdin.write("renew\n"), 700)
    await once(guest, "exit", { signal: AbortSignal.timeout(10_000) })
    assert.ok(now() - held >= 1_600, "a renewal starts the wait again")
  }
  const sends = () => bbCalls(f).filter((c) => c[0] === "terminal" && c[1] === "send").length
  const at = t.mock.method(Date, "now", () => started + 20_000 + 4 * 60_000)
  renew()
  for (let i = 0; i < 100 && sends() < 1; i++) await new Promise((r) => setTimeout(r, 50))
  assert.equal(sends(), 1, "renewed within the grace after the TTL")
  // The hold ended while the run's machine slept for longer than it waits: the next renewal opens another.
  const runs = join(process.env.OMEGACODE_HOME!, "runs")
  const recordFile = join(runs, readdirSync(runs, { recursive: true, encoding: "utf8" }).find((n) => /instabox-[0-9a-f]+\.json$/.test(n))!)
  const recorded = () => (JSON.parse(readFileSync(recordFile, "utf8")) as { terminals: Record<string, string> }).terminals["instabox-1"]!
  const ended = recorded()
  execFileSync(process.env.BB_CLI!, ["terminal", "close", ended])
  renew()
  for (let i = 0; i < 100 && recorded() === ended; i++) await new Promise((r) => setTimeout(r, 50))
  assert.notEqual(recorded(), ended, "an ended hold is opened again")
  renew()
  for (let i = 0; i < 100 && sends() < 3; i++) await new Promise((r) => setTimeout(r, 50))
  assert.deepEqual([bbCalls(f).at(-1)![2], holds().length], [recorded(), 2], "the new hold is renewed")
  at.mock.mockImplementation(() => started + 20_000 + 6 * 60_000)
  renew()
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(sends(), 3, "not renewed after the grace")
  at.mock.restore()
  await running
})

test("the TTL runs from the start of provisioning", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: { max: 1, ttlMs: 500 } })
  assert.equal(outcome.status, "interrupted")
  assert.match(outcome.error!, /instabox TTL/)
  assert.equal(bbCalls(f).filter((c) => c[0] === "terminal" && c[1] === "create").length, 0)
  assert.ok(threads(f).every((h) => h.archivedAt !== null))
})

test("the reaper archives a killed run's holder threads", { timeout: 120_000 }, async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await parallel([
    () => agent("hang", { machine: "instabox-1" }),
    () => agent("hang", { machine: "instabox-2" }),
  ])`)
  const child = spawn(process.execPath, ["--import", register, "--import", notThreadVm, cli, "run", file, "--json", "--no-serve", "--cwd", f.repo, "--instabox-max", "2", "--instabox-ttl", "10m"], { stdio: "ignore" })
  t.after(() => child.kill("SIGKILL"))
  // Both agents running on their VMs.
  for (let i = 0; i < 600 && threads(f).filter((h) => vmLog(h, "calls.log").includes("hang")).length < 2; i++) await new Promise((r) => setTimeout(r, 100))
  assert.equal(threads(f).filter((h) => vmLog(h, "calls.log").includes("hang")).length, 2)
  child.kill("SIGKILL")
  const killedAt = Date.now()
  while (Date.now() - killedAt < 20_000 && threads(f).some((h) => h.archivedAt === null)) await new Promise((r) => setTimeout(r, 200))
  assert.ok(threads(f).every((h) => h.archivedAt !== null), "the reaper archived both holder threads")
  // With every name archived, the reaper exits instead of rescanning for 10 minutes.
  const runId = readdirSync(join(f.home, "runs"))[0]!
  const reaperRunning = () => new Promise<boolean>((r) => spawn("pgrep", ["-f", `instabox-reap ${runId}`]).once("exit", (code) => r(code === 0)))
  let running = await reaperRunning()
  for (let i = 0; i < 100 && running; i++) {
    await new Promise((r) => setTimeout(r, 100))
    running = await reaperRunning()
  }
  if (running) execFileSync("pkill", ["-f", `instabox-reap ${runId}`])
  assert.equal(running, false, "the reaper exited once everything was released")
})

test("VMs are released after a restart of BB's daemon moved the address the run inherited", { skip: process.platform === "win32" && "Windows cannot start the fake bb, and the reaper retries for 10 minutes" }, async (t) => {
  const movedTo = "http://bb.example.test"
  const daemon = createServer((req, res) => res.end(JSON.stringify(req.url === "/status" ? { hostId: "host_local", serverUrl: movedTo } : {}))).listen(0, "127.0.0.1")
  t.after(() => daemon.close())
  await once(daemon, "listening")
  const f = setup(t, { BB_SERVER_URL: "http://127.0.0.1:1", BB_HOST_DAEMON_PORT: String((daemon.address() as AddressInfo).port), FAKE_BB_MOVED_TO: movedTo })
  const prefix = "omegacode-wf_moved-n1-"
  writeFileSync(join(f.bbDir, "state.json"), JSON.stringify({ threads: [{ id: "thr_a", title: `${prefix}instabox-1`, archivedAt: null }], terminals: [{ terminalId: "term_a", open: true }] }))
  const dir = join(f.home, "runs", "wf_moved")
  mkdirSync(dir, { recursive: true })
  const ended = spawnSync(process.execPath, ["-e", ""]).pid
  writeFileSync(join(dir, "instabox-n1.json"), JSON.stringify({ pid: ended, deadline: Date.now() + 600_000, project: "proj_fake", prefix, names: ["instabox-1"], sizes: {}, threads: { "instabox-1": "thr_a" }, terminals: { "instabox-1": "term_a" }, archived: [] }))
  await reaperMain("wf_moved", "n1")
  assert.notEqual(threads(f)[0]!.archivedAt, null)
  const state = JSON.parse(readFileSync(join(f.bbDir, "state.json"), "utf8")) as { terminals: { open: boolean }[] }
  assert.equal(state.terminals[0]!.open, false)
  assert.equal((JSON.parse(readFileSync(join(dir, "instabox-n1.json"), "utf8")) as { released?: boolean }).released, true)
})

test("--fake, a nested run and a remote turn create no instabox, with no bb call", async (t) => {
  const body = `return await agent("commit:one.txt", { machine: "instabox-1" })`
  const fake = setup(t)
  await assert.rejects(runWorkflow({ file: workflow(fake, body), fake: true, quiet: true, overrides: { cwd: fake.repo }, instabox: allowed }), /--fake run cannot create instabox/)
  assert.deepEqual(bbCalls(fake), [])
  for (const marker of ["OMEGACODE_CHILD", "OMEGACODE_BB_ORIGIN", "OMEGACODE_REMOTE_RUNNER"]) {
    const f = setup(t, { [marker]: marker === "OMEGACODE_BB_ORIGIN" ? JSON.stringify({ threadIds: [], crewIds: [] }) : "1" })
    await assert.rejects(runWorkflow({ file: workflow(f, body), fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed }), /only a top-level run/, marker)
    assert.deepEqual(bbCalls(f), [], marker)
  }
})

test("a run inside a thread VM reaches its instabox through BB terminals, not Tailscale SSH", { skip: process.platform !== "linux" && "thread VMs are Linux" }, async (t) => {
  const f = setup(t)
  const exists = fs.existsSync
  t.mock.method(fs, "existsSync", (path: fs.PathLike) => path === "/etc/thread-vm/base-verified" || exists(path))
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1"]`)
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "completed", outcome.error)
  const [held] = threads(f)
  assert.deepEqual(vmLog(held!, "calls.log"), ["commit:one.txt"])
  const [branch] = git(f.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/aw/"]).split("\n")
  assert.equal(git(f.repo, ["diff", "--name-only", "main", branch!]), "one.txt")
  assert.ok(held!.archivedAt !== null, "the holder thread is archived")
  assert.equal(existsSync(join(f.bbDir, "ssh.log")), false, "no tailscale ssh")
  // Every remote call (hello, sign-in, have, prepare, run, collect, cleanup) went through its own terminal.
  const relays = bbCalls(f).filter((c) => c[0] === "terminal" && c[1] === "create" && c.includes("--id"))
  assert.ok(relays.length >= 7 && relays.every((c) => c[c.indexOf("--machine") + 1] === held!.vm.hostId && / remote tty$/.test(c[c.indexOf("--command") + 1]!)), JSON.stringify(relays))
})


const machineInputs = (call: string[]) => call.includes("--machine-inputs") ? JSON.parse(call[call.indexOf("--machine-inputs") + 1]!) as unknown : undefined
const spawnFor = (f: Fixture, name: string) => spawns(f).find((c) => c[c.indexOf("--title") + 1]!.endsWith(name))!

function instaboxRecord(f: Fixture, runId: string): { sizes?: Record<string, string | null> } {
  const dir = join(f.home, "runs", runId)
  return JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => /^instabox-[0-9a-f]+\.json$/.test(n))!), "utf8")) as { sizes?: Record<string, string | null> }
}

function eventLog(f: Fixture, runId: string): string {
  return readFileSync(join(f.home, "runs", runId, "events.jsonl"), "utf8")
}

test("instabox sizes must name declared instaboxes and one of the provider's four sizes", () => {
  assert.deepEqual(instaboxSizes(["instabox-1", "Pro"], undefined), {})
  assert.deepEqual(instaboxSizes(["instabox-1", "instabox-2"], { "INSTABOX-2 ": "large" }), { "instabox-2": "large" })
  for (const size of ["small", "default", "large", "xlarge"]) assert.deepEqual(instaboxSizes(["instabox-1"], { "instabox-1": size }), { "instabox-1": size })
  assert.throws(() => instaboxSizes(["instabox-1"], { "instabox-1": "huge" }), /meta.instaboxSizes\["instabox-1"\] is "huge"; it must be one of small, default, large, xlarge/)
  assert.throws(() => instaboxSizes(["instabox-1"], { "instabox-3": "large" }), /meta.instaboxSizes names instabox-3, which meta.machines does not declare as an instabox/)
  assert.throws(() => instaboxSizes(["Pro"], { Pro: "large" }), /meta.instaboxSizes names Pro, which meta.machines does not declare as an instabox/)
})

test("an invalid size or an undeclared name refuses the run before any bb call", async (t) => {
  const f = setup(t)
  const body = `return await agent("commit:one.txt", { machine: "instabox-1" })`
  await assert.rejects(runWorkflow({ file: workflow(f, body, `["instabox-1"]`, { "instabox-1": "huge" }), fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed }), /must be one of small, default, large, xlarge/)
  await assert.rejects(runWorkflow({ file: workflow(f, body, `["instabox-1"]`, { "instabox-2": "large" }), fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed }), /names instabox-2, which meta.machines does not declare/)
  // Checked before the --fake refusal and before the instabox flags, so a fake validation run reports it.
  await assert.rejects(runWorkflow({ file: workflow(f, body, `["instabox-1"]`, { "instabox-1": "huge" }), fake: true, quiet: true, overrides: { cwd: f.repo } }), /must be one of small/)
  assert.deepEqual(bbCalls(f), [])
})

test("a name with no size passes no machine inputs; a sized name passes its size, recorded in the record file and events", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await parallel([
    () => agent("commit:one.txt", { machine: "instabox-1" }),
    () => agent("commit:two.txt", { machine: "instabox-2" }),
  ])`, `["instabox-1", "instabox-2"]`, { "instabox-2": "large" })
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "completed", outcome.error)
  assert.equal(machineInputs(spawnFor(f, "instabox-1")), undefined)
  assert.deepEqual(machineInputs(spawnFor(f, "instabox-2")), { size: "large" })
  // No xlarge, so no availability read.
  assert.equal(bbCalls(f).filter((c) => c[0] === "plugin").length, 0)
  assert.deepEqual(instaboxRecord(f, outcome.runId).sizes, { "instabox-1": null, "instabox-2": "large" })
  const events = eventLog(f, outcome.runId)
  assert.match(events, /instabox instabox-1: thread VM host_[0-9a-f]+ \(holder thr_[0-9a-f]+\), the project's default size/)
  assert.match(events, /instabox instabox-2: thread VM host_[0-9a-f]+ \(holder thr_[0-9a-f]+\), size large/)
})

test("xlarge is checked with the thread-vm availability read: refused with no holder thread, or passed through", async (t) => {
  const body = `return await agent("commit:one.txt", { machine: "instabox-1" })`
  const refused = setup(t, { FAKE_BB_XLARGE_UNAVAILABLE: "xlarge requires an admitted InstaBox Team release with an xlarge snapshot" })
  const outcome = await runWorkflow({ file: workflow(refused, body, `["instabox-1"]`, { "instabox-1": "xlarge" }), fake: false, quiet: true, overrides: { cwd: refused.repo }, instabox: allowed })
  assert.equal(outcome.status, "failed")
  assert.match(outcome.error!, /instabox-1 asks for size xlarge, which project proj_fake cannot create: xlarge requires an admitted InstaBox Team release/)
  assert.deepEqual(spawns(refused), [])
  assert.deepEqual(threads(refused), [])
  assert.deepEqual(outcome.agentCounts, { done: 0, failed: 0, unfinished: 0, skipped: 0 })
  const read = bbCalls(refused).find((c) => c[0] === "plugin")!
  assert.deepEqual(read.slice(0, 5), ["plugin", "rpc", "call", "thread-vm", "availability"])

  const ok = setup(t, { FAKE_BB_XLARGE_UNAVAILABLE: "" })
  const passed = await runWorkflow({ file: workflow(ok, body, `["instabox-1"]`, { "instabox-1": "xlarge" }), fake: false, quiet: true, overrides: { cwd: ok.repo }, instabox: allowed })
  assert.equal(passed.status, "completed", passed.error)
  assert.deepEqual(machineInputs(spawnFor(ok, "instabox-1")), { size: "xlarge" })
  assert.ok(threads(ok).every((h) => h.archivedAt !== null))
})

test("a resume checks xlarge only for a VM it creates", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await parallel([
    () => agent("commit:one.txt", { machine: "instabox-1" }),
    () => agent("commit:two.txt", { machine: "instabox-2" }),
  ])`, `["instabox-1", "instabox-2"]`, { "instabox-1": "xlarge" })
  const run = (resumeRunId?: string) => runWorkflow({ file, fake: false, quiet: true, resumeRunId, overrides: { cwd: f.repo }, instabox: allowed })
  const fresh = await run()
  assert.equal(fresh.status, "completed", fresh.error)
  // instabox-1's agent replays; only instabox-2 (no size) needs a VM, so a lost Team release does not matter.
  const journalPath = join(f.home, "runs", fresh.runId, "journal.jsonl")
  writeFileSync(journalPath, readFileSync(journalPath, "utf8").trim().split("\n").filter((line) => {
    const entry = JSON.parse(line) as { type: string; result?: unknown }
    return !(entry.type === "result" && entry.result === "did commit:two.txt")
  }).join("\n") + "\n")
  process.env.FAKE_BB_XLARGE_UNAVAILABLE = "no Team release"
  const reads = bbCalls(f).filter((c) => c[0] === "plugin").length
  const resumed = await run(fresh.runId)
  assert.equal(resumed.status, "completed", resumed.error)
  assert.equal(bbCalls(f).filter((c) => c[0] === "plugin").length, reads)
})

test("a resume spawns no holder while a concurrent xlarge check is refused", async (t) => {
  const f = setup(t)
  const file = workflow(f, `return await parallel([
    () => agent("commit:one.txt", { machine: "instabox-1" }),
    () => agent("commit:two.txt", { machine: "instabox-2" }),
  ])`, `["instabox-1", "instabox-2"]`, { "instabox-2": "xlarge" })
  const run = (resumeRunId?: string) => runWorkflow({ file, fake: false, quiet: true, resumeRunId, overrides: { cwd: f.repo }, instabox: allowed })
  const fresh = await run()
  assert.equal(fresh.status, "completed", fresh.error)
  // Neither agent replays: both VMs are created on demand, at once.
  const journalPath = join(f.home, "runs", fresh.runId, "journal.jsonl")
  writeFileSync(journalPath, readFileSync(journalPath, "utf8").trim().split("\n").filter((line) => (JSON.parse(line) as { type: string }).type !== "result").join("\n") + "\n")
  process.env.FAKE_BB_XLARGE_UNAVAILABLE = "no Team release"
  const before = spawns(f).length
  const resumed = await run(fresh.runId)
  assert.equal(resumed.status, "failed")
  assert.match(resumed.error!, /instabox-2 asks for size xlarge/)
  assert.equal(spawns(f).length, before)
})

test("an xlarge run whose BB project cannot be read fails cleanly", async (t) => {
  // FAKE_BB_VM_HOST makes `bb status` answer as a VM, with no project.
  const f = setup(t, { FAKE_BB_VM_HOST: "host_vm" })
  const file = workflow(f, `return await agent("commit:one.txt", { machine: "instabox-1" })`, `["instabox-1"]`, { "instabox-1": "xlarge" })
  const outcome = await runWorkflow({ file, fake: false, quiet: true, overrides: { cwd: f.repo }, instabox: allowed })
  assert.equal(outcome.status, "failed")
  assert.match(outcome.error!, /instabox machines need a BB project/)
  // Let any stray rejection surface before the test ends.
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(spawns(f), [])
})

test("sign-in failures are told apart from quota, rate and overload failures", () => {
  const err = (code: string, message: string) => new AgentError({ provider: "claude-code", code, message })
  for (const e of [
    err("authentication_failed", "Claude Code authentication failed"),
    err("claude_profile_unavailable", "Selected Claude profile is unavailable: missing token"),
    err("claude_profile_auth_conflict", "profile conflict"),
    err("provider_error", "Invalid API key · Please run /login"),
    err("provider_error", "Please sign in first"),
    err("invalid_config", "Requested Antigravity profile work is not available or signed in"),
    err("provider_error", "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again."),
  ]) assert.equal(signinFailure(e), true, e.message)
  for (const e of [
    err("quota_exceeded", "You have exhausted your quota"),
    err("rate_limited", "429 Too Many Requests"),
    err("overloaded", "529 overloaded"),
    err("provider_error", "402 Payment Required"),
  ]) assert.equal(signinFailure(e), false, e.message)
})
