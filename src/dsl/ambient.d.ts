// Ambient declarations for workflow file authors. Reference this from a workflow file with:
//   /// <reference types="omegacode/ambient" />
// to get editor types for the injected globals (the file runs in a sandbox with no imports).
//
// This file is SELF-CONTAINED on purpose: it ships in the published tarball at a stable path and
// must not import any module that isn't also published. The option types below are inlined copies
// of the ones in ./types.ts; keep them in sync (a packaging test asserts the union members).

declare global {
  type OmegacodeProviderId = "codex" | "claude-code" | "opencode" | "pi" | "grok" | "muse" | "acp-cursor" | "acp-antigravity"

  type OmegacodeSandbox = "read-only" | "workspace-write" | "danger-full-access"

  type OmegacodeEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent"

  type OmegacodeApproval = "never" | "on-request"

  type OmegacodeCodexWebSearch = "disabled" | "cached" | "live"

  type OmegacodeAntigravityAllow = "git" | "web"

  type OmegacodeCodexExecutionProfile = "workflow-bulk-v1" | "workflow-plan-v1" | "workflow-research-v1"

  type OmegacodeMuseExecutionProfile = "workflow-research-v1"

  type OmegacodeJSONSchema = Record<string, unknown>

  /** Options an author passes to `agent()`. All optional; defaults come from meta/config/CLI. */
  interface OmegacodeAgentBaseOpts {
    startCritical?: boolean
    label?: string
    phase?: string
    effort?: OmegacodeEffort
    cwd?: string
    sandbox?: OmegacodeSandbox
    approval?: OmegacodeApproval
    instructions?: string
    schema?: OmegacodeJSONSchema
    worktree?: boolean | string
    /** Run this agent and its isolated checkout on another BB machine listed in meta.machines. */
    machine?: string
    /** With machine: the local branches to send there, so the agent can use them by name. */
    branches?: string[]
    /** Pin a stable resume cache key; otherwise the chained key is used. */
    key?: string
    /** Hard cap on agent turns (provider-enforced where supported). */
    maxTurns?: number
    /** Codex-only service tier; `fast` canonicalizes to `priority` codex-side. */
    serviceTier?: string
    /** Codex-only app-server capability profile for role-scoped workflow workers. */
    codexExecutionProfile?: OmegacodeCodexExecutionProfile
    /** Muse-only MCP profile; workflow-research-v1 keeps the librarian research servers. */
    museExecutionProfile?: OmegacodeMuseExecutionProfile
    /** Claude Code user-level custom agent name. */
    claudeAgent?: string
    /** Grok user-level custom agent name. */
    grokAgent?: string
    /** Stable Subscription Picker profile id for this direct Claude call. */
    claudeProfile?: string
    /** With claudeProfile: the profile id, or ordered ids, that take the call over when it hits its
     *  time limit or its account's usage or rate limit, starting from the work already done. */
    claudeFallback?: string | string[]
    /** Exact MCP tool names (`mcp__<server>__<tool>`) a read-only Claude agent may call; without it, none. */
    claudeMcpTools?: string[]
    /** Extra folders or files (absolute paths), besides `cwd`, a read-only acp-antigravity agent may read. */
    antigravityReadRoots?: string[]
    /** Explicit openings for a read-only acp-antigravity agent: "git" (read-only git in cwd) and "web" (web search and HTTP(S) fetch). */
    antigravityAllow?: OmegacodeAntigravityAllow[]
    /** Codex child role that the root turn must prove it spawned successfully. */
    codexChildRole?: string
    /** Codex web-search mode sent through thread/start config. */
    codexWebSearch?: OmegacodeCodexWebSearch
    /** Codex sandbox network access for read-only/workspace-write turns. */
    codexNetworkAccess?: boolean
    /** Codex MCP server names to enable for only this agent thread. */
    codexMcpServers?: string[]
    /** Installed Codex plugin ids to enable for only this agent thread. */
    codexPlugins?: string[]
    /** Caller-owned Codex named filesystem/network permission profile. */
    codexPermissions?: string
  }

  /** provider and model travel together (both-or-neither): a lone provider would inherit a model
   *  meant for a different provider from the run defaults. Set both, or omit both. */
  type OmegacodeAgentOpts = OmegacodeAgentBaseOpts &
    ({ provider: OmegacodeProviderId; model: string } | { provider?: never; model?: never })

  type OmegacodePipelineStage = (
    prev: unknown,
    item: unknown,
    index: number,
  ) => unknown | Promise<unknown>

  /** Run one agent turn through the selected provider. Returns final text, or a
   *  validated object when opts.schema is set. */
  function agent<T = string>(prompt: string, opts?: OmegacodeAgentOpts): Promise<T>

  /** Run thunks concurrently (under the cap) and await all. Wrap each call: () => agent(...). */
  function parallel<T>(thunks: Array<() => Promise<T>>): Promise<T[]>

  /** parallel(), with each failure and its reason in the result instead of null. */
  function parallelSettled<T>(thunks: Array<() => Promise<T>>): Promise<Array<{ ok: true; value: T } | { ok: false; error: string }>>

  /** Stream each item through all stages independently (no barrier). Stages get (prev, item, i). */
  function pipeline(items: unknown[], ...stages: OmegacodePipelineStage[]): Promise<unknown[]>

  /** Open a named progress group; subsequent agent() calls render under it. */
  function phase(title: string): void

  /** Emit a narrator line to the progress UI. */
  function log(msg: string): void

  interface OmegacodeGitDiffFile {
    path: string
    additions: number
    deletions: number
  }

  /** The change set a review target resolves to; see `gitDiff()`. */
  interface OmegacodeGitDiff {
    /** "diff": a change set; "path": the target is a file or directory to read, with no diff. */
    kind: "diff" | "path"
    /** SHA-256 of the patch or tracked path state, for content-sensitive replay. */
    fingerprint: string
    /** What the change is, in words. */
    label: string
    /** Changed files or tracked files under the path, capped at 300 unless listAllFiles is set. */
    files: OmegacodeGitDiffFile[]
    fileCount: number
    additions: number
    deletions: number
    bytes: number
    /** The whole diff when it fits the inline cap; otherwise null. */
    diff: string | null
    /** Absolute path of the full diff when it is over the inline cap; otherwise null. */
    diffFile: string | null
  }

  /** Resolve a review target with git in the host process, so reviewers on providers without a
   *  terminal still judge the real diff. `target`: ref range, commit, or path; omit for the current
   *  branch against the default branch plus uncommitted changes. Throws when it cannot resolve or the
   *  change is empty. */
  function gitDiff(opts?: { target?: string; maxInlineBytes?: number; listAllFiles?: boolean }): Promise<OmegacodeGitDiff>

  /** Journal-seeded clock (use instead of Date.now(), which throws). */
  function now(): number

  /** Journal-seeded RNG (use instead of Math.random(), which throws). */
  function random(): number

  /** Token budget for the run: `{ total: number|null, spent(): number, remaining(): number }`. */
  const budget: { total: number | null; spent(): number; remaining(): number }

  /** The CLI-supplied input (--args '<json>'); undefined if not passed. */
  const args: unknown

  /** Current model id per family; pin with `{ provider: "codex", model: models.astra }`. */
  const models: {
    readonly astra: string
    readonly terra: string
    readonly luna: string
    readonly opus: string
    readonly fable: string
    readonly sonnet: string
    readonly grok: string
    readonly grokBuildFast: string
    readonly museEmber: string
    readonly museWonderFull: string
    readonly museWonderFullContributor: string
    readonly museSpark: string
    readonly geminiNeon: string
    readonly geminiHelium: string
    readonly geminiHydrogen: string
    readonly geminiCarbon: string
    readonly geminiOrchestratorNeon: string
  }
}

export {}
