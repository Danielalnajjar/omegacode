// Instabox machines: an `instabox-N` name in meta.machines is a BB thread VM this run creates,
// reaches like any named machine (ADR 0003) over Tailscale SSH, or through BB terminals from a run
// that is itself inside a thread VM, and releases when it ends. Each VM
// belongs to one hidden holder thread on BB's boat-thread-vm-worktree provider, as Crew creates
// them, and is released by archiving that thread. Every holder id goes to the attempt's record
// file at once, and a detached reaper archives what is left when the run's process is gone or has
// outlived its TTL, so a killed run does not leave a VM billing.

import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import type { ProviderId } from "../dsl/types.js"
import { isThreadVm } from "../runtime/bb-origin.js"
import { FileEventSink } from "../runtime/event-sink.js"
import { ensureRunDir, runDir } from "../runtime/journal.js"
import { BbOutage, isBbOutage, throughBbOutage } from "../worker/bb-outage.js"
import { loadMachineTable, MachineError, THREAD_VM, type MachineEntry, type MachineSources } from "./machines.js"

const exec = promisify(execFile)
const NAME = /^instabox-[1-9][0-9]{0,2}$/i
const MAX_TTL_MS = 24 * 3_600_000
/**
 * When a VM still being created is given up. The slowest of 110 that came up took 563 s, and the
 * thread-VM controller ends its own wait for InstaBox after 600 s and then reports the failure.
 */
export const READY_TIMEOUT_MS = 12 * 60_000
const POLL_MS = 2_000
/** How long BB may take to remove a lost VM; no replacement starts before it is gone. */
const GONE_TIMEOUT_MS = 15 * 60_000
/** A live run past its TTL keeps its VMs this long: salvage collection takes up to 2 minutes. */
const REAP_GRACE_MS = 5 * 60_000
/**
 * How long a VM stays awake after its run last renewed it. A run and its reaper that are both gone (their machine
 * restarted) then leave no VM awake for the rest of the TTL. BB outages are much shorter.
 */
const AWAKE_SECONDS = 30 * 60
export const RENEW_EVERY_MS = 5 * 60_000
/** After the run is gone, a holder spawn it had in flight may still appear for this long. */
const RESCAN_MS = 10 * 60_000
const RESCAN_EVERY_MS = 30_000
/** How long a spawn BB gave no answer to may take to show its holder thread, before the name is created again. */
const UNANSWERED_MS = 60_000
const PAGE = 200
const MAX_PAGES = 50

/** The thread-vm provider's machine sizes: 2c/4G, 4c/8G, 8c/16G and 16c/32G (xlarge: Team only). */
export const INSTABOX_SIZES = ["small", "default", "large", "xlarge"] as const
export type InstaboxSize = (typeof INSTABOX_SIZES)[number]

/** What the run is allowed to create; set only by CLI flags, never by the environment. */
export interface InstaboxOptions {
  max?: number
  ttlMs?: number
  /** BB project for the holder threads; default: the `bb status --json` project. */
  project?: string
}

/** The holder thread's provider and model (BB needs a model for a thread VM). Its turn only gives the thread work; per-route checks decide sign-in. */
export interface HolderRoute {
  provider: Extract<ProviderId, "codex" | "claude-code">
  model: string
}

interface InstaboxRecord {
  pid: number
  deadline: number
  project: string
  /** Title prefix of every holder thread this attempt spawns. */
  prefix: string
  /** Thread a holder is parented to, when the run is inside one. */
  parent?: string
  /** Names whose creation was asked for and not refused; the attempt is released only when each has an archived holder. */
  names: string[]
  /** Declared name -> holder thread id, written as soon as each spawn returns. */
  threads: Record<string, string>
  /** Declared name -> requested size; null: the project's default size. */
  sizes: Record<string, InstaboxSize | null>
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

/**
 * meta.instaboxSizes keyed by normalized name. Throws, before anything is created, on a name
 * meta.machines does not declare as an instabox or a size the provider does not offer.
 */
export function instaboxSizes(machines: string[], raw: Record<string, string> | undefined): Record<string, InstaboxSize> {
  const declared = new Set(machines.filter(isInstaboxName).map((n) => n.trim().toLowerCase()))
  const sizes: Record<string, InstaboxSize> = {}
  for (const [key, value] of Object.entries(raw ?? {})) {
    const name = key.trim().toLowerCase()
    if (!declared.has(name)) throw new MachineError(`meta.instaboxSizes names ${key.trim()}, which meta.machines does not declare as an instabox`)
    if (!(INSTABOX_SIZES as readonly string[]).includes(value)) {
      throw new MachineError(`meta.instaboxSizes["${key.trim()}"] is ${JSON.stringify(value)}; it must be one of ${INSTABOX_SIZES.join(", ")}`)
    }
    if (sizes[name] !== undefined && sizes[name] !== value) throw new MachineError(`meta.instaboxSizes gives ${name} two sizes`)
    sizes[name] = value as InstaboxSize
  }
  return sizes
}

/** The declared instabox names. Throws, before anything is created, unless the run allows them all. */
export function instaboxNames(machines: string[], o: InstaboxOptions = {}): string[] {
  const names = [...new Set(machines.filter(isInstaboxName).map((n) => n.trim().toLowerCase()))]
  if (names.length === 0) return names
  // Only a top-level run creates VMs: not an agent's nested run or a remote turn.
  if (process.env.OMEGACODE_BB_ORIGIN !== undefined || process.env.OMEGACODE_REMOTE_RUNNER || process.env.OMEGACODE_CHILD) {
    throw new MachineError(`meta.machines declares ${names.join(", ")}; only a top-level run can create thread VMs, not a nested run or a remote turn`)
  }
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
  private started?: Promise<string[] | undefined>
  private project?: Promise<string>
  private readonly checks: Promise<void>[] = []
  /** Declared name -> the timer that renews its keep-awake terminal. */
  private readonly renewals = new Map<string, NodeJS.Timeout>()
  /** Names whose last spawn BB neither accepted nor refused: it may have a holder nobody recorded. */
  private readonly unanswered = new Set<string>()

  /** sizes: meta.instaboxSizes from instaboxSizes(); log: one line per VM created, for the run's events. */
  constructor(
    private readonly runId: string,
    private readonly o: InstaboxOptions,
    private readonly sizes: Record<string, InstaboxSize> = {},
    private readonly log: (message: string) => void = () => {},
  ) {}

  /**
   * Check that these names' VMs may be created, and add them to the attempt's one record, before any
   * is. `deadline`: the run's TTL, armed by the caller before this starts. A resume calls this once
   * per name as agents need them. A refusal here is about the project, so no other VM would do better.
   */
  async admit(names: string[], sources: MachineSources, deadline: number, signal: AbortSignal): Promise<void> {
    const projectP = this.project ??= this.resolveProject(signal)
    // xlarge needs an admitted Team release: the provider's read-only availability check refuses
    // it before any holder thread is spawned. Only the names created now are checked, so a resume
    // that replays an xlarge VM's agents does not ask. The check is registered before the first
    // await, so a concurrent admit of another name waits for it too and spawns nothing on refusal.
    const xlarge = names.filter((name) => this.sizes[name] === "xlarge")
    // A project lookup failure is reported by `await projectP` below, not by this check.
    if (xlarge.length > 0) this.checks.push(projectP.then((project) => this.checkAvailable(project, "xlarge", xlarge, signal), () => {}))
    const project = await projectP
    await Promise.all(this.checks)
    this.started ??= this.start(project, sources, deadline, signal)
    await this.started
    for (const name of names) this.record!.sizes[name] = this.sizes[name] ?? null
    writeRecord(this.runId, this.nonce, this.record!)
  }

  private async resolveProject(signal: AbortSignal): Promise<string> {
    const project = this.o.project ?? ((await bbWaiting(["status", "--json"], signal)) as { project?: { id?: string } })?.project?.id
    if (!project) throw new MachineError("instabox machines need a BB project: pass --instabox-project or run inside a BB project")
    return project
  }

  /** Write the attempt's record and start its reaper; returns the providers the VMs get. */
  private async start(project: string, sources: MachineSources, deadline: number, signal: AbortSignal): Promise<string[] | undefined> {
    ensureRunDir(this.runId)
    // The VMs get the providers the machine table lists for thread VMs.
    const providers = loadMachineTable(sources.tablePath()).find((e) => e.hostId === THREAD_VM)?.providers
    const parent = process.env.BB_THREAD_ID || undefined
    this.record = { pid: process.pid, deadline, project, prefix: `omegacode-${this.runId}-${this.nonce}-`, ...(parent ? { parent } : {}), names: [], sizes: {}, threads: {}, terminals: {}, archived: [] }
    writeRecord(this.runId, this.nonce, this.record)
    await startReaper(this.runId, this.nonce)
    return providers
  }

  private async checkAvailable(project: string, size: InstaboxSize, names: string[], signal: AbortSignal): Promise<void> {
    ensureRunDir(this.runId)
    const input = join(runDir(this.runId), `instabox-${this.nonce}-${names[0]}-availability.json`)
    writeFileSync(input, JSON.stringify({ projectId: project, size }))
    let answer: { available?: boolean; reason?: string | null }
    try {
      answer = (await bbWaiting(["plugin", "rpc", "call", "thread-vm", "availability", "--input-file", input, "--json"], signal)) as typeof answer
    } catch (err) {
      throw new MachineError(`cannot check that project ${project} can create size ${size} for ${names.join(", ")}: ${(err as Error).message}`)
    } finally {
      rmSync(input, { force: true })
    }
    if (answer?.available !== true) {
      throw new MachineError(`${names.join(", ")} ${names.length === 1 ? "asks" : "ask"} for size ${size}, which project ${project} cannot create: ${answer?.reason ?? "the thread-vm availability check gave no reason"}`)
    }
  }

  /** Create, wake-lock and reach an admitted name's thread VM; returns its machine-table entry, labelled with the name. */
  async create(name: string, holder: HolderRoute, signal: AbortSignal, readyMs = READY_TIMEOUT_MS): Promise<MachineEntry> {
    const record = this.record!
    const providers = await this.started
    const size = this.sizes[name]
    record.names.push(name)
    writeRecord(this.runId, this.nonce, record)
    const spawned = (await bb([
      "thread", "spawn", "--project", record.project, "--environment-provider", "boat-thread-vm-worktree",
      ...(size ? ["--machine-inputs", JSON.stringify({ size })] : []),
      "--title", record.prefix + name, "--visibility", "hidden", "--parent-notifications", "off",
      ...(record.parent ? ["--parent-self"] : []),
      "--provider", holder.provider, "--model", holder.model,
      "--prompt", "Reply with the single word OK.", "--json",
    ], signal, 5 * 60_000).catch((err: unknown) => {
      if (err instanceof BbRefusal) this.forget(name)
      else this.unanswered.add(name)
      throw err
    })) as { id?: string }
    if (typeof spawned?.id !== "string") throw new Error("bb thread spawn returned no thread id")
    const threadId = spawned.id
    record.threads[name] = threadId
    writeRecord(this.runId, this.nonce, record)
    signal.throwIfAborted()
    // Ready: the VM's environment is up. The holder's turn is not a sign-in verdict; the per-route
    // checks on the VM decide that, so a failed turn is only reported.
    const until = Date.now() + readyMs
    let hostId: string | undefined
    for (;;) {
      const shown = (await bbWaiting(["thread", "show", threadId, "--json"], signal)) as ThreadShow
      const env = shown.environment
      if (shown.thread?.archivedAt) throw new Error(`holder thread ${threadId} was archived`)
      if (env?.status === "error" || env?.status === "destroyed") throw new Error(`thread VM of ${threadId} is ${env.status}${env.statusMessage ? `: ${env.statusMessage}` : ""}`)
      if (!env && shown.thread?.status === "error") throw new Error(`thread VM of ${threadId} was not created: ${await provisioningError(threadId, signal) ?? failureText(shown)}`)
      if (env?.status === "ready" && env.hostId) {
        if (shown.thread?.status === "error") process.stderr.write(`omegacode: instabox ${name}: the holder thread's ${holder.provider} turn failed (${failureText(shown)}); the per-route sign-in checks decide whether agents can run there\n`)
        hostId = env.hostId
        break
      }
      if (Date.now() > until) throw new Error(`thread VM of ${threadId} was not ready within ${Math.round(readyMs / 1000)} s`)
      await sleep(POLL_MS, undefined, { signal })
    }
    signal.throwIfAborted()
    record.terminals[name] = await this.keepAwake(hostId, record.deadline, (args) => bbWaiting(args, signal))
    writeRecord(this.runId, this.nonce, record)
    const renew = async () => {
      if (Date.now() > record.deadline + REAP_GRACE_MS) return this.stopRenewing(name)
      const renewed = await bb(["terminal", "send", record.terminals[name]!, "--text", "renew", "--enter", "--json"]).then(() => true, () => false)
      if (renewed || this.renewals.get(name) !== renewal) return
      // The terminal ended while this machine slept or could not reach BB.
      const terminalId = await this.keepAwake(hostId, record.deadline, bb)
      if (this.renewals.get(name) !== renewal) return
      record.terminals[name] = terminalId
      writeRecord(this.runId, this.nonce, record)
    }
    // A failed renewal is made up for by the next one.
    const renewal = setInterval(() => void renew().catch(() => {}), RENEW_EVERY_MS).unref()
    this.renewals.set(name, renewal)
    signal.throwIfAborted()
    const route = await this.route(hostId, signal)
    this.log(`instabox ${name}: thread VM ${hostId} (holder ${threadId}), ${size ? `size ${size}` : "the project's default size"}`)
    return { hostId, label: name, bbThreadId: threadId, ...route, ...(providers ? { providers } : {}) }
  }

  /**
   * How the run reaches a VM. The tailnet admits members, not other thread VMs, to a thread VM, so
   * a run inside one goes through BB terminals (relay.ts); any other run uses Tailscale SSH, which
   * reaches the guest's login user at its tailnet DNS name.
   */
  private async route(hostId: string, signal: AbortSignal): Promise<{ ssh: string; sshCommand: string[] }> {
    if (isThreadVm()) return { ssh: hostId, sshCommand: [process.execPath, ...process.execArgv, cliEntry(), "remote-relay"] }
    const term = (await bbWaiting(["terminal", "run", "--machine", hostId, "--json", "--", "sh", "-c", "id -un && tailscale status --json --peers=false"], signal)) as { exitCode?: number; output?: string | null }
    const output = String(term.output ?? "").replace(/\r/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim()
    const [user, ...rest] = output.split("\n")
    let dns: string | undefined
    try {
      dns = (JSON.parse(rest.join("\n")) as { Self?: { DNSName?: string } }).Self?.DNSName?.replace(/\.$/, "")
    } catch {
      // reported below
    }
    if (term.exitCode !== 0 || !user || !dns) throw new Error(`cannot read the Tailscale name of ${hostId}: ${output.split("\n")[0] ?? ""}`)
    return { ssh: `${user.trim()}@${dns}`, sshCommand: ["tailscale", "ssh"] }
  }

  /**
   * Open the machine terminal that keeps the VM's idle sweep from suspending it. It ends when nothing renews it, and at
   * the latest at the reaper's grace after the TTL, so salvage after a TTL stop runs on an awake VM.
   */
  private async keepAwake(hostId: string, deadline: number, call: (args: string[]) => Promise<unknown>): Promise<string> {
    const seconds = Math.max(1, Math.ceil((deadline + REAP_GRACE_MS - Date.now()) / 1000))
    const command = `timeout --foreground ${seconds} bash -c 'while read -rt ${AWAKE_SECONDS}; do :; done'`
    const terminal = (await call(["terminal", "create", "--machine", hostId, "--title", `omegacode ${this.runId} keep-awake`, "--command", command, "--json"])) as { id?: string; terminalId?: string }
    const terminalId = terminal?.terminalId ?? terminal?.id
    if (!terminalId) throw new Error(`bb terminal create on ${hostId} returned no terminal id`)
    return terminalId
  }

  /**
   * Have BB resume a name's suspended VM, whose disk it kept, by giving the holder thread a turn: BB refuses
   * `bb machine resume` to a machine. Resolves once BB has the message. The turn also keeps the idle sweep off the VM
   * for 15 minutes, in which a renewal opens the keep-awake terminal again.
   */
  async wake(name: string, signal: AbortSignal): Promise<void> {
    await bbWaiting(["thread", "tell", this.record!.threads[name]!, "This message only wakes this machine. Do nothing, send no message to any thread, and reply here with the single word OK.", "--json"], signal)
  }

  private stopRenewing(name: string): void {
    clearInterval(this.renewals.get(name))
    this.renewals.delete(name)
  }

  /** Archive the holder of a name's VM, which makes BB remove the VM; returns the holder's thread id. */
  async abandon(name: string, signal: AbortSignal): Promise<string | undefined> {
    const record = this.record!
    // A spawn whose answer was lost left a holder only its title names.
    for (const until = Date.now() + UNANSWERED_MS; !record.threads[name]; await sleep(POLL_MS, undefined, { signal })) {
      const [found] = await throughBbOutage(() => titledThreads(record, (title) => title === record.prefix + name), signal)
      if (found) record.threads[name] = found.id
      else if (!this.unanswered.has(name) || Date.now() > until) break
    }
    this.unanswered.delete(name)
    const threadId = record.threads[name]
    if (!threadId) return undefined
    this.stopRenewing(name)
    await bbWaiting(["thread", "archive", threadId, "--json"], signal, 2 * 60_000)
    if (!record.archived.includes(threadId)) record.archived.push(threadId)
    writeRecord(this.runId, this.nonce, record)
    return threadId
  }

  /**
   * Abandon a name's lost or failed VM and wait until BB has removed it, so its agents cannot run on
   * beside their replacements. `create` can then create the name again, within the same limits.
   */
  async retire(name: string, signal: AbortSignal): Promise<void> {
    const record = this.record!
    const threadId = await this.abandon(name, signal)
    if (!threadId) return
    const until = Date.now() + GONE_TIMEOUT_MS
    for (;;) {
      // One failed read proves nothing either way: keep asking until the time is up.
      const shown = (await bb(["thread", "show", threadId, "--json"], signal).catch(() => undefined)) as ThreadShow | undefined
      // BB drops the environment of a VM that never came up, so no agent can be on it.
      if (shown && (!shown.environment || shown.environment.hostLifecycle === "removed")) break
      if (Date.now() > until) throw new Error(`the thread VM of ${threadId} was still ${shown?.environment?.hostLifecycle ?? "of unknown state"} ${GONE_TIMEOUT_MS / 60_000} minutes after it was given up`)
      await sleep(POLL_MS, undefined, { signal })
    }
    this.forget(name)
  }

  /** Drop a name that has no VM, so nothing waits for one to be released. */
  private forget(name: string): void {
    const record = this.record!
    record.names = record.names.filter((other) => other !== name)
    delete record.threads[name]
    delete record.terminals[name]
    writeRecord(this.runId, this.nonce, record)
  }

  /** Archive every holder thread this attempt created; returns what could not be released. */
  async release(): Promise<string[]> {
    if (!this.record) return []
    for (const name of [...this.renewals.keys()]) this.stopRenewing(name)
    this.record = undefined
    return reap(this.runId, this.nonce).catch((err: Error) => [`cannot release this run's instaboxes: ${err.message}`])
  }
}

interface ThreadShow {
  thread?: { status?: string; archivedAt?: number | null; runtime?: { failure?: unknown }; failedTurn?: unknown }
  environment?: { hostId?: string; status?: string; statusMessage?: string | null; hostLifecycle?: string } | null
}

function failureText(shown: ThreadShow): string {
  const failure = shown.thread?.failedTurn ?? shown.thread?.runtime?.failure
  if (!failure) return "no failure detail; see the holder thread"
  const message = (failure as { message?: unknown; error?: { message?: unknown } }).message ?? (failure as { error?: { message?: unknown } }).error?.message
  return typeof message === "string" ? message.split("\n")[0]! : JSON.stringify(failure).slice(0, 300)
}

/** Why BB could not bring a holder's VM up, from its event log: `thread show` says only "provisioning". */
async function provisioningError(threadId: string, signal: AbortSignal): Promise<string | undefined> {
  const events = (await bb(["thread", "log", threadId, "--all", "--json"], signal).catch(() => [])) as Array<{ type?: string; data?: { message?: string; detail?: string } }>
  const error = events.findLast((e) => e.type === "system/error")?.data
  return (error?.detail || error?.message)?.trim().replace(/\s*\n\s*/g, " ").slice(0, 500)
}

/**
 * Release the VMs a run that has ended left up, a killed one's included, without waiting for its
 * reaper; returns those still up, whose reaper goes on trying.
 */
export async function releaseLeftInstaboxes(runId: string): Promise<string[]> {
  const left: string[] = []
  for (const file of readdirSync(runDir(runId))) {
    const nonce = /^instabox-([0-9a-f]{6})\.json$/.exec(file)?.[1]
    if (!nonce) continue
    const read = () => JSON.parse(readFileSync(recordPath(runId, nonce), "utf8")) as InstaboxRecord
    if (read().released) continue
    const problems = await reap(runId, nonce)
    if (!read().released) left.push(...(problems.length > 0 ? problems : ["a thread VM's creation was still in flight"]))
  }
  return left
}

function recordPath(runId: string, nonce: string): string {
  return join(runDir(runId), `instabox-${nonce}.json`)
}

function writeRecord(runId: string, nonce: string, record: InstaboxRecord): void {
  // Write and rename: the reaper polls this file and must never read half of it. The run and the
  // reaper can both write it, so each process has its own temp file.
  const path = recordPath(runId, nonce)
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(record, null, 2))
  renameSync(tmp, path)
}

/**
 * Close the keep-awake terminals and archive the attempt's recorded holder threads plus any live
 * thread carrying its title prefix (a spawn whose reply was lost). Returns the failures.
 */
async function reap(runId: string, nonce: string): Promise<string[]> {
  const record = JSON.parse(readFileSync(recordPath(runId, nonce), "utf8")) as InstaboxRecord
  const problems: string[] = []
  // Best effort: archiving the holder removes the VM and its terminal with it. One that did not
  // close stays recorded for the reaper's next pass.
  await Promise.all(Object.entries(record.terminals).map(([name, id]) => bb(["terminal", "close", id, "--json"]).then(() => { delete record.terminals[name] }, () => {})))
  const ids = new Set(Object.values(record.threads))
  try {
    for (const { id, title } of await titledThreads(record, (title) => title.startsWith(record.prefix))) {
      ids.add(id)
      record.threads[title.slice(record.prefix.length)] ??= id
    }
  } catch (err) {
    problems.push(`cannot list threads to find unrecorded instabox holders: ${(err as Error).message}`)
  }
  for (const id of ids) {
    if (record.archived.includes(id)) continue
    try {
      await bb(["thread", "archive", id, "--json"], undefined, 2 * 60_000)
      record.archived.push(id)
    } catch (err) {
      problems.push(`could not archive instabox holder thread ${id} (its VM stays up until BB's idle sweep): ${(err as Error).message}`)
    }
  }
  // A name with no recorded holder may still have a spawn in flight that BB has not listed yet:
  // stay unreleased so the reaper keeps rescanning after the run exits.
  const complete = record.names.every((name) => record.threads[name] !== undefined && record.archived.includes(record.threads[name]!))
  if (problems.length === 0 && complete) record.released = true
  writeRecord(runId, nonce, record)
  return problems
}

/** The attempt's live (unarchived) threads whose title matches, read page by page. */
async function titledThreads(record: InstaboxRecord, matches: (title: string) => boolean): Promise<Array<{ id: string; title: string }>> {
  const scope = record.parent ? ["--parent-thread", record.parent] : ["--project", record.project]
  const found: Array<{ id: string; title: string }> = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = (await bb(["thread", "list", ...scope, "--include-hidden", "--limit", String(PAGE), "--offset", String(page * PAGE), "--json"])) as Array<{ id: string; title?: string | null }>
    for (const row of rows) if (row.title && matches(row.title)) found.push({ id: row.id, title: row.title })
    if (rows.length < PAGE) return found
  }
  throw new Error(`more than ${MAX_PAGES * PAGE} threads to search`)
}

/** BB answered a call with an error of its own, so it did not carry it out. */
class BbRefusal extends Error {}

/**
 * Where BB's server is now, from the machine's BB daemon. The address a run inherits in
 * BB_SERVER_URL is a port that daemon opened, and a restarted daemon opens another one, so a run
 * or reaper older than the restart is refused there for good. The daemon's own port stays.
 */
async function currentServer(): Promise<string | undefined> {
  const port = process.env.BB_HOST_DAEMON_PORT
  if (!port) return undefined
  try {
    const status = (await (await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(5_000) })).json()) as { serverUrl?: unknown }
    return typeof status.serverUrl === "string" ? status.serverUrl : undefined
  } catch {
    return undefined
  }
}

async function bb(args: string[], signal?: AbortSignal, timeoutMs = 60_000): Promise<unknown> {
  const call = (env?: NodeJS.ProcessEnv) => exec(process.env.BB_CLI || "bb", args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal, env })
  let stdout: string
  try {
    ;({ stdout } = await call().catch(async (err: { stderr?: string }) => {
      // A refused connection carried nothing, so the call, a spawn too, can be made again.
      const server = /\bCannot connect to BB server\b.*\bECONNREFUSED\b/s.test(err.stderr ?? "") ? await currentServer() : undefined
      if (!server) throw err
      return call({ ...process.env, BB_SERVER_URL: server })
    }))
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string }
    const refusal = bbError(e.stdout)
    const message = `\`bb ${args.slice(0, 2).join(" ")}\` failed: ${refusal ?? (e.stderr?.trim() || e.message).split("\n")[0]}`
    throw isBbOutage(e.stdout, e.stderr) ? new BbOutage(message) : refusal ? new BbRefusal(message) : new Error(message)
  }
  const failed = bbError(stdout)
  if (failed) throw new BbRefusal(`\`bb ${args.slice(0, 2).join(" ")}\` failed: ${failed}`)
  return JSON.parse(stdout)
}

/**
 * A call that waits for BB to come back, for what a run needs while it creates a VM. Not for
 * `thread spawn`: BB may have taken a spawn whose answer was lost, and a second one is a second VM.
 */
function bbWaiting(args: string[], signal: AbortSignal, timeoutMs?: number): Promise<unknown> {
  return throughBbOutage(() => bb(args, signal, timeoutMs), signal)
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

export function alive(pid: number): boolean {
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
    if ((problems.length === 0 && read().released) || Date.now() >= until) break
    await sleep(RESCAN_EVERY_MS)
  }
  if (problems.length === 0) {
    // A spawn that has shown no holder by now left none.
    const record = read()
    if (!record.released) writeRecord(runId, nonce, { ...record, released: true })
    return
  }
  const events = new FileEventSink(runId)
  for (const problem of problems) {
    console.error(`instabox reaper: ${problem}`)
    events.emit({ type: "log", message: `instabox reaper: ${problem}` })
  }
  await events.close()
  process.exitCode = 1
}
