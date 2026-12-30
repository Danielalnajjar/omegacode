// Books the memory of every helper on this machine with BB's host-admission ledger, the one every BB turn and
// heavy build on the machine asks too. A booking promises what a helper of its provider really uses; once it is
// bound to the helper's process, the ledger counts that process tree's own memory against the promise, and drops
// the booking when the process is gone, also after a crash of this run.

import { execFile } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import type { ProviderId } from "../dsl/types.js"
import type { MachineSources } from "../remote/machines.js"
import { AgentError, AgentInterrupted } from "../worker/index.js"
import { Semaphore } from "./semaphore.js"

const exec = promisify(execFile)

/**
 * What one helper takes at its peak, measured in December 2026 as the proportional memory (PSS) of its process
 * tree while it reviewed a file; builds and tests it may start book themselves. The Codex agents of a run share
 * one process, so each is booked as if it had its own. OpenCode and Pi are not measured and take the largest figure.
 */
export const HELPER_MIB: Record<ProviderId, number> = {
  "acp-antigravity": 520,
  "acp-cursor": 310,
  "claude-code": 600,
  codex: 270,
  grok: 240,
  muse: 305,
  opencode: 600,
  pi: 600,
}

/** A run that dies without a word is out of the ledger after this long at the latest. */
const TTL_MS = 10 * 60_000
const RENEW_MS = 2 * 60_000
const CALL_TIMEOUT_MS = 20_000
const MAX_WAIT_MS = 10_000
/** Each `bb` call is a Node process of its own, so a wide fan-out must not start them all at once. */
const PARALLEL_CLAIMS = 8
const PARALLEL_RENEWALS = 4

export interface HelperRequest {
  /** Unique among the machine's bookings. */
  id: string
  /** Shown by `bb host-admission status` and to whoever waits for this booking. */
  stage: string
  provider: ProviderId
  signal: AbortSignal
  /** The machine is short of memory now; called once per wait. */
  onWait: (reason: string) => void
}

export interface HelperBooking {
  /** The helper's current process; a retry binds its new one. */
  bind(pid: number): void
  release(): Promise<void>
}

/** Runs `bb host-admission <args>` and returns its JSON answer. */
export type LedgerCall = (args: string[]) => Promise<unknown>

const callBb: LedgerCall = async (args) => {
  const { stdout } = await exec(process.env.BB_CLI || "bb", ["host-admission", ...args, "--json"], { timeout: CALL_TIMEOUT_MS, killSignal: "SIGKILL" })
  return JSON.parse(stdout)
}

/** Undefined on a machine that is not enrolled with BB. */
export async function openMemoryLedger(sources: Pick<MachineSources, "localHostId">, warn: (message: string) => void): Promise<MemoryLedger | undefined> {
  const hostId = await sources.localHostId().catch(() => undefined)
  return hostId === undefined ? undefined : new MemoryLedger(hostId, warn)
}

interface Claim {
  admitted: boolean
  reason: string | null
  retryAfterMs: number | null
}

export class MemoryLedger {
  private readonly claims = new Semaphore(PARALLEL_CLAIMS)
  /** Apart from the claims, which hold their slot while they wait for memory, so running agents stay booked. */
  private readonly renewals = new Semaphore(PARALLEL_RENEWALS)
  private readonly live = new Set<Booking>()
  private renewing: Promise<unknown> | undefined
  private readonly timer: ReturnType<typeof setInterval>
  private warned = false

  constructor(private readonly hostId: string, private readonly warn: (message: string) => void, private readonly call: LedgerCall = callBb) {
    this.timer = setInterval(() => {
      this.renewing ??= Promise.all([...this.live].map((booking) => this.renewals.run(() => booking.renew()))).finally(() => { this.renewing = undefined })
    }, RENEW_MS)
    this.timer.unref()
  }

  /** Waits while the machine is short of memory. Undefined: the ledger did not answer, so the helper is not booked. */
  async book(request: HelperRequest): Promise<HelperBooking | undefined> {
    return await this.claims.run(async () => {
      const booking = new Booking(request, (args) => this.ask(args), () => this.live.delete(booking))
      let waiting = false
      for (;;) {
        const claim = await booking.claim()
        if (request.signal.aborted) {
          await booking.release()
          throw new AgentInterrupted()
        }
        if (!claim) return undefined
        if (claim.admitted) {
          this.live.add(booking)
          return booking
        }
        if (claim.retryAfterMs === null) {
          throw new AgentError({ provider: request.provider, code: "host_refused", message: claim.reason ?? "this machine takes no work" })
        }
        if (!waiting) request.onWait(claim.reason ?? "no reason given")
        waiting = true
        await delay(Math.min(claim.retryAfterMs, MAX_WAIT_MS), undefined, { signal: request.signal }).catch(() => { throw new AgentInterrupted() })
      }
    }, request.signal).catch((err) => { throw request.signal.aborted ? new AgentInterrupted() : err })
  }

  async close(): Promise<void> {
    clearInterval(this.timer)
    await Promise.all([...this.live].map((booking) => booking.release()))
  }

  private async ask(args: string[]): Promise<unknown> {
    const [command, ...rest] = args
    try {
      return await this.call([command!, "--host", this.hostId, ...rest])
    } catch (err) {
      if (!this.warned) this.warn(`the memory ledger did not answer, so helpers can run without a booking: ${(err as Error).message.split("\n", 1)[0]}`)
      this.warned = true
      return undefined
    }
  }
}

class Booking implements HelperBooking {
  private pid: number | undefined
  private released: Promise<void> | undefined
  /** One call at a time, so a late renewal cannot book again what a release has just freed. */
  private last: Promise<unknown> = Promise.resolve()

  constructor(private readonly request: HelperRequest, private readonly ask: LedgerCall, private readonly forget: () => void) {}

  async claim(): Promise<Claim | undefined> {
    const gib = (HELPER_MIB[this.request.provider] / 1024).toFixed(3)
    return await this.ask(["claim", "--op", this.request.id, "--kind", "omega", "--stage", this.request.stage.slice(0, 80), "--gib", gib, ...this.process()]) as Claim | undefined
  }

  bind(pid: number): void {
    this.pid = pid
    void this.renew()
  }

  renew(): Promise<unknown> {
    return this.last = this.last.then(async () => {
      if (this.released) return
      const beat = await this.ask(["heartbeat", "--op", this.request.id, ...this.process()]) as { ok: boolean } | undefined
      // Dropped between two processes of a retried helper, or by a restart of the ledger's host.
      if (beat?.ok === false && !this.released) await this.claim()
    })
  }

  release(): Promise<void> {
    return this.released ??= this.last.then(async () => {
      this.forget()
      await this.ask(["release", "--op", this.request.id])
    })
  }

  private process(): string[] {
    return ["--ttl", String(TTL_MS), ...(this.pid === undefined ? [] : ["--pid", String(this.pid)])]
  }
}
