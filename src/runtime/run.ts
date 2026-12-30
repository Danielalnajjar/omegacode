// The orchestrator: read a workflow file, lint, set up the journal + event sink, build the runtime,
// run the sandbox, write the result. One process per run (foreground or detached by the CLI).

import { createHash, randomBytes } from "node:crypto"
import { linkSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { totalmem } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { DEFAULTS, type Effort, type ProviderId, type RunDefaults, type Sandbox } from "../dsl/types.js"
import { BbOutage, isBbOutage, throughBbOutage } from "../worker/bb-outage.js"
import { DefaultWorkerFactory } from "../worker/factory.js"
import { MUSE_DEFAULT_STALL_TIMEOUT_MS } from "../worker/muse.js"
import { clearRequests, skipRequests, stopRequested } from "./skip.js"
import { providerHeld } from "./provider-gate.js"
import { runGate } from "./bb-origin.js"
import { type EventListener, FileEventSink } from "./event-sink.js"
import type { AgentState, RunErrorCode } from "./events.js"
import { determinismLint, KEY_VERSION } from "./keys.js"
import {
  checkResumePreconditions,
  ensureRunDir,
  Journal,
  JournalNotFoundError,
  listRunIds,
  type LoadedJournal,
  ResumePreconditionError,
  runDir,
  writeResult,
} from "./journal.js"
import { checkProviderModelPair, checkSpecEnum, Runtime, type StartCriticalAgent } from "./primitives.js"
import { compileWorkflowBody, parseWorkflow } from "./sandbox.js"
import { TerminalRenderer } from "./progress.js"
import { runInSandbox } from "./sandbox.js"
import { countAgentStates, describeRefusals, isValidRunId, STALE_MS, type AgentCounts, type LostAgent, type Refusal } from "./run-store.js"
import { resolveRunModes } from "./run-modes.js"
import { answersHello, ANSWER_WAIT_MS, planMachines } from "../remote/agent.js"
import { buildArchive } from "../remote/build.js"
import { sshTransport, type RemoteTransport } from "../remote/client.js"
import { defaultMachineSources, MachineError, type MachinePlan, type MachineSources, type RemoteMachine } from "../remote/machines.js"
import { alive, INSTABOX_SIZES, instaboxNames, Instaboxes, instaboxSizes, isInstaboxName, type HolderRoute, type InstaboxOptions, type InstaboxSize } from "../remote/instabox.js"
import { openMemoryLedger, type MemoryLedger } from "./memory-ledger.js"
import { launchProblem, readLocalPlace, threadTemplate, type LocalPlace } from "./launchability.js"

const LOST_GRACE_MS = 60_000
const LOST_POLL_MS = 2_000
/** How long a VM may stay suspended after the run first had BB resume it, before it counts as lost. */
const WAKE_LIMIT_MS = 15 * 60_000
const WAKE_RETRY_MS = 5 * 60_000

export interface RunOverrides {
  provider?: ProviderId
  model?: string
  effort?: Effort
  sandbox?: Sandbox
  cwd?: string
  concurrency?: number
  agentTimeoutMs?: number
  budget?: number | null
  /** Forwarded to the Claude worker when provider === "claude-code". */
  claudeModel?: string
  /** Path to the claude-code executable (forwarded to the Claude worker). */
  pathToClaudeCodeExecutable?: string
  /** Binary overrides for subprocess workers (programmatic equivalent of their *_BIN env vars). */
  opencodeBin?: string
  piBin?: string
  museBin?: string
  grokBin?: string
  cursorAcpBin?: string
  antigravityBin?: string
  /** Bound concurrent Codex thread initialization without reducing model-turn concurrency. */
  codexThreadStartConcurrency?: number
}

export interface RunOptions {
  file: string
  args?: unknown
  overrides?: RunOverrides
  /** Preallocated run id for an internal detached child. Mutually exclusive with resumeRunId. */
  runId?: string
  resumeRunId?: string
  fake?: boolean
  /** Suppress the terminal renderer (still writes events.jsonl). */
  quiet?: boolean
  /** Extra event listener (e.g. an embedded UI). */
  onEvent?: EventListener
  /** Called once with the runId as soon as the run dir exists (e.g. to print the viewer URL). */
  onStart?: (runId: string) => void
  /** Abort the run programmatically (embedders/tests) — same path as Ctrl-C (SIGINT/SIGTERM). */
  signal?: AbortSignal
  /** Hard ceiling on total workflow execution time (forwarded to the sandbox). Default: unbounded. */
  execTimeoutMs?: number
  /** How remote agents are reached (default: ssh). Tests substitute a local process. */
  remoteTransport?: RemoteTransport
  /** How long a VM the run created may take to answer again before it is replaced (default 60 s). */
  lostGraceMs?: number
  /** How long a VM the run created may stay suspended once the run has BB resume it, before it is replaced (default 15 minutes). */
  wakeLimitMs?: number
  /** How long a VM the run creates may take to come up before it is replaced (default 12 minutes). */
  instaboxReadyMs?: number
  /** Where machine names resolve (default: Crew's table and the live `bb machine list`). */
  machineSources?: MachineSources
  /** Allows instabox-N machine names: thread VMs this run creates and deletes (CLI flags only). */
  instabox?: InstaboxOptions
  /** false: skip the per-route sign-in check, for embedders whose providers are scripted. */
  signinChecks?: boolean
}

export interface RunOutcome {
  runId: string
  result: unknown
  status: "completed" | "incomplete" | "failed" | "interrupted"
  agentCounts: AgentCounts
  /** The agent() calls turned down before any worker started; `agentCounts.failed` includes them. */
  refused: Refusal[]
  /** The agents that started and failed; `agentCounts.failed` counts these and the refused ones. */
  lost: LostAgent[]
  error?: string
  errorCode?: RunErrorCode
}

/** How often a live run refreshes its heartbeat file (see the deadman switch below). */
const HEARTBEAT_MS = 5000
/** How often a live run looks for `omegacode skip` and `omegacode stop` requests. */
const REQUEST_POLL_MS = 1000
/** Over 3x the slowest observed healthy generation's first provider event (75s). */
const STARTUP_STALL_MS = 5 * 60_000
const CRITICAL_STARTUP_FAILURE = "Startup blocked: no start-critical agent reached authenticated provider work."

/** The other live process that beats this heartbeat file, if any. */
function beatingPid(heartbeatFile: string): number | undefined {
  try {
    const pid = Number(readFileSync(heartbeatFile, "utf8"))
    const beating = Date.now() - statSync(heartbeatFile).mtimeMs <= STALE_MS
    return beating && Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid) ? pid : undefined
  } catch {
    return undefined
  }
}

function readLockPid(lockFile: string): number | undefined {
  try {
    const pid = Number(readFileSync(lockFile, "utf8").trim())
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/**
 * Atomically claim the run directory so two concurrent `--resume` calls cannot both pass the
 * heartbeat check before either writes `.heartbeat`. Returns a release callback that removes
 * the lock only if this process still owns it.
 */
async function acquireRunLock(runId: string): Promise<() => void> {
  const dir = runDir(runId)
  const lockFile = join(dir, ".run.lock")
  const heartbeatFile = join(dir, ".heartbeat")
  const token = `${process.pid}\n`
  const busy = (pid: number | undefined) => new ResumePreconditionError(
    pid !== undefined
      ? `cannot resume: run ${runId} is still running in process ${pid}. Wait for it with \`omegacode wait ${runId}\`, or stop it first.`
      : `cannot resume: run ${runId} is already starting in another process. Wait for it with \`omegacode wait ${runId}\`, or stop it first.`,
  )
  const liveBeat = beatingPid(heartbeatFile)
  if (liveBeat !== undefined) throw busy(liveBeat)

  for (let attempt = 0; attempt < 5; attempt++) {
    const tmp = join(dir, `.run.lock.${process.pid}.${randomBytes(4).toString("hex")}`)
    writeFileSync(tmp, token, { mode: 0o600 })
    let linked = false
    try {
      linkSync(tmp, lockFile)
      linked = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
    } finally {
      try { unlinkSync(tmp) } catch { /* best effort */ }
    }
    if (linked) {
      const release = () => {
        try {
          if (readFileSync(lockFile, "utf8") === token) unlinkSync(lockFile)
        } catch {
          // already gone or unreadable
        }
      }
      // Re-check heartbeat after acquiring the lock in case an older process beat without a lockfile.
      const racedBeat = beatingPid(heartbeatFile)
      if (racedBeat !== undefined) {
        release()
        throw busy(racedBeat)
      }
      return release
    }

    const holder = readLockPid(lockFile)
    if (holder !== undefined && holder !== process.pid && alive(holder)) throw busy(holder)
    // Same-PID lock means another concurrent runWorkflow() in this process already owns runId.
    if (holder === process.pid) throw busy(holder)
    // Dead or malformed lock left by SIGKILL: serialize reclamation per stale holder PID so two
    // simultaneous resumers cannot unlink each other's newly acquired lock.
    const reclaimFile = join(dir, `.run.lock.reclaim.${holder ?? "corrupt"}`)
    let reclaiming = false
    try {
      writeFileSync(reclaimFile, token, { flag: "wx", mode: 0o600 })
      reclaiming = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      const reclaimer = readLockPid(reclaimFile)
      if (reclaimer !== undefined && reclaimer !== process.pid && !alive(reclaimer)) {
        try { unlinkSync(reclaimFile) } catch { /* another resumer beat us */ }
      }
    }
    if (reclaiming) {
      try {
        const current = readLockPid(lockFile)
        if (current === holder) {
          try { unlinkSync(lockFile) } catch { /* already removed */ }
        }
      } finally {
        try { unlinkSync(reclaimFile) } catch { /* best effort */ }
      }
    } else {
      await delay(50)
    }
  }
  throw busy(readLockPid(lockFile) ?? beatingPid(heartbeatFile))
}

export async function runWorkflow(opts: RunOptions): Promise<RunOutcome> {
  if (opts.runId && opts.resumeRunId) throw new Error("runId and resumeRunId are mutually exclusive")
  if (opts.runId && !isValidRunId(opts.runId)) throw new Error(`invalid runId: ${opts.runId}`)
  if (opts.resumeRunId && !isValidRunId(opts.resumeRunId)) throw new Error(`invalid resumeRunId: ${opts.resumeRunId}`)
  const runId = opts.resumeRunId ?? opts.runId ?? newRunId()
  const filePath = resolve(opts.file)
  let source: string
  let fileHash: string
  let parsed: ReturnType<typeof parseWorkflow>
  let defaults: RunDefaults
  let machines: MachinePlan
  let boxes: string[]
  let sizes: Record<string, InstaboxSize>
  let holder: HolderRoute | undefined
  const sources = opts.machineSources ?? defaultMachineSources
  const remoteTransport = opts.remoteTransport ?? sshTransport
  try {
    source = readFileSync(filePath, "utf8")
    fileHash = sha256(source)

    const findings = determinismLint(source)
    if (findings.length > 0) {
      throw new Error(
        "determinism lint failed: " + findings.map((f) => `${f.token} → use ${f.use}`).join("; "),
      )
    }

    parsed = parseWorkflow(source)
    defaults = resolveDefaults(parsed.meta, opts)
    // Every declared machine is checked before any agent starts (ADR 0003), on resume as well.
    // Instabox names are refused here unless allowed; their VMs are created once the run has started.
    const declared = parsed.meta.machines ?? []
    sizes = instaboxSizes(declared, parsed.meta.instaboxSizes)
    boxes = instaboxNames(declared, opts.instabox)
    if (boxes.length > 0) {
      // BB needs a model for each VM's holder thread; a project may have none remembered for thread VMs.
      const { provider, model } = defaults
      if (!model || (provider !== "codex" && provider !== "claude-code")) {
        throw new MachineError(`meta.machines declares ${boxes.join(", ")}; creating thread VMs needs the run's default provider (codex or claude-code) and model, from --provider and --model or meta, for each VM's holder thread`)
      }
      holder = { provider, model }
      // Every new VM is sent this build; without one to send, say so before a VM is paid for.
      if (remoteTransport === sshTransport && !process.env.OMEGACODE_REMOTE_COMMAND) await buildArchive()
    }
    machines = await planMachines(declared.filter((name) => !isInstaboxName(name)), remoteTransport, sources)
  } catch (err) {
    if (opts.runId && !opts.resumeRunId) await writePreflightFailure(opts.runId, filePath, err)
    throw err
  }

  let loaded: LoadedJournal = { results: new Map(), indexByKey: new Map() }
  if (opts.resumeRunId) {
    // A typo'd / unknown run id must fail loudly: silently starting a fresh run under the typo'd id
    // re-pays the whole workflow with no resume benefit.
    if (!Journal.exists(runId)) throw new JournalNotFoundError(runId, listRunIds())
    loaded = Journal.load(runId)
    // A journaled result is only safe to replay if the file/args/key-version still match.
    checkResumePreconditions(loaded.meta, { fileHash, args: opts.args ?? null, keyVersion: KEY_VERSION })
    // Two processes on one run would each start its unfinished agents, over the same files.
    const pid = beatingPid(join(runDir(runId), ".heartbeat"))
    if (pid !== undefined) throw new ResumePreconditionError(`cannot resume: run ${runId} is still running in process ${pid}. Wait for it with \`omegacode wait ${runId}\`, or stop it first.`)
  } else if (opts.runId && Journal.exists(runId)) {
    throw new Error(`run "${runId}" already has a journal; use --resume ${runId} instead`)
  }
  const modes = resolveRunModes(opts, loaded.meta, opts.resumeRunId !== undefined)
  if (boxes.length > 0 && modes.fake) throw new MachineError("a --fake run cannot create instabox machines")
  defaults.agentTimeoutMs = resolveAgentTimeoutMs(opts.overrides?.agentTimeoutMs, loaded.meta?.agentTimeoutMs)
  const seed = loaded.meta?.seed ?? randomSeed()
  const baseTimeMs = loaded.meta?.createdAt ?? Date.now()

  ensureRunDir(runId)
  const releaseRunLock = await acquireRunLock(runId)
  const heartbeatFile = join(runDir(runId), ".heartbeat")
  const markBeat = (content: string): void => {
    try {
      writeFileSync(heartbeatFile, content)
    } catch {
      // best effort — never let heartbeat failure break a run
    }
  }
  // Claim the heartbeat immediately once the atomic run lock is held.
  markBeat(String(process.pid))
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let finishedCleanly = false
  try {
  // A stop asked of a new run before it got here is still meant for it.
  if (opts.resumeRunId) clearRequests(runId)
  const journal = new Journal(runId)
  const gate = runGate(runId, baseTimeMs, loaded)
  if (!loaded.meta) {
    journal.append({ type: "meta", origin: gate.origin, runId, workflowFile: filePath, fileHash, args: opts.args ?? null, seed, createdAt: baseTimeMs, keyVersion: KEY_VERSION, fake: modes.fake, agentTimeoutMs: defaults.agentTimeoutMs })
  }

  opts.onStart?.(runId)
  const renderer = new TerminalRenderer({ enabled: !opts.quiet })
  const agentStates = new Map<number, AgentState>()
  const refused = new Map<number, Refusal>()
  const lost = new Map<number, LostAgent>()
  const providerStartups = new Map<number, { deadline: number; expire: () => void }>()
  const startCriticalAgents = new Set<StartCriticalAgent>()
  const ac = new AbortController()
  let sawProviderProgress = false
  let sawCriticalProgress = false
  let startupFailure: string | undefined
  let signinFailure: string | undefined
  let ttlExpired = false
  let ttlTimer: ReturnType<typeof setTimeout> | undefined
  const failStartup = (message: string) => {
    if (ac.signal.aborted) return
    startupFailure = message
    ac.abort()
  }
  const noteProviderProgress = (index: number) => {
    sawProviderProgress = true
    if ([...startCriticalAgents].some((agent) => agent.index === index)) sawCriticalProgress = true
  }
  const countAgent: EventListener = (event) => {
    if (event.type !== "agent") return
    agentStates.set(event.index, event.state)
    if (event.refused) refused.set(event.index, { label: event.label, error: event.error ?? "" })
    // A trailing event with the kept worktree restates the failure without its error.
    else if (event.state === "failed" && event.error !== undefined) lost.set(event.index, { label: event.label, error: event.error })
    if (event.state !== "running") providerStartups.delete(event.index)
    if (!event.cached && (event.state === "done"
      || (event.inputTokens ?? 0) > 0 || (event.outputTokens ?? 0) > 0)) {
      noteProviderProgress(event.index)
    }
  }
  const listeners: EventListener[] = [renderer.handle, countAgent]
  if (opts.onEvent) listeners.push(opts.onEvent)
  const events = new FileEventSink(runId, { listeners })
  const instaboxes = new Instaboxes(runId, opts.instabox ?? {}, sizes, (message) => events.emit({ type: "log", message }))

  const factory = new DefaultWorkerFactory({
    fake: modes.fake,
    codexBin: process.env.CODEX_BIN,
    opencodeBin: opts.overrides?.opencodeBin ?? process.env.OPENCODE_BIN,
    piBin: opts.overrides?.piBin ?? process.env.PI_BIN,
    museBin: opts.overrides?.museBin ?? process.env.MUSE_BIN,
    grokBin: opts.overrides?.grokBin ?? process.env.GROK_BIN,
    cursorAcpBin: opts.overrides?.cursorAcpBin,
    antigravityBin: opts.overrides?.antigravityBin ?? process.env.AGY_BIN,
    codexThreadStartConcurrency: opts.overrides?.codexThreadStartConcurrency,
    // Claude-specific factory defaults (L5). Only forwarded when the provider is claude-code; a
    // per-call opts.model still overrides via AgentSpec.model.
    claudeModel: opts.overrides?.claudeModel ?? (defaults.provider === "claude-code" ? defaults.model : undefined),
    pathToClaudeCodeExecutable: opts.overrides?.pathToClaudeCodeExecutable,
  })

  const onSig = () => ac.abort()
  process.once("SIGINT", onSig)
  process.once("SIGTERM", onSig)
  // An embedder-provided signal aborts exactly the way Ctrl-C does.
  if (opts.signal?.aborted) ac.abort()
  else opts.signal?.addEventListener("abort", onSig, { once: true })

  events.emit({ type: "run", status: "started", runId, workflowFile: filePath, workflowName: parsed.meta.name })

  // Deadman switch: touch a heartbeat file while the run is alive. SIGINT/SIGTERM and
  // crashes still write a terminal event below, but a SIGKILL / power loss / closed
  // terminal cannot — those leave the run stuck at "started". The viewer and CLI treat
  // a "started" run with a stale heartbeat as dead, instead of a perpetual spinner.
  let errorCode: RunErrorCode | undefined
  let tearingDown = false
  const beat = (): void => {
    const now = Date.now()
    markBeat(String(process.pid))
    if (tearingDown || ac.signal.aborted) return
    let criticalStartupActive = false
    if (!sawCriticalProgress) {
      // Give each worker its own provider window. A silent worker must release
      // its slot rather than canceling a sibling that is still queued.
      for (const { index } of startCriticalAgents) {
        if (index === undefined) continue
        const startup = providerStartups.get(index)
        if (!startup) continue
        criticalStartupActive = true
        if (now >= startup.deadline) {
          providerStartups.delete(index)
          startup.expire()
        }
      }
    }
    // A queued critical call does not displace the ordinary watchdog before dispatch.
    if (!criticalStartupActive && !sawProviderProgress && providerStartups.size > 0
      && [...providerStartups.values()].every(({ deadline }) => now >= deadline)) {
      failStartup("No agent made provider progress before the active startup deadlines expired.")
    }
  }
  beat()
  heartbeat = setInterval(beat, HEARTBEAT_MS)
  heartbeat.unref()

  let status: RunOutcome["status"] = "completed"
  let result: unknown
  let error: string | undefined
  const allFreshAgentsFailed = () => opts.resumeRunId !== undefined && !sawProviderProgress
    && [...agentStates].some(([index, state]) => state === "failed" && !refused.has(index))
  const restartFailure = "All fresh agents failed on resume without any provider progress; inspect the agent errors."
  let deadline: number | undefined
  // Read once, on the first local agent: a run with only remote or replayed agents never reads it.
  let localPlace: Promise<LocalPlace | undefined> | undefined
  let ledger: Promise<MemoryLedger | undefined> | undefined
  const admitBoxes = (names: string[]): Promise<void> => {
    // The TTL runs from the start of the first provisioning, so a slow VM cannot outlive it.
    if (deadline === undefined) {
      deadline = Date.now() + opts.instabox!.ttlMs!
      ttlTimer = setTimeout(() => {
        ttlExpired = true
        ac.abort()
      }, deadline - Date.now())
    }
    return instaboxes.admit(names, sources, deadline, ac.signal)
  }
  // Nothing may be created once the run is over, when no agent waits for it any more.
  const creationStop = new AbortController()
  const creationSignal = AbortSignal.any([ac.signal, creationStop.signal])
  /** Names whose own VM is up. */
  const up = new Set<string>()
  /** Each name's current VM creation, its replacement included; rejects when the name gets no VM. */
  const creations = new Map<string, Promise<void>>()
  /** Create a name's VM, once more if the first one fails, does not come up in time or cannot run this build. */
  const createBox = async (name: string): Promise<void> => {
    for (let replaced = false; ; replaced = true) {
      try {
        const created = await instaboxes.create(name, holder!, creationSignal, opts.instaboxReadyMs)
        // The VM was just reached, so when BB now lists it as disconnected, it is cut off by a restart.
        machines.extend(await throughBbOutage(() => planMachines([name], remoteTransport, sources, [created], { waitMs: ANSWER_WAIT_MS, signal: creationSignal }).catch((err: unknown) => {
          throw isBbOutage(undefined, errorMessage(err)) ? new BbOutage(errorMessage(err)) : err
        }), creationSignal))
        up.add(name)
        return
      } catch (err) {
        if (replaced || creationSignal.aborted) throw err
        events.emit({ type: "log", message: `instabox ${name}: ${errorMessage(err)}; removing it and creating a replacement` })
        await instaboxes.retire(name, creationSignal)
      }
    }
  }
  /** Give a name that got no VM the machine of one that did: the largest, then the one standing in for fewest. */
  const leaveOut = async (name: string, reason: unknown): Promise<void> => {
    if (creationSignal.aborted) throw reason
    await instaboxes.abandon(name, creationSignal).catch((err: unknown) => {
      events.emit({ type: "log", message: `instabox ${name}: its VM is removed when the run ends: ${errorMessage(err)}` })
    })
    while (up.size === 0) {
      const tried = new Map(creations)
      await Promise.any(tried.values()).catch(async () => {
        // A resume can ask for another name meanwhile, and a lost VM's creation starts anew.
        if ([...creations].some(([box, creation]) => tried.get(box) !== creation)) return
        const failed = await Promise.allSettled(tried.values())
        throw new MachineError([...tried.keys()].map((box, i) => `instabox ${box}: ${errorMessage((failed[i] as PromiseRejectedResult).reason)}`).join("; "))
      })
      creationSignal.throwIfAborted()
    }
    const size = (box: string) => INSTABOX_SIZES.indexOf(sizes[box] ?? "default")
    const [to] = [...up].sort((a, b) => size(b) - size(a) || machines.standsInFor(a) - machines.standsInFor(b))
    machines.standIn(name, to!)
    events.emit({ type: "log", message: `instabox ${name}: left out, its agents run on ${to}: ${errorMessage(reason)}` })
  }
  /** Resolves once the name's agents can be placed: on its own VM, or on another one when it gets none. */
  const place = (name: string, creation: Promise<void>): Promise<void> => {
    creations.set(name, creation)
    return creation.catch((err: unknown) => leaveOut(name, err))
  }
  const placed = new Map<string, Promise<void>>()
  let machineFailure: string | undefined
  /** On resume a VM is created only when an agent that is not replayed from the journal needs it. */
  const readyBox = (name: string): Promise<void> => {
    let ready = placed.get(name)
    if (!ready) {
      ready = (async () => {
        if (opts.resumeRunId !== undefined) await admitBoxes([name])
        await place(name, createBox(name))
      })()
      placed.set(name, ready)
      // The run fails even when the body never awaits an agent there.
      ready.catch((err: unknown) => {
        if (creationSignal.aborted) return
        machineFailure = errorMessage(err)
        ac.abort()
      })
    }
    return ready
  }
  // One recovery per lost VM, shared by every agent that was on it.
  const recoveries = new Map<string, Promise<void>>()
  const recoverMachine = (machine: RemoteMachine): Promise<void> | undefined => {
    // Only a VM this run created is its to replace; its label is the declared name.
    const name = machine.label
    if (!boxes.includes(name)) return undefined
    const current = machines.resolve(name)
    if (current !== "local" && current.hostId !== machine.hostId) return Promise.resolve()
    let recovery = recoveries.get(machine.hostId)
    if (!recovery) {
      recovery = (async () => {
        const wake = async () => {
          events.emit({ type: "log", message: `instabox ${name}: ${machine.hostId} is suspended; resuming it` })
          await instaboxes.wake(name, creationSignal).catch((err: unknown) => {
            events.emit({ type: "log", message: `instabox ${name}: ${machine.hostId} was not resumed: ${errorMessage(err)}` })
          })
        }
        if (await comesBack(machine, sources, remoteTransport, { graceMs: opts.lostGraceMs ?? LOST_GRACE_MS, wakeLimitMs: opts.wakeLimitMs ?? WAKE_LIMIT_MS, wake }, creationSignal)) return
        events.emit({ type: "log", message: `instabox ${name}: ${machine.hostId} did not come back; removing it and creating a replacement` })
        up.delete(name)
        const gone = instaboxes.retire(name, creationSignal)
        const creation = gone.then(() => createBox(name))
        creation.catch(() => {})
        creations.set(name, creation)
        // While it may still run its agents, they fail here instead of running a second time elsewhere.
        await gone
        await place(name, creation)
      })().finally(() => recoveries.delete(machine.hostId))
      recoveries.set(machine.hostId, recovery)
    }
    return recovery
  }
  const runtime = new Runtime({
    gate, runId, defaults, factory, journal, loaded, events, args: opts.args, seed, baseTimeMs, signal: ac.signal, declaredPhases: parsed.meta.phases,
    observeStartCriticalAgent: opts.resumeRunId === undefined ? (agent) => {
      startCriticalAgents.add(agent)
      // A workflow can catch individual failures; the engine still owns required startup.
      if (agent.failed && !sawCriticalProgress && [...startCriticalAgents].every((member) => member.failed)) {
        failStartup(CRITICAL_STARTUP_FAILURE)
      }
    } : undefined,
    onProviderDispatch: (index, provider, expire) => {
      // Muse's max-reasoning turns can be silent past the ordinary startup limit.
      const limit = provider === "muse" ? MUSE_DEFAULT_STALL_TIMEOUT_MS : STARTUP_STALL_MS
      providerStartups.set(index, { deadline: Date.now() + limit, expire })
    },
    onProviderProgress: noteProviderProgress,
    machines,
    instaboxes: boxes.length > 0 ? { names: boxes, ready: readyBox } : undefined,
    recoverMachine,
    signinChecks: !modes.fake && opts.signinChecks !== false,
    localLaunch: modes.fake ? undefined : async (spec) => {
      localPlace ??= readLocalPlace(sources, threadTemplate())
      return launchProblem(spec.provider, await localPlace, factory.get(spec.provider, spec.serviceTier, spec.codexExecutionProfile).executable?.())
    },
    memoryLedger: modes.fake ? undefined : () => ledger ??= openMemoryLedger(sources, (message) => events.emit({ type: "log", message })),
    onSigninFailure: (message) => {
      if (ac.signal.aborted) return
      signinFailure = message
      ac.abort()
    },
    remote: { transport: remoteTransport, fake: modes.fake, claudeModel: opts.overrides?.claudeModel ?? (defaults.provider === "claude-code" ? defaults.model : undefined) },
  })
  let stopped = false
  const readRequests = () => {
    if (!ac.signal.aborted && stopRequested(runId)) {
      stopped = true
      ac.abort()
    }
    skipRequests(runId).forEach((index) => runtime.skip(index))
  }
  readRequests()
  const requestPoll = setInterval(readRequests, REQUEST_POLL_MS)
  requestPoll.unref()
  try {
    if (boxes.length > 0 && opts.resumeRunId === undefined) {
      // Nothing is created for a body that cannot compile.
      compileWorkflowBody(parsed.body, filePath)
      await admitBoxes(boxes)
      // The body starts at once: an agent waits only for the machine it names.
      for (const name of boxes) void readyBox(name)
    }
    // The abort signal MUST reach the sandbox (M13 wiring): the vm timeout bounds only synchronous
    // execution, so without it `await new Promise(() => {})` in a workflow body would hang this
    // await forever after Ctrl-C — the finally below (interrupted status, events.close) never runs.
    result = await runInSandbox({
      body: parsed.body,
      filename: filePath,
      globals: runtime.globals(),
      signal: ac.signal,
      execTimeoutMs: opts.execTimeoutMs,
    })
    // Await any agent() the body launched without awaiting, so a late rejection can't crash the
    // process after we've declared "completed".
    await runtime.settle()
    ac.signal.throwIfAborted()
    if (runtime.hold) throw runtime.hold
    // Its workflow ran to the end, but only on the nulls of calls that never started.
    if (refused.size > 0 && refused.size === agentStates.size) {
      result = undefined
      throw new Error(`no agent started: ${describeRefusals([...refused.values()])}`)
    }
    if (allFreshAgentsFailed()) throw new Error(restartFailure)
    writeResult(runId, result ?? null)
  } catch (err) {
    if (providerHeld(err)) runtime.hold = err
    status = ac.signal.aborted ? "interrupted" : "failed"
    if (status === "interrupted") result = undefined
    error = err instanceof Error ? err.message : String(err)
  } finally {
    // A workflow rejection can race live siblings. Only a settled attempt
    // establishes that no fresh agent made progress.
    await runtime.settle()
    if (signinFailure !== undefined) {
      status = "failed"
      result = undefined
      error = signinFailure
      errorCode = "signin_failed"
    } else if (stopped && status === "interrupted") {
      error = "ended by omegacode stop"
    } else if (ttlExpired) {
      error = `the instabox TTL (--instabox-ttl) ran out; the run was stopped and its thread VMs released`
    } else if (machineFailure !== undefined) {
      status = "failed"
      result = undefined
      error = machineFailure
    } else if (runtime.hold && !ac.signal.aborted) {
      status = "failed"
      result = undefined
      error = runtime.hold.message
      errorCode = "provider_held"
    } else if (startupFailure !== undefined) {
      status = "failed"
      result = undefined
      error = startupFailure
      errorCode = "agent_start_stalled"
    } else if (status === "failed" && !ac.signal.aborted && allFreshAgentsFailed()) {
      errorCode = "agent_restart_failed"
      result = undefined
    }
    if (status === "completed" && [...agentStates.values()].includes("failed")) status = "incomplete"
    tearingDown = true
    clearInterval(requestPoll)
    clearTimeout(ttlTimer)
    creationStop.abort()
    await Promise.allSettled([...placed.values(), ...recoveries.values()])
    for (const problem of await instaboxes.release()) {
      process.stderr.write(`omegacode: ${problem}\n`)
      events.emit({ type: "log", message: problem })
    }
    process.removeListener("SIGINT", onSig)
    process.removeListener("SIGTERM", onSig)
    opts.signal?.removeEventListener("abort", onSig)
    await factory.shutdownAll()
    await (await ledger)?.close()
    events.emit({ type: "run", status, runId, error, errorCode })
    await events.close()
    // Stop beating and release the run lock only after teardown and the terminal event have flushed.
    if (heartbeat) clearInterval(heartbeat)
    markBeat("")
    releaseRunLock()
    finishedCleanly = true
  }

  return { runId, result, status, agentCounts: countAgentStates(agentStates.values()), refused: [...refused.values()], lost: [...lost.entries()].sort(([a], [b]) => a - b).map(([, agent]) => agent), error, errorCode }
  } finally {
    if (!finishedCleanly) {
      if (heartbeat) clearInterval(heartbeat)
      markBeat("")
      releaseRunLock()
    }
  }
}

/**
 * Whether a VM whose connection was lost answers again within `graceMs`. A suspended one, whose disk
 * holds its agents' uncommitted work, is resumed first, and its `graceMs` starts when it is up. BB is
 * asked before the VM is: a call to a VM that is not up could wake it while it is being replaced.
 */
async function comesBack(machine: RemoteMachine, sources: MachineSources, transport: RemoteTransport, o: { graceMs: number; wakeLimitMs: number; wake: () => Promise<void> }, signal: AbortSignal): Promise<boolean> {
  let until = Date.now() + o.graceMs
  let firstWake: number | undefined
  let lastWake = 0
  for (;;) {
    const live = await sources.liveMachines().catch((err: Error) => err)
    const seen = Array.isArray(live) ? live.find((m) => m.id === machine.hostId) : undefined
    if (seen?.status === "connected" && await answersHello(machine, transport)) return true
    const phase = seen?.lifecycle?.phase
    if (phase === "suspended") {
      if (firstWake !== undefined && Date.now() - firstWake >= o.wakeLimitMs) return false
      if (Date.now() - lastWake >= WAKE_RETRY_MS) {
        lastWake = Date.now()
        firstWake ??= lastWake
        await o.wake()
      }
    }
    // BB ends these phases itself.
    if (phase === "suspended" || phase === "suspending" || phase === "resuming") until = Date.now() + o.graceMs
    else if (Date.now() > until) {
      if (!Array.isArray(live)) throw live
      return false
    }
    await delay(LOST_POLL_MS, undefined, { signal })
  }
}

async function writePreflightFailure(runId: string, workflowFile: string, err: unknown): Promise<void> {
  try {
    if (Journal.exists(runId)) return
    ensureRunDir(runId)
    const events = new FileEventSink(runId)
    events.emit({ type: "run", status: "failed", runId, workflowFile, error: errorMessage(err) })
    await events.close()
  } catch {
    // Best effort: the original load/validation error remains the authoritative failure.
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * How many agents whose memory is not booked (no BB on this machine, or its ledger did not answer) run here at
 * once: one per GiB of memory, less one for the rest of the machine. An agent and its tools need about that.
 */
export function localAgentLimit(memoryBytes = totalmem()): number {
  return Math.max(1, Math.round(memoryBytes / 2 ** 30) - 1)
}

function resolveDefaults(meta: { defaultProvider?: ProviderId; defaultModel?: string; defaultSandbox?: Sandbox }, opts: RunOptions): RunDefaults {
  const o = opts.overrides ?? {}
  // An invalid concurrency (0 / NaN / fractional) would build a Semaphore that never admits anyone:
  // every agent() queues forever while the heartbeat keeps beating, so the deadman never flags it.
  // Fail here, before the run dir / event sink / heartbeat exist.
  const concurrency = o.concurrency ?? DEFAULTS.concurrency
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`invalid concurrency: ${concurrency} — must be a positive integer`)
  }
  // An invalid sandbox/effort from meta.defaultSandbox or a library-caller override would flow
  // unvalidated into every spec and fall off the worker policy switches (H14) — e.g. "readonly"
  // (typo for "read-only") becomes effectively writable. Fail here, like concurrency above.
  // resolveSpec re-checks the resolved per-call values, covering workflow-body opts too.
  const sandbox = o.sandbox ?? meta.defaultSandbox ?? DEFAULTS.sandbox
  checkSpecEnum("sandbox", sandbox)
  checkSpecEnum("effort", o.effort)
  // meta.defaultProvider arrives from an untyped workflow file — a typo here would otherwise ride
  // into every spec and only fail at the factory (or not at all under --fake).
  const provider = o.provider ?? meta.defaultProvider ?? DEFAULTS.provider
  checkSpecEnum("provider", provider)
  // Both-or-neither per SITE (CLI flags, meta defaults): a lone --model would pair with a provider
  // chosen elsewhere — the gpt-5.5→claude-code leak. Each site supplies the pair atomically, so the
  // field-wise resolution below can never mix a provider from one site with a model from another.
  // (parseWorkflow validates the meta site too, so `omegacode validate` catches it without a run.)
  checkProviderModelPair(o.provider, o.model, "--provider/--model")
  checkProviderModelPair(meta.defaultProvider, meta.defaultModel, "meta.defaultProvider/defaultModel")
  return {
    provider,
    model: o.model ?? meta.defaultModel,
    effort: o.effort,
    sandbox,
    approval: DEFAULTS.approval,
    cwd: resolve(o.cwd ?? process.cwd()),
    concurrency,
    localConcurrency: Math.min(concurrency, localAgentLimit()),
    maxAgents: DEFAULTS.maxAgents,
    maxFanout: DEFAULTS.maxFanout,
    agentTimeoutMs: DEFAULTS.agentTimeoutMs,
    budget: o.budget ?? DEFAULTS.budget,
  }
}

export function resolveAgentTimeoutMs(requested: number | undefined, recorded?: number): number {
  for (const [source, value] of [["--agent-timeout-ms", requested], ["recorded --agent-timeout-ms", recorded]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`invalid ${source}: ${value} — must be a non-negative safe integer`)
    }
  }
  return requested ?? recorded ?? DEFAULTS.agentTimeoutMs
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex")
}

export function newRunId(): string {
  return "wf_" + randomBytes(6).toString("hex")
}

function randomSeed(): number {
  return randomBytes(4).readUInt32LE(0)
}
