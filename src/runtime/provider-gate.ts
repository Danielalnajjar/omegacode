import type { AgentSpec } from "../dsl/types.js"
import { AgentError, AgentInterrupted } from "../worker/index.js"

// null means standalone. An empty thread list means managed but unattributable.
export type DispatchOrigin = { threadIds: string[] } | null
type Route = Pick<AgentSpec, "provider" | "model">

function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0 && id.trim() === id)
}

export function parseOrigin(value: unknown): DispatchOrigin {
  if (value === null) return null
  const v = value as NonNullable<DispatchOrigin> | undefined
  if (!ids(v?.threadIds) || !v.threadIds.every(id => /^thr_[\w-]+$/.test(id))) {
    return { threadIds: [] }
  }
  return { threadIds: v.threadIds }
}

export function providerHeld(error: unknown): error is AgentError {
  return error instanceof AgentError && error.code === "provider_held"
}

function hold(route: Route, reason: string): AgentError {
  return new AgentError({
    code: "provider_held", provider: route.provider,
    message: `Provider held: ${route.provider}/${route.model ?? "default"}: ${reason}.`,
  })
}

/** One gate per run (or remote turn). Carries managed-run attribution and rejects implicit pi/opencode models. */
export class ProviderGate {
  constructor(readonly origin: DispatchOrigin) {}

  environment(): NodeJS.ProcessEnv {
    return this.origin ? { OMEGACODE_BB_ORIGIN: JSON.stringify(this.origin) } : { OMEGACODE_CHILD: "1" }
  }

  async check(route: Route, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new AgentInterrupted()
    if (!this.origin) return
    // These multi-provider CLIs otherwise select an unobservable local default.
    if ((route.provider === "pi" || route.provider === "opencode") && !route.model?.trim()) {
      throw hold(route, "a managed launch requires an explicit model")
    }
  }
}
