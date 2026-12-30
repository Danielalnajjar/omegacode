// Mirrors the omegacode viewer API (src/server/serve.ts + runtime/events.ts + runtime/transcript.ts).

export type ProviderId = "codex" | "claude-code" | (string & {})
export type RunStatus = "started" | "completed" | "incomplete" | "failed" | "interrupted" | "unknown" | "stale"
export type AgentState = "queued" | "sending-checkout" | "running" | "done" | "failed" | "skipped"

/** One worker of a call that another Claude account took over from. */
export interface Handover {
  reason: "time-limit" | "account-limit"
  error: string
  claudeProfileLabel?: string
  usage: { inputTokens: number; outputTokens: number; costUsd: number }
  durationMs: number
  head?: string
}

export interface AgentSnapshot {
  index: number
  phaseIndex?: number
  phaseTitle?: string
  label: string
  provider: ProviderId
  model?: string
  claudeProfileLabel?: string
  /** Oldest first; the agent's own token counts include theirs. */
  handovers?: Handover[]
  state: AgentState
  cached?: boolean
  durationMs?: number
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
  lastTool?: string
  promptPreview?: string
  resultPreview?: string
  error?: string
  /** Turned down before any worker started. */
  refused?: boolean
  t: number
}

export interface PhaseSnapshot {
  index: number
  title: string
  /** Declared in meta.phases but not yet entered by phase() (no agents have run under it). */
  pending?: boolean
  agents: AgentSnapshot[]
}

export interface RunSnapshot {
  runId: string
  status: RunStatus
  name?: string
  workflowFile?: string
  error?: string
  startedAt?: number
  endedAt?: number
  phases: PhaseSnapshot[]
  agents: AgentSnapshot[]
  logs: Array<{ t: number; message: string }>
}

export interface RunSummary {
  runId: string
  name?: string
  status: RunStatus
  agents: number
  startedAt?: number
  endedAt?: number
}

export type WorkflowEvent =
  | { t: number; type: "run"; status: RunStatus; workflowFile?: string; error?: string }
  | { t: number; type: "phase"; index: number; title: string; pending?: boolean }
  | ({ t: number; type: "agent"; handover?: Handover } & Omit<AgentSnapshot, "t" | "handovers">)
  | { t: number; type: "log"; message: string }

export type ChatChunk =
  | { t: number; kind: "meta"; index: number; label: string; provider: ProviderId; model?: string; prompt: string }
  | { t: number; kind: "text"; text: string }
  | { t: number; kind: "reasoning"; text: string }
  | { t: number; kind: "tool"; id?: string; name: string; input?: unknown }
  | { t: number; kind: "tool-result"; id?: string; name?: string; output?: string; isError?: boolean }
  | { t: number; kind: "handover"; reason: Handover["reason"]; error: string; claudeProfileLabel?: string; prompt: string }
  | { t: number; kind: "status"; state: "running" | "done" | "failed"; error?: string; cached?: boolean }

export const isTerminalRun = (s: RunStatus): boolean => s === "completed" || s === "incomplete" || s === "failed" || s === "interrupted" || s === "stale"
/** Holds a slot: its checkout is on the way or its turn is running. */
export const isActiveAgent = (s: AgentState | RunStatus): boolean => s === "running" || s === "sending-checkout"
export const isTerminalAgent = (s: AgentState): boolean => s === "done" || s === "failed" || s === "skipped"
