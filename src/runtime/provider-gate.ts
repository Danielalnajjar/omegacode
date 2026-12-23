import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { AgentSpec } from "../dsl/types.js"
import { BbOutage, isBbOutage, throughBbOutage } from "../worker/bb-outage.js"
import { AgentError, AgentInterrupted } from "../worker/index.js"

// null means standalone. An empty thread list means managed but unattributable.
export type DispatchOrigin = { threadIds: string[]; crewIds: string[] } | null
type Route = Pick<AgentSpec, "provider" | "model">
type Eligibility = { crewIds: string[]; allowed: boolean; reason: string | null }
const exec = promisify(execFile)

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0 && id.trim() === id)
}

export function parseOrigin(value: unknown): DispatchOrigin {
  if (value === null) return null
  const v = value as NonNullable<DispatchOrigin> | undefined
  if (!ids(v?.threadIds) || !v.threadIds.every(id => /^thr_[\w-]+$/.test(id)) || !ids(v.crewIds)) {
    return { threadIds: [], crewIds: ids(v?.crewIds) ? v.crewIds : [] }
  }
  return { threadIds: v.threadIds, crewIds: v.crewIds }
}

export function providerHeld(error: unknown): error is AgentError {
  return error instanceof AgentError && error.code === "provider_held"
}

function hold(route: Route, reason: string): AgentError {
  return new AgentError({
    code: "provider_held", provider: route.provider,
    message: `Provider held: ${route.provider}/${route.model ?? "default"}: ${reason}. Resume after the hold clears.`,
  })
}

async function eligibility(threadId: string, originCrewIds: string[], route: Route, signal: AbortSignal): Promise<Eligibility> {
  const dir = mkdtempSync(join(tmpdir(), "omega-crew-"))
  try {
    const file = join(dir, "input.json")
    writeFileSync(file, JSON.stringify({
      threadId, providerId: route.provider,
      ...(route.model == null ? {} : { model: route.model }), originCrewIds,
    }), { mode: 0o600 })
    const { stdout } = await exec(process.env.BB_CLI || "bb",
      ["plugin", "rpc", "call", "crew", "providerEligibility", "--input-file", file, "--json"],
      { signal, timeout: 10_000, maxBuffer: 64 * 1024 }).catch((err: { stdout?: string; stderr?: string }) => {
        throw isBbOutage(err.stdout, err.stderr) ? new BbOutage(err.stderr?.trim().split("\n")[0]) : err
      })
    const reply = JSON.parse(stdout)
    if (!ids(reply?.crewIds) || !originCrewIds.every(id => reply.crewIds.includes(id))
      || typeof reply.allowed !== "boolean"
      || (reply.reason !== null && typeof reply.reason !== "string")) {
      throw new Error("invalid providerEligibility response")
    }
    return reply
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** One gate per run (or remote turn). Remember attribution, never permission. */
export class ProviderGate {
  constructor(readonly origin: DispatchOrigin, private readonly onChange: (crewIds: string[]) => void) {}

  environment(): NodeJS.ProcessEnv {
    return this.origin ? { OMEGACODE_BB_ORIGIN: JSON.stringify(this.origin) } : { OMEGACODE_CHILD: "1" }
  }

  carry(crewIds: string[]): void {
    if (!this.origin || !ids(crewIds)) return
    const union = [...new Set([...this.origin.crewIds, ...crewIds])]
    if (union.length === this.origin.crewIds.length) return
    this.origin.crewIds = union
    this.onChange(union)
  }

  async check(route: Route, signal: AbortSignal, captureScope = false): Promise<void> {
    if (signal.aborted) throw new AgentInterrupted()
    if (!this.origin) return
    // These multi-provider CLIs otherwise select an unobservable local default.
    if ((route.provider === "pi" || route.provider === "opencode") && !route.model?.trim()) {
      throw hold(route, "a managed launch requires an explicit model")
    }
    // Only the governed transport and model aliases depend on RPC availability.
    // Ask Crew even on other lanes so nested work inherits its resolved scope.
    const governed = route.provider === "acp-antigravity" || /gemini/i.test(route.model ?? "")
    if (!governed && !captureScope) return
    if (!this.origin.threadIds.length && governed) throw hold(route, "missing BB thread identity")
    for (const threadId of this.origin.threadIds) {
      let reply: Eligibility
      try {
        // A parallel response can add a scope while this RPC is outstanding.
        // An allow must cover the full union at handoff, not an older subset.
        do {
          const ask = () => eligibility(threadId, this.origin!.crewIds, route, signal)
          // Only a governed route needs the answer to start.
          reply = await (governed ? throughBbOutage(ask, signal) : ask())
        } while (reply.allowed && !this.origin.crewIds.every(id => reply.crewIds.includes(id)))
      } catch (err) {
        if (signal.aborted) throw new AgentInterrupted()
        if (governed) throw hold(route, `Crew providerEligibility unavailable or invalid${err instanceof BbOutage ? `: ${err.message}` : ""}`)
        continue
      }
      this.carry(reply.crewIds)
      if (!reply.allowed) throw hold(route, reply.reason?.trim() || "Crew denied dispatch")
    }
    if (signal.aborted) throw new AgentInterrupted()
  }
}
