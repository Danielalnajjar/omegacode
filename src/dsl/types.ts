// Shared type contracts for the whole system. Everything compiles against these.

import type { CodexExecutionProfileName } from "../worker/codex-profile.js"
import type { MuseExecutionProfileName } from "../worker/muse-profile.js"
import type { Models } from "./models.js"

/** The closed set of backend providers. Model strings stay open — each backend is authoritative. */
export const PROVIDER_IDS = ["codex", "claude-code", "opencode", "pi", "grok", "muse", "acp-cursor", "acp-antigravity"] as const
export type ProviderId = (typeof PROVIDER_IDS)[number]

/** read-only: no writes; workspace-write: write within cwd; danger-full-access: unrestricted. */
export type Sandbox = "read-only" | "workspace-write" | "danger-full-access"

// Shared provider reasoning-effort union. Each worker maps unsupported tiers to its backend's
// nearest supported value; model strings and the exact effort menus remain provider-owned.
export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"

export type Approval = "never" | "on-request"

export type CodexWebSearch = "disabled" | "cached" | "live"

export const ANTIGRAVITY_ALLOW = ["git", "web"] as const
export type AntigravityAllow = (typeof ANTIGRAVITY_ALLOW)[number]

/** A plain JSON Schema object (draft-07-ish). We do not constrain it further at the type level. */
export type JSONSchema = Record<string, unknown>

/**
 * Provider and model are specified together or not at all (both-or-neither). A lone `provider`
 * used to inherit the run-default `model` — a model meant for a DIFFERENT provider (a real run
 * passed gpt-5.5 to claude-code that way). Pairing them at every specification site (per-call
 * opts, meta defaults, CLI flags) makes that mix impossible; model strings themselves stay open.
 */
export type ProviderModelPair =
  | { provider: ProviderId; model: string }
  | { provider?: never; model?: never }

/** Options an author passes to `agent()`. All optional; defaults come from meta/config/CLI. */
interface AgentOptsBase {
  label?: string
  phase?: string
  /** Mark agents in the same initial startup cohort, dispatched together. On a fresh run,
   * these agents get individual startup windows and the run fails if none starts. */
  startCritical?: boolean
  effort?: Effort
  cwd?: string
  sandbox?: Sandbox
  approval?: Approval
  instructions?: string
  schema?: JSONSchema
  worktree?: boolean | string
  /**
   * Run this agent, and its isolated checkout, on another BB machine (host id, label or short
   * label). The name must be listed in meta.machines. See docs/adr/0003-remote-machine-agents.md.
   */
  machine?: string
  /**
   * With `machine`: the local branches to send there, so the agent can use them by name. Only its
   * starting commit (HEAD) travels otherwise. A local agent already sees every branch.
   */
  branches?: string[]
  /** Pin a stable resume cache key; otherwise the chained key is used. */
  key?: string
  /** Hard cap on agent turns (provider-enforced where supported). */
  maxTurns?: number
  /** Codex-only service tier; `fast` canonicalizes to `priority` codex-side. */
  serviceTier?: string
  /** Codex-only app-server capability profile for role-scoped workflow workers. */
  codexExecutionProfile?: CodexExecutionProfileName
  /** Muse-only MCP profile; workflow-research-v1 keeps the librarian research servers. */
  museExecutionProfile?: MuseExecutionProfileName
  /** Claude Code user-level custom agent name. */
  claudeAgent?: string
  /** Grok user-level custom agent name. */
  grokAgent?: string
  /** Stable Subscription Picker profile id for this direct Claude call. */
  claudeProfile?: string
  /**
   * With claudeProfile: the profile id, or ordered ids, that take the call over when it hits its time
   * limit or its account's usage or rate limit. Each starts from the work already done, with a full time limit.
   */
  claudeFallback?: string | string[]
  /** Claude-only, for read-only agents: the exact MCP tool names (`mcp__<server>__<tool>`) they may call; without it, none. */
  claudeMcpTools?: string[]
  /** Extra folders or files (absolute paths), besides cwd, a read-only acp-antigravity agent may read. */
  antigravityReadRoots?: string[]
  /** Explicit openings for a read-only acp-antigravity agent: "git" (read-only git in cwd) and "web" (web search and HTTP(S) fetch). */
  antigravityAllow?: AntigravityAllow[]
  /** Codex child role that the root turn must prove it spawned successfully. */
  codexChildRole?: string
  /** Codex web-search mode sent through thread/start config. */
  codexWebSearch?: CodexWebSearch
  /** Codex sandbox network access for read-only/workspace-write turns. */
  codexNetworkAccess?: boolean
  /** Codex-only MCP server names to enable for this thread. */
  codexMcpServers?: string[]
  /** Codex-only installed plugin ids to enable for this thread. */
  codexPlugins?: string[]
  /** Codex named permission profile; caller owns filesystem/network policy. */
  codexPermissions?: string
}

export type AgentOpts = AgentOptsBase & ProviderModelPair

/** A fully-resolved request handed to a Worker (no undefined for required policy fields). */
export interface AgentSpec {
  prompt: string
  provider: ProviderId
  model?: string
  effort?: Effort
  cwd: string
  sandbox: Sandbox
  approval: Approval
  instructions?: string
  schema?: JSONSchema
  maxTurns?: number
  serviceTier?: string
  codexExecutionProfile?: CodexExecutionProfileName
  museExecutionProfile?: MuseExecutionProfileName
  claudeAgent?: string
  grokAgent?: string
  claudeProfile?: string
  claudeMcpTools?: string[]
  /** Extra folders or files (absolute paths), besides cwd, a read-only acp-antigravity agent may read. */
  antigravityReadRoots?: string[]
  /** Explicit openings for a read-only acp-antigravity agent: "git" (read-only git in cwd) and "web" (web search and HTTP(S) fetch). */
  antigravityAllow?: AntigravityAllow[]
  codexChildRole?: string
  codexWebSearch?: CodexWebSearch
  codexNetworkAccess?: boolean
  codexMcpServers?: string[]
  codexPlugins?: string[]
  /** Codex named permission profile; caller owns filesystem/network policy. */
  codexPermissions?: string
  /** Set by the runtime on a retry or a resume: the agent has answered, and only turning `answer` into `schema` is left. */
  conversion?: { answer: string; rejected?: { problem: string; text: string } }
}

export interface AgentUsage {
  inputTokens: number
  outputTokens: number
  costUsd: number
  /** Cache-hit input tokens, already included in inputTokens. Omitted when unreported. */
  cacheReadInputTokens?: number
  /** Cache-creation input tokens, already included in inputTokens. Omitted when unreported. */
  cacheCreationInputTokens?: number
  /** Reasoning tokens, already included in outputTokens. Omitted when unreported. */
  reasoningOutputTokens?: number
}

export function emptyUsage(): AgentUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0 }
}

export function addUsage(a: AgentUsage, b: AgentUsage): AgentUsage {
  const cacheReadInputTokens = addOptional(a.cacheReadInputTokens, b.cacheReadInputTokens)
  const cacheCreationInputTokens = addOptional(a.cacheCreationInputTokens, b.cacheCreationInputTokens)
  const reasoningOutputTokens = addOptional(a.reasoningOutputTokens, b.reasoningOutputTokens)
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd + b.costUsd,
    ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
    ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
    ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
  }
}

function addOptional(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
}

export type AgentStatus = "completed" | "failed" | "interrupted"

/** Normalized result every Worker returns. */
export interface AgentResult {
  text: string
  /** Present only when the spec carried a schema. Already client-side validated. */
  structured?: unknown
  status: AgentStatus
  usage: AgentUsage
}

/** The `meta` literal at the top of a workflow file. defaultProvider/defaultModel follow the
 *  same both-or-neither rule as agent() opts (see ProviderModelPair). */
interface MetaBase {
  name: string
  description: string
  phases?: Array<{ title: string; detail?: string }>
  defaultSandbox?: Sandbox
  whenToUse?: string
  /** Every machine an agent({ machine }) may name; all are checked before the first agent starts. */
  machines?: string[]
  /** Size of each instabox VM named in machines; a name with none gets the project's default size. xlarge is Team-only. */
  instaboxSizes?: Record<string, "small" | "default" | "large" | "xlarge">
}

export type Meta = MetaBase &
  (
    | { defaultProvider: ProviderId; defaultModel: string }
    | { defaultProvider?: never; defaultModel?: never }
  )

/** The token budget surfaced to a workflow. `total` is the ceiling (null = no ceiling). */
export interface WorkflowBudget {
  total: number | null
  spent(): number
  remaining(): number
}

export interface GitDiffFile {
  path: string
  additions: number
  deletions: number
}

export interface GitDiffResult {
  /** "diff": a change set; "path": the target is a file or directory to read, with no diff. */
  kind: "diff" | "path"
  /** SHA-256 of the patch or tracked path state, for content-sensitive replay. */
  fingerprint: string
  /** What the change is, in words: the range, commit, path, or the default-branch comparison. */
  label: string
  /** Changed files or tracked files under the path, capped at 300 unless listAllFiles is set. */
  files: GitDiffFile[]
  fileCount: number
  additions: number
  deletions: number
  bytes: number
  /** The whole diff when it fits the inline cap; otherwise null. */
  diff: string | null
  /** Absolute path of the full diff when it is over the inline cap; otherwise null. */
  diffFile: string | null
}

export interface GitDiffOptions {
  /** Ref range ("a..b", "a...b"), single ref/commit, or file/dir path. Omit for the current branch against the default branch plus uncommitted changes. */
  target?: string
  maxInlineBytes?: number
  /** Include the complete file list for workflows checking read coverage. */
  listAllFiles?: boolean
}

/** The injected globals available inside a workflow file. */
export interface WorkflowGlobals {
  reviewCompleted?: (key: string) => boolean
  /** Why this machine cannot run a provider's agents, or undefined when it can. */
  launchProblem?: (provider: ProviderId) => Promise<string | undefined>
  agent: <T = string>(prompt: string, opts?: AgentOpts) => Promise<T>
  parallel: <T>(thunks: Array<() => Promise<T>>) => Promise<T[]>
  /** `parallel`, with each failure and its reason in the result instead of null. */
  parallelSettled: <T>(thunks: Array<() => Promise<T>>) => Promise<Array<Settled<T>>>
  pipeline: (items: unknown[], ...stages: PipelineStage[]) => Promise<unknown[]>
  phase: (title: string) => void
  log: (msg: string) => void
  now: () => number
  random: () => number
  budget: WorkflowBudget
  args: unknown
  /**
   * Resolve a review target to its real change set with git, in the host process, so reviewers on
   * providers without a terminal still judge the actual diff. Throws when nothing can be resolved or
   * the change is empty. Optional for embedders; `runInSandbox` leaves it undefined when omitted.
   */
  gitDiff?: (opts?: GitDiffOptions) => Promise<GitDiffResult>
  /**
   * Current model id per family (src/dsl/models.ts); pin with `{ provider: "codex", model: models.astra }`.
   * Optional for embedders: `runInSandbox` supplies the canonical `MODELS` when it is omitted.
   */
  models?: Models
}

/** One `parallelSettled` item. A skipped agent is `ok` with a null value. */
export type Settled<T> = { ok: true; value: T } | { ok: false; error: string }

export type PipelineStage = (prev: unknown, item: unknown, index: number) => unknown | Promise<unknown>

/** Resolved per-run defaults (filled at the CLI/config boundary). */
export interface RunDefaults {
  provider: ProviderId
  model?: string
  effort?: Effort
  sandbox: Sandbox
  approval: Approval
  cwd: string
  /** Agents at a time, wherever they run. */
  concurrency: number
  /** Lifetime agent() call cap (runaway-loop backstop). */
  maxAgents: number
  /** Max items per parallel()/pipeline() call. */
  maxFanout: number
  /** Wall-clock limit per started agent() call, including retries; 0 disables it. */
  agentTimeoutMs: number
  /** Output-token ceiling for the run (null = no ceiling). */
  budget: number | null
}

export const DEFAULTS: Omit<RunDefaults, "cwd"> = {
  provider: "codex",
  sandbox: "read-only",
  approval: "never",
  concurrency: 100,
  maxAgents: 1000,
  maxFanout: 4096,
  agentTimeoutMs: 2 * 60 * 60_000,
  budget: null,
}
