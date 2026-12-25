// A remote agent from the run's side (ADR 0003): RemoteCheckout moves the run's commit and the
// branches the agent asked for to the machine and the agent's commits back, and RemoteWorker runs the turn there
// behind the ordinary Worker interface, so the runtime's journal, schema, retry and event paths
// stay the local ones.

import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import type { AgentResult, AgentSpec, ProviderId } from "../dsl/types.js"
import { AgentError, AgentInterrupted, type PreparedAgentCall, type Worker, type WorkerContext } from "../worker/index.js"
import { RemoteConnectionError, RemoteReplyError, remoteCall, remoteCommandLine, type RemoteTransport } from "./client.js"
import { buildArchive, buildId, NO_BUILD } from "./build.js"
import { defaultMachineSources, MachineError, resolveMachines, type MachineEntry, type MachinePlan, type MachineSources, type RemoteMachine } from "./machines.js"
import type { SigninRoute } from "../runtime/preflight.js"
import type { ProviderGate } from "../runtime/provider-gate.js"
import { contains, unmergedTip } from "../runtime/worktree.js"
import { PROTOCOL_VERSION, type CollectReply, type HaveReply, type HelloReply, type PrepareReply, type RunReply } from "./protocol.js"

const exec = promisify(execFile)

/**
 * Checkout transfer calls are bounded (and by the agent's deadline); a stuck one is a lost connection.
 * InstaBox can pause a machine for about 40 minutes and bring it back with its connections intact, so
 * a silent transfer gets longer than that. A silent `run` has no limit but the agent's deadline.
 */
const TRANSFER_TIMEOUT_MS = 60 * 60_000
const CLEANUP_TIMEOUT_MS = 2 * 60_000
const HELLO_TIMEOUT_MS = 30_000
/** How long a new thread VM may take to answer; one failed call says nothing yet. */
export const ANSWER_WAIT_MS = 2 * 60_000
const ANSWER_POLL_MS = 5_000
const INSTALL_TIMEOUT_MS = 5 * 60_000
/** How long an aborted `run` may take to report before its ssh is killed. */
const RUN_ABORT_GRACE_MS = 15_000
const ZERO_SHA = "0".repeat(40)

let lastGeneration = 0
/** A strictly increasing snapshot stamp, so a machine can tell a delayed older manifest apart. */
function nextGeneration(): number {
  lastGeneration = Math.max(Date.now(), lastGeneration + 1)
  return lastGeneration
}

/**
 * Resolve the declared machines and prove each remote one answers `hello` in-band with this
 * protocol version, this build, and the host id it was chosen as. A machine without this build is sent
 * it first. Runs before the first agent starts; every problem is reported at once. `answer`: a call that
 * gets no answer is made again for this long.
 */
export async function planMachines(names: string[], transport: RemoteTransport, sources: MachineSources = defaultMachineSources, extra: MachineEntry[] = [], answer?: { waitMs: number; signal: AbortSignal }): Promise<MachinePlan> {
  const plan = await resolveMachines(names, sources, extra)
  const problems: string[] = []
  const until = Date.now() + (answer?.waitMs ?? 0)
  const signal = answer?.signal
  await Promise.all(plan.remotes().map(async (machine) => {
    let hello: HelloReply
    let sent = false
    try {
      for (;;) {
        let lacksBuild = false
        try {
          hello = (await remoteCall({ machine, transport, command: "hello", request: {}, signal, timeoutMs: HELLO_TIMEOUT_MS, abortGraceMs: 0, anyProtocol: true })) as HelloReply
          break
        } catch (err) {
          lacksBuild = !sent && err instanceof RemoteReplyError && err.code === NO_BUILD
          if (!lacksBuild && (err instanceof RemoteReplyError || signal?.aborted || Date.now() >= until)) throw err
        }
        if (lacksBuild) {
          sent = true
          try {
            await remoteCall({ machine, transport, command: "install", request: {}, payload: await buildArchive(), signal, timeoutMs: INSTALL_TIMEOUT_MS, abortGraceMs: 0 })
          } catch (err) {
            problems.push(`cannot install this run's OmegaCode build on machine ${machine.label}: ${(err as Error).message}`)
            return
          }
        } else await sleep(ANSWER_POLL_MS, undefined, { signal })
      }
    } catch (err) {
      problems.push(`machine ${machine.label} is unreachable as \`ssh ${machine.ssh}\` running \`${remoteCommandLine("hello", machine.bbThreadId)}\`: ${(err as Error).message}`)
      return
    }
    if (hello?.protocol !== PROTOCOL_VERSION) {
      problems.push(`machine ${machine.label} runs OmegaCode ${hello?.version ?? "unknown"} with remote protocol ${hello?.protocol}; this run needs protocol ${PROTOCOL_VERSION} — update OmegaCode there`)
    } else if (hello.hostId !== machine.hostId) {
      problems.push(`\`ssh ${machine.ssh}\` reaches BB machine ${hello.hostId ?? "(unknown host id)"}, not ${machine.label} (${machine.hostId}) — fix its "ssh" entry in the machine table`)
    } else if (hello.build !== buildId()) {
      problems.push(`machine ${machine.label} runs a different OmegaCode build (${hello.version} build ${hello.build ?? "unknown"}; this run is build ${buildId()})`)
    }
  }))
  if (problems.length > 0) throw new MachineError(problems.join("; "))
  return plan
}

/** Whether a machine whose connection was lost answers `hello` as itself. */
export async function answersHello(machine: RemoteMachine, transport: RemoteTransport): Promise<boolean> {
  return remoteCall({ machine, transport, command: "hello", request: {}, timeoutMs: HELLO_TIMEOUT_MS, abortGraceMs: 0 })
    .then((hello) => (hello as HelloReply).hostId === machine.hostId, () => false)
}

async function git(cwd: string, args: string[], input?: string): Promise<string> {
  const run = exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  if (input !== undefined) run.child.stdin?.end(input)
  const { stdout } = await run
  return stdout.trim()
}

/** The machine's tips that this repository also has, as bundle negations; one git call. */
async function negations(gitRoot: string, tips: string[]): Promise<string[]> {
  const valid = tips.filter((tip) => /^[0-9a-f]{40,64}$/.test(tip))
  if (valid.length === 0) return []
  const types = (await git(gitRoot, ["cat-file", "--batch-check=%(objecttype)"], valid.map((tip) => `${tip}^{commit}`).join("\n") + "\n")).split("\n")
  return valid.filter((_, i) => types[i] === "commit").map((tip) => `^${tip}`)
}

/**
 * One cache repository per source repository on each machine: its name, first root commit, and a
 * hash of this host and its Git directory, so two clones never fight over the cache's branches.
 */
async function cacheIdentity(gitRoot: string): Promise<{ key: string; root: string }> {
  const root = (await git(gitRoot, ["rev-list", "--max-parents=0", "HEAD"])).split("\n").sort()[0]!
  const commonDir = realpathSync(resolve(gitRoot, await git(gitRoot, ["rev-parse", "--git-common-dir"])))
  const source = createHash("sha256").update(`${hostname()}\0${commonDir}`).digest("hex").slice(0, 8)
  const name = basename(gitRoot).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[._-]+/, "") || "repo"
  return { key: `${name}-${root.slice(0, 12)}-${source}`, root }
}

export interface LocalGitLock {
  <T>(fn: () => Promise<T>): Promise<T>
}

export interface RemoteCheckoutArgs {
  machine: RemoteMachine
  transport: RemoteTransport
  gitRoot: string
  runId: string
  index: number
  /** The local branch that receives the agent's commits. */
  branch: string
  /** Local branches the agent asked to have on the machine. */
  branches: string[]
  /** This agent's checkout on a machine that was lost: start from the last commit it sent. */
  continues?: RemoteCheckout
  /** A resumed agent's saved work: start from this commit instead of the branch's own commits or the run's `HEAD`. */
  start?: string | undefined
  /** Called before the branch moves to `head`, so a run that dies in between still finds that work. */
  keep?: (head: string) => Promise<void>
  /** Serializes this run's mutations of the local repository (the runtime's worktree mutex). */
  lock: LocalGitLock
}

export interface CollectResult {
  changed: boolean
  /** The local branch now holding the agent's commits (only when changed). */
  branch?: string
  head?: string
}

/** Where an agent's commits are held while it works. */
export function progressRef(runId: string, index: number): string {
  return `refs/omegacode/progress/${runId}-${index}`
}

export class RemoteCheckout {
  /** The newest commit the agent has sent back while working, held on `progressRef`. */
  received?: string
  private receiving: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly a: RemoteCheckoutArgs,
    readonly repoKey: string,
    /** This attempt's worktree name on the machine. */
    readonly name: string,
    /** The commit this attempt's worktree started from. */
    readonly base: string,
    /** The run's commit the agent's first attempt started from; `base` unless this one continues another. */
    readonly origin: string,
    /** The local branch's tip when the agent started (ZERO_SHA when absent): the publish's expected old value. */
    private readonly expectedTip: string,
    readonly path: string,
    /** Bundle bytes sent to the machine; 0 when it already had every commit. */
    readonly sentBytes: number,
  ) {}

  get gitRoot(): string {
    return this.a.gitRoot
  }

  get branch(): string {
    return this.a.branch
  }

  /** Where commits sent while the agent works are kept until its branch is published. */
  get progressRef(): string {
    return progressRef(this.a.runId, this.a.index)
  }

  get where(): string {
    return `${this.a.machine.label}:${this.path}`
  }

  /** Send the run's HEAD and the requested branches to the machine and add this attempt's worktree there. */
  static async prepare(a: RemoteCheckoutArgs, signal: AbortSignal): Promise<RemoteCheckout> {
    // A fresh name per attempt: a worktree kept after a failed collection is never reused.
    const name = `${a.runId}-${a.index}-${randomBytes(3).toString("hex")}`
    const { key, root } = await cacheIdentity(a.gitRoot)
    const call = (command: "have" | "prepare", request: unknown, payload?: Buffer) =>
      remoteCall({ machine: a.machine, transport: a.transport, command, request, payload, signal, timeoutMs: TRANSFER_TIMEOUT_MS, abortGraceMs: 0 })
    const { tips } = (await call("have", { repoKey: key, root })) as HaveReply
    // Negate every tip the machine reported that this repository also has, so only missing
    // history travels. A tip unknown here is skipped; the bundle is then merely larger.
    const negatives = await negations(a.gitRoot, tips)
    const bundleRef = `refs/omegacode/xfer/${name}`
    await a.continues?.receiving
    const { base, origin, branches, expectedTip, payload, generation } = await a.lock(async () => {
      const generation = nextGeneration()
      const origin = a.continues?.origin ?? await git(a.gitRoot, ["rev-parse", "HEAD"])
      const tip = await unmergedTip(a.gitRoot, a.branch)
      const base = a.continues ? a.continues.received ?? a.continues.base : a.start ?? tip ?? origin
      if (!a.continues && tip && !(await contains(a.gitRoot, base, tip))) throw new Error(`branch ${a.branch} moved while its checkout was prepared`)
      const listed = await git(a.gitRoot, ["for-each-ref", "--format=%(objectname) %(refname:strip=2)", "refs/heads/"])
      const local = new Map((listed ? listed.split("\n") : []).map((line) => {
        const space = line.indexOf(" ")
        return [line.slice(space + 1), line.slice(0, space)] as const
      }))
      const missing = a.branches.filter((name) => !local.has(name))
      if (missing.length > 0) throw new Error(`no local branch named ${missing.join(", ")} in ${a.gitRoot}`)
      const branches = Object.fromEntries(a.branches.map((name) => [name, local.get(name)!]))
      const expectedTip = a.continues?.expectedTip ?? local.get(a.branch) ?? ZERO_SHA
      const dir = mkdtempSync(join(tmpdir(), "omegacode-bundle-"))
      try {
        await git(a.gitRoot, ["update-ref", bundleRef, base])
        const file = join(dir, "out.bundle")
        const created = await git(a.gitRoot, ["bundle", "create", "-q", file, bundleRef, ...a.branches.map((name) => `refs/heads/${name}`), ...negatives]).then(() => true, (err: { stderr?: string }) => {
          // The machine already has every object; the branch manifest alone moves the names.
          if (String(err.stderr).includes("empty bundle")) return false
          throw err
        })
        return { base, origin, branches, expectedTip, generation, payload: created ? readFileSync(file) : undefined }
      } finally {
        await git(a.gitRoot, ["update-ref", "-d", bundleRef]).catch(() => {})
        rmSync(dir, { recursive: true, force: true })
      }
    })
    let prepared: PrepareReply
    try {
      prepared = (await call("prepare", {
        repoKey: key,
        name,
        base,
        generation,
        branches,
        payloadBytes: payload?.length ?? 0,
        ...(payload ? { payloadSha256: createHash("sha256").update(payload).digest("hex") } : {}),
      }, payload)) as PrepareReply
    } catch (err) {
      // The machine may have added the worktree before the reply was lost. Remove it by name; the
      // helper's repository lock orders this after a prepare that is still finishing there.
      await cleanupAttempt(a.machine, a.transport, key, name).catch(() => {})
      throw err
    }
    return new RemoteCheckout(a, key, name, base, origin, expectedTip, prepared.path, payload?.length ?? 0)
  }

  /** Keep a bundle of the agent's commits that its machine sent while it works. */
  receive(bundle: Buffer): Promise<void> {
    const kept = this.receiving.then(() => this.a.lock(async () => {
      await this.fetchBundle(bundle, "HEAD", this.progressRef)
      this.received = await git(this.a.gitRoot, ["rev-parse", this.progressRef])
    }))
    this.receiving = kept.catch(() => {})
    return kept
  }

  /** Publish the commits received so far, for an agent whose machine can no longer be collected from. */
  async publishReceived(): Promise<CollectResult> {
    await this.receiving
    return this.a.lock(() => this.publish(this.received ?? this.base, this.progressRef))
  }

  /** Verify a bundle and fetch its `from` ref to `to` in the local repository. */
  private async fetchBundle(bundle: Buffer, from: string, to: string): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "omegacode-bundle-"))
    try {
      const file = join(dir, "in.bundle")
      writeFileSync(file, bundle)
      await git(this.a.gitRoot, ["bundle", "verify", "-q", file])
      await git(this.a.gitRoot, ["fetch", "-q", "--no-tags", file, `+${from}:${to}`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** Move the agent's branch to `head`, already in this repository on `kept`. Call with the lock held. */
  private async publish(head: string, kept: string, signal?: AbortSignal): Promise<CollectResult> {
    const { gitRoot, branch } = this.a
    const drop = (ref: string) => git(gitRoot, ["update-ref", "-d", ref]).catch(() => {})
    if ((await git(gitRoot, ["rev-list", "--count", `${this.origin}..${head}`])) === "0") {
      await drop(this.progressRef)
      return { changed: false }
    }
    await this.a.keep?.(head)
    const worktrees = await git(gitRoot, ["worktree", "list", "--porcelain"])
    if (worktrees.split("\n").includes(`branch refs/heads/${branch}`)) {
      throw new Error(`branch ${branch} is checked out in a local worktree; the agent's commits are kept at ${kept}`)
    }
    // A collection that lost the deadline race must not publish after the failure is journaled.
    if (signal?.aborted) throw new AgentInterrupted()
    // Compare-and-swap against the tip recorded when the agent started.
    await git(gitRoot, ["update-ref", `refs/heads/${branch}`, head, this.expectedTip]).catch(() => {
      throw new Error(`branch ${branch} moved while the agent ran; the agent's commits are kept at ${kept}`)
    })
    await drop(kept)
    if (kept !== this.progressRef) await drop(this.progressRef)
    return { changed: true, branch, head }
  }

  /**
   * Bring the agent's commits (and a snapshot commit of anything left uncommitted) into the local
   * repository on the agent's branch. Throws when they did not arrive intact or the branch moved.
   */
  async collect(signal: AbortSignal): Promise<CollectResult> {
    const { head, bundle } = await this.fetchWork(signal)
    // Nothing beyond where this attempt started, which can itself be ahead of the run's commit.
    if (!bundle) return this.a.lock(() => this.publish(head, this.progressRef, signal))
    return this.a.lock(async () => {
      const incoming = `refs/omegacode/incoming/${this.name}`
      await this.receiveHead(bundle, head, incoming)
      return this.publish(head, incoming, signal)
    })
  }

  /**
   * As `collect`, between two workers of one agent: the first one's processes are stopped and its work
   * is held here on `progressRef`, while the branch stays unpublished and the checkout stays in use.
   */
  async checkpoint(signal: AbortSignal): Promise<string> {
    const { head, bundle } = await this.fetchWork(signal, true)
    if (bundle) await this.a.lock(() => this.receiveHead(bundle, head, this.progressRef))
    this.received = head
    return head
  }

  /** Stop the agent's processes, snapshot its checkout and read its head, with a bundle when it is past `base`. */
  private async fetchWork(signal: AbortSignal, continues = false): Promise<{ head: string; bundle?: { bytes: Buffer; ref: string } }> {
    let bundle: Buffer | undefined
    const reply = (await remoteCall({
      machine: this.a.machine,
      transport: this.a.transport,
      command: "collect",
      request: { repoKey: this.repoKey, name: this.name, base: this.base, index: this.a.index, ...(continues ? { continues } : {}) },
      signal,
      timeoutMs: TRANSFER_TIMEOUT_MS,
      abortGraceMs: 0,
      onBytes: (bytes) => { bundle = bytes },
    })) as CollectReply
    await this.receiving
    if (!reply.changed) return { head: reply.head ?? this.base }
    if (!bundle || !reply.head || !reply.ref) throw new RemoteConnectionError(`${this.where} reported changes but sent no bundle`)
    return { head: reply.head, bundle: { bytes: bundle, ref: reply.ref } }
  }

  private async receiveHead(bundle: { bytes: Buffer; ref: string }, head: string, to: string): Promise<void> {
    await this.fetchBundle(bundle.bytes, bundle.ref, to)
    const fetched = await git(this.a.gitRoot, ["rev-parse", to])
    if (fetched !== head) throw new RemoteConnectionError(`${this.where} sent ${fetched}, expected ${head}`)
  }

  async cleanup(): Promise<void> {
    await cleanupAttempt(this.a.machine, this.a.transport, this.repoKey, this.name)
  }
}

function cleanupAttempt(machine: RemoteMachine, transport: RemoteTransport, repoKey: string, name: string): Promise<unknown> {
  return remoteCall({ machine, transport, command: "cleanup", request: { repoKey, name }, timeoutMs: CLEANUP_TIMEOUT_MS })
}

export interface RemoteWorkerOpts {
  machine: RemoteMachine
  transport: RemoteTransport
  provider: ProviderId
  /** Worktree name on the machine, so a later collect can stop this run. */
  name: string
  fake: boolean
  claudeModel?: string
  /** Called with a bundle of the agent's commits each time its HEAD has moved while it works. */
  onCommits?: (bundle: Buffer) => void
  /** When the agent's time limit ends (this machine's clock); the machine enforces what is left. */
  deadlineAt?: number
}

/** The run's view of a failed remote call: the helper's AgentError, an interruption, or a lost connection. */
function remoteAgentError(err: unknown, provider: ProviderId, machine: RemoteMachine, signal: AbortSignal): unknown {
  if (err instanceof RemoteReplyError) {
    if (err.interrupted && signal.aborted) return new AgentInterrupted(err.message, err.usage)
    // The helper stops when its input ends. This run did not end it, so the link did.
    if (err.interrupted) return new AgentError({ provider, code: "remote_connection_lost", message: `the connection to ${machine.label} ended while its agent was working`, cause: new RemoteConnectionError(err.message) })
    return new AgentError({ provider, code: err.code, message: `${err.message} (on ${machine.label})`, retryable: err.retryable, usage: err.usage, accountLimit: err.accountLimit })
  }
  if (signal.aborted) return new AgentInterrupted()
  if (err instanceof RemoteConnectionError) {
    return new AgentError({ provider, code: "remote_connection_lost", message: err.message, retryable: false, cause: err })
  }
  return err
}

/** A route's sign-in check on the machine (`remote signin`); needs no checkout there. */
export async function remoteSignin(o: { machine: RemoteMachine; transport: RemoteTransport; route: SigninRoute; gate?: ProviderGate; fake: boolean; claudeModel?: string; signal: AbortSignal }): Promise<void> {
  try {
    await remoteCall({
      machine: o.machine,
      transport: o.transport,
      command: "signin",
      request: { origin: o.gate?.origin ?? null, route: o.route, fake: o.fake, ...(o.claudeModel ? { claudeModel: o.claudeModel } : {}) },
      signal: o.signal,
      abortGraceMs: RUN_ABORT_GRACE_MS,
      onProgress: e => {
        if (e.kind === "origin") o.gate?.carry(e.crewIds)
      },
    })
  } catch (err) {
    throw remoteAgentError(err, o.route.provider, o.machine, o.signal)
  }
}

/** Runs each attempt as one `remote run` call on the machine. */
export class RemoteWorker implements Worker {
  readonly id: ProviderId
  constructor(private readonly o: RemoteWorkerOpts) {
    this.id = o.provider
  }

  async runAgent(spec: AgentSpec, ctx: WorkerContext): Promise<AgentResult> {
    if (ctx.signal.aborted) throw new AgentInterrupted()
    const timeoutMs = this.o.deadlineAt === undefined ? undefined : Math.max(1, this.o.deadlineAt - Date.now())
    try {
      const reply = (await remoteCall({
        machine: this.o.machine,
        transport: this.o.transport,
        command: "run",
        request: {
          spec,
          origin: ctx.gate?.origin ?? null,
          name: this.o.name,
          fake: this.o.fake,
          ...(this.o.claudeModel ? { claudeModel: this.o.claudeModel } : {}),
          ...(ctx.accountTurn === undefined ? {} : { accountTurn: ctx.accountTurn }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        signal: ctx.signal,
        abortGraceMs: RUN_ABORT_GRACE_MS,
        onBytes: this.o.onCommits,
        onProgress: e => {
          if (e.kind === "origin") ctx.gate?.carry(e.crewIds)
          else ctx.onProgress(e)
        },
      })) as RunReply
      if (!reply?.result || typeof reply.result.text !== "string") {
        throw new AgentError({ provider: this.id, code: "remote_protocol", message: `${this.o.machine.label} returned a malformed agent result` })
      }
      return reply.result
    } catch (err) {
      throw remoteAgentError(err, this.id, this.o.machine, ctx.signal)
    }
  }

  /** A pinned profile is resolved on the machine, at each attempt (ADR 0003, Transport). */
  async prepareAgentCall(): Promise<PreparedAgentCall> {
    return (spec, ctx) => this.runAgent(spec, ctx)
  }

  async shutdown(): Promise<void> {}
}
