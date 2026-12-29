// Built-in: general-purpose read-only parallel audit / research fan-out with explicit failure
// reporting and optional rollup synthesis.
// Run with: omegacode run fanout-audit --args '{"items": ["src/a.ts", "src/b.ts"], "prompt": "Audit error handling"}'

export const meta = {
  name: "fanout-audit",
  description:
    "Read-only parallel audit or research fan-out over items — returns structured per-item evidence, explicit failedItems list, and rollup synthesis.",
  defaultSandbox: "read-only",
  phases: [
    { title: "Audit", detail: "run one read-only audit/research worker per item in parallel" },
    { title: "Synthesize", detail: "roll up per-item results, findings, and failed items" },
  ],
}

const PROVIDER_DEFAULTS = {
  codex: { model: models.astra, effort: "medium" },
  "acp-antigravity": { model: models.geminiNeon, effort: "medium" },
  muse: { model: models.museEmber, effort: "medium" },
  "claude-code": { model: models.sonnet, effort: "medium" },
  "acp-cursor": { model: models.grok, effort: "medium" },
  grok: { model: models.grokBuildFast, effort: "medium" },
}

const resolveModelRef = (raw) => {
  const trimmed = raw.trim()
  return Object.prototype.hasOwnProperty.call(models, trimmed) ? models[trimmed] : trimmed
}

const cleanProfile = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

const resolveOptionalSpec = (input, topClaudeProfile, fieldName, fallbackSpec, defaultEffort) => {
  if (input === undefined) {
    if (!fallbackSpec) return {}
    return defaultEffort ? { ...fallbackSpec, effort: defaultEffort } : fallbackSpec
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`fanout-audit: "${fieldName}" must be an object with { provider, model?, effort?, claudeProfile? }`)
  }
  const provider = typeof input.provider === "string" ? input.provider.trim() : ""
  if (!provider) {
    throw new Error(`fanout-audit: "${fieldName}.provider" must be a non-empty string`)
  }
  const defaults = PROVIDER_DEFAULTS[provider]
  let model
  if (input.model !== undefined) {
    if (typeof input.model !== "string" || !input.model.trim()) {
      throw new Error(`fanout-audit: "${fieldName}.model" must be a non-empty string when provided`)
    }
    model = resolveModelRef(input.model)
  } else if (defaults) {
    model = defaults.model
  } else {
    throw new Error(`fanout-audit: "${fieldName}.model" is required for provider "${provider}"`)
  }
  const effort =
    input.effort !== undefined
      ? (() => {
          if (typeof input.effort !== "string" || !input.effort.trim()) {
            throw new Error(`fanout-audit: "${fieldName}.effort" must be a non-empty string when provided`)
          }
          return input.effort.trim()
        })()
      : defaultEffort ?? defaults?.effort
  const profile = cleanProfile(input.claudeProfile) ?? topClaudeProfile
  return {
    provider,
    model,
    ...(effort ? { effort } : {}),
    ...(provider === "claude-code" && profile ? { claudeProfile: profile } : {}),
    ...(input.antigravityReadRoots !== undefined ? { antigravityReadRoots: input.antigravityReadRoots } : {}),
    ...(input.antigravityAllow !== undefined ? { antigravityAllow: input.antigravityAllow } : {}),
  }
}

if (!args || typeof args !== "object" || Array.isArray(args)) {
  throw new Error(
    `fanout-audit requires a JSON object { items: [...], prompt: "...", rubric?, synthesize?, worker?, synthesizer?, claudeProfile? }`,
  )
}

if (!Array.isArray(args.items) || args.items.length === 0) {
  throw new Error(`fanout-audit requires "items" to be a non-empty array of strings or item objects`)
}

const rawPrompt = args.prompt !== undefined ? args.prompt : args.question
if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
  throw new Error(`fanout-audit requires "prompt" (or "question") to be a non-empty string`)
}
const prompt = rawPrompt.trim()

let rubric = ""
if (args.rubric !== undefined) {
  if (typeof args.rubric !== "string" || !args.rubric.trim()) {
    throw new Error(`fanout-audit: "rubric" must be a non-empty string when provided`)
  }
  rubric = args.rubric.trim()
}

if (args.synthesize !== undefined && typeof args.synthesize !== "boolean") {
  throw new Error(`fanout-audit: "synthesize" must be a boolean when provided`)
}
const wantSynthesize = args.synthesize !== undefined ? args.synthesize : args.items.length > 1

if (args.claudeProfile !== undefined && (typeof args.claudeProfile !== "string" || !args.claudeProfile.trim())) {
  throw new Error(`fanout-audit: "claudeProfile" must be a non-empty string when provided`)
}
const topClaudeProfile = cleanProfile(args.claudeProfile)

const items = args.items.map((raw, idx) => {
  const fallbackId = `item-${idx + 1}`
  if (typeof raw === "string") {
    const t = raw.trim()
    if (!t) throw new Error(`fanout-audit: items[${idx}] must be a non-empty string`)
    return { index: idx, id: t.length <= 64 ? t : fallbackId, label: t.slice(0, 64), target: t, context: "" }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`fanout-audit: items[${idx}] must be a string or object { id?, label?, target?, context? }`)
  }
  const strOrEmpty = (field) => {
    if (raw[field] === undefined) return ""
    if (typeof raw[field] !== "string") throw new Error(`fanout-audit: items[${idx}].${field} must be a string`)
    return raw[field].trim()
  }
  const id = strOrEmpty("id") || strOrEmpty("label") || strOrEmpty("target") || fallbackId
  const label = strOrEmpty("label") || strOrEmpty("target") || id
  const target = strOrEmpty("target") || label
  const context = strOrEmpty("context")
  if (!id || (!target && !context)) {
    throw new Error(`fanout-audit: items[${idx}] must contain at least one non-empty id, label, target, or context`)
  }
  return { index: idx, id, label: label.slice(0, 64), target, context }
})

const workerSpec = resolveOptionalSpec(args.worker, topClaudeProfile, "worker", null)
const synthSpec = resolveOptionalSpec(
  args.synthesizer,
  topClaudeProfile,
  "synthesizer",
  args.worker !== undefined ? workerSpec : null,
  args.synthesizer?.effort ? undefined : "medium",
)
if (topClaudeProfile && workerSpec.provider !== "claude-code" && (!wantSynthesize || synthSpec.provider !== "claude-code")) {
  log(`warning: top-level "claudeProfile" ("${topClaudeProfile}") ignored because neither worker nor synthesizer sets provider "claude-code"`)
}

const ITEM_SCHEMA = {
  type: "object",
  required: ["status", "summary", "evidence", "findings"],
  properties: {
    status: { type: "string", enum: ["ok", "issue", "blocked", "unknown"] },
    summary: { type: "string" },
    evidence: { type: "array", items: { type: "string" } },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "title", "detail"],
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          title: { type: "string" },
          detail: { type: "string" },
          location: { type: "string" },
        },
      },
    },
  },
}

phase("Audit")
log(`auditing ${items.length} item(s) in parallel`)

const rubricBlock = rubric ? `\nRubric / evaluation criteria:\n${rubric}\n` : ""

const rawResults = await parallel(
  items.map((item) => () => {
    const contextBlock = item.context ? `\nItem context:\n${item.context}\n` : ""
    return agent(
      `Perform a grounded read-only audit/investigation for this single item.\n\n` +
        `Item ID: ${item.id}\n` +
        `Target: ${item.target}\n` +
        `${contextBlock}\n` +
        `Task:\n${prompt}\n${rubricBlock}\n` +
        `Inspect the actual files/state relevant to this item. Report status ("ok" if clean/verified, ` +
        `"issue" if problems found, "blocked" if required inputs or access were unavailable, "unknown" ` +
        `if inconclusive), concrete evidence citations (file paths, line numbers, outputs), and any structured findings.`,
      {
        ...workerSpec,
        label: `audit: ${item.label.slice(0, 40)}`,
        phase: "Audit",
        schema: ITEM_SCHEMA,
      },
    )
  }),
)

const failedItems = []
const itemOutputs = items.map((item, idx) => {
  const res = rawResults[idx]
  if (!res) {
    failedItems.push(item.id)
    return { index: idx, id: item.id, status: "failed", summary: "worker failed", evidence: [], findings: [] }
  }
  return {
    index: idx,
    id: item.id,
    status: res.status,
    summary: res.summary,
    evidence: res.evidence || [],
    findings: res.findings || [],
  }
})

const completed = items.length - failedItems.length
if (completed === 0) {
  throw new Error(`all ${items.length} audit workers failed (${failedItems.join(", ")})`)
}
if (failedItems.length > 0) {
  log(`warning: ${failedItems.length} item(s) failed: ${failedItems.join(", ")}`)
}

let report
if (!wantSynthesize) {
  report = itemOutputs
    .map((entry) => `[${entry.id}] (${entry.status}) ${entry.summary}`)
    .join("\n\n")
} else {
  phase("Synthesize")
  report = await agent(
    `Synthesize this parallel read-only audit across ${items.length} item(s) (${completed} completed, ` +
      `${failedItems.length} failed).\n` +
      `Task given to workers:\n${prompt}\n` +
      `${failedItems.length > 0 ? `\nFailed items (surface explicitly as incomplete coverage): ${failedItems.join(", ")}\n` : ""}\n` +
      `Summarize overall conclusions, group cross-item patterns and highest-severity findings first, ` +
      `note concrete evidence citations, and explicitly list any failed or blocked/unknown items.\n\n` +
      `Item outputs (JSON):\n${JSON.stringify(itemOutputs, null, 2)}`,
    {
      ...synthSpec,
      effort: synthSpec.effort ?? "medium",
      label: "synthesize audit",
      phase: "Synthesize",
    },
  )
}

return {
  totalItems: items.length,
  completed,
  failedItems,
  items: itemOutputs,
  report,
}
