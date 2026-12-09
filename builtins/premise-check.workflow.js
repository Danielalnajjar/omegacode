// Built-in: read-only skeptical premise check for plans, proposals, and architecture changes.
// Default challenger order mirrors shared/routes/routes.json second-opinion ordering (Gemini Neon,
// Gemini Carbon, Cursor Grok 4.7, Muse Ember 1.1, Muse Wonder Full, Codex Sol, Claude Opus).
// Run with: omegacode run premise-check --args '{"plan": "<plan text or workspace path>", "count": 1}'

export const meta = {
  name: "premise-check",
  description:
    "Skeptical read-only premise check — non-author challengers test a plan's implicit assumptions against live code before implementation.",
  defaultSandbox: "read-only",
  phases: [
    { title: "Challenge", detail: "independent challengers attack implicit premises against live code" },
    { title: "Synthesize", detail: "consolidate challenged premises, missing constraints, and verdict" },
  ],
}

// Ordered per routes.json second-opinion; when count > 1, one challenger per distinct family is chosen.
const DEFAULT_CHALLENGERS = [
  { family: "gemini", name: "Gemini Neon", provider: "acp-antigravity", model: models.geminiNeon, effort: "high" },
  { family: "gemini", name: "Gemini Carbon", provider: "acp-antigravity", model: models.geminiCarbon, effort: "high" },
  { family: "grok", name: "Grok", provider: "acp-cursor", model: models.grok, effort: "high" },
  { family: "muse", name: "Muse Ember", provider: "muse", model: models.museEmber, effort: "xhigh" },
  { family: "muse", name: "Muse Wonder", provider: "muse", model: models.museWonderFull, effort: "xhigh" },
  { family: "codex", name: "Codex", provider: "codex", model: models.sol, effort: "high" },
  { family: "claude", name: "Claude", provider: "claude-code", model: models.opus, effort: "high" },
]

const PROVIDER_DEFAULTS = {
  codex: { family: "codex", name: "Codex", model: models.sol, effort: "high" },
  "acp-antigravity": { family: "gemini", name: "Gemini", model: models.geminiNeon, effort: "high" },
  muse: { family: "muse", name: "Muse", model: models.museEmber, effort: "xhigh" },
  "claude-code": { family: "claude", name: "Claude", model: models.opus, effort: "high" },
  "acp-cursor": { family: "grok", name: "Grok", model: models.grok, effort: "high" },
  grok: { family: "grok", name: "Grok", model: models.grok, effort: "high" },
}

const normalizeFamily = (raw) => {
  const token = String(raw || "").trim().toLowerCase()
  if (token === "codex" || token === "openai") return "codex"
  if (token === "gemini" || token === "acp-antigravity" || token === "antigravity") return "gemini"
  if (token === "muse") return "muse"
  if (token === "claude" || token === "claude-code" || token === "anthropic") return "claude"
  if (token === "grok" || token === "acp-grok" || token === "acp-cursor" || token === "cursor") return "grok"
  return token
}

const resolveModelRef = (raw) => {
  const trimmed = raw.trim()
  return Object.prototype.hasOwnProperty.call(models, trimmed) ? models[trimmed] : trimmed
}

const cleanProfile = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

const resolveSpec = (input, topClaudeProfile, defaultEffort, fallbackLabel) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`premise-check: ${fallbackLabel} must be an object with { provider, model?, effort?, name?, claudeProfile? }`)
  }
  const provider = typeof input.provider === "string" ? input.provider.trim() : ""
  if (!provider) {
    throw new Error(`premise-check: ${fallbackLabel}.provider must be a non-empty string`)
  }
  const defaults = PROVIDER_DEFAULTS[provider]
  let model
  if (input.model !== undefined) {
    if (typeof input.model !== "string" || !input.model.trim()) {
      throw new Error(`premise-check: ${fallbackLabel}.model must be a non-empty string when provided`)
    }
    model = resolveModelRef(input.model)
  } else if (defaults) {
    model = defaults.model
  } else {
    throw new Error(`premise-check: ${fallbackLabel}.model is required for provider "${provider}"`)
  }
  const effort =
    input.effort !== undefined
      ? (() => {
          if (typeof input.effort !== "string" || !input.effort.trim()) {
            throw new Error(`premise-check: ${fallbackLabel}.effort must be a non-empty string when provided`)
          }
          return input.effort.trim()
        })()
      : defaultEffort ?? defaults?.effort ?? "high"
  const name =
    typeof input.name === "string" && input.name.trim() ? input.name.trim() : defaults?.name ?? provider
  const profile = cleanProfile(input.claudeProfile) ?? topClaudeProfile
  return {
    family: normalizeFamily(provider),
    name,
    provider,
    model,
    effort,
    ...(provider === "claude-code" && profile ? { claudeProfile: profile } : {}),
  }
}

const normalizeStringList = (val, fieldName) => {
  if (val === undefined) return []
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string" || !x.trim())) {
    throw new Error(`premise-check: "${fieldName}" must be an array of non-empty strings`)
  }
  return val.map((x) => x.trim())
}

if (args === undefined || (typeof args !== "string" && (typeof args !== "object" || args === null || Array.isArray(args)))) {
  throw new Error(
    `premise-check requires a plan string or JSON object { plan: "...", context?, scope?, authorFamily?, excludeFamilies?, skipProviders?, count?, challengers?, synthesizer?, claudeProfile? }`,
  )
}

const cfg = typeof args === "object" && args !== null ? args : {}
let plan = ""
if (typeof args === "string") {
  plan = args.trim()
} else if (typeof cfg.plan === "string") {
  plan = cfg.plan.trim()
}
if (!plan) {
  throw new Error(`premise-check requires a non-empty "plan" string (text or path to plan file)`)
}

let context = ""
const rawContext = cfg.context !== undefined ? cfg.context : cfg.scope
if (rawContext !== undefined) {
  if (typeof rawContext !== "string" || !rawContext.trim()) {
    throw new Error(`premise-check: "context" / "scope" must be a non-empty string when provided`)
  }
  context = rawContext.trim()
}

const count = cfg.count === undefined ? 1 : cfg.count
if (!Number.isInteger(count) || count < 1) {
  throw new Error(`premise-check: "count" must be an integer >= 1`)
}

if (cfg.claudeProfile !== undefined && (typeof cfg.claudeProfile !== "string" || !cfg.claudeProfile.trim())) {
  throw new Error(`premise-check: "claudeProfile" must be a non-empty string when provided`)
}
const topClaudeProfile = cleanProfile(cfg.claudeProfile)

if (cfg.authorFamily !== undefined && (typeof cfg.authorFamily !== "string" || !cfg.authorFamily.trim())) {
  throw new Error(`premise-check: "authorFamily" must be a non-empty string when provided`)
}

const rawExclusions = [
  ...(cfg.authorFamily ? [cfg.authorFamily.trim()] : []),
  ...normalizeStringList(cfg.excludeFamilies, "excludeFamilies"),
  ...normalizeStringList(cfg.skipProviders, "skipProviders"),
]
const excludedFamilies = new Set(rawExclusions.map(normalizeFamily))
const excludedProviders = new Set(rawExclusions.map((x) => x.toLowerCase()))

let selected
if (cfg.challengers !== undefined) {
  if (!Array.isArray(cfg.challengers) || cfg.challengers.length === 0) {
    throw new Error(`premise-check: "challengers" must be a non-empty array when provided`)
  }
  selected = cfg.challengers.map((c, i) => resolveSpec(c, topClaudeProfile, undefined, `challengers[${i}]`))
} else {
  const eligible = DEFAULT_CHALLENGERS.filter(
    (entry) => !excludedFamilies.has(entry.family) && !excludedProviders.has(entry.provider.toLowerCase()),
  )
  // Pick at most one challenger per family so multi-challenger panels remain cross-family.
  const picked = []
  const usedFamilies = new Set()
  for (const entry of eligible) {
    if (usedFamilies.has(entry.family)) continue
    usedFamilies.add(entry.family)
    picked.push({
      ...entry,
      ...(entry.provider === "claude-code" && topClaudeProfile ? { claudeProfile: topClaudeProfile } : {}),
    })
    if (picked.length === count) break
  }
  if (picked.length === 0) {
    throw new Error(
      `premise-check: exclusions (${rawExclusions.join(", ") || "none"}) left no eligible challengers; loosen exclusions or supply "challengers"`,
    )
  }
  if (picked.length < count) {
    log(`warning: requested ${count} distinct-family challengers, only ${picked.length} eligible remain`)
  }
  selected = picked
}

const seenNames = new Map()
selected = selected.map((c) => {
  const seen = (seenNames.get(c.name) ?? 0) + 1
  seenNames.set(c.name, seen)
  return seen === 1 ? c : { ...c, name: `${c.name} #${seen}` }
})

const explicitSynth =
  cfg.synthesizer !== undefined ? resolveSpec(cfg.synthesizer, topClaudeProfile, "medium", "synthesizer") : null

const CHALLENGE_SCHEMA = {
  type: "object",
  required: ["verdict", "summary", "challengedPremises", "missingConstraints", "alternatives"],
  properties: {
    verdict: { type: "string", enum: ["sound", "needs-revision", "flawed"] },
    summary: { type: "string" },
    challengedPremises: {
      type: "array",
      items: {
        type: "object",
        required: ["premise", "risk", "severity", "evidence", "checkToRun"],
        properties: {
          premise: { type: "string" },
          risk: { type: "string" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          evidence: { type: "string" },
          checkToRun: { type: "string" },
        },
      },
    },
    missingConstraints: { type: "array", items: { type: "string" } },
    alternatives: { type: "array", items: { type: "string" } },
  },
}

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const VERDICT_RANK = { flawed: 0, "needs-revision": 1, sound: 2 }

phase("Challenge")
log(`checking premises with ${selected.map((c) => `${c.name} (${c.provider}/${c.model})`).join(", ")}`)

const contextBlock = context ? `\nScope / context:\n${context}\n` : ""
const challengePrompt =
  `You are running an adversarial read-only premise check BEFORE implementation begins.\n` +
  `If the plan below names a file path, read that file first. Inspect the live codebase to verify every ` +
  `assumption the plan relies on rather than judging from prose alone.\n\n` +
  `Plan / proposal:\n${plan}\n${contextBlock}\n` +
  `Attack the plan's implicit premises, API/runtime assumptions, ordering dependencies, failure modes, ` +
  `missing constraints, and cheaper/simpler alternatives. Anchor every claim in exact files, symbols, ` +
  `or configs you read, and state the concrete read-only check that settles any uncertainty.`

const rawChallenges = await parallel(
  selected.map((c) => () =>
    agent(challengePrompt, {
      provider: c.provider,
      model: c.model,
      effort: c.effort,
      ...(c.claudeProfile ? { claudeProfile: c.claudeProfile } : {}),
      label: `challenge: ${c.name}`,
      phase: "Challenge",
      schema: CHALLENGE_SCHEMA,
    }).then((res) => ({
      challenger: c.name,
      provider: c.provider,
      model: c.model,
      claudeProfile: c.claudeProfile,
      verdict: res.verdict,
      summary: res.summary,
      challengedPremises: res.challengedPremises || [],
      missingConstraints: res.missingConstraints || [],
      alternatives: res.alternatives || [],
    })),
  ),
)

const completed = rawChallenges.filter(Boolean)
if (completed.length === 0) throw new Error("all challengers failed — premise check produced no output")

const failed = selected.filter((s) => !completed.some((c) => c.challenger === s.name)).map((s) => s.name)
if (failed.length > 0) log(`warning: challenger(s) failed: ${failed.join(", ")}`)
for (const c of completed) log(`${c.challenger}: ${c.verdict} (${c.challengedPremises.length} premise(s) challenged)`)

const dedupeStrings = (arr) => [...new Set(arr.map((s) => s.trim()).filter(Boolean))]

if (completed.length === 1) {
  const only = completed[0]
  const challengedPremises = only.challengedPremises
    .slice()
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99))
  const premiseLines =
    challengedPremises.length === 0
      ? "No premises challenged."
      : challengedPremises
          .map((p) => `- [${p.severity}] ${p.premise} — ${p.risk} (evidence: ${p.evidence}; check: ${p.checkToRun})`)
          .join("\n")
  const report =
    `Premise check by ${only.challenger} (${only.provider}/${only.model}) — verdict: ${only.verdict}.\n\n` +
    `${only.summary}\n\n${premiseLines}`
  return {
    verdict: only.verdict,
    challengers: [
      {
        challenger: only.challenger,
        provider: only.provider,
        model: only.model,
        verdict: only.verdict,
        summary: only.summary,
      },
    ],
    challengedPremises,
    missingConstraints: dedupeStrings(only.missingConstraints),
    alternatives: dedupeStrings(only.alternatives),
    report,
  }
}

phase("Synthesize")
const synthSource = explicitSynth ?? {
  provider: completed[0].provider,
  model: completed[0].model,
  effort: "medium",
  ...(completed[0].claudeProfile ? { claudeProfile: completed[0].claudeProfile } : {}),
}

const SYNTH_SCHEMA = {
  type: "object",
  required: ["verdict", "challengedPremises", "missingConstraints", "alternatives", "report"],
  properties: {
    verdict: { type: "string", enum: ["sound", "needs-revision", "flawed"] },
    challengedPremises: CHALLENGE_SCHEMA.properties.challengedPremises,
    missingConstraints: { type: "array", items: { type: "string" } },
    alternatives: { type: "array", items: { type: "string" } },
    report: { type: "string" },
  },
}

const synthesis = await agent(
  `Consolidate ${completed.length} independent premise checks of the plan below.\n` +
    `Merge duplicate premise challenges, keep distinct risks anchored in real code evidence, deduplicate ` +
    `missingConstraints and alternatives, and pick the strictest warranted verdict ("flawed", ` +
    `"needs-revision", or "sound"). Surface where challengers disagreed.\n\n` +
    `Plan:\n${plan}\n\n` +
    `Challenger outputs (JSON):\n${JSON.stringify(
      completed.map((c) => ({
        challenger: c.challenger,
        verdict: c.verdict,
        summary: c.summary,
        challengedPremises: c.challengedPremises,
        missingConstraints: c.missingConstraints,
        alternatives: c.alternatives,
      })),
      null,
      2,
    )}`,
  {
    provider: synthSource.provider,
    model: synthSource.model,
    effort: synthSource.effort,
    ...(synthSource.claudeProfile ? { claudeProfile: synthSource.claudeProfile } : {}),
    label: "synthesize premise check",
    phase: "Synthesize",
    schema: SYNTH_SCHEMA,
  },
)

const worstVerdict = completed.reduce(
  (worst, cur) => ((VERDICT_RANK[cur.verdict] ?? 99) < (VERDICT_RANK[worst] ?? 99) ? cur.verdict : worst),
  synthesis.verdict || "sound",
)

return {
  verdict: synthesis.verdict || worstVerdict,
  challengers: completed.map((c) => ({
    challenger: c.challenger,
    provider: c.provider,
    model: c.model,
    verdict: c.verdict,
    summary: c.summary,
  })),
  challengedPremises: (synthesis.challengedPremises || [])
    .slice()
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99)),
  missingConstraints: dedupeStrings(synthesis.missingConstraints || []),
  alternatives: dedupeStrings(synthesis.alternatives || []),
  report: synthesis.report,
}
