// The sign-in check: before the first agent of a route (provider, model, Claude profile, machine)
// is dispatched, one tiny real call proves the route's login works, so an expired login fails
// the run up front instead of failing every agent on the route in turn.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentSpec } from "../dsl/types.js"
import { withRetry } from "../worker/errors.js"
import { AgentError, AgentInterrupted, type WorkerFactory } from "../worker/index.js"
import { providerHeld, type ProviderGate } from "./provider-gate.js"

/** Per attempt; a cold Codex app-server has taken 75 s to its first provider event. */
const TIMEOUT_MS = 3 * 60_000

/**
 * Only what a login and a launch need: the route itself plus the agent's effort, sandbox and
 * approval (pi and opencode refuse read-only; Cursor needs an effort). Child roles, MCP servers,
 * plugins, agent names and the like stay out: a tiny call in a scratch directory cannot honour them.
 */
export type SigninRoute = Pick<AgentSpec, "provider" | "model" | "effort" | "claudeProfile" | "sandbox" | "approval">

export function signinRoute(spec: AgentSpec): SigninRoute {
  const { provider, model, effort, claudeProfile, sandbox, approval } = spec
  return { provider, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}), ...(claudeProfile !== undefined ? { claudeProfile } : {}), sandbox, approval }
}

/** Worker codes that mean the login itself is missing or rejected. */
const SIGNIN_CODES = new Set(["auth_required", "provider_auth", "authentication_failed", "claude_profile_unavailable", "claude_profile_auth_conflict"])
const SIGNIN_MESSAGE = /\b(?:not|no longer) (?:logged|signed) in\b|\b(?:log|sign) ?in again\b|refresh token|\bunauthori[sz]ed\b|\bunauthenticated\b|\b401\b|\b(?:login|token|session|credentials?)\b[^.]{0,40}\b(?:expired|missing)\b|\b(?:expired|missing|no) (?:login|credentials?|access token|oauth token)\b|\bsign in first\b|\/login\b|\binvalid api key\b|\bnot available or signed in\b/i

/** A sign-in-class failure; quota, rate limits, overload, 402 and anything unrecognised are not. */
export function signinFailure(err: unknown): boolean {
  if (err instanceof AgentError && SIGNIN_CODES.has(err.code)) return true
  return SIGNIN_MESSAGE.test(err instanceof Error ? err.message : String(err))
}

/** A route's login is missing, expired or unusable. */
export class SigninError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SigninError"
  }
}

/** The tiny call itself, through this machine's worker for the route, in a scratch directory. */
export async function signinCall(factory: WorkerFactory, route: SigninRoute, signal: AbortSignal, gate?: ProviderGate): Promise<void> {
  const cwd = mkdtempSync(join(tmpdir(), "omegacode-signin-"))
  try {
    const spec: AgentSpec = { ...route, prompt: "Reply with OK", cwd }
    const worker = factory.get(spec.provider, spec.serviceTier, spec.codexExecutionProfile)
    // The gate keeps the worker's own dispatch-time Crew hold checks, as for an agent.
    const ctx = { signal, onProgress: () => {}, ...(gate ? { gate } : {}) }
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
 * (`beforeAttempt` checks a Crew hold before each attempt). A sign-in-class failure throws SigninError naming
 * the route, the machine and the provider's first error line; a run abort or a Crew hold rethrows
 * as it came; any other failure resolves, and the agents meet it under their own error handling.
 */
export async function checkSignin(check: (signal: AbortSignal) => Promise<void>, route: SigninRoute, where: string, signal: AbortSignal, beforeAttempt?: () => Promise<void>): Promise<void> {
  try {
    await withRetry(async () => {
      await beforeAttempt?.()
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
      // Settle on a run abort too: agents wait on this check, and a worker may ignore its signal.
      const stopped = new Promise<never>((_, reject) => attempt.addEventListener("abort", () => reject(signal.aborted ? new AgentInterrupted() : new Error(`no reply within ${TIMEOUT_MS / 1000}s`)), { once: true }))
      await Promise.race([check(attempt), stopped])
    }, signal, { attempts: 2 })
  } catch (err) {
    if (signal.aborted || providerHeld(err)) throw err
    if (!signinFailure(err)) return
    const message = (err instanceof Error ? err.message : String(err)).trim().split("\n")[0]
    const named = [route.model, route.claudeProfile !== undefined ? `profile ${route.claudeProfile}` : undefined].filter(Boolean).join(", ")
    throw new SigninError(`sign-in check failed for ${route.provider}${named ? ` (${named})` : ""} on ${where}: ${message}`)
  }
}
