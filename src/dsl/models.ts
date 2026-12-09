// The current model id of each family OmegaCode's shipped workflows, skill, and probes name. Workflow
// bodies read them through the injected `models` global (`{ provider: "codex", model: models.sol }`),
// so moving a family to a new model edits this file and its guard in test/model-pins.test.ts only.

export type ModelFamily =
  | "sol"
  | "astra"
  | "terra"
  | "luna"
  | "opus"
  | "fable"
  | "sonnet"
  | "haiku"
  | "grok"
  | "grokBuildFast"
  | "museEmber"
  | "museWonderFull"
  | "museWonderFullContributor"
  | "museSpark"
  | "geminiNeon"
  | "geminiHydrogen"
  | "geminiCarbon"
  | "geminiOrchestratorNeon"

export type Models = Readonly<Record<ModelFamily, string>>

// Null prototype as well as frozen: this one object is shared into every workflow sandbox in the
// process, so no workflow can plant an inherited property another run would then read.
export const MODELS: Models = Object.freeze(Object.assign(Object.create(null), {
  /** Codex (OpenAI) Sol. */
  sol: "gpt-6.2-sol",
  /** Codex (OpenAI) Astra. */
  astra: "gpt-6.2-astra",
  /** Codex (OpenAI) Terra. */
  terra: "gpt-6.1-terra",
  /** Codex (OpenAI) Luna. */
  luna: "gpt-6-luna",
  /** Claude Code Opus; the Claude preflight probe's default. */
  opus: "claude-opus-5-5",
  /** Claude Code Fable. */
  fable: "claude-fable-5-2",
  /** Claude Code Sonnet. */
  sonnet: "claude-sonnet-5-5",
  /** Claude Code Haiku. */
  haiku: "claude-haiku-5-5",
  /** Grok CLI / Cursor ACP Grok 4.7. */
  grok: "grok-4.7",
  /** Grok CLI Grok 4.7 Build Fast. */
  grokBuildFast: "grok-4.7-build-fast",
  /** Muse Ember 1.1. */
  museEmber: "muse-ember-1.1",
  /** Muse Wonder Full (dispatched as contributor on Pro via contributor_mode_enabled and on Linux via muse-hub). */
  museWonderFull: "muse-wonder-full-1.0",
  /** Muse Wonder Full explicit contributor id. */
  museWonderFullContributor: "muse-wonder-full-1.0-contributor",
  /** Muse Spark contributor (standalone Muse review / simplify routes). */
  museSpark: "muse-spark-1.3-contributor",
  /** Antigravity Gemini 4 Neon. */
  geminiNeon: "gemini-4-neon",
  /** Antigravity Gemini 4 Hydrogen. */
  geminiHydrogen: "gemini-4-hydrogen",
  /** Antigravity Gemini 4 Carbon. */
  geminiCarbon: "gemini-4-carbon",
  /** Antigravity Gemini Pro Orchestrator Neon. */
  geminiOrchestratorNeon: "gemini-pro-orchestrator-neon",
}))
