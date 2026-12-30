// The DSL primitives, bound to a Runtime. agent() resolves a spec, computes its chained resume key,
// replays a completed journal entry if present, else runs the worker; parallel()/pipeline() fan out
// under the concurrency cap. now()/random() are journal-seeded for deterministic replay.
//
// Keys are per-branch deterministic (see keys.ts): each parallel() thunk and each pipeline()
// (item, stage) runs inside a child KeyContext whose lineage descends from its parent branch, the
// fan-out CALL's position within that branch (a per-branch call counter — two sequential identical
// fan-outs must not collide), and the thunk/item/stage index. An agent()'s journal key therefore
// depends only on WHERE it sits in the call tree, never on the wall-clock order sibling branches
// finish in. now()/random() also draw from per-branch substreams.

import { AsyncLocalStorage } from "node:async_hooks"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type {
  AgentOpts,
  AgentResult,
  AgentSpec,
  AgentUsage,
  PipelineStage,
  RunDefaults,
  Settled,
  WorkflowGlobals,
} from "../dsl/types.js"
import { addUsage, ANTIGRAVITY_ALLOW, emptyUsage, PROVIDER_IDS } from "../dsl/types.js"
import { MODELS } from "../dsl/models.js"
import type { WorkerFactory, WorkerProgress } from "../worker/index.js"
import { AgentError, AgentInterrupted } from "../worker/index.js"
import { CODEX_SERVICE_TIERS } from "../worker/codex.js"
import { CODEX_EXECUTION_PROFILE_NAMES, codexProfileToolSelectionError } from "../worker/codex-profile.js"
import { MUSE_EXECUTION_PROFILE_NAMES } from "../worker/muse-profile.js"
import { withRetry } from "../worker/errors.js"
import { stripNullOptionals, validate } from "../worker/schema.js"
import { GitDiffError, resolveGitDiff } from "./git-diff.js"
import { providerHeld, type ProviderGate } from "./provider-gate.js"
import { Journal, type LoadedJournal } from "./journal.js"
import { branchKey, chainKey, explicitKey, keyedSpec, ROOT_KEY } from "./keys.js"
import type { EventSink, Handover } from "./events.js"
import type { HelperBooking, MemoryLedger } from "./memory-ledger.js"
import { AgentTranscript, agentAnswerPath } from "./transcript.js"
import { fmtDur } from "./progress.js"
import { Semaphore } from "./semaphore.js"
import { contains, createWorktree, earlierCommitsNote, findGitRoot, HandoverRefs, handoverPrompt, headOf, resumeWorktree, snapshot, SNAPSHOT_SUBJECT, stopProcessesIn, teardownWorktree, unmergedTip, type Worktree } from "./worktree.js"
import { progressRef, RemoteCheckout, remoteSignin, RemoteWorker, type CollectResult } from "../remote/agent.js"
import { RemoteConnectionError, type RemoteTransport } from "../remote/client.js"
import { MachineError, MachinePlan, providerUnavailable, type RemoteMachine } from "../remote/machines.js"
import { checkSignin, signinCall, SigninError, signinRoute } from "./preflight.js"

/** How many lost connections to machines the run created one agent() call recovers from. */
const MAX_LOST_CONNECTIONS = 2
/** How long a failed or interrupted remote agent may take to hand back its commits. */
const REMOTE_SALVAGE_TIMEOUT_MS = 2 * 60_000

/**
 * How long a skipped local agent's processes get to stop before its agent() returns: past every worker's
 * kill grace (the Claude SDK's is the longest, 2 s to SIGTERM and 5 s more to SIGKILL), so nothing the
 * workflow does next runs beside it. A remote agent's collection waits for its processes itself.
 */
const SKIP_STOP_MS = 8_000
/** How long a worker stopped for a handover may take to end its turn: past the grace `remote run` gets to report. */
const WORKER_STOP_MS = 20_000

export class WorkflowError extends Error {}

/**
 * A single agent's failure (worker error wrap, persistent schema miss, worktree setup, …).
 * parallel()/pipeline() degrade it to a null item — unlike run-level WorkflowErrors
 * (budget/caps/duplicate keys), which abort the whole fan-out (see isControlFlow).
 */
export class AgentFailedError extends WorkflowError {}

/** `omegacode skip` ended this agent: agent() returns null, and nothing retries it. */
class AgentSkipped extends Error {
  constructor() {
    super("ended by omegacode skip")
  }
}

/** Valid values for the enum-typed spec fields, validated at spec resolution (H14). */
export const SPEC_ENUMS = {
  provider: PROVIDER_IDS,
  sandbox: ["read-only", "workspace-write", "danger-full-access"],
  effort: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
  approval: ["never", "on-request"],
  serviceTier: CODEX_SERVICE_TIERS,
  codexExecutionProfile: CODEX_EXECUTION_PROFILE_NAMES,
  museExecutionProfile: MUSE_EXECUTION_PROFILE_NAMES,
  codexWebSearch: ["disabled", "cached", "live"],
} as const satisfies Record<string, readonly string[]>

/**
 * Reject an out-of-enum spec field. Workflow bodies are untyped JS, so `agent("x", { sandbox:
 * "readonly" })` arrives here unchecked — passed through, it falls off the worker policy switches
 * (codex sends `undefined`; Claude treats anything ≠ read-only as writable), silently voiding the
 * sandbox guarantee. CLI flags are validated separately; this covers the workflow-body path.
 */
export function checkSpecEnum(field: keyof typeof SPEC_ENUMS, value: string | undefined): void {
  const allowed: readonly string[] = SPEC_ENUMS[field]
  if (value !== undefined && !allowed.includes(value)) {
    throw new WorkflowError(`invalid ${field} "${value}" — must be one of ${allowed.join(", ")}`)
  }
}

/**
 * Enforce the both-or-neither rule for (provider, model) at a single specification site. A lone
 * `provider` would otherwise inherit the run-default `model` — a model meant for a DIFFERENT
 * provider (a real run passed a run-wide gpt-5.5 to a per-call claude-code override that way);
 * a lone `model` is the same leak from the other side. Model strings themselves stay open
 * (each backend is authoritative) — this validates pairing, never model content.
 */
export function checkProviderModelPair(provider: string | undefined, model: string | undefined, site: string): void {
  if ((provider === undefined) === (model === undefined)) return
  const given = provider !== undefined ? `provider "${provider}" without model` : `model "${model}" without provider`
  throw new WorkflowError(
    `${site}: ${given} — provider and model must be specified together (set both, or omit both to inherit the run defaults)`,
  )
}

/** Why another account takes the call over; undefined for any other failure, which is the task's own. */
function handoverReason(err: unknown): Handover["reason"] | undefined {
  if (!(err instanceof AgentError)) return undefined
  if (err.code === "agent_timeout") return "time-limit"
  return err.accountLimit ? "account-limit" : undefined
}

/** One worker's time limit and abort, shared by its preparation, backoff and both model turns. */
class WorkerDeadline {
  private readonly abort = new AbortController()
  private readonly ended: Promise<never>
  private reject!: (reason: Error) => void
  private timer: ReturnType<typeof setTimeout> | undefined
  startedAt = Date.now()
  /** Why the worker was ended, when its time limit, the startup watchdog or `omegacode skip` ended it. */
  expired: AgentError | AgentSkipped | undefined

  constructor() {
    this.ended = new Promise<never>((_resolve, reject) => { this.reject = reject })
    void this.ended.catch(() => {})
  }

  get signal(): AbortSignal {
    return this.abort.signal
  }

  start(ms: number, onLimit: () => void): void {
    this.startedAt = Date.now()
    if (ms > 0) this.timer = setTimeout(onLimit, ms)
  }

  expire(error: AgentError | AgentSkipped): void {
    this.expired ??= error
    this.abort.abort()
    this.reject(error)
  }

  interrupt(): void {
    this.abort.abort()
    this.reject(new AgentInterrupted())
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer)
  }

  /** A worker that ignores abort cannot hold the runtime open; its late resolution cannot enter the success path. */
  within<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.ended])
  }
}

interface PhaseRef {
  index: number
  title: string
}

/** How far one agent() call got: its display index once it has one, and whether it was queued. */
interface AgentCall {
  index?: number
  queued?: boolean
}

export interface StartCriticalAgent {
  index?: number
  failed: boolean
}

type LaunchSpec = Pick<AgentSpec, "provider" | "serviceTier" | "codexExecutionProfile">

export interface RuntimeOpts {
  gate?: ProviderGate
  runId: string
  defaults: RunDefaults
  factory: WorkerFactory
  journal: Journal
  loaded: LoadedJournal
  /** Test seam: shorter waits for a worker stopped for a handover. */
  stopWaits?: { graceMs: number; limitMs: number }
  events: EventSink
  args: unknown
  seed: number
  baseTimeMs: number
  signal: AbortSignal
  observeStartCriticalAgent?: (agent: StartCriticalAgent) => void
  /** Reports dispatch after checkout preparation; expire only this worker if startup stalls. */
  onProviderDispatch?: (index: number, provider: AgentSpec["provider"], expire: () => void) => void
  /** The dispatched agent waits for memory on its machine; another dispatch follows when it starts. */
  onProviderWait?: (index: number) => void
  onProviderProgress?: (index: number) => void
  /** meta.phases, announced as pending phase events up front so the viewer shows the full plan. */
  declaredPhases?: Array<{ title: string; detail?: string }>
  /** The machines validated from meta.machines (ADR 0003). Absent: every agent is local. */
  machines?: MachinePlan
  /** Instabox names. `ready` resolves once `machines` can place that name's agents; on resume it creates the VM first. */
  instaboxes?: { names: string[]; ready(name: string): Promise<void> }
  /**
   * For a machine this run created whose connection was lost: resolves once it answers again, or is
   * gone and `machines` names its replacement. Undefined for any other machine.
   */
  recoverMachine?: (machine: RemoteMachine) => Promise<void> | undefined
  remote?: { transport: RemoteTransport; fake: boolean; claudeModel?: string }
  /** Check each route's sign-in before its first agent (off for --fake: the fake worker has no login). */
  signinChecks?: boolean
  /** A route's sign-in check failed; the run stops. */
  onSigninFailure?: (message: string) => void
  /** Why this machine cannot launch the spec's provider, or undefined when it can (off for --fake). */
  localLaunch?: (spec: LaunchSpec) => Promise<string | undefined>
  /** Books each agent's memory on this machine; undefined (also as its answer) where there is no ledger. */
  memoryLedger?: () => Promise<MemoryLedger | undefined>
}

/**
 * Per-branch deterministic state. Each branch (root body, a parallel() thunk, a pipeline() item or
 * stage) carries its own lineage key, a per-branch agent counter, a per-branch fan-out call counter
 * (so keys are concurrency-invariant AND repeated identical fan-outs stay distinct) and per-branch
 * now()/random() substreams seeded from the branch key.
 */
interface KeyContext {
  branchKey: string
  agentIndex: number
  /** Position of the next parallel()/pipeline() CALL within this branch (see parallel/pipeline). */
  fanoutIndex: number
  nowCounter: number
  rngState: number
}

/**
 * The branch substream is seeded from (run seed, branch key): stable on resume (the seed is
 * journaled), distinct per branch (concurrency-invariant), different across fresh runs.
 */
function newKeyContext(key: string, runSeed: number): KeyContext {
  return { branchKey: key, agentIndex: 0, fanoutIndex: 0, nowCounter: 0, rngState: seedFromKey(key, runSeed) }
}

/** Derive a non-zero 32-bit rng seed from a branch key hash mixed with the run seed. */
function seedFromKey(key: string, runSeed: number): number {
  let h = runSeed | 0
  for (let i = 0; i < key.length; i++) {
    h = (Math.imul(h, 31) + key.charCodeAt(i)) | 0
  }
  return (h >>> 0) || 1
}

export class Runtime {
  private displayIndex = 0
  private agentCalls = 0
  /** Started Claude calls that name no account (see WorkerContext.accountTurn). */
  private accountTurns = 0
  private phaseIndex = 0
  private currentPhase: PhaseRef | undefined
  private readonly phaseByTitle = new Map<string, number>()
  // Phases that have emitted their non-pending event. A declared phase reserves its index (and
  // emits a pending event) at construction, but is only "announced" when phase() reaches it —
  // that second emit is what places the terminal renderer's header at the right spot in the stream.
  private readonly announcedPhases = new Set<number>()
  private readonly sem: Semaphore
  private readonly worktreeMutex = new Semaphore(1)
  private readonly explicitKeys = new Set<string>()
  /** Local branches that in-flight remote agents will publish to; two may not share one. */
  private readonly remoteBranches = new Set<string>()
  private readonly ctxStore = new AsyncLocalStorage<KeyContext>()
  private readonly rootCtx: KeyContext
  // In-flight agent() promises so the run loop can await settlement and a fire-and-forget agent()
  // (launched without `await`) can't turn into an unhandledRejection crash after "completed".
  private readonly inFlight = new Set<Promise<unknown>>()
  /** How to end each agent that holds a slot, by display index (see skip). */
  private readonly skippable = new Map<number, () => void>()
  /** One sign-in check per route, shared by every agent on it (see signedIn). */
  private readonly signins = new Map<string, Promise<void>>()
  /** One local launch check per provider, shared by every agent that asks for it. */
  private readonly launchChecks = new Map<string, Promise<string | undefined>>()
  hold?: AgentError
  totalUsage = emptyUsage()

  constructor(private readonly o: RuntimeOpts) {
    this.sem = new Semaphore(o.defaults.concurrency)
    this.rootCtx = newKeyContext(ROOT_KEY, o.seed)
    // Fresh display indices start past anything a prior attempt journaled, so an agent whose key is
    // NOT in the journal can never collide with a journaled agent's index/transcript (see agentImpl).
    this.displayIndex = Math.max(0, ...o.loaded.indexByKey.values())
    // Reserve indices 1..N for declared phases in meta order, so phase() calls with matching
    // titles land in their declared slot regardless of execution order. meta.phases isn't
    // shape-validated (it's display-only), so skip entries without a usable title.
    for (const p of o.declaredPhases ?? []) {
      if (typeof p?.title !== "string" || p.title.length === 0) continue
      if (this.phaseByTitle.has(p.title)) continue
      const index = ++this.phaseIndex
      this.phaseByTitle.set(p.title, index)
      this.o.events.emit({ type: "phase", index, title: p.title, pending: true })
    }
  }

  globals(): WorkflowGlobals {
    const total = this.o.defaults.budget
    const budget = Object.freeze({
      total,
      spent: () => this.totalUsage.outputTokens,
      remaining: () => (total == null ? Infinity : Math.max(0, total - this.totalUsage.outputTokens)),
    })
    return {
      agent: this.agent.bind(this) as WorkflowGlobals["agent"],
      reviewCompleted: key => this.o.loaded.results.get(explicitKey(key))?.status === "completed",
      launchProblem: (provider) => this.launchProblem({ provider }),
      parallel: this.parallel.bind(this),
      parallelSettled: this.parallelSettled.bind(this),
      pipeline: this.pipeline.bind(this),
      phase: this.phase.bind(this),
      log: this.log.bind(this),
      now: this.now.bind(this),
      random: this.random.bind(this),
      budget,
      args: this.o.args,
      gitDiff: async (opts) => {
        try {
          return await resolveGitDiff(this.o.defaults.cwd, opts)
        } catch (err) {
          if (err instanceof GitDiffError) throw new WorkflowError(`gitDiff: ${err.message}`)
          throw err
        }
      },
      models: MODELS,
    }
  }

  /** The active branch context (root body if none is on the stack). */
  private ctx(): KeyContext {
    return this.ctxStore.getStore() ?? this.rootCtx
  }

  private now(): number {
    return this.o.baseTimeMs + this.ctx().nowCounter++
  }

  private random(): number {
    // mulberry32 over the per-branch rng substream.
    const ctx = this.ctx()
    let t = (ctx.rngState = (ctx.rngState + 0x6d2b79f5) | 0)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  private ensurePhase(title: string): number {
    let index = this.phaseByTitle.get(title)
    if (index === undefined) {
      index = ++this.phaseIndex
      this.phaseByTitle.set(title, index)
    }
    // First actual entry emits the non-pending event — even for a declared phase, whose pending
    // event already reserved the index. Folds clear `pending` on this re-emit (same index).
    if (!this.announcedPhases.has(index)) {
      this.announcedPhases.add(index)
      this.o.events.emit({ type: "phase", index, title })
    }
    return index
  }

  private phase(title: string): void {
    if (this.o.signal.aborted) throw new AgentInterrupted()
    const t = String(title)
    this.currentPhase = { index: this.ensurePhase(t), title: t }
  }

  private log(msg: string): void {
    this.o.events.emit({ type: "log", message: String(msg) })
  }

  private resolveSpec(prompt: string, opts: AgentOpts | undefined): AgentSpec {
    const d = this.o.defaults
    const rawClaudeProfile: unknown = opts?.claudeProfile
    if (rawClaudeProfile !== undefined && (typeof rawClaudeProfile !== "string" || !rawClaudeProfile.trim())) {
      throw new AgentError({
        provider: opts?.provider ?? d.provider,
        code: "unsupported_option",
        message: "claudeProfile must be a non-empty stable profile id",
      })
    }
    const claudeProfile = rawClaudeProfile === undefined ? undefined : rawClaudeProfile.trim()
    const spec: AgentSpec = {
      prompt,
      provider: opts?.provider ?? d.provider,
      model: opts?.model ?? d.model,
      effort: opts?.effort ?? d.effort,
      cwd: opts?.cwd ?? d.cwd,
      sandbox: opts?.sandbox ?? d.sandbox,
      approval: opts?.approval ?? d.approval,
      instructions: opts?.instructions,
      schema: opts?.schema,
      maxTurns: opts?.maxTurns,
      serviceTier: opts?.serviceTier,
      codexExecutionProfile: opts?.codexExecutionProfile,
      museExecutionProfile: opts?.museExecutionProfile,
      claudeAgent: opts?.claudeAgent,
      grokAgent: opts?.grokAgent,
      claudeProfile,
      codexChildRole: opts?.codexChildRole,
      codexWebSearch: opts?.codexWebSearch,
      codexNetworkAccess: opts?.codexNetworkAccess,
      // Copied: the key is hashed now but the worker reads these after an await. A non-array stays
      // as given so the check below rejects it rather than spreading a string into letters.
      codexMcpServers: Array.isArray(opts?.codexMcpServers) ? [...opts.codexMcpServers] : opts?.codexMcpServers,
      codexPlugins: Array.isArray(opts?.codexPlugins) ? [...opts.codexPlugins] : opts?.codexPlugins,
      claudeMcpTools: Array.isArray(opts?.claudeMcpTools) ? [...opts.claudeMcpTools] : opts?.claudeMcpTools,
      antigravityReadRoots: Array.isArray(opts?.antigravityReadRoots) ? [...opts.antigravityReadRoots] : opts?.antigravityReadRoots,
      antigravityAllow: Array.isArray(opts?.antigravityAllow) ? [...opts.antigravityAllow] : opts?.antigravityAllow,
      codexPermissions: opts?.codexPermissions,
    }
    if (spec.codexPermissions !== undefined) {
      if (typeof spec.codexPermissions !== "string" || spec.codexPermissions.trim() === "") {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "codexPermissions must be a non-empty named permission profile" })
      }
      if (spec.codexNetworkAccess !== undefined) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "codexPermissions cannot be combined with codexNetworkAccess; the named profile owns network policy" })
      }
    }
    // Validate the RESOLVED values so both per-call opts and run defaults are covered (H14).
    // Provider included: an unknown provider would otherwise only fail at the factory — and not
    // at all under --fake, where it silently routes to the FakeWorker.
    checkSpecEnum("provider", spec.provider)
    if (spec.model !== undefined && typeof spec.model !== "string") throw new WorkflowError("model must be a string")
    checkSpecEnum("sandbox", spec.sandbox)
    checkSpecEnum("effort", spec.effort)
    checkSpecEnum("approval", spec.approval)
    checkSpecEnum("serviceTier", spec.serviceTier)
    checkSpecEnum("codexExecutionProfile", spec.codexExecutionProfile)
    checkSpecEnum("museExecutionProfile", spec.museExecutionProfile)
    checkSpecEnum("codexWebSearch", spec.codexWebSearch)
    for (const [field, values] of [["codexMcpServers", spec.codexMcpServers], ["codexPlugins", spec.codexPlugins], ["claudeMcpTools", spec.claudeMcpTools], ["antigravityReadRoots", spec.antigravityReadRoots], ["antigravityAllow", spec.antigravityAllow]] as const) {
      if (values !== undefined && (!Array.isArray(values) || values.some((value) => typeof value !== "string" || value.length === 0))) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: `${field} must be an array of non-empty names` })
      }
    }
    const profileToolError = spec.codexExecutionProfile === undefined ? undefined : codexProfileToolSelectionError(spec.codexExecutionProfile, spec)
    if (profileToolError !== undefined) {
      throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: profileToolError })
    }
    // Pairing is checked on the RAW opts (after the enum checks, so a typo'd provider still reports
    // as invalid): a lone provider/model here would silently mix with the other half of the run
    // defaults — the exact leak this rule exists to prevent. resolveDefaults covers the CLI/meta sites.
    checkProviderModelPair(opts?.provider, opts?.model, "agent()")
    // serviceTier configures a Codex app-server at worker construction time. Reject it here so
    // --fake cannot hide an unsupported option; non-Codex workers repeat the guard pre-spawn.
    if (spec.serviceTier !== undefined && spec.provider !== "codex") {
      throw new AgentError({
        provider: spec.provider,
        code: "unsupported_option",
        message: "serviceTier is codex-only; omit it or use the codex provider",
      })
    }
    if (spec.codexExecutionProfile !== undefined && spec.provider !== "codex") {
      throw new AgentError({
        provider: spec.provider,
        code: "unsupported_option",
        message: "codexExecutionProfile is codex-only; omit it or use the codex provider",
      })
    }
    if (spec.museExecutionProfile !== undefined && spec.provider !== "muse") {
      throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "museExecutionProfile is muse-only; omit it or use the muse provider" })
    }
    if (spec.claudeAgent !== undefined && spec.provider !== "claude-code") {
      throw new AgentError({
        provider: spec.provider,
        code: "unsupported_option",
        message: "claudeAgent is claude-code-only; omit it or use the claude-code provider",
      })
    }
    if (spec.grokAgent !== undefined) {
      if (typeof spec.grokAgent !== "string" || !spec.grokAgent.trim()) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "grokAgent must be a non-empty string" })
      }
      if (spec.provider !== "grok") {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "grokAgent is grok-only; omit it or use the grok provider" })
      }
    }
    if (spec.claudeProfile !== undefined && spec.provider !== "claude-code") {
      throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "claudeProfile is claude-code-only; omit it or use the claude-code provider" })
    }
    if (spec.claudeMcpTools !== undefined) {
      if (spec.provider !== "claude-code" || spec.sandbox !== "read-only" || opts?.worktree) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "claudeMcpTools applies to read-only claude-code agents, and `worktree` makes an agent writable; other Claude agents reach every MCP tool their account has" })
      }
      const pattern = spec.claudeMcpTools.find((name) => !/^mcp__[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+$/.test(name))
      if (pattern !== undefined) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: `claudeMcpTools takes exact tool names such as mcp__executor__search, not "${pattern}"` })
      }
    }
    if (spec.antigravityReadRoots !== undefined) {
      if (spec.provider !== "acp-antigravity" || spec.sandbox !== "read-only" || opts?.worktree) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "antigravityReadRoots applies to read-only acp-antigravity agents without `worktree`" })
      }
      const relativeRoot = spec.antigravityReadRoots.find((root) => !isAbsolute(root))
      if (relativeRoot !== undefined) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: `antigravityReadRoots takes absolute paths, not "${relativeRoot}"` })
      }
    }
    if (spec.antigravityAllow !== undefined) {
      const unknown = spec.antigravityAllow.find((value) => !(ANTIGRAVITY_ALLOW as readonly string[]).includes(value))
      if (unknown !== undefined) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: `antigravityAllow accepts ${ANTIGRAVITY_ALLOW.join(", ")}; got "${unknown}"` })
      }
      if (
        (opts?.provider !== undefined && opts.provider !== "acp-antigravity")
        || (opts?.sandbox !== undefined && opts.sandbox !== "read-only")
        || opts?.worktree
      ) {
        throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "antigravityAllow applies to read-only acp-antigravity agents without `worktree`" })
      }
      if (spec.provider === "acp-antigravity" && spec.sandbox === "read-only") {
        spec.antigravityAllow = [...new Set(spec.antigravityAllow)]
      } else {
        // Provider-agnostic workflows may declare Antigravity openings while inheriting another provider or sandbox.
        spec.antigravityAllow = undefined
      }
    }
    if (
      spec.provider !== "codex"
      && (spec.codexChildRole !== undefined || spec.codexWebSearch !== undefined || spec.codexNetworkAccess !== undefined || spec.codexPermissions !== undefined || spec.codexMcpServers !== undefined || spec.codexPlugins !== undefined)
    ) {
      throw new AgentError({
        provider: spec.provider,
        code: "unsupported_option",
        message: "codexChildRole, codexWebSearch, codexNetworkAccess, codexPermissions, codexMcpServers, and codexPlugins are codex-only; omit them or use the codex provider",
      })
    }
    return spec
  }

  private agent<T = string>(prompt: string, opts?: AgentOpts): Promise<T> {
    const observeStartup = this.o.observeStartCriticalAgent
    const startup: StartCriticalAgent | undefined = opts?.startCritical === true && observeStartup
      ? { failed: false }
      : undefined
    if (startup) observeStartup?.(startup)
    const call: AgentCall = {}
    const ambientPhase = this.currentPhase
    // Track every agent() promise so the run loop can await settlement (an agent() launched without
    // `await` would otherwise reject after the body "completed" → unhandledRejection crash).
    const p = this.agentImpl<T>(prompt, opts, call, startup)
    this.inFlight.add(p)
    const done = () => this.inFlight.delete(p)
    p.then(done, (error) => {
      done()
      if (providerHeld(error)) this.hold ??= error
      // A stopped or held run turned the call down, not the call's own fault.
      else if (!call.queued && !this.o.signal.aborted) this.recordRefusal(prompt, opts, call.index, ambientPhase, error)
      if (startup && !isControlFlow(error)) {
        startup.failed = true
        observeStartup?.(startup)
      }
    })
    return p
  }

  /** A call turned down before it was queued has no events of its own; without this one the run would not count it. */
  private recordRefusal(prompt: string, opts: AgentOpts | undefined, index: number | undefined, ambientPhase: PhaseRef | undefined, error: unknown): void {
    const phase = this.phaseOf(opts, ambientPhase)
    this.o.events.emit({
      type: "agent",
      index: index ?? ++this.displayIndex,
      phaseIndex: phase?.index,
      phaseTitle: phase?.title,
      label: opts?.label ?? (typeof prompt === "string" ? firstLine(prompt) : "agent"),
      provider: opts?.provider ?? this.o.defaults.provider,
      model: opts?.model ?? this.o.defaults.model,
      state: "failed",
      refused: true,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  /** opts.phase overrides the ambient phase() group for this call. */
  private phaseOf(opts: AgentOpts | undefined, ambient: PhaseRef | undefined): PhaseRef | undefined {
    return opts?.phase != null ? { index: this.ensurePhase(String(opts.phase)), title: String(opts.phase) } : ambient
  }

  /** End a started agent, by display index; one that has not started, or has settled, is left alone. */
  skip(index: number): void {
    this.skippable.get(index)?.()
  }

  /** Wait for every in-flight agent() to settle. Rejections are already surfaced via events/journal. */
  async settle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight))
    }
  }

  private async agentImpl<T = string>(prompt: string, opts: AgentOpts | undefined, call: AgentCall, startup?: StartCriticalAgent): Promise<T> {
    if (this.o.signal.aborted) throw new AgentInterrupted()
    // Synchronous prefix: chain the key off THIS branch's lineage + local index (concurrency-
    // invariant), then assign the display index (journal-stable, see below).
    const ctx = this.ctx()
    const localIndex = ctx.agentIndex++
    const promptStr = String(prompt)
    const spec = this.resolveSpec(promptStr, opts)
    const branches = requestedBranches(opts, spec.provider)
    // Like `machine`, who may take over is placement, not meaning, so it stays out of the key.
    const fallbacks = claudeFallbacks(opts, spec)
    const instabox = this.instaboxName(opts)
    let machine = instabox ? undefined : this.resolveMachine(opts, spec)
    // The machine the agent is on, which can change: another instabox may stand in for the one it names.
    const where: { machine?: string } = machine ? { machine: machine.label } : instabox ? { machine: instabox } : {}
    // Key off the RESOLVED spec (not raw opts) so defaults/CLI overrides invalidate the cache (H8).
    // An agent that names a machine always gets an isolated checkout, even when the machine is
    // this one, so a workflow behaves the same from whichever machine runs it. The machine is
    // placement, not meaning, so it stays out of the key; the implied checkout does change it,
    // as worktree: true would.
    const isolated = opts?.machine !== undefined ? opts.worktree || true : opts?.worktree
    const key = opts?.key
      ? explicitKey(opts.key)
      : chainKey(ctx.branchKey, localIndex, promptStr, { ...keyedSpec(spec, isolated), ...(branches.length > 0 ? { branches } : {}) })
    if (opts?.key) {
      // Explicit keys must be unique within a run, or two calls collide on the same journal slot and
      // the earlier call replays the later call's result on resume (last-write-wins). Fail fast.
      if (this.explicitKeys.has(key)) {
        throw new WorkflowError(`duplicate explicit agent key "${opts.key}" — keys must be unique within a run`)
      }
      this.explicitKeys.add(key)
    }
    if (++this.agentCalls > this.o.defaults.maxAgents) {
      throw new WorkflowError(`agent() call cap reached (${this.o.defaults.maxAgents}) — likely a runaway loop`)
    }
    // Display index: stable per JOURNAL KEY across resume attempts (L12). The journal records
    // (key, index) on started/result entries; reusing that index means events and the transcript
    // file agents/<index>.jsonl keep pointing at the same logical agent on resume — a re-run
    // truncates only its OWN transcript, and a cached replay's drilldown finds the original one.
    // Keys not in the journal allocate fresh indices past the journaled maximum (no collision).
    const index = this.o.loaded.indexByKey.get(key) ?? ++this.displayIndex
    call.index = index
    if (startup) startup.index = index
    const label = opts?.label ?? firstLine(spec.prompt)
    const phaseRef = this.phaseOf(opts, this.currentPhase)
    const phaseIndex = phaseRef?.index
    const phaseTitle = phaseRef?.title

    // Resume replay: a COMPLETED journal entry short-circuits the worker. A journaled failure must
    // NOT replay as success — re-run it (it may be a transient that now succeeds). A skipped agent
    // replays its null: whoever ended it did not want it run again.
    const cached = this.o.loaded.results.get(key)
    if (cached && (cached.status === "completed" || cached.status === "skipped")) {
      this.o.events.emit({
        type: "agent",
        ...where,
        index,
        phaseIndex,
        phaseTitle,
        label,
        provider: cached.provider,
        model: spec.model,
        state: cached.status === "completed" ? "done" : "skipped",
        cached: true,
        durationMs: cached.durationMs,
        resultPreview: preview(cached.result),
        ...(cached.claudeProfileLabel ? { claudeProfileLabel: cached.claudeProfileLabel } : {}),
      })
      this.totalUsage = addUsage(this.totalUsage, cached.usage)
      return cached.result as T
    }

    /** An earlier attempt of the run started this agent, whose fallbacks promise to keep its work. */
    const priorAttempt = this.o.loaded.indexByKey.has(key)
    const resumed = fallbacks.length > 0 && priorAttempt

    if (instabox) {
      try {
        await this.o.instaboxes!.ready(instabox)
      } catch (err) {
        // The run records the failure and aborts.
        if (this.o.signal.aborted) throw new AgentInterrupted()
        throw new WorkflowError((err as Error).message)
      }
      machine = this.resolveMachine(opts, spec)
      if (machine) where.machine = machine.label
    }

    // Before the agent is queued, takes a slot, is journaled as started or gets a checkout: an
    // expired login then stops the run with no agent started. A provider this machine cannot start
    // skips the sign-in probe and fails as this agent, before any checkout or launch.
    // The accounts that may take over are checked now too: hours in, an expired login could only fail.
    const routes = [spec, ...fallbacks.map((claudeProfile) => ({ ...spec, claudeProfile }))]
    const signIn = () => Promise.all(routes.map((route) => this.signinBarrier(route, machine)))
    const [unlaunchable] = await signIn()

    call.queued = true
    this.o.events.emit({
      type: "agent",
      ...where,
      index,
      phaseIndex,
      phaseTitle,
      label,
      provider: spec.provider,
      model: spec.model,
      state: "queued",
      queuedAt: Date.now(),
      promptPreview: preview(spec.prompt),
    })

    const inSlot = async <R>(work: (booking?: HelperBooking) => Promise<R>): Promise<R> => {
      const ledger = machine ? undefined : await this.o.memoryLedger?.()
      if (!ledger) return await this.sem.run(() => work())
      return await this.sem.run(async () => {
        const waitingSince = Date.now()
        let waited = false
        const booking = await ledger.book({
          id: `omegacode:${this.o.runId}:${index}`,
          stage: `${spec.provider} agent ${index} of ${this.o.runId}`,
          provider: spec.provider,
          signal: this.o.signal,
          onWait: (reason) => {
            waited = true
            this.log(`[${label}] waiting for memory: ${reason}`)
          },
        }).catch((err) => {
          // Turned down before it started, so agent() records it like any other refusal.
          if (!(err instanceof AgentInterrupted)) call.queued = false
          throw err
        })
        if (!booking) return await work()
        if (waited) this.log(`[${label}] starting after ${fmtDur(Date.now() - waitingSince)} of waiting for memory`)
        try {
          return await work(booking)
        } finally {
          await booking.release()
        }
      })
    }
    return (await inSlot(async (booking) => {
      if (this.o.signal.aborted) throw new AgentInterrupted()
      // Budget is re-checked INSIDE the slot: queued agents all passed the pre-admission check at
      // usage≈0, so without this they would overrun the ceiling on a fan-out.
      const budgetTotal = this.o.defaults.budget
      if (budgetTotal != null && this.totalUsage.outputTokens >= budgetTotal) {
        throw new WorkflowError(`token budget exceeded (${this.totalUsage.outputTokens} / ${budgetTotal} output tokens)`)
      }
      const accountTurn = spec.provider === "claude-code" && spec.claudeProfile === undefined ? this.accountTurns++ : undefined
      const startedAt = Date.now()
      const emitStarted = (state: "sending-checkout" | "running") =>
        this.o.events.emit({ type: "agent", ...where, index, phaseIndex, phaseTitle, label, provider: spec.provider, model: spec.model, state, startedAt })
      const { agentTimeoutMs } = this.o.defaults
      // The current worker's; a worker that takes over gets its own.
      let deadline = new WorkerDeadline()
      const onRunAbort = () => deadline.interrupt()
      const startDeadline = () => {
        const own = deadline
        own.start(agentTimeoutMs, () => {
          if (this.o.signal.aborted) return own.interrupt()
          own.expire(new AgentError({
            provider: spec.provider,
            code: "agent_timeout",
            message: `agent exceeded wall-clock limit of ${agentTimeoutMs}ms`,
          }))
        })
      }
      const clearDeadline = () => {
        deadline.clear()
        this.skippable.delete(index)
        this.o.signal.removeEventListener("abort", onRunAbort)
      }
      let transcriptForSetup: AgentTranscript | undefined
      let setupComplete = false
      try {
        this.o.signal.addEventListener("abort", onRunAbort, { once: true })
        if (this.o.signal.aborted) onRunAbort()
        this.skippable.set(index, () => deadline.expire(new AgentSkipped()))
        startDeadline()
        emitStarted(machine ? "sending-checkout" : "running")
        this.o.journal.append({
          type: "started",
          key,
          index,
          label,
          provider: spec.provider,
          ...(spec.model ? { model: spec.model } : {}),
          ...(spec.effort ? { effort: spec.effort } : {}),
          ...(spec.serviceTier ? { serviceTier: spec.serviceTier } : {}),
          ...where,
        })
        // A re-run truncates only this journal-key-stable agent's transcript.
        transcriptForSetup = new AgentTranscript(this.o.runId, index)
        transcriptForSetup.write({ kind: "meta", index, label, provider: spec.provider, model: spec.model, prompt: spec.prompt })
        transcriptForSetup.write({ kind: "status", state: "running" })
        setupComplete = true
      } finally {
        if (!setupComplete) {
          clearDeadline()
          void transcriptForSetup?.close().catch(() => {})
        }
      }

      let worktree: (Worktree & { gitRoot: string }) | undefined
      let remote: RemoteCheckout | undefined
      /** The checkout on a machine that was lost and replaced; the next one continues from it. */
      let lost: RemoteCheckout | undefined
      let collected: CollectResult | undefined
      let claudeProfileLabel: string | undefined
      /** The call as the current worker gets it; after a handover, with its account and prompt. */
      let callSpec = spec
      let runSpec = { ...callSpec }
      const transcript = transcriptForSetup!
      const withinDeadline = <T>(work: Promise<T>): Promise<T> => deadline.within(work)
      // Usage accumulates across the corrective-retry attempt(s) — do not lose the first attempt's.
      let attemptUsage = emptyUsage()
      /** Workers of this call that another account took over from, with the usage of each. */
      const handovers: Handover[] = []
      const callUsage = () => handovers.reduce((sum, handover) => addUsage(sum, handover.usage), attemptUsage)
      /** At the call's end, its work at `tips`: a finished one drops the refs they all contain, any other keeps its work for a resume. */
      const settleHandovers = async (base: string, tips: string[]) => {
        if (outcome !== "done") return void (tips[0] !== base && await handoverRefs?.keep(tips[0]!))
        for (const ref of await handoverRefs?.release(tips) ?? []) this.log(`[${label}] the finished work does not contain the commits an earlier worker left; they are kept at ${ref}`)
      }
      const unsettled = (err: Error) => this.log(`[${label}] could not update the refs to earlier workers' commits: ${err.message}`)
      const readOnly = () => runSpec.sandbox === "read-only"
      const answerPath = agentAnswerPath(this.o.runId, index)
      /** The answer of an agent whose work is done; from then on only its conversion to the schema is repeated. */
      let answer: string | undefined
      let answerSaved = false
      const keepAnswer = (text: string) => {
        if (!text.trim()) return
        answer = text
        try {
          writeFileSync(`${answerPath}.tmp`, text, "utf8")
          renameSync(`${answerPath}.tmp`, answerPath)
          answerSaved = true
        } catch (err) {
          this.log(`[${label}] could not save its finished answer: ${(err as Error).message}`)
        }
      }
      const dropAnswer = () => {
        answer = undefined
        answerSaved = false
        rmSync(answerPath, { force: true })
      }
      let handoverRefs: HandoverRefs | undefined
      /** The current worker's provider call, and a checkout still being prepared when its deadline ended. */
      let working: Promise<unknown> | undefined
      let settingUp: Promise<unknown> | undefined
      /** The failure whose usage `attemptUsage` already holds. */
      let counted: unknown
      /** The last account hit a limit too. */
      let usedUp = false
      // Tracked so the post-teardown worktree event (below) can re-state the right terminal state.
      let outcome: "done" | "failed" | "skipped" = "failed"
      try {
        if (unlaunchable !== undefined) throw new AgentError({ provider: spec.provider, code: "provider_unavailable", message: unlaunchable })
        // A resume converts the answer its earlier attempt finished. Not that of a writable agent on
        // another machine, whose commits may not have come back with it; an explicit `worktree`
        // makes an agent writable there.
        if (priorAttempt && spec.schema && (!machine || (readOnly() && !opts?.worktree))) {
          try {
            answer = readFileSync(answerPath, "utf8")
            answerSaved = true
            this.log(`[${label}] resuming from its finished answer: ${answerPath}`)
          } catch { /* it had not finished */ }
        }
        if (answer === undefined) dropAnswer()
        const gate = this.o.gate
        if (gate?.origin) await withinDeadline(gate.check(runSpec, deadline.signal))
        const prepareWorktree = async () => {
          const setup = this.setupWorktree(runSpec, isolated!, index, Boolean(opts?.worktree), priorAttempt, resumed)
          try {
            worktree = await withinDeadline(setup)
          } catch (err) {
            // If git finishes creating the worktree after the deadline, the normal finally block
            // cannot see it. Tear that late worktree down without delaying the timed-out agent.
            settingUp = setup.then((late) => this.worktreeMutex.run(() => teardownWorktree({
              gitRoot: late.gitRoot,
              worktree: { path: late.path, branch: late.branch, base: late.base, preexistingBranch: late.preexistingBranch },
            }))).catch(() => {})
            throw err
          }
          handoverRefs = new HandoverRefs(worktree.gitRoot, this.o.runId, index)
        }
        const prepareCheckout = async (on: RemoteMachine): Promise<RemoteCheckout> => {
          const setupAt = Date.now()
          const setup = this.setupRemote(runSpec, on, opts?.worktree, branches, index, deadline.signal, lost, fallbacks.length > 0, resumed)
          try {
            const ready = await withinDeadline(setup)
            handoverRefs = new HandoverRefs(ready.gitRoot, this.o.runId, index)
            this.log(`[${label}] checkout ready on ${on.label}: sent ${(ready.sentBytes / 1e6).toFixed(1)} MB in ${((Date.now() - setupAt) / 1000).toFixed(1)}s`)
            return ready
          } catch (err) {
            settingUp = setup.then((late) => {
              this.remoteBranches.delete(late.branch)
              return late.cleanup()
            }).catch(() => {})
            throw err
          }
        }
        const receiveCommits = (checkout: RemoteCheckout) => (bundle: Buffer) => {
          const first = checkout.received === undefined
          checkout.receive(bundle).then(
            () => { if (first) this.log(`[${label}] commits are arriving from ${checkout.where} on ${checkout.progressRef}`) },
            (err: Error) => this.log(`[${label}] could not keep commits sent from ${checkout.where}: ${err.message}`),
          )
        }
        const runTurn = async () => {
          const own = deadline
          const worker = remote && machine
            ? new RemoteWorker({
              machine,
              transport: this.o.remote!.transport,
              provider: runSpec.provider,
              name: remote.name,
              fake: this.o.remote!.fake,
              claudeModel: this.o.remote!.claudeModel,
              onCommits: receiveCommits(remote),
              ...(agentTimeoutMs > 0 ? { deadlineAt: own.startedAt + agentTimeoutMs } : {}),
            })
            : this.o.factory.get(runSpec.provider, runSpec.serviceTier, runSpec.codexExecutionProfile)
          let sawProviderProgress = false
          let usedTool = false
          const noteProviderProgress = () => {
            if (sawProviderProgress) return
            sawProviderProgress = true
            this.o.onProviderProgress?.(index)
          }
          const workerCtx = {
            gate,
            signal: own.signal,
            ...(accountTurn === undefined ? {} : { accountTurn }),
            ...(booking ? { onSpawn: (pid: number) => booking.bind(pid) } : {}),
            onProgress: (e: WorkerProgress) => {
              if (own.signal.aborted) return
              if (isProviderProgress(e)) noteProviderProgress()
              switch (e.kind) {
                case "text":
                  transcript.write({ kind: "text", text: e.text })
                  break
                case "reasoning":
                  transcript.write({ kind: "reasoning", text: e.text })
                  break
                case "tool":
                  usedTool = true
                  transcript.write({ kind: "tool", id: e.id, name: e.name, input: e.input })
                  this.o.events.emit({
                    type: "agent",
                    ...where,
                    index,
                    phaseIndex,
                    phaseTitle,
                    label,
                    provider: spec.provider,
                    model: spec.model,
                    state: "running",
                    lastTool: e.name,
                    ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
                  })
                  break
                case "tool-result":
                  // Muse reports only results. (codex-thread-cleanup is not the model's.)
                  if (e.name !== "codex-thread-cleanup") usedTool = true
                  transcript.write({ kind: "tool-result", id: e.id, name: e.name, output: e.output, isError: e.isError })
                  break
                case "usage":
                  this.o.events.emit({
                    type: "agent",
                    ...where,
                    index,
                    phaseIndex,
                    phaseTitle,
                    label,
                    provider: spec.provider,
                    model: spec.model,
                    state: "running",
                    inputTokens: e.usage.inputTokens,
                    outputTokens: e.usage.outputTokens,
                    cacheReadInputTokens: e.usage.cacheReadInputTokens,
                    cacheCreationInputTokens: e.usage.cacheCreationInputTokens,
                    ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
                  })
                  break
                case "answer":
                  keepAnswer(e.text)
                  break
                case "memory-wait":
                  // The startup deadline counts from the end of the wait.
                  if (e.reason === undefined) noteDispatch()
                  else {
                    this.o.onProviderWait?.(index)
                    this.log(`[${label}] waiting for memory on ${where.machine}: ${e.reason}`)
                  }
                  break
                case "claude-profile": {
                  const name = e.label.trim()
                  if (!name) break
                  if (handovers.length > 0 && claudeProfileLabel === undefined) this.log(`[${label}] ${name} took over`)
                  claudeProfileLabel = name
                  this.o.events.emit({
                    type: "agent",
                    ...where,
                    index,
                    phaseIndex,
                    phaseTitle,
                    label,
                    provider: spec.provider,
                    model: spec.model,
                    state: "running",
                    claudeProfileLabel,
                  })
                  break
                }
              }
            },
          }
          const noteDispatch = () => this.o.onProviderDispatch?.(index, spec.provider, () => own.expire(new AgentError({
            provider: spec.provider,
            code: "agent_start_stalled",
            message: "Start-critical agent did not reach authenticated provider work before its startup deadline.",
          })))
          noteDispatch()
          if (answer !== undefined) noteProviderProgress()
          const prepared = runSpec.claudeProfile !== undefined && worker.prepareAgentCall
            ? await withinDeadline(worker.prepareAgentCall(runSpec, workerCtx))
            : undefined
          if (runSpec.claudeProfile !== undefined && !prepared) {
            throw new AgentError({ provider: runSpec.provider, code: "claude_profile_unavailable", message: `Claude profile ${runSpec.claudeProfile} cannot be prepared by this worker; no fallback occurred` })
          }
          // Set when a provider error ends an attempt that may have changed files, so the next one is told.
          let cutOff = false
          let rejected: { problem: string; text: string } | undefined
          const runAttempt = async (attemptSpec: AgentSpec) => {
            if (gate?.origin) await gate.check(attemptSpec, own.signal)
            const turnSpec = answer !== undefined ? { ...attemptSpec, instructions: spec.instructions, conversion: { answer, ...(rejected ? { rejected } : {}) } } : cutOff ? withNote(attemptSpec, "An earlier session of this task was cut off by a provider error. You cannot see that session. Any file changes it made are still in place, so check them before repeating work.") : attemptSpec
            try {
              return await (prepared ? prepared(turnSpec, workerCtx) : worker.runAgent(turnSpec, workerCtx))
            } catch (err) {
              if (answer !== undefined) throw err
              // A retry starts the whole task again in a new session, over whatever this one changed.
              if (err instanceof AgentError && err.code === "turn_stalled" && err.retryable && usedTool && attemptSpec.sandbox !== "read-only") {
                throw new AgentError({ provider: err.provider, code: err.code, message: `${err.message}; not retried, because it had already used tools and may have changed files`, usage: err.usage })
              }
              if (err instanceof AgentError && err.retryable && usedTool && attemptSpec.sandbox !== "read-only") cutOff = true
              throw err
            }
          }
          // Wrap the worker call in withRetry so a retryable AgentError (429/overload) backs off
          // instead of killing the agent and usually the whole run.
          const turn = withRetry(() => runAttempt(runSpec), own.signal, {
            beforeProviderProgress: (failure) => {
              if (hasProviderUsage(failure.usage)) noteProviderProgress()
              return !sawProviderProgress
            },
            onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
              // A retried attempt still billed; keep its usage so the journal and budget see every attempt.
              if (error.usage) attemptUsage = addUsage(attemptUsage, error.usage)
              this.o.events.emit({ type: "log", message: `[${label}] retrying after ${error.code} (attempt ${attempt}/${maxAttempts}, backoff ${delayMs}ms): ${error.message}` })
            },
          })
          working = turn
          let result = await withinDeadline(turn)
          attemptUsage = addUsage(attemptUsage, result.usage)
          let value: unknown
          try {
            value = this.finalizeResult(spec, result)
          } catch (err) {
            // One corrective retry on a missing or schema-invalid structured result (DESIGN §6.3).
            if (spec.schema && err instanceof WorkflowError && isStructuredOutputFailure(err)) {
              this.o.events.emit({ type: "log", message: `[${label}] structured output retry: ${err.message}` })
              rejected = { problem: withoutOutputText(err.message), text: result.text }
              const corrective = answer !== undefined ? runSpec : {
                ...runSpec,
                instructions: `${runSpec.instructions ?? ""}\n\nAn earlier session ran this task, but its final answer did not match the required JSON schema (${withoutOutputText(err.message)}). You cannot see that session. Any file changes it made are still in place, so check them before repeating work. Give the final answer through the structured output tool if this session has one; otherwise finish with only a JSON value. Either way it must match the schema exactly.`.trim(),
              }
              const correction = withRetry(() => runAttempt(corrective), own.signal, {
                onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
                  if (error.usage) attemptUsage = addUsage(attemptUsage, error.usage)
                  this.o.events.emit({ type: "log", message: `[${label}] corrective retry after ${error.code} (attempt ${attempt}/${maxAttempts}, backoff ${delayMs}ms): ${error.message}` })
                },
              })
              working = correction
              result = await withinDeadline(correction)
              attemptUsage = addUsage(attemptUsage, result.usage)
              value = this.finalizeResult(spec, result)
            } else {
              throw err
            }
          }
          return { result, value }
        }
        /** The run's end of the current checkout: where the agent's work began and where it is read. */
        const checkoutOf = () => {
          const there = remote ?? lost
          if (there) return { gitRoot: there.gitRoot, base: there.origin }
          return worktree ? { gitRoot: worktree.gitRoot, base: worktree.base! } : undefined
        }
        /** Commit what the stopped worker left and keep it on a ref. Undefined: it had no checkout of its own. */
        const saveWork = async (): Promise<string | undefined> => {
          let head: string | undefined
          if (remote) {
            head = await withinDeadline(remote.checkpoint(AbortSignal.any([deadline.signal, AbortSignal.timeout(REMOTE_SALVAGE_TIMEOUT_MS)])))
          } else if (lost) {
            head = lost.received ?? lost.base
          } else if (worktree) {
            await stopProcessesIn(worktree.path)
            await snapshot(worktree.path, `${SNAPSHOT_SUBJECT} left by agent ${index}`)
            head = await headOf(worktree.path)
          }
          if (head && head !== checkoutOf()?.base) await handoverRefs!.keep(head)
          return head
        }
        /** A resumed call with fallbacks carries on from the work its earlier attempt left. */
        const carryOnResumed = async (head: string | undefined) => {
          const checkout = checkoutOf()
          if (checkout && head === checkout.base) return
          const prompt = await handoverPrompt({ task: spec.prompt, stopped: "the run ended before it finished", readOnly: readOnly(), ...(checkout && head ? { checkout: { ...checkout, head } } : {}) })
          callSpec = { ...callSpec, prompt }
          runSpec.prompt = prompt
          this.log(`[${label}] resuming from the work of its earlier attempt${head ? ` (${head.slice(0, 12)})` : ""}`)
        }
        if (resumed && !isolated && !readOnly()) await carryOnResumed(undefined)
        // Without fallbacks a resumed agent starts its task again, in the same directory as its own earlier edits.
        else if (!resumed && !isolated && !readOnly() && priorAttempt) {
          runSpec = withNote(runSpec, "An earlier session may have started this task before the run was stopped and resumed. You cannot see that session. Any file changes it made are still in place, so check them before repeating work.")
        }
        let turn: Awaited<ReturnType<typeof runTurn>> | undefined
        const finishTurn = async () => {
          for (let losses = 0; ;) {
            try {
              if (isolated && !machine && !worktree) {
                await prepareWorktree()
                if (resumed && callSpec.prompt === spec.prompt) await carryOnResumed(await saveWork())
              }
              if (machine && !remote) {
                // Replaced while this agent was queued, or since it lost its connection.
                const current = this.resolveMachine(opts, spec)!
                if (current.hostId !== machine.hostId) {
                  machine = current
                  where.machine = machine.label
                  await withinDeadline(signIn())
                }
                remote = await prepareCheckout(machine)
                if (resumed && callSpec.prompt === spec.prompt) await carryOnResumed(remote.base)
              }
              if (losses > 0) {
                runSpec.instructions = `${runSpec.instructions ?? ""}\n\nAn earlier session of this task was cut off when the connection to its machine was lost. You cannot see that session. This checkout has the commits that were saved from it, so check git log and git status and continue from there instead of repeating work.`.trim()
              }
              if (machine) emitStarted("running")
              turn ??= await runTurn()
              // A remote agent succeeds only once its commits are in this repository (ADR 0003): a
              // journaled success whose work never arrived would replay as done on every resume.
              // Collection is awaited, not raced: the deadline aborts its transfer, and a publish that
              // has begun settles before any failure is journaled or a salvage collection starts.
              if (remote) collected = await this.collectRemote(remote, runSpec.provider, deadline.signal)
              return turn
            } catch (err) {
              if (!machine || deadline.signal.aborted || !lostConnection(err) || ++losses > MAX_LOST_CONNECTIONS) throw err
              const recovery = this.o.recoverMachine?.(machine)
              if (!recovery) throw err
              this.log(`[${label}] lost ${machine.label}: ${(err as Error).message}`)
              emitStarted("sending-checkout")
              await withinDeadline(recovery).catch((failure: Error) => {
                if (deadline.signal.aborted) throw failure
                throw new AgentError({ provider: spec.provider, code: "remote_connection_lost", message: `${(err as Error).message}; ${machine!.label} could not be replaced: ${failure.message}` })
              })
              if (this.resolveMachine(opts, spec)?.hostId === machine.hostId) continue
              lost = remote ?? lost
              remote = undefined
              turn = undefined
              // The work that belongs to the answer may be lost with the machine.
              if (!readOnly()) dropAnswer()
              runSpec = { ...callSpec }
            }
          }
        }
        const stopLimitMs = this.o.stopWaits?.limitMs ?? WORKER_STOP_MS
        /** Stop the current worker, counting what it reports as it stops. False: its turn has not ended. */
        const stopWorker = async (err: AgentError): Promise<boolean> => {
          deadline.clear()
          deadline.interrupt()
          // From here `omegacode skip` and a run abort reach the next worker's deadline; its limit starts with it.
          deadline = new WorkerDeadline()
          if (this.o.signal.aborted) deadline.interrupt()
          if (err.usage) attemptUsage = addUsage(attemptUsage, err.usage)
          counted = err
          if (!working) return true
          // A worker ended by its time limit reports what it had used only as it stops.
          const ended = working.then(() => true, (late) => {
            if (late !== err && (late instanceof AgentInterrupted || late instanceof AgentError) && late.usage) attemptUsage = addUsage(attemptUsage, late.usage)
            return true
          })
          const waiting = new AbortController()
          try {
            return await withinDeadline(Promise.race([ended, delay(stopLimitMs, false, { signal: waiting.signal }).catch(() => false)]))
          } finally {
            waiting.abort()
          }
        }
        /** Save the stopped worker's work and give the call to the next account. */
        const handOver = async (reason: Handover["reason"], err: AgentError, durationMs: number) => {
          // As for a skip; a remote collection waits for the worker's processes itself.
          if (working && !machine) await withinDeadline(delay(this.o.stopWaits?.graceMs ?? SKIP_STOP_MS, undefined, { signal: deadline.signal }).catch(() => {}))
          if (settingUp) await withinDeadline(settingUp)
          const head = await saveWork().catch((failure: Error) => {
            if (deadline.signal.aborted) throw failure
            this.log(`[${label}] no other account takes over: the stopped worker's work in ${(remote ?? lost)?.where ?? worktree!.path} could not be saved: ${failure.message}`)
            throw err
          })
          const handover: Handover = {
            reason,
            error: err.message,
            ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
            usage: attemptUsage,
            durationMs,
            ...(head ? { head } : {}),
          }
          handovers.push(handover)
          attemptUsage = emptyUsage()
          const checkout = checkoutOf()
          // Stopped before it had its checkout, a worker leaves nothing to describe.
          const prompt = isolated && !checkout ? callSpec.prompt : await handoverPrompt({
            task: spec.prompt,
            stopped: reason === "time-limit" ? `it reached its time limit of ${fmtDur(agentTimeoutMs)}` : "its Claude account reached a usage or rate limit",
            readOnly: readOnly(),
            ...(checkout && head ? { checkout: { ...checkout, head } } : {}),
          })
          callSpec = { ...spec, prompt, claudeProfile: fallbacks[handovers.length - 1] }
          runSpec = remote || worktree ? { ...runSpec, prompt, claudeProfile: callSpec.claudeProfile } : { ...callSpec }
          this.log(`[${label}] handover ${handovers.length}: ${handover.claudeProfileLabel ?? "the account"} stopped after ${fmtDur(durationMs)} (${reason}: ${err.message}); fallback account ${handovers.length} of ${fallbacks.length} takes over${head ? ` from ${head.slice(0, 12)}` : ""}`)
          transcript.write({ kind: "handover", reason, error: err.message, ...(handover.claudeProfileLabel ? { claudeProfileLabel: handover.claudeProfileLabel } : {}), prompt })
          this.o.events.emit({ type: "agent", ...where, index, phaseIndex, phaseTitle, label, provider: spec.provider, model: spec.model, state: "running", handover })
          claudeProfileLabel = undefined
          working = settingUp = turn = undefined
          startDeadline()
        }
        for (;;) {
          try {
            turn = await finishTurn()
            break
          } catch (caught) {
            const err = deadline.expired ?? caught
            const reason = fallbacks.length > 0 && !this.o.signal.aborted ? handoverReason(err) : undefined
            if (!reason) throw caught
            const ranMs = Date.now() - deadline.startedAt
            const ended = await stopWorker(err as AgentError)
            if (handovers.length === fallbacks.length) {
              usedUp = true
              throw err
            }
            const spent = this.totalUsage.outputTokens + callUsage().outputTokens
            if (budgetTotal != null && spent >= budgetTotal) {
              this.log(`[${label}] no other account takes over: the run's token budget is used up (${spent} / ${budgetTotal} output tokens)`)
              throw err
            }
            if (!ended && !machine) {
              this.log(`[${label}] no other account takes over: the stopped worker had not ended after ${fmtDur(stopLimitMs)} and may still change files`)
              throw err
            }
            await handOver(reason, err as AgentError, ranMs)
          }
        }
        const { result, value } = turn
        const durationMs = Date.now() - startedAt
        const usage = callUsage()
        this.totalUsage = addUsage(this.totalUsage, usage)
        const branch = remote ? collected?.branch : worktree?.branch
        this.o.journal.append({
          type: "result",
          key,
          index,
          status: result.status,
          result: value,
          usage,
          provider: spec.provider,
          worktreeBranch: branch,
          ...(collected?.head ? { worktreeHead: collected.head } : {}),
          durationMs,
          ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
        })
        // Surface the validated structured output in the chat feed as a JSON code block
        // (uniform across providers — Claude's lives only in the result channel, and codex's
        // extraction turn is silent).
        if (spec.schema && value !== undefined) {
          // Leading blank line so the fence starts its own line even when coalesced after prose.
          transcript.write({ kind: "text", text: "\n\n```json\n" + JSON.stringify(value, null, 2) + "\n```\n" })
        }
        transcript.write({ kind: "status", state: "done" })
        this.o.events.emit({
          type: "agent",
          ...where,
          index,
          phaseIndex,
          phaseTitle,
          label,
          provider: spec.provider,
          model: spec.model,
          state: "done",
          durationMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadInputTokens: usage.cacheReadInputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens,
          costUsd: usage.costUsd,
          resultPreview: preview(value),
          ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
        })
        outcome = "done"
        return value as T
      } catch (caught) {
        // A provider may reject on the abort event before Promise.race observes the deadline.
        // The deadline, not that provider's AgentInterrupted, is the terminal cause.
        const err = deadline.expired ?? caught
        const skipped = err instanceof AgentSkipped
        if (skipped && !machine) await delay(SKIP_STOP_MS, undefined, { signal: this.o.signal }).catch(() => {})
        const durationMs = Date.now() - startedAt
        const saved = answerSaved ? `; the agent had finished, and its answer is saved at ${answerPath}` : ""
        const message = (err instanceof Error ? err.message : String(err)) + (usedUp ? `; every fallback account (${fallbacks.length}) has been used` : "") + saved
        // Failed turns still bill (L6): fold the provider-reported usage of the failing attempt into
        // the run totals and the journal, so budget ceilings see the spend end-to-end. attemptUsage
        // already holds any completed-but-rejected attempts (e.g. a persistent schema miss).
        if (err !== counted && err instanceof AgentError && err.usage) attemptUsage = addUsage(attemptUsage, err.usage)
        const usage = callUsage()
        this.totalUsage = addUsage(this.totalUsage, usage)
        this.o.journal.append({
          type: "result",
          key,
          index,
          status: skipped ? "skipped" : err instanceof AgentInterrupted ? "interrupted" : "failed",
          result: null,
          usage,
          provider: spec.provider,
          durationMs,
          ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
        })
        if (skipped) outcome = "skipped"
        transcript.write({ kind: "status", state: "failed", error: message })
        this.o.events.emit({
          type: "agent",
          ...where,
          index,
          phaseIndex,
          phaseTitle,
          label,
          provider: spec.provider,
          model: spec.model,
          state: outcome,
          durationMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadInputTokens: usage.cacheReadInputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens,
          costUsd: usage.costUsd,
          error: message,
          ...(unlaunchable !== undefined && !skipped ? { refused: true } : {}),
          ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
        })
        if (skipped) return null as T
        if (saved && err instanceof AgentError) err.message = message
        throw err instanceof AgentError || err instanceof AgentInterrupted ? err : new AgentFailedError(`agent failed: ${message}`)
      } finally {
        clearDeadline()
        await transcript.close().catch(() => {})
        const checkout = remote ?? lost
        if (checkout) {
          // A failed or interrupted agent still hands back what it committed, as a local worktree
          // is preserved; if that fails, the remote worktree stays for inspection.
          if (remote && !collected) {
            collected = await this.collectRemote(remote, spec.provider, AbortSignal.timeout(REMOTE_SALVAGE_TIMEOUT_MS)).catch((err: Error) => {
              this.log(`[${label}] could not collect from ${remote!.where}; its worktree is kept there: ${err.message}`)
              return undefined
            })
          }
          if (remote && collected) {
            await remote.cleanup().catch((err: Error) => this.log(`[${label}] cleanup of ${remote!.where} failed: ${err.message}`))
          }
          // Its machine cannot be reached: the commits it sent while working still get their branch.
          collected ??= await checkout.publishReceived().catch((err: Error) => {
            this.log(`[${label}] ${err.message}`)
            return undefined
          })
          this.remoteBranches.delete(checkout.branch)
          if (fallbacks.length > 0) await settleHandovers(checkout.origin, [collected?.head ?? checkout.origin]).catch(unsettled)
          if (collected?.changed) {
            this.o.events.emit({
              type: "agent",
              ...where,
              index,
              phaseIndex,
              phaseTitle,
              label,
              provider: spec.provider,
              model: spec.model,
              state: outcome,
              worktreeBranch: collected.branch,
              ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
            })
          }
        }
        if (worktree) {
          if (fallbacks.length > 0) {
            // The branch is what the call reports; the worker may have left the checkout elsewhere.
            await Promise.all([headOf(worktree.path), ...(outcome === "done" ? [headOf(worktree.gitRoot, `refs/heads/${worktree.branch}`)] : [])])
              .then((tips) => settleHandovers(worktree!.base!, tips)).catch(unsettled)
          }
          // Thread the creation-time base through teardown (H10): the git-config fallback lives in
          // the SHARED .git/config, so parallel worktrees overwrite each other (last-writer-wins).
          const teardown = await this.worktreeMutex
            .run(() => teardownWorktree({ gitRoot: worktree!.gitRoot, worktree: { path: worktree!.path, branch: worktree!.branch, base: worktree!.base, preexistingBranch: worktree!.preexistingBranch } }))
            .catch(() => undefined)
          if (teardown?.changed) {
            // Trailing event re-stating the terminal state with where the preserved edits live (L14)
            // — renderers dedupe terminal rows, so this only surfaces the worktree fields.
            this.o.events.emit({
              type: "agent",
              ...where,
              index,
              phaseIndex,
              phaseTitle,
              label,
              provider: spec.provider,
              model: spec.model,
              state: outcome,
              worktreeBranch: teardown.preservedBranch,
              worktreePath: teardown.preservedPath,
              ...(claudeProfileLabel ? { claudeProfileLabel } : {}),
            })
          }
        }
      }
    })) as T
  }

  private finalizeResult(spec: AgentSpec, result: AgentResult): unknown {
    if (!spec.schema) return result.text
    if (result.structured !== undefined) {
      const normalized = stripNullOptionals(result.structured, spec.schema)
      const check = validate(spec.schema, normalized)
      if (!check.ok) {
        throw new WorkflowError(`structured output failed schema: ${check.errors}; ${structuredOutputTextDiagnostic(result.text)}`)
      }
      return normalized
    }
    throw new WorkflowError(`agent({schema}) returned no structured output; ${structuredOutputTextDiagnostic(result.text)}`)
  }

  private launchProblem(spec: LaunchSpec): Promise<string | undefined> {
    const check = this.o.localLaunch
    if (!check) return Promise.resolve(undefined)
    let pending = this.launchChecks.get(spec.provider)
    if (!pending) {
      pending = check(spec)
      this.launchChecks.set(spec.provider, pending)
    }
    return pending
  }

  /**
   * Register this agent's route check, then wait for every registered check, including those that
   * siblings in the same fan-out add meanwhile, so no route starts work while another route's login
   * is being checked. Only this route's own failure rejects here; a sign-in failure on another
   * route has aborted the run.
   */
  private async signinBarrier(spec: AgentSpec, machine: RemoteMachine | undefined): Promise<string | undefined> {
    // Registered before any await, so a sibling's barrier already waits on this route.
    const launch = machine ? Promise.resolve(undefined) : this.launchProblem(spec)
    if (!this.o.signinChecks) return await launch
    const own = this.signedIn(spec, machine, launch)
    let seen: number
    do {
      seen = this.signins.size
      await Promise.allSettled(this.signins.values())
    } while (seen !== this.signins.size)
    await own
    if (this.o.signal.aborted) throw new AgentInterrupted()
    return await launch
  }

  /**
   * The route's sign-in check (provider, model, Claude profile, machine): the first agent of a
   * route runs it, the rest wait on the same check. A failure stops the whole run.
   */
  private signedIn(spec: AgentSpec, machine: RemoteMachine | undefined, launch: Promise<string | undefined>): Promise<void> {
    const route = signinRoute(spec)
    const key = [route.provider, route.model ?? "", route.claudeProfile ?? "", machine?.hostId ?? ""].join("\0")
    let check = this.signins.get(key)
    if (!check) {
      const remote = this.o.remote
      // A provider this machine cannot launch gets no probe: its agents fail on the launch check.
      check = launch.then((problem) => problem !== undefined ? undefined : checkSignin(
        machine && remote
          ? (signal) => remoteSignin({ machine, transport: remote.transport, route, gate: this.o.gate, fake: remote.fake, claudeModel: remote.claudeModel, signal })
          : (signal) => signinCall(this.o.factory, route, signal, this.o.gate),
        route, machine?.label ?? "this machine", this.o.signal,
        this.o.gate?.origin ? () => this.o.gate!.check(spec, this.o.signal) : undefined,
      ))
      check.catch((err) => {
        if (err instanceof SigninError) this.o.onSigninFailure?.(err.message)
      })
      this.signins.set(key, check)
    }
    return check
  }

  /** `writable`: an explicit `worktree` makes a read-only agent `workspace-write`; one implied by `machine` keeps the sandbox. */
  private async setupWorktree(spec: AgentSpec, wt: boolean | string, index: number, writable: boolean, resumeExisting: boolean, handover: boolean): Promise<Worktree & { gitRoot: string }> {
    const gitRoot = await findGitRoot(spec.cwd)
    if (!gitRoot) throw new WorkflowError("worktree: true requires the cwd to be a git repository")
    const args = { gitRoot, runId: this.o.runId, index, branch: typeof wt === "string" ? wt : undefined }
    const created = await this.worktreeMutex.run(() => resumeExisting
      ? resumeWorktree(args, new HandoverRefs(gitRoot, args.runId, index), (message) => this.log(`agent ${index}: ${message}`))
      : createWorktree(args))
    spec.cwd = created.path
    if (writable && spec.sandbox === "read-only") spec.sandbox = "workspace-write"
    spec.instructions = `${spec.instructions ?? ""}\n\nYou are in an isolated git worktree at ${created.path}; changes here do not affect the main directory or other agents.`.trim()
    if (resumeExisting && !handover && spec.sandbox !== "read-only") {
      spec.instructions = `${spec.instructions}\n\nAn earlier session may have started this task before the run was stopped and resumed. You cannot see that session. Any file changes it made are still in place, so check them before repeating work.`
    }
    const start = await headOf(created.path)
    // A resumed agent with fallbacks is told in its prompt.
    if (!handover && start !== created.base) spec.instructions += ` ${earlierCommitsNote(created.branch, created.base!, start)}`
    return { ...created, gitRoot }
  }

  /** The instabox name agent({ machine }) names, else undefined. */
  private instaboxName(opts: AgentOpts | undefined): string | undefined {
    const raw: unknown = opts?.machine
    if (typeof raw !== "string") return undefined
    const name = raw.trim().toLowerCase()
    return this.o.instaboxes?.names.includes(name) ? name : undefined
  }

  /** Resolve agent({ machine }) to a remote machine, or undefined for this machine. */
  private resolveMachine(opts: AgentOpts | undefined, spec: AgentSpec): RemoteMachine | undefined {
    const raw: unknown = opts?.machine
    if (raw === undefined) return undefined
    if (typeof raw !== "string" || !raw.trim()) {
      throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: "machine must be a non-empty machine name" })
    }
    let placed: RemoteMachine | "local"
    try {
      placed = (this.o.machines ?? MachinePlan.empty()).resolve(raw)
    } catch (err) {
      // An undeclared machine is an authoring error: abort the run rather than null one item.
      if (err instanceof MachineError) throw new WorkflowError(err.message)
      throw err
    }
    if (placed === "local") return undefined
    const unavailable = providerUnavailable(placed, spec.provider)
    if (unavailable) throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: unavailable })
    if (!this.o.remote) throw new WorkflowError("remote agents need a remote transport; run through runWorkflow")
    return placed
  }

  private async setupRemote(spec: AgentSpec, machine: RemoteMachine, wt: boolean | string | undefined, branches: string[], index: number, signal: AbortSignal, continues: RemoteCheckout | undefined, keepWork: boolean, resumed: boolean): Promise<RemoteCheckout> {
    const gitRoot = await findGitRoot(spec.cwd)
    if (!gitRoot) throw new WorkflowError(`machine: ${machine.label} requires the cwd to be a git repository`)
    const branch = typeof wt === "string" ? wt : `aw/${this.o.runId}-${index}`
    // A checkout that continues a lost one already holds the branch.
    if (!continues && this.remoteBranches.has(branch)) {
      throw new AgentError({ provider: spec.provider, code: "unsupported_option", message: `branch ${branch} is already the target of another running agent in this run` })
    }
    this.remoteBranches.add(branch)
    const saved = new HandoverRefs(gitRoot, this.o.runId, index)
    let checkout: RemoteCheckout
    try {
      let start = await saved.latest(progressRef(this.o.runId, index))
      const tip = await unmergedTip(gitRoot, branch)
      if (!continues && start && tip && !(await contains(gitRoot, start, tip))) {
        this.log(`agent ${index}: ${branch} has commits that an earlier attempt's work lacks, so it starts from the branch; that work is kept at ${await saved.keep(start)}`)
        start = tip
      }
      checkout = await RemoteCheckout.prepare({
        machine,
        transport: this.o.remote!.transport,
        gitRoot,
        runId: this.o.runId,
        index,
        branch,
        branches,
        ...(continues ? { continues } : {}),
        ...(keepWork ? { keep: async (head) => void await saved.keep(head) } : {}),
        start,
        lock: (fn) => this.worktreeMutex.run(fn),
      }, signal)
    } catch (err) {
      if (!continues) this.remoteBranches.delete(branch)
      throw new AgentError({ provider: spec.provider, code: "remote_checkout_failed", message: `could not prepare a checkout on ${machine.label}: ${(err as Error).message}`, cause: err })
    }
    spec.cwd = checkout.path
    // As for a local worktree, an explicit `worktree` makes a read-only agent's checkout writable; an
    // implied one keeps the resolved sandbox, so a read-only reviewer stays read-only.
    if (wt && spec.sandbox === "read-only") spec.sandbox = "workspace-write"
    spec.instructions = `${spec.instructions ?? ""}\n\nYou are in an isolated git worktree at ${checkout.path} on ${machine.label}; changes here do not affect the main directory or other agents.`.trim()
    if (!resumed && !continues && checkout.base !== checkout.origin) spec.instructions += ` ${earlierCommitsNote(branch, checkout.origin, checkout.base)}`
    return checkout
  }

  private async collectRemote(checkout: RemoteCheckout, provider: AgentSpec["provider"], signal: AbortSignal): Promise<CollectResult> {
    try {
      return await checkout.collect(signal)
    } catch (err) {
      throw new AgentError({ provider, code: "remote_collect_failed", message: `could not bring the agent's changes back from ${checkout.where}: ${(err as Error).message}`, cause: err })
    }
  }

  private async parallel<T>(thunks: Array<() => Promise<T>>): Promise<T[]> {
    return (await this.parallelSettled(thunks)).map((item) => item.ok ? item.value : null as unknown as T)
  }

  private async parallelSettled<T>(thunks: Array<() => Promise<T>>): Promise<Array<Settled<T>>> {
    if (!Array.isArray(thunks)) throw new WorkflowError("parallel() expects an array of functions")
    if (thunks.length > this.o.defaults.maxFanout)
      throw new WorkflowError(`parallel(): ${thunks.length} items exceeds the ${this.o.defaults.maxFanout} fan-out cap`)
    // Each fan-out CALL is its own lineage node, keyed by this branch's call counter: two
    // sequential identical parallel() calls in one branch must derive distinct child lineages, or
    // their agents collide on the same journal slots → wrong-result replay on resume (C1).
    const ctx = this.ctx()
    const callKey = branchKey(ctx.branchKey, "parallel", ctx.fanoutIndex++)
    return await Promise.all(
      thunks.map(async (fn, i): Promise<Settled<T>> => {
        if (typeof fn !== "function")
          throw new WorkflowError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)")
        const child = newKeyContext(branchKey(callKey, "branch", i), this.o.seed)
        try {
          return { ok: true, value: await this.ctxStore.run(child, fn) }
        } catch (err) {
          // Control-flow errors (Ctrl-C, budget/fan-out caps, runaway-loop) must propagate — turning
          // them into null silently poisons results and lets a doomed body keep running/spinning.
          if (isControlFlow(err)) throw err
          const error = err instanceof Error ? err.message : String(err)
          this.log(`parallel[${i}] failed: ${error}`)
          return { ok: false, error }
        }
      }),
    )
  }

  private async pipeline(items: unknown[], ...stages: PipelineStage[]): Promise<unknown[]> {
    if (!Array.isArray(items)) throw new WorkflowError("pipeline() expects an array as the first argument")
    if (items.length > this.o.defaults.maxFanout)
      throw new WorkflowError(`pipeline(): ${items.length} items exceeds the ${this.o.defaults.maxFanout} fan-out cap`)
    // Same call-counter lineage as parallel(): repeated identical pipeline() calls stay distinct.
    const ctx = this.ctx()
    const callKey = branchKey(ctx.branchKey, "pipeline", ctx.fanoutIndex++)
    return await Promise.all(
      items.map(async (item, index) => {
        // Each item is its own branch; each stage descends one more level. Keys depend on the
        // (call, item, stage) position, never on which item finishes first.
        const itemCtx = newKeyContext(branchKey(callKey, "item", index), this.o.seed)
        let prev: unknown = item
        try {
          for (let s = 0; s < stages.length; s++) {
            if (prev === null) break
            const stage = stages[s]!
            const stageCtx = newKeyContext(branchKey(itemCtx.branchKey, "stage", s), this.o.seed)
            const value = prev
            prev = await this.ctxStore.run(stageCtx, () => stage(value, item, index))
          }
          return prev
        } catch (err) {
          if (isControlFlow(err)) throw err
          this.log(`pipeline[${index}] failed: ${(err as Error).message}`)
          return null
        }
      }),
    )
  }
}

/**
 * Errors that must abort the whole fan-out rather than degrade to a null result: interruption
 * (Ctrl-C) and the runtime's own invariants (budget/agent caps, duplicate explicit keys). A single
 * agent's failure — AgentError from the worker, or its AgentFailedError wrap (e.g. a persistent
 * schema miss) — nulls only its own item, matching the baseline per-item semantics.
 */
function hasProviderUsage(usage: Partial<AgentUsage> | undefined): boolean {
  return (usage?.inputTokens ?? 0) > 0 || (usage?.outputTokens ?? 0) > 0
}

function isProviderProgress(event: WorkerProgress): boolean {
  switch (event.kind) {
    case "text":
    case "reasoning":
      return event.text.trim().length > 0
    case "tool":
    case "answer":
      return true
    case "tool-result":
      return event.name !== "codex-thread-cleanup"
    case "usage":
      return hasProviderUsage(event.usage)
    case "phase":
      // Codex has finished its working turn; ACP workers have received answer bytes
      // they must buffer or emit before publishing the verified result.
      // Claude's stream has opened: Opus can then think for minutes before any text or tool call.
      return event.phase === "extraction" || event.phase === "claude-response" || event.phase === "cursor-response" || event.phase === "antigravity-response"
    default:
      // A local phase change or profile label does not mean the provider has begun work.
      return false
  }
}

/** The connection to the agent's machine ended, rather than the machine reporting a failure. */
function lostConnection(err: unknown): boolean {
  return err instanceof AgentError && err.cause instanceof RemoteConnectionError
}

function isControlFlow(err: unknown): boolean {
  return providerHeld(err) || err instanceof AgentInterrupted || (err instanceof WorkflowError && !(err instanceof AgentFailedError))
}

/** The accounts agent({ claudeFallback }) names, in order. */
function claudeFallbacks(opts: AgentOpts | undefined, spec: AgentSpec): string[] {
  const raw: unknown = opts?.claudeFallback
  if (raw === undefined) return []
  const refuse = (message: string): never => {
    throw new AgentError({ provider: spec.provider, code: "unsupported_option", message })
  }
  const listed: unknown[] = Array.isArray(raw) ? raw : [raw]
  if (listed.some((id) => typeof id !== "string" || !id.trim())) refuse("claudeFallback must be a stable profile id or an array of them")
  const profiles = (listed as string[]).map((id) => id.trim())
  if (spec.provider !== "claude-code") refuse("claudeFallback is claude-code-only; omit it or use the claude-code provider")
  // Without a pinned first account, Subscription Picker could pick the very one that is to take over.
  if (profiles.length > 0 && spec.claudeProfile === undefined) refuse("claudeFallback needs claudeProfile, the account that starts the call")
  if (new Set([spec.claudeProfile, ...profiles]).size !== profiles.length + 1 && profiles.length > 0) refuse("claudeFallback must name each account once, and not the call's own claudeProfile")
  return profiles
}

/** The local branches agent({ branches }) asks to have on its machine. */
function requestedBranches(opts: AgentOpts | undefined, provider: AgentSpec["provider"]): string[] {
  const raw: unknown = opts?.branches
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.some((name) => typeof name !== "string" || !name)) {
    throw new AgentError({ provider, code: "unsupported_option", message: "branches must be an array of local branch names" })
  }
  return [...new Set(raw as string[])]
}

function isStructuredOutputFailure(err: WorkflowError): boolean {
  return (
    err.message.startsWith("structured output failed schema") ||
    err.message.startsWith("agent({schema}) returned no structured output")
  )
}

function withNote(spec: AgentSpec, note: string): AgentSpec {
  return { ...spec, instructions: `${spec.instructions ?? ""}\n\n${note}`.trim() }
}

/** The error without the excerpt of the agent's own output, which must not be repeated as instructions. */
function withoutOutputText(message: string): string {
  return message.split("; output text (")[0]!
}

function structuredOutputTextDiagnostic(text: string): string {
  const edgeLength = 1_000
  const excerpt = text.length <= edgeLength * 2
    ? text
    : `${text.slice(0, edgeLength)}\n... [truncated] ...\n${text.slice(-edgeLength)}`
  return `output text (${text.length} chars): ${JSON.stringify(excerpt)}`
}

function firstLine(s: string): string {
  const line = s.split("\n").find((l) => l.trim().length > 0) ?? s
  return line.length > 60 ? line.slice(0, 59) + "…" : line
}

function preview(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v)
  if (!s) return ""
  return s.length > 400 ? s.slice(0, 399) + "…" : s
}
