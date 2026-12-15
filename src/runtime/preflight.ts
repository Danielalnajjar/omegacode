// The sign-in check: before the first agent of a route (provider, model, Claude profile, machine)
// is dispatched, one tiny real call proves the route's login works, so an expired login fails
// the run up front instead of failing every agent on the route in turn.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentSpec } from "../dsl/types.js"
import { withRetry } from "../worker/errors.js"
import type { WorkerFactory } from "../worker/index.js"
import { providerHeld } from "./provider-gate.js"

/** Per attempt; a cold Codex app-server has taken 75 s to its first provider event. */
const TIMEOUT_MS = 3 * 60_000

/**
 * The agent's options without its task: the check runs the route as the agent would (a worker
 * that refuses read-only or needs an effort sees the agent's own choice), only with a tiny prompt.
 */
export type SigninRoute = Omit<AgentSpec, "prompt" | "cwd" | "instructions" | "schema" | "maxTurns">

/** A route's login is missing, expired or unusable. */
export class SigninError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SigninError"
  }
}

/** The tiny call itself, through this machine's worker for the route, in a scratch directory. */
export async function signinCall(factory: WorkerFactory, route: SigninRoute, signal: AbortSignal): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "omegacode-signin-"))
  try {
    const spec: AgentSpec = { ...route, prompt: "Reply with OK", cwd }
    const worker = factory.get(spec.provider, spec.serviceTier, spec.codexExecutionProfile)
    const ctx = { signal, onProgress: () => {} }
    const call = spec.claudeProfile !== undefined && worker.prepareAgentCall
      ? await worker.prepareAgentCall(spec, ctx)
      : worker.runAgent.bind(worker)
    await call(spec, ctx)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

/**
 * Run a route's check with a time limit, retrying once on a retryable provider error
 * (`beforeRetry` rechecks a Crew hold first). Throws SigninError naming the route, the machine
 * and the provider's first error line; a run abort or a Crew hold rethrows as it came.
 */
export async function checkSignin(check: (signal: AbortSignal) => Promise<void>, route: SigninRoute, where: string, signal: AbortSignal, beforeRetry?: () => Promise<void>): Promise<void> {
  let attempt = 0
  try {
    await withRetry(async () => {
      if (attempt++ > 0) await beforeRetry?.()
      const limit = AbortSignal.timeout(TIMEOUT_MS)
      const timedOut = new Promise<never>((_, reject) => limit.addEventListener("abort", () => reject(new Error(`no reply within ${TIMEOUT_MS / 1000}s`)), { once: true }))
      await Promise.race([check(AbortSignal.any([signal, limit])), timedOut])
    }, signal, { attempts: 2 })
  } catch (err) {
    if (signal.aborted || providerHeld(err)) throw err
    const message = (err instanceof Error ? err.message : String(err)).trim().split("\n")[0]
    const named = [route.model, route.claudeProfile !== undefined ? `profile ${route.claudeProfile}` : undefined].filter(Boolean).join(", ")
    throw new SigninError(`sign-in check failed for ${route.provider}${named ? ` (${named})` : ""} on ${where}: ${message}`)
  }
}
