// Instabox machines: an `instabox-N` name in meta.machines is a BB thread VM this run creates,
// reaches over Tailscale SSH like any named machine (ADR 0003), and releases when it ends. Each VM
// belongs to one hidden holder thread on BB's boat-thread-vm-worktree provider, as Crew creates
// them, and is released by archiving that thread. Every holder id goes to the attempt's record
// file at once, and a detached reaper archives what is left when the run's process is gone or has
// outlived its TTL, so a killed run does not leave a VM billing.

import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import type { ProviderId } from "../dsl/types.js"
import { FileEventSink } from "../runtime/event-sink.js"
import { SigninError } from "../runtime/preflight.js"
import { ensureRunDir, runDir } from "../runtime/journal.js"
import { loadMachineTable, MachineError, type MachineEntry, type MachineSources } from "./machines.js"

const exec = promisify(execFile)
const NAME = /^instabox-[1-9][0-9]{0,2}$/i
const MAX_TTL_MS = 24 * 3_600_000
const READY_TIMEOUT_MS = 15 * 60_000
const POLL_MS = 2_000
/** A live run past its TTL keeps its VMs this long: salvage collection takes up to 2 minutes. */
const REAP_GRACE_MS = 5 * 60_000
/** After the run is gone, a holder spawn it had in flight may still appear for this long. */
const RESCAN_MS = 10 * 60_000
const RESCAN_EVERY_MS = 30_000
const PAGE = 200
const MAX_PAGES = 50

/** What the run is allowed to create; set only by CLI flags, never by the environment. */
export interface InstaboxOptions {
  max?: number
  ttlMs?: number
  /** BB project for the holder threads; default: the `bb status --json` project. */
  project?: string
}

/** The holder thread's provider and model; its one turn is the VM's first sign-in check. */
export interface HolderRoute {
  provider: Extract<ProviderId, "codex" | "claude-code">
  model?: string
}

interface InstaboxRecord {
  pid: number
  deadline: number
  project: string
  /** Title prefix of every holder thread this attempt spawns. */
  prefix: string
  /** Thread a holder is parented to, when the run is inside one. */
  parent?: string
  /** Declared name -> holder thread id, written as soon as each spawn returns. */
  threads: Record<string, string>
  /** Declared name -> keep-awake terminal id. */
  terminals: Record<string, string>
  archived: string[]
  released?: boolean
}

export function isInstaboxName(name: string): boolean {
  return NAME.test(name.trim())
}

/** "30m", "1h", "3600s"; at most 24 hours. */
export function parseTtl(raw: string): number {
  const m = /^([1-9][0-9]*)(s|m|h)$/.exec(raw.trim())
  if (!m) throw new Error(`--instabox-ttl must be a duration like 30m, 1h or 3600s, got "${raw}"`)
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"]
  if (ms > MAX_TTL_MS) throw new Error(`--instabox-ttl ${raw} is over the 24h limit`)
  return ms
}

/** The declared instabox names. Throws, before anything is created, unless the run allows them all. */
export function instaboxNames(machines: string[], o: InstaboxOptions = {}): string[] {
  const names = [...new Set(machines.filter(isInstaboxName).map((n) => n.trim().toLowerCase()))]
  if (names.length === 0) return names
  if (o.max === undefined || o.ttlMs === undefined) {
    throw new MachineError(`meta.machines declares ${names.join(", ")}; creating thread VMs needs both --instabox-max and --instabox-ttl`)
  }
  if (names.length > o.max) {
    throw new MachineError(`meta.machines declares ${names.length} instaboxes (${names.join(", ")}), more than --instabox-max ${o.max}`)
  }
  return names
}

/** The thread VMs one run process (one attempt) created. */
export class Instaboxes {
  private readonly nonce = randomBytes(3).toString("hex")
  private record?: InstaboxRecord

  constructor(private readonly runId: string, private readonly o: InstaboxOptions) {}

  /** When the run must stop (absent until something is provisioned). */
  get deadline(): number | undefined {
    return this.record?.deadline
  }

  /** Create, wake-lock and reach one thread VM per name; returns machine-table entries labelled with the names. */
  async provision(names: string[], sources: MachineSources, holder: HolderRoute, signal: AbortSignal): Promise<MachineEntry[]> {
    const project = this.o.project ?? ((await bb(["status", "--json"])) as { project?: { id?: string } })?.project?.id
    if (!project) throw new MachineError("instabox machines need a BB project: pass --instabox-project or run inside a BB project")
    // The VMs get the providers the machine table lists for thread VMs.
    const providers = loadMachineTable(sources.tablePath()).find((e) => e.hostId === "thread-vm")?.providers
    ensureRunDir(this.runId)
    const parent = process.env.BB_THREAD_ID || undefined
    this.record = { pid: process.pid, deadline: Date.now() + this.o.ttlMs!, project, prefix: `omegacode-${this.runId}-${this.nonce}-`, ...(parent ? { parent } : {}), threads: {}, terminals: {}, archived: [] }
    writeRecord(this.runId, this.nonce, this.record)
    await startReaper(this.runId, this.nonce)
    const settled = await Promise.allSettled(names.map((name) => this.create(name, holder, providers, signal)))
    const problems = settled.flatMap((r, i) => r.status === "fulfilled" ? []
      : [r.reason instanceof SigninError ? r.reason.message : `instabox ${names[i]}: ${(r.reason as Error).message}`])
    if (problems.length > 0) {
      const signin = settled.some((r) => r.status === "rejected" && r.reason instanceof SigninError)
      throw signin ? new SigninError(problems.join("; ")) : new MachineError(problems.join("; "))
    }
    return settled.map((r) => (r as PromiseFulfilledResult<MachineEntry>).value)
  }

  private async create(name: string, holder: HolderRoute, providers: string[] | undefined, signal: AbortSignal): Promise<MachineEntry> {
    const record = this.record!
    const spawned = (await bb([
      "thread", "spawn", "--project", record.project, "--environment-provider", "boat-thread-vm-worktree",
      "--title", record.prefix + name, "--visibility", "hidden", "--parent-notifications", "off",
      ...(record.parent ? ["--parent-self", "--lifecycle-owner-thread", record.parent] : []),
      "--provider", holder.provider, ...(holder.model ? ["--model", holder.model] : []),
      "--prompt", "Reply with the single word OK.", "--json",
    ], 5 * 60_000)) as { id?: string }
    if (typeof spawned?.id !== "string") throw new Error("bb thread spawn returned no thread id")
    const threadId = spawned.id
    record.threads[name] = threadId
    writeRecord(this.runId, this.nonce, record)
    // Ready: the VM's environment is up and the holder's turn (the VM's sign-in check) has finished.
    const until = Date.now() + READY_TIMEOUT_MS
    let hostId: string | undefined
    for (;;) {
      const shown = (await bb(["thread", "show", threadId, "--json"])) as ThreadShow
      const env = shown.environment
      if (shown.thread?.archivedAt) throw new Error(`holder thread ${threadId} was archived`)
      if (env?.status === "error" || env?.status === "destroyed") throw new Error(`thread VM of ${threadId} is ${env.status}${env.statusMessage ? `: ${env.statusMessage}` : ""}`)
      if (shown.thread?.status === "error") {
        throw new SigninError(`sign-in check failed for ${holder.provider} on ${name}: the holder thread's turn failed: ${failureText(shown)}`)
      }
      if (env?.status === "ready" && env.hostId && shown.thread?.status === "idle") {
        hostId = env.hostId
        break
      }
      if (Date.now() > until) throw new Error(`thread VM of ${threadId} was not ready within ${READY_TIMEOUT_MS / 60_000} minutes`)
      await sleep(POLL_MS, undefined, { signal })
    }
    // A live machine terminal keeps the VM's idle sweep from suspending it; it ends at the TTL.
    const ttlSeconds = Math.ceil((record.deadline - Date.now()) / 1000)
    const terminal = (await bb(["terminal", "create", "--machine", hostId, "--title", `omegacode ${this.runId} keep-awake`, "--command", `sleep ${ttlSeconds}`, "--json"])) as { id?: string; terminalId?: string }
    const terminalId = terminal?.terminalId ?? terminal?.id
    if (!terminalId) throw new Error(`bb terminal create on ${hostId} returned no terminal id`)
    record.terminals[name] = terminalId
    writeRecord(this.runId, this.nonce, record)
    // Tailscale SSH reaches the guest's login user at its tailnet DNS name.
    const term = (await bb(["terminal", "run", "--machine", hostId, "--json", "--", "sh", "-c", "id -un && tailscale status --json --peers=false"])) as { exitCode?: number; output?: string | null }
    const output = String(term.output ?? "").replace(/\r/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim()
    const [user, ...rest] = output.split("\n")
    let dns: string | undefined
    try {
      dns = (JSON.parse(rest.join("\n")) as { Self?: { DNSName?: string } }).Self?.DNSName?.replace(/\.$/, "")
    } catch {
      // reported below
    }
    if (term.exitCode !== 0 || !user || !dns) throw new Error(`cannot read the Tailscale name of ${hostId}: ${output.split("\n")[0] ?? ""}`)
    return { hostId, label: name, ssh: `${user.trim()}@${dns}`, sshCommand: ["tailscale", "ssh"], ...(providers ? { providers } : {}) }
  }

  /** Archive every holder thread this attempt created; returns what could not be released. */
  async release(): Promise<string[]> {
    if (!this.record) return []
    this.record = undefined
    return reap(this.runId, this.nonce).catch((err: Error) => [`cannot release this run's instaboxes: ${err.message}`])
  }
}

interface ThreadShow {
  thread?: { status?: string; archivedAt?: number | null; runtime?: { failure?: unknown }; failedTurn?: unknown }
  environment?: { hostId?: string; status?: string; statusMessage?: string | null } | null
}

function failureText(shown: ThreadShow): string {
  const failure = shown.thread?.failedTurn ?? shown.thread?.runtime?.failure
  if (!failure) return "no failure detail; see the holder thread"
  const message = (failure as { message?: unknown; error?: { message?: unknown } }).message ?? (failure as { error?: { message?: unknown } }).error?.message
  return typeof message === "string" ? message.split("\n")[0]! : JSON.stringify(failure).slice(0, 300)
}

function recordPath(runId: string, nonce: string): string {
  return join(runDir(runId), `instabox-${nonce}.json`)
}

function writeRecord(runId: string, nonce: string, record: InstaboxRecord): void {
  // Write and rename: the reaper polls this file and must never read half of it.
  const path = recordPath(runId, nonce)
  writeFileSync(path + ".tmp", JSON.stringify(record, null, 2))
  renameSync(path + ".tmp", path)
}

/**
 * Close the keep-awake terminals and archive the attempt's recorded holder threads plus any live
 * thread carrying its title prefix (a spawn whose reply was lost). Returns the failures.
 */
async function reap(runId: string, nonce: string): Promise<string[]> {
  const record = JSON.parse(readFileSync(recordPath(runId, nonce), "utf8")) as InstaboxRecord
  const problems: string[] = []
  // Best effort: archiving the holder removes the VM and its terminal with it.
  await Promise.all(Object.values(record.terminals).map((id) => bb(["terminal", "close", id, "--json"]).catch(() => {})))
  record.terminals = {}
  const ids = new Set(Object.values(record.threads))
  try {
    for (const id of await prefixedThreads(record)) ids.add(id)
  } catch (err) {
    problems.push(`cannot list threads to find unrecorded instabox holders: ${(err as Error).message}`)
  }
  for (const id of ids) {
    if (record.archived.includes(id)) continue
    try {
      await bb(["thread", "archive", id, "--json"], 2 * 60_000)
      record.archived.push(id)
    } catch (err) {
      problems.push(`could not archive instabox holder thread ${id} (its VM stays up until BB's idle sweep): ${(err as Error).message}`)
    }
  }
  if (problems.length === 0) record.released = true
  writeRecord(runId, nonce, record)
  return problems
}

/** Live (unarchived) threads whose title carries the attempt's prefix, read page by page. */
async function prefixedThreads(record: InstaboxRecord): Promise<string[]> {
  const scope = record.parent ? ["--parent-thread", record.parent] : ["--project", record.project]
  const found: string[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = (await bb(["thread", "list", ...scope, "--include-hidden", "--limit", String(PAGE), "--offset", String(page * PAGE), "--json"])) as Array<{ id: string; title?: string | null }>
    for (const row of rows) if (row.title?.startsWith(record.prefix)) found.push(row.id)
    if (rows.length < PAGE) return found
  }
  throw new Error(`more than ${MAX_PAGES * PAGE} threads to search`)
}

async function bb(args: string[], timeoutMs = 60_000): Promise<unknown> {
  let stdout: string
  try {
    ;({ stdout } = await exec(process.env.BB_CLI || "bb", args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }))
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string }
    throw new Error(`\`bb ${args.slice(0, 2).join(" ")}\` failed: ${bbError(e.stdout) ?? (e.stderr?.trim() || e.message).split("\n")[0]}`)
  }
  const failed = bbError(stdout)
  if (failed) throw new Error(`\`bb ${args.slice(0, 2).join(" ")}\` failed: ${failed}`)
  return JSON.parse(stdout)
}

/** BB's --json error shape: {"ok": false, "error": {code, message}}. */
function bbError(stdout: string | undefined): string | undefined {
  try {
    const v = JSON.parse(stdout ?? "") as { ok?: boolean; error?: { message?: string } }
    return v?.ok === false ? (v.error?.message ?? "unknown error") : undefined
  } catch {
    return undefined
  }
}

/** The CLI this code ships in: dist/cli.js when bundled, src/cli.ts from source. */
function cliEntry(): string {
  const here = fileURLToPath(import.meta.url)
  return here.endsWith(".ts") ? join(dirname(here), "..", "cli.ts") : join(dirname(here), "cli.js")
}

async function startReaper(runId: string, nonce: string): Promise<void> {
  const log = openSync(join(runDir(runId), `instabox-${nonce}-reaper.log`), "a")
  try {
    const child = spawn(process.execPath, [...process.execArgv, cliEntry(), "instabox-reap", runId, nonce], { detached: true, stdio: ["ignore", log, log] })
    await once(child, "spawn")
    child.unref()
  } finally {
    closeSync(log)
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * `omegacode instabox-reap <runId> <nonce>`: wait until the run's process is gone or 5 minutes
 * past its TTL, then archive what is left, rescanning for 10 minutes for a spawn still in flight.
 */
export async function reaperMain(runId: string | undefined, nonce: string | undefined): Promise<void> {
  if (!runId || !nonce || !existsSync(recordPath(runId, nonce))) throw new Error(`instabox-reap: no instabox record for run ${runId} attempt ${nonce}`)
  const read = () => JSON.parse(readFileSync(recordPath(runId, nonce), "utf8")) as InstaboxRecord
  for (let record = read(); ; record = read()) {
    if (record.released) return
    if (!alive(record.pid) || Date.now() > record.deadline + REAP_GRACE_MS) break
    await sleep(POLL_MS)
  }
  const until = Date.now() + RESCAN_MS
  let problems: string[] = []
  for (;;) {
    problems = await reap(runId, nonce).catch((err: Error) => [err.message])
    if (Date.now() >= until) break
    await sleep(RESCAN_EVERY_MS)
  }
  if (problems.length === 0) return
  const events = new FileEventSink(runId)
  for (const problem of problems) {
    console.error(`instabox reaper: ${problem}`)
    events.emit({ type: "log", message: `instabox reaper: ${problem}` })
  }
  await events.close()
  process.exitCode = 1
}
