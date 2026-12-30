// The remote side: `omegacode remote <command>`, started over SSH by a run on another machine
// (ADR 0003). It owns this machine's cache repositories and worktrees under
// <OMEGACODE_HOME>/remote, and runs agents with this machine's own workers, logins and config.
// Everything it prints to stdout is a protocol line; diagnostics go to stderr.

import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { parseOrigin, ProviderGate } from "../runtime/provider-gate.js"
import { dataRoot } from "../runtime/journal.js"
import { DefaultWorkerFactory } from "../worker/factory.js"
import { openMemoryLedger } from "../runtime/memory-ledger.js"
import { AgentError, AgentInterrupted, type WorkerFactory, type WorkerProgress } from "../worker/index.js"
import { buildId, packageVersion } from "./build.js"
import { defaultMachineSources, enrolledDataDirs } from "./machines.js"
import { ttyMain } from "./relay.js"
import {
  AGENT_SPEC_KEYS,
  FrameReader,
  parseReplyLine,
  PROTOCOL_VERSION,
  REMOTE_COMMANDS,
  REQUEST_KEYS,
  unknownKeys,
  type CleanupRequest,
  type CollectReply,
  type CollectRequest,
  type HaveReply,
  type HaveRequest,
  type HelloReply,
  type PrepareReply,
  type PrepareRequest,
  type RemoteCommand,
  type ReplyBody,
  type ReplyLine,
  type RunReply,
  type RunRequest,
  type SigninRequest,
} from "./protocol.js"
import { signinCall } from "../runtime/preflight.js"
import { snapshot, SNAPSHOT_SUBJECT, stopProcessesIn } from "../runtime/worktree.js"

const exec = promisify(execFile)

/** Most negotiation tips `have` returns. More only make the bundle smaller. */
const MAX_TIPS = 1000
const LOCK_WAIT_MS = 120_000
/** A lock directory still without its owner file this long after creation was left by a crash. */
const LOCK_OWNERLESS_MS = 30_000
/** A worktree whose lease has not been renewed for this long belongs to a run that died. */
const ABANDONED_MS = 24 * 60 * 60_000
const LEASE_RENEW_MS = 60_000
/** How often a running agent's HEAD is read, to send the run its new commits. */
const COMMIT_POLL_MS = 30_000
/** How long an aborted runner may take to stop before its process group is killed. */
const STOP_GRACE_MS = 5_000
/** How long `collect`/`cleanup` wait for a recorded supervisor before killing its group. */
const SUPERVISOR_GRACE_MS = 15_000
/** Set in the runner child that the `run` supervisor starts. */
const RUNNER_ENV = "OMEGACODE_REMOTE_RUNNER"

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/

export function remoteRoot(): string {
  return join(dataRoot(), "remote")
}

function repoPath(repoKey: string): string {
  return join(remoteRoot(), "repos", `${repoKey}.git`)
}

function worktreePath(name: string): string {
  return join(remoteRoot(), "worktrees", name)
}

function pidPath(name: string): string {
  return join(remoteRoot(), "worktrees", `${name}.pid`)
}

/** Renewed by prepare, a running agent and collect; a stale lease marks an abandoned worktree. */
function leasePath(name: string): string {
  return join(remoteRoot(), "worktrees", `${name}.lease`)
}

/** The bundle of a running agent's commits, while it is being sent. */
function progressPath(name: string): string {
  return join(remoteRoot(), "worktrees", `${name}.progress.bundle`)
}

/** The commit an attempt started from, so a sweep can tell whether it holds work. */
function basePath(name: string): string {
  return join(remoteRoot(), "worktrees", `${name}.base`)
}

/** The branches an attempt asked for; the cache keeps them while the attempt exists. */
function manifestPath(name: string): string {
  return join(remoteRoot(), "worktrees", `${name}.branches`)
}

interface Manifest {
  repo: string
  generation: number
  branches: Record<string, string>
}

/** What the attempts now on this cache asked for. */
function liveManifests(repo: string): Manifest[] {
  const suffix = ".branches"
  return readdirSync(join(remoteRoot(), "worktrees"))
    .filter((file) => file.endsWith(suffix) && !abandoned(file.slice(0, -suffix.length)))
    .flatMap((file) => {
      try {
        const manifest = JSON.parse(readFileSync(join(remoteRoot(), "worktrees", file), "utf8")) as Manifest
        return manifest.repo === repo ? [manifest] : []
      } catch {
        return [] // removed by its attempt's cleanup meanwhile
      }
    })
}

function renewLease(name: string): void {
  try {
    writeFileSync(leasePath(name), String(Date.now()))
  } catch {
    // the worktrees directory went away; nothing left to protect
  }
}

/** The internal branch a remote worktree is on; the run's branch name applies only locally. */
function internalBranch(name: string): string {
  return `omegacode/${name}`
}

class HelperError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

async function git(cwd: string, args: string[], input?: string): Promise<string> {
  try {
    const run = exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })
    if (input !== undefined) run.child.stdin?.end(input)
    const { stdout } = await run
    return stdout.trim()
  } catch (err) {
    const e = err as { stderr?: string; message: string }
    throw new HelperError("git_failed", `git ${args[0]} failed in ${cwd}: ${(e.stderr || e.message).trim()}`)
  }
}

function requireSafe(field: string, value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new HelperError("bad_request", `invalid ${field}: ${JSON.stringify(value)}`)
  return value
}

/** Every helper on a machine shares its locks, so a holder that died is known by its pid. */
function lockAbandoned(lock: string): boolean {
  try {
    const pid = Number(readFileSync(join(lock, "owner"), "utf8"))
    return Number.isInteger(pid) && pid > 0 && !alive(pid)
  } catch {
    try {
      return Date.now() - statSync(lock).mtimeMs > LOCK_OWNERLESS_MS
    } catch {
      return false
    }
  }
}

/** Take a machine-wide lock, waiting up to `waitMs`; undefined when it stays held. */
async function acquireLock(id: string, waitMs: number): Promise<(() => void) | undefined> {
  mkdirSync(join(remoteRoot(), "locks"), { recursive: true })
  const lock = join(remoteRoot(), "locks", `${id}.lock`)
  const started = Date.now()
  for (;;) {
    try {
      mkdirSync(lock)
    } catch {
      if (lockAbandoned(lock)) {
        rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() - started >= waitMs) return undefined
      await new Promise((r) => setTimeout(r, 200))
      continue
    }
    writeFileSync(join(lock, "owner"), String(process.pid))
    return () => rmSync(lock, { recursive: true, force: true })
  }
}

/**
 * `repo-<key>` guards a cache repository's objects and refs; `worktree-<name>` orders the calls
 * on one attempt (prepare, collect, cleanup), so a salvage collection waits for an earlier one.
 */
async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquireLock(id, LOCK_WAIT_MS)
  if (!release) throw new HelperError("lock_timeout", `timed out waiting for the ${id} lock`)
  try {
    return await fn()
  } finally {
    release()
  }
}

/**
 * Start a missing cache from this machine's own BB checkout of the repository, so the run sends only
 * the commits that checkout lacks. The clone hard-links (or copies) every object and keeps no
 * alternates, so the cache outlives the checkout, which is only read.
 */
async function seedCache(repo: string, root: string): Promise<void> {
  const checkouts = join(process.env.BB_DATA_DIR ?? "", "checkouts")
  if (!process.env.BB_DATA_DIR || !existsSync(checkouts)) return
  const staged = `${repo}.seed`
  mkdirSync(dirname(repo), { recursive: true })
  for (const name of readdirSync(checkouts)) {
    const checkout = join(checkouts, name)
    try {
      await git(checkout, ["cat-file", "-e", `${root}^{commit}`])
      // A partial clone lacks objects its refs claim.
      if (await git(checkout, ["config", "--get-regexp", "^remote\\..*\\.promisor$"]).catch(() => "")) continue
      const tips = await git(checkout, ["for-each-ref", "--format=update refs/omegacode/have/%(objectname) %(objectname)", "refs/heads/", "refs/remotes/"])
      if (!tips) continue
      rmSync(staged, { recursive: true, force: true })
      await git(dirname(repo), ["clone", "-q", "--bare", "--no-tags", "--dissociate", checkout, staged])
      await git(staged, ["remote", "remove", "origin"])
      await git(staged, ["update-ref", "--stdin"], [...new Set(tips.split("\n"))].join("\n") + "\n")
      renameSync(staged, repo)
      return
    } catch {
      // not this repository, or not readable: the run then sends what is missing
    }
  }
  rmSync(staged, { recursive: true, force: true })
}

async function have(req: HaveRequest): Promise<HaveReply> {
  const repoKey = requireSafe("repoKey", req.repoKey, SAFE_NAME)
  const root = requireSafe("root", req.root, SHA)
  const repo = repoPath(repoKey)
  if (!existsSync(join(repo, "HEAD"))) {
    await withLock(`repo-${repoKey}`, async () => {
      if (!existsSync(join(repo, "HEAD"))) await seedCache(repo, root)
    })
  }
  if (!existsSync(join(repo, "HEAD"))) return { tips: [] }
  const out = await git(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(objectname)", "refs/heads/", "refs/omegacode/have/"])
  return { tips: [...new Set(out ? out.split("\n") : [])].slice(0, MAX_TIPS) }
}

async function prepare(req: PrepareRequest, payload: Buffer, signal: AbortSignal): Promise<PrepareReply> {
  const repoKey = requireSafe("repoKey", req.repoKey, SAFE_NAME)
  const name = requireSafe("name", req.name, SAFE_NAME)
  const base = requireSafe("base", req.base, SHA)
  if (!Number.isSafeInteger(req.generation) || req.generation <= 0) throw new HelperError("bad_request", `invalid generation: ${JSON.stringify(req.generation)}`)
  const branches = req.branches ?? {}
  for (const [branch, sha] of Object.entries(branches)) {
    requireSafe("branch commit", sha, SHA)
    // Branch names come from `git for-each-ref refs/heads` on the run's side; refuse anything else.
    if (typeof branch !== "string" || !branch || branch.startsWith("-") || branch.includes("..") || /[\s~^:?*[\\]/.test(branch)) {
      throw new HelperError("bad_request", `invalid branch name: ${JSON.stringify(branch)}`)
    }
  }
  if (payload.length > 0 && createHash("sha256").update(payload).digest("hex") !== req.payloadSha256) {
    throw new HelperError("transfer_corrupt", "the checkout bundle failed its integrity check")
  }
  const path = worktreePath(name)
  if (existsSync(path)) throw new HelperError("bad_request", `remote worktree ${path} already exists`)
  const repo = repoPath(repoKey)
  await withLock(`worktree-${name}`, async () => {
    mkdirSync(dirname(path), { recursive: true })
    renewLease(name)
    writeFileSync(basePath(name), base)
    // Only the cache's objects and refs need the repository lock; checkouts are added in parallel.
    await withLock(`repo-${repoKey}`, () => syncCache(repo, name, base, branches, req.generation, payload))
    await sweepAbandoned(repo).catch(() => {})
    // The run gave up (its ssh closed our stdin): add no worktree it cannot clean up.
    if (signal.aborted) throw new HelperError("interrupted", "prepare was abandoned by the run")
    await git(repo, ["worktree", "add", "-q", "-b", internalBranch(name), path, base])
    if (signal.aborted) {
      await git(repo, ["worktree", "remove", "--force", path]).catch(() => {})
      await git(repo, ["branch", "-D", internalBranch(name)]).catch(() => {})
      throw new HelperError("interrupted", "prepare was abandoned by the run")
    }
  })
  return { path }
}

/** Fetch the run's bundle into the cache and set the branches its live attempts asked for. */
async function syncCache(repo: string, name: string, base: string, branches: Record<string, string>, generation: number, payload: Buffer): Promise<void> {
  if (!existsSync(join(repo, "HEAD"))) {
    mkdirSync(repo, { recursive: true })
    await git(repo, ["init", "--bare", "-q"])
  }
  if (payload.length > 0) {
    const file = join(remoteRoot(), "worktrees", `${name}.in.bundle`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, payload)
    try {
      // Objects only: the bundle's refs land in a scratch namespace, the manifest sets the names.
      await git(repo, ["fetch", "-q", "--no-tags", file, `+refs/*:refs/omegacode/xfer/${name}/*`])
    } finally {
      rmSync(file, { force: true })
      const scratch = await git(repo, ["for-each-ref", "--format=delete %(refname)", `refs/omegacode/xfer/${name}/`]).catch(() => "")
      if (scratch) await git(repo, ["update-ref", "--stdin"], scratch + "\n").catch(() => {})
    }
  }
  const wantedCommits = [...new Set([base, ...Object.values(branches)])]
  const found = await git(repo, ["cat-file", "--batch-check=%(objecttype)"], wantedCommits.map((sha) => `${sha}^{commit}`).join("\n") + "\n")
  found.split("\n").forEach((type, i) => {
    if (type !== "commit") throw new HelperError("base_missing", `commit ${wantedCommits[i]} is not in ${repo} after the transfer`)
  })
  // The cache holds only branches its live attempts asked for, so a name an agent did not ask for
  // fails there instead of resolving to an old tip. This attempt sets only its own, and leaves one a
  // live attempt read later than it did, so a delayed prepare cannot rewind it. Branches checked out by
  // live worktrees (the internal omegacode/* ones, or any an agent switched to) are never touched.
  const others = liveManifests(repo)
  const held = new Set([...others.flatMap((m) => Object.keys(m.branches)), ...Object.keys(branches)])
  const newer = new Set(others.filter((m) => m.generation > generation).flatMap((m) => Object.keys(m.branches)))
  await git(repo, ["worktree", "prune"]).catch(() => {})
  const listing = await git(repo, ["worktree", "list", "--porcelain"])
  const checkedOut = new Set(listing.split("\n").filter((l) => l.startsWith("branch refs/heads/")).map((l) => l.slice("branch refs/heads/".length)))
  const keep = (branch: string): boolean => branch.startsWith("omegacode/") || checkedOut.has(branch)
  const current = await git(repo, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"])
  const deletes = (current ? current.split("\n") : []).filter((branch) => !keep(branch) && !held.has(branch)).map((branch) => `delete refs/heads/${branch}`)
  // A have ref per commit, so a branch deleted here is not sent again when a later agent asks for it.
  const updates = wantedCommits.map((sha) => `update refs/omegacode/have/${sha} ${sha}`)
  for (const [branch, sha] of Object.entries(branches)) if (!keep(branch) && !newer.has(branch)) updates.push(`update refs/heads/${branch} ${sha}`)
  // Deletes go first, in their own transaction: a branch renamed between `feat` and `feat/x`
  // cannot be deleted and created in one (git refuses the directory/file conflict).
  if (deletes.length > 0) await git(repo, ["update-ref", "--stdin"], deletes.join("\n") + "\n")
  await git(repo, ["update-ref", "--stdin"], updates.join("\n") + "\n")
  writeFileSync(manifestPath(name), JSON.stringify({ repo, generation, branches } satisfies Manifest))
}

/** No live agent and no lease renewal for ABANDONED_MS: the run that owned it died. */
function abandoned(name: string): boolean {
  const supervisor = readRunRecord(name)?.supervisor
  if (supervisor !== undefined && Number.isInteger(supervisor) && supervisor > 1 && alive(supervisor)) return false
  for (const marker of [leasePath(name), worktreePath(name)]) {
    try {
      return Date.now() - statSync(marker).mtimeMs > ABANDONED_MS
    } catch {
      // try the next marker
    }
  }
  return false
}

/**
 * Remove this cache's worktrees whose run died, as the next setup on the machine. Their work is
 * never destroyed: uncommitted changes become a commit, and a head beyond the attempt's base
 * stays on `refs/omegacode/salvage/<name>`; an attempt that cannot be salvaged is kept.
 */
async function sweepAbandoned(repo: string): Promise<void> {
  let root: string
  try {
    root = realpathSync(join(remoteRoot(), "worktrees"))
  } catch {
    return
  }
  const listing = await git(repo, ["worktree", "list", "--porcelain"]).catch(() => "")
  for (const line of listing.split("\n")) {
    if (!line.startsWith("worktree ")) continue
    const path = line.slice("worktree ".length)
    const name = basename(path)
    let parent: string
    try {
      parent = realpathSync(dirname(path))
    } catch {
      parent = dirname(path)
    }
    if (parent !== root || !SAFE_NAME.test(name) || !abandoned(name)) continue
    // Never wait: an attempt someone is working on is not abandoned.
    const release = await acquireLock(`worktree-${name}`, 0)
    if (!release) continue
    try {
      if (abandoned(name)) {
        await stopRecordedRun(name)
        await salvage(repo, name)
        await removeAttempt(repo, name)
      }
    } catch {
      // still running, or already gone; the next setup tries again
    } finally {
      release()
    }
  }
}

/** Keep an abandoned attempt's work on `refs/omegacode/salvage/<name>` when it has any. */
async function salvage(repo: string, name: string): Promise<void> {
  const path = worktreePath(name)
  let head: string
  if (existsSync(path)) {
    await snapshot(path, `${SNAPSHOT_SUBJECT} left by an abandoned agent`, git)
    head = await git(path, ["rev-parse", "HEAD"])
  } else {
    head = await git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${internalBranch(name)}`]).catch(() => "")
    if (!head) return
  }
  let base = ""
  try {
    base = readFileSync(basePath(name), "utf8").trim()
  } catch {
    // unknown base: keep the head
  }
  if (SHA.test(base) && (await git(repo, ["rev-list", "--count", `${base}..${head}`])) === "0") return
  await git(repo, ["update-ref", `refs/omegacode/salvage/${name}`, head])
}

/** Remove one attempt's worktree, internal branch, outgoing ref and records. */
async function removeAttempt(repo: string, name: string): Promise<void> {
  const path = worktreePath(name)
  await git(repo, ["worktree", "remove", "--force", path]).catch(() => {})
  if (existsSync(path)) rmSync(path, { recursive: true, force: true })
  await git(repo, ["worktree", "prune"]).catch(() => {})
  await git(repo, ["branch", "-D", internalBranch(name)]).catch(() => {})
  await git(repo, ["update-ref", "-d", `refs/omegacode/out/${name}`]).catch(() => {})
  rmSync(leasePath(name), { force: true })
  rmSync(basePath(name), { force: true })
  rmSync(manifestPath(name), { force: true })
  rmSync(progressPath(name), { force: true })
  rmSync(pidPath(name), { force: true })
}

interface RunRecord {
  supervisor: number
  group?: number
  /** The boot these pids are from: after a restart, a resumed VM's included, they can be other processes. */
  boot?: string
}

function readRunRecord(name: string): RunRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(pidPath(name), "utf8")) as RunRecord
    return record.boot === bootId() ? record : undefined
  } catch {
    return undefined
  }
}

/** Undefined where the system has no boot id (macOS, Windows). */
function bootId(): string | undefined {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
  } catch {
    return undefined
  }
}

function alive(pid: number, group = false): boolean {
  try {
    process.kill(group ? -pid : pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitGone(pid: number, group: boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (alive(pid, group)) {
    if (Date.now() >= until) return false
    await new Promise((r) => setTimeout(r, 100))
  }
  return true
}

/** Stop a run still recorded for this worktree (a timed-out or disconnected agent). */
async function stopRecordedRun(name: string): Promise<void> {
  const record = readRunRecord(name)
  if (!record) return
  const { supervisor, group } = record
  if (Number.isInteger(supervisor) && supervisor > 1 && supervisor !== process.pid && alive(supervisor)) {
    // The supervisor stops its own group on SIGTERM; give it that chance first.
    process.kill(supervisor, "SIGTERM")
    if (!(await waitGone(supervisor, false, SUPERVISOR_GRACE_MS))) process.kill(supervisor, "SIGKILL")
  }
  if (group !== undefined && Number.isInteger(group) && group > 1 && alive(group, true)) {
    process.kill(-group, "SIGKILL")
    if (!(await waitGone(group, true, STOP_GRACE_MS))) {
      throw new HelperError("still_running", `processes of the agent in ${worktreePath(name)} did not stop; the worktree is kept`)
    }
  }
  rmSync(pidPath(name), { force: true })
}

async function collect(req: CollectRequest, send: (line: ReplyBody, bytes?: Buffer) => void): Promise<CollectReply> {
  requireSafe("repoKey", req.repoKey, SAFE_NAME)
  const name = requireSafe("name", req.name, SAFE_NAME)
  const base = requireSafe("base", req.base, SHA)
  const path = worktreePath(name)
  return withLock(`worktree-${name}`, async () => {
    if (!existsSync(path)) throw new HelperError("worktree_missing", `remote worktree ${path} does not exist`)
    renewLease(name)
    await stopRecordedRun(name)
    if (req.continues) await stopProcessesIn(path)
    const snapshotted = await snapshot(path, `${SNAPSHOT_SUBJECT} left by agent ${req.index}`, git)
    const head = await git(path, ["rev-parse", "HEAD"])
    const ahead = await git(path, ["rev-list", "--count", `${base}..${head}`])
    if (ahead === "0") return { changed: false, head }
    const ref = `refs/omegacode/out/${name}`
    const file = join(remoteRoot(), "worktrees", `${name}.out.bundle`)
    await git(path, ["update-ref", ref, head])
    // Kept after cleanup, so a later agent here that asks for this branch is not sent it.
    await git(path, ["update-ref", `refs/omegacode/have/${head}`, head])
    await git(path, ["bundle", "create", "-q", file, ref, `^${base}`])
    try {
      const bytes = readFileSync(file)
      send({ t: "bytes", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }, bytes)
    } finally {
      rmSync(file, { force: true })
    }
    return { changed: true, head, ref, snapshot: snapshotted }
  })
}

async function cleanup(req: CleanupRequest): Promise<Record<string, never>> {
  const repoKey = requireSafe("repoKey", req.repoKey, SAFE_NAME)
  const name = requireSafe("name", req.name, SAFE_NAME)
  const repo = repoPath(repoKey)
  // The attempt's lock orders this after a prepare or collection still finishing on it.
  await withLock(`worktree-${name}`, async () => {
    await stopRecordedRun(name)
    if (existsSync(join(repo, "HEAD"))) await removeAttempt(repo, name)
    else for (const file of [leasePath(name), basePath(name)]) rmSync(file, { force: true })
  })
  return {}
}

/** Builds this machine's workers for one `run` or `signin`. Tests substitute a scripted one. */
export type RemoteFactory = (req: { fake: boolean; claudeModel?: string }) => WorkerFactory

const defaultRemoteFactory: RemoteFactory = (req) => new DefaultWorkerFactory({
  fake: req.fake,
  claudeModel: req.claudeModel,
  codexBin: process.env.CODEX_BIN,
  opencodeBin: process.env.OPENCODE_BIN,
  piBin: process.env.PI_BIN,
  museBin: process.env.MUSE_BIN,
  grokBin: process.env.GROK_BIN,
  antigravityBin: process.env.AGY_BIN,
})

function checkRunRequest(req: RunRequest): string {
  const name = requireSafe("name", req.name, SAFE_NAME)
  if (!req.spec || req.spec.cwd !== worktreePath(name)) {
    throw new HelperError("bad_request", `run must target this machine's worktree ${worktreePath(name)}`)
  }
  const unknown = unknownKeys(req.spec, AGENT_SPEC_KEYS)
  if (unknown.length > 0) throw notUnderstood(`agent option${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`)
  if (req.timeoutMs !== undefined && !(typeof req.timeoutMs === "number" && req.timeoutMs > 0)) {
    throw new HelperError("bad_request", `invalid timeoutMs: ${JSON.stringify(req.timeoutMs)}`)
  }
  return name
}

/** A field from a newer build: refuse it rather than run without what it asks for. */
function notUnderstood(what: string): HelperError {
  return new HelperError("bad_request", `OmegaCode ${packageVersion()} (build ${buildId()}) on this machine does not understand ${what}; install the run's OmegaCode build here`)
}

/** The runner child: run the turn with this machine's workers. */
async function runTurn(req: RunRequest, abort: AbortController, send: (line: ReplyBody) => void, makeFactory: RemoteFactory): Promise<RunReply> {
  checkRunRequest(req)
  const spec = req.spec
  const gate = new ProviderGate(parseOrigin(req.origin))
  const factory = makeFactory(req)
  const ledger = req.fake ? undefined : await openMemoryLedger(defaultMachineSources, (message) => console.error(message))
  try {
    let waited = false
    const booking = await ledger?.book({
      id: `omegacode:${req.name}`,
      stage: `${spec.provider} agent ${req.name}`,
      provider: spec.provider,
      signal: abort.signal,
      onWait: (reason) => {
        waited = true
        send({ t: "progress", e: { kind: "memory-wait", reason } })
      },
    })
    if (waited) send({ t: "progress", e: { kind: "memory-wait" } })
    const worker = factory.get(spec.provider, spec.serviceTier, spec.codexExecutionProfile)
    const ctx = {
      gate,
      signal: abort.signal,
      accountTurn: req.accountTurn,
      onProgress: (e: WorkerProgress) => send({ t: "progress", e }),
      ...(booking ? { onSpawn: (pid: number) => booking.bind(pid) } : {}),
    }
    let call = (s: typeof spec, c: typeof ctx) => worker.runAgent(s, c)
    if (spec.claudeProfile !== undefined) {
      if (!worker.prepareAgentCall) throw new AgentError({ provider: spec.provider, code: "claude_profile_unavailable", message: `Claude profile ${spec.claudeProfile} cannot be prepared by this worker; no fallback occurred` })
      call = await worker.prepareAgentCall(spec, ctx)
    }
    await gate.check(spec, ctx.signal)
    return { result: await call(spec, ctx) }
  } finally {
    await factory.shutdownAll()
    await ledger?.close()
  }
}

/**
 * The `run` supervisor: start the runner in its own process group, relay its progress, and write
 * the terminal line only after every process in that group has exited (ADR 0003, Stopping).
 */
async function supervise(req: RunRequest, abort: AbortController, send: (line: ReplyBody, bytes?: Buffer) => void, commitPollMs: number): Promise<ReplyBody> {
  const name = checkRunRequest(req)
  // A run that lost its connection starts the agent again here: never beside the earlier one.
  await stopRecordedRun(name)
  const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    detached: true,
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, [RUNNER_ENV]: "1" },
  })
  const group = child.pid
  writeFileSync(pidPath(name), JSON.stringify({ supervisor: process.pid, ...(group ? { group } : {}), boot: bootId() } satisfies RunRecord))
  renewLease(name)
  const lease = setInterval(() => renewLease(name), LEASE_RENEW_MS)
  lease.unref()
  const stopSharing = shareCommits(name, send, commitPollMs)
  // The run enforces the time limit too; this one holds when the link is gone without an EOF.
  let timedOut = false
  const limit = req.timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true
    abort.abort()
  }, req.timeoutMs)
  let terminal: ReplyBody | undefined
  const reader = new FrameReader(
    (line) => {
      const msg = parseReplyLine(line)
      if (!msg) return
      if (msg.t === "progress") send({ t: "progress", e: msg.e })
      else if (msg.t === "done" || msg.t === "error") terminal = stripTag(msg)
    },
    () => {},
  )
  child.stdout.on("data", (chunk: Buffer) => reader.push(chunk))
  child.stdin.on("error", () => {})
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  child.stdin.write(JSON.stringify(req) + "\n")
  const stop = async (): Promise<void> => {
    try {
      child.stdin.end(JSON.stringify({ t: "abort" }) + "\n")
    } catch {
      // already closed
    }
    if (group && !(await waitGone(group, true, STOP_GRACE_MS))) {
      try {
        process.kill(-group, "SIGKILL")
      } catch {
        // gone between the check and the kill
      }
    }
  }
  if (abort.signal.aborted) void stop()
  else abort.signal.addEventListener("abort", () => void stop(), { once: true })
  await closed
  clearInterval(lease)
  await stopSharing()
  if (limit) clearTimeout(limit)
  // The runner's own exit is not enough: anything it started must be gone too.
  if (group && alive(group, true)) {
    try {
      process.kill(-group, "SIGKILL")
    } catch {
      // already gone
    }
    if (!(await waitGone(group, true, STOP_GRACE_MS))) {
      return { t: "error", code: "still_running", message: `processes of the agent in ${worktreePath(name)} did not stop` }
    }
  }
  rmSync(pidPath(name), { force: true })
  if (terminal && !(timedOut && terminal.t === "error")) return terminal
  if (timedOut) return { t: "error", code: "agent_timeout", message: `the agent exceeded its ${req.timeoutMs}ms time limit on this machine`, ...(terminal?.t === "error" && terminal.usage ? { usage: terminal.usage } : {}) }
  if (abort.signal.aborted) return { t: "error", code: "interrupted", message: "agent interrupted", interrupted: true }
  return { t: "error", code: "remote_runner_exited", message: `the agent process on this machine exited without a result (exit ${child.exitCode ?? child.signalCode})` }
}

/**
 * Send the run a bundle of the agent's commits whenever its HEAD has moved, so they outlive this
 * machine. Only reads the checkout: no ref, index or file of it is written. Returns how to stop.
 */
function shareCommits(name: string, send: (line: ReplyBody, bytes?: Buffer) => void, pollMs: number): () => Promise<void> {
  const path = worktreePath(name)
  const file = progressPath(name)
  let sent: string | undefined
  let sharing: Promise<void> | undefined
  const share = async (): Promise<void> => {
    try {
      const base = readFileSync(basePath(name), "utf8").trim()
      const head = await git(path, ["rev-parse", "HEAD"])
      if (head === (sent ?? base)) return
      await git(path, ["bundle", "create", "-q", file, "HEAD", `^${base}`])
      const bytes = readFileSync(file)
      send({ t: "bytes", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }, bytes)
      sent = head
    } catch {
      // nothing beyond the base, or the agent is moving HEAD: the next poll or `collect` has it
    } finally {
      rmSync(file, { force: true })
      sharing = undefined
    }
  }
  const timer = setInterval(() => { sharing ??= share() }, pollMs)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await sharing
  }
}

function stripTag(line: ReplyLine): ReplyBody {
  const { ocr: _ocr, ...body } = line
  return body as ReplyBody
}

export interface RemoteMainOpts {
  factory?: RemoteFactory
  /** This machine's BB host id, reported by `hello` so the run can confirm where SSH landed. */
  hostId?: () => Promise<string | undefined>
  /** How often a running agent's new commits are sent (default 30 s). */
  commitPollMs?: number
}

/** Entry point for `omegacode remote <command>`. Exits after the terminal line is flushed. */
export async function remoteMain(command: string | undefined, opts: RemoteMainOpts = {}): Promise<void> {
  // `remote tty` is not a call: it carries one call through a BB terminal (relay.ts).
  if (command === "tty") return ttyMain()
  // Workers and libraries may log; only protocol lines may reach stdout.
  console.log = (...args: unknown[]) => console.error(...args)
  const out = process.stdout
  out.on("error", () => {})
  const send = (line: ReplyBody, bytes?: Buffer): void => {
    out.write(JSON.stringify({ ocr: PROTOCOL_VERSION, ...line }) + "\n")
    if (bytes) out.write(bytes)
  }
  const finish = async (line: ReplyBody): Promise<void> => {
    await new Promise<void>((resolve) => out.write(JSON.stringify({ ocr: PROTOCOL_VERSION, ...line }) + "\n", () => resolve()))
  }
  if (!REMOTE_COMMANDS.includes(command as RemoteCommand)) {
    await finish({ t: "error", code: "bad_request", message: `unknown remote command: ${command}` })
    process.exit(0)
  }
  // A non-interactive SSH session has no BB variables; without this one `bb` looks for a server on this machine.
  const dataDir = process.env.BB_DATA_DIR || enrolledDataDirs()[0]
  if (dataDir) process.env.BB_DATA_DIR = dataDir
  const abort = new AbortController()
  let request: unknown
  let payload: Buffer = Buffer.alloc(0)
  await new Promise<void>((resolve, reject) => {
    let gotRequest = false
    const reader = new FrameReader(
      (line) => {
        if (!gotRequest) {
          gotRequest = true
          try {
            request = JSON.parse(line)
          } catch {
            reject(new HelperError("bad_request", "the request line is not JSON"))
            return
          }
          const bytes = (request as { payloadBytes?: unknown })?.payloadBytes
          if (typeof bytes === "number" && bytes > 0) reader.expectBytes(bytes)
          else resolve()
          return
        }
        // Control lines after the request (`run` and `prepare` read them).
        try {
          if ((JSON.parse(line) as { t?: string }).t === "abort") abort.abort()
        } catch {
          // ignore
        }
      },
      (bytes) => {
        payload = bytes
        resolve()
      },
    )
    process.stdin.on("data", (chunk: Buffer) => reader.push(chunk))
    process.stdin.on("end", () => {
      // EOF before the request completed is a broken call; after it, EOF aborts a running agent.
      if (!gotRequest || reader.inSegment()) reject(new HelperError("bad_request", "the request ended early"))
      abort.abort()
    })
  }).catch(async (err: Error) => {
    await finish({ t: "error", code: err instanceof HelperError ? err.code : "bad_request", message: err.message })
    process.exit(0)
  })
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.once(signal, () => abort.abort())
  try {
    const unknown = unknownKeys(request, REQUEST_KEYS[command as RemoteCommand])
    if (unknown.length > 0) throw notUnderstood(`${command} request field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`)
    let value: unknown
    switch (command as RemoteCommand) {
      case "hello":
        value = { protocol: PROTOCOL_VERSION, version: packageVersion(), build: buildId(), platform: process.platform, hostId: await (opts.hostId ?? defaultMachineSources.localHostId)() } satisfies HelloReply
        break
      case "have":
        value = await have(request as HaveRequest)
        break
      case "prepare":
        value = await prepare(request as PrepareRequest, payload, abort.signal)
        break
      case "run":
        if (process.env[RUNNER_ENV] === "1") {
          value = await runTurn(request as RunRequest, abort, send, opts.factory ?? defaultRemoteFactory)
          break
        }
        await finish(await supervise(request as RunRequest, abort, send, opts.commitPollMs ?? COMMIT_POLL_MS))
        process.exit(0)
      case "collect":
        value = await collect(request as CollectRequest, send)
        break
      case "cleanup":
        value = await cleanup(request as CleanupRequest)
        break
      case "signin": {
        const req = request as SigninRequest
        const unknownRoute = unknownKeys(req.route, AGENT_SPEC_KEYS)
        if (unknownRoute.length > 0) throw notUnderstood(`agent option${unknownRoute.length > 1 ? "s" : ""} ${unknownRoute.join(", ")}`)
        const gate = new ProviderGate(parseOrigin(req.origin))
        await gate.check(req.route, abort.signal)
        const factory = (opts.factory ?? defaultRemoteFactory)(req)
        try {
          await signinCall(factory, req.route, abort.signal, gate)
        } finally {
          await factory.shutdownAll()
        }
        value = null
        break
      }
    }
    await finish({ t: "done", value })
  } catch (err) {
    if (err instanceof AgentInterrupted) {
      await finish({ t: "error", code: "interrupted", message: err.message, interrupted: true, ...(err.usage ? { usage: err.usage } : {}) })
    } else if (err instanceof AgentError) {
      await finish({ t: "error", code: err.code, message: err.message, retryable: err.retryable, ...(err.usage ? { usage: err.usage } : {}), ...(err.accountLimit ? { accountLimit: true } : {}) })
    } else {
      await finish({ t: "error", code: err instanceof HelperError ? err.code : "remote_failed", message: (err as Error).message ?? String(err) })
    }
  }
  // Workers can leave handles open; the reply is flushed, so leave now.
  process.exit(0)
}
