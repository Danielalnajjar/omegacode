import type { ProviderGate } from "../runtime/provider-gate.js"
import type { AgentResult, AgentSpec, AgentUsage, ProviderId } from "../dsl/types.js"
import type { CodexExecutionProfileName } from "./codex-profile.js"

/** Conversation/progress signals a worker emits while a turn runs (drives the live chat feed). */
export type WorkerProgress =
  | { kind: "text"; text: string } // assistant message text (chunk or delta)
  | { kind: "reasoning"; text: string } // thinking / reasoning text
  | { kind: "tool"; id?: string; name: string; input?: unknown } // tool / command / file-change use
  | { kind: "tool-result"; id?: string; name?: string; output?: string; isError?: boolean }
  | { kind: "usage"; usage: Partial<AgentUsage> }
  | { kind: "phase"; phase: string } // worker-internal phase marker (e.g. codex working/extraction turn) for observability; consumers may ignore it
  | { kind: "answer"; text: string } // the agent's work is done, and a turn that converts this answer to the schema follows
  | { kind: "memory-wait"; reason?: string } // a remote machine is short of memory, so the turn has not started there yet; no reason: the wait is over
  | { kind: "claude-profile"; label: string } // authored subscription name after profile resolve; display-only, never a chat chunk

export interface WorkerContext {
  gate?: ProviderGate
  signal: AbortSignal
  /** Position of this call among the run's Claude calls that name no account; they take turns over the accounts with room. */
  accountTurn?: number
  onProgress: (e: WorkerProgress) => void
  /** The process that does this call's work, each time one starts for it. Several calls can share one. */
  onSpawn?: (pid: number) => void
}

export type PreparedAgentCall = (spec: AgentSpec, ctx: WorkerContext) => Promise<AgentResult>

/** A provider backend: runs one agent turn to completion. */
export interface Worker {
  readonly id: ProviderId
  runAgent(spec: AgentSpec, ctx: WorkerContext): Promise<AgentResult>
  prepareAgentCall?(spec: AgentSpec, ctx: WorkerContext): Promise<PreparedAgentCall>
  /** The command this worker spawns on this machine (a bare name is looked up on PATH); undefined when it resolves its own. */
  executable?(): string | undefined
  shutdown(): Promise<void>
}

/** Lazily constructs and caches workers by provider and provider-wide launch options. */
export interface WorkerFactory {
  get(id: ProviderId, serviceTier?: string, codexExecutionProfile?: CodexExecutionProfileName): Worker
  shutdownAll(): Promise<void>
}

/** A worker raised this when a turn failed for a provider reason (after retries). */
export class AgentError extends Error {
  readonly provider: ProviderId
  readonly code: string
  readonly retryable: boolean
  /** Tokens the failed turn consumed, when the provider reported them — failed turns still bill. */
  readonly usage?: AgentUsage
  /** The account's own usage or rate limit stopped the turn, so another account could run it. */
  readonly accountLimit: boolean
  constructor(args: { provider: ProviderId; code: string; message: string; retryable?: boolean; usage?: AgentUsage; accountLimit?: boolean; cause?: unknown }) {
    super(args.message, args.cause === undefined ? undefined : { cause: args.cause })
    this.name = "AgentError"
    this.provider = args.provider
    this.code = args.code
    this.retryable = args.retryable ?? false
    this.usage = args.usage
    this.accountLimit = args.accountLimit ?? false
  }
}

/** Raised when an agent turn was interrupted (Ctrl-C, cancel, stall-abort). */
export class AgentInterrupted extends Error {
  /** `usage`: what the stopped turn had consumed, when the worker knows. */
  constructor(message = "agent interrupted", readonly usage?: AgentUsage) {
    super(message)
    this.name = "AgentInterrupted"
  }
}
