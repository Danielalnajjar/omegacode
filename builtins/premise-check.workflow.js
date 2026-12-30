// Built-in: read-only skeptical premise check for plans, proposals, and architecture changes.
// Default challengers are shared/routes/routes.json second-opinion, in order: Gemini Neon, Claude Opus,
// Codex Astra, with no fourth choice.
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

const PROVIDER_DEFAULTS = {
  codex: { family: "codex", name: "Codex", model: models.astra, effort: "medium" },
  "acp-antigravity": { family: "gemini", name: "Gemini Neon", model: models.geminiNeon, effort: "high" },
  muse: { family: "muse", name: "Muse Ember", model: models.museEmber, effort: "xhigh" },
  "claude-code": { family: "claude", name: "Claude", model: models.opus, effort: "high" },
  "acp-cursor": { family: "grok", name: "Grok", model: models.grok, effort: "high" },
  grok: { family: "grok", name: "Grok", model: models.grokBuildFast, effort: "high" },
}

// Ordered per routes.json second-opinion; when count > 1, one challenger per distinct family is chosen.
const DEFAULT_CHALLENGERS = [
  { provider: "acp-antigravity", ...PROVIDER_DEFAULTS["acp-antigravity"] },
  { provider: "claude-code", ...PROVIDER_DEFAULTS["claude-code"] },
  { provider: "codex", ...PROVIDER_DEFAULTS.codex },
]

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
const isExcluded = (entry) => excludedFamilies.has(entry.family) || excludedProviders.has(entry.provider.toLowerCase())

// The plan and profiles are pinned by resume. Keep a completed challenge
// even if a newly eligible family would otherwise move it to a later slot.
const challengeKey = c => `challenge:${JSON.stringify([c.name, c.provider, c.model, c.effort])}`
const completedSeat = c => reviewCompleted(challengeKey(c))
// The default order with nobody passed over, for the fallback report.
let routed = []
let selected
if (cfg.challengers != null) {
  if (!Array.isArray(cfg.challengers) || cfg.challengers.length === 0) {
    throw new Error(`premise-check: "challengers" must be a non-empty array when provided`)
  }
  selected = cfg.challengers.map((c, i) => {
    const spec = resolveSpec(c, topClaudeProfile, undefined, `challengers[${i}]`)
    if (isExcluded(spec)) {
      throw new Error(
        `premise-check: challengers[${i}] "${spec.name}" (${spec.provider}) conflicts with exclusions (${rawExclusions.join(", ")})`,
      )
    }
    return spec
  })
} else {
  // The default order is a fallback list: a challenger that fails or is held gives its seat to the next family.
  routed = DEFAULT_CHALLENGERS.filter((entry) => !isExcluded(entry))
  const problems = await Promise.all(routed.map((c) => (completedSeat(c) ? undefined : launchProblem(c.provider))))
  routed.forEach((c, i) => problems[i] && log(`skipping ${c.name}: ${problems[i]}`))
  selected = routed
    .filter((_, i) => !problems[i])
    .sort((a, b) => Number(completedSeat(b)) - Number(completedSeat(a)))
    .map((entry) => ({
      ...entry,
      ...(entry.provider === "claude-code" && topClaudeProfile ? { claudeProfile: topClaudeProfile } : {}),
    }))
  if (selected.length === 0) {
    throw new Error(
      `premise-check: exclusions (${rawExclusions.join(", ") || "none"}) left no eligible challengers; loosen exclusions or supply "challengers"${problems.filter(Boolean).map((problem) => `. ${problem}`).join("")}`,
    )
  }
}

const usedNames = new Set()
selected = selected.map((c) => {
  let candidate = c.name
  if (usedNames.has(candidate)) {
    let n = 2
    while (usedNames.has(`${c.name} #${n}`)) n += 1
    candidate = `${c.name} #${n}`
  }
  usedNames.add(candidate)
  return candidate === c.name ? c : { ...c, name: candidate }
})

const explicitSynth =
  cfg.synthesizer !== undefined ? resolveSpec(cfg.synthesizer, topClaudeProfile, "medium", "synthesizer") : null
if (explicitSynth && isExcluded(explicitSynth)) {
  throw new Error(
    `premise-check: synthesizer "${explicitSynth.name}" (${explicitSynth.provider}) conflicts with exclusions (${rawExclusions.join(", ")})`,
  )
}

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

phase("Challenge")

const contextBlock = context ? `\nScope / context:\n${context}\n` : ""
const challengePrompt =
  `You are running an adversarial read-only premise check BEFORE implementation begins.\n` +
  `If the plan below names a file path, read that file first. Inspect the live codebase to verify every ` +
  `assumption the plan relies on rather than judging from prose alone.\n\n` +
  `Plan / proposal:\n${plan}\n${contextBlock}\n` +
  `Attack the plan's implicit premises, API/runtime assumptions, ordering dependencies, failure modes, ` +
  `missing constraints, and cheaper/simpler alternatives. Anchor every claim in exact files, symbols, ` +
  `or configs you read, and state the concrete read-only check that settles any uncertainty.`

const planReadRoots = /^\/[^\s\r\n]+$/.test(plan) ? [plan] : null
const challenge = (c) =>
  agent(challengePrompt, {
    provider: c.provider,
    model: c.model,
    effort: c.effort,
    ...(c.claudeProfile ? { claudeProfile: c.claudeProfile } : {}),
    ...(c.provider === "acp-antigravity" && planReadRoots ? { antigravityReadRoots: planReadRoots } : {}),
    key: challengeKey(c),
    label: `challenge: ${c.name}`,
    phase: "Challenge",
    schema: CHALLENGE_SCHEMA,
  }).then((res) => ({
    challenger: c.name,
    family: c.family,
    provider: c.provider,
    model: c.model,
    claudeProfile: c.claudeProfile,
    verdict: res.verdict,
    summary: res.summary,
    challengedPremises: res.challengedPremises || [],
    missingConstraints: res.missingConstraints || [],
    alternatives: res.alternatives || [],
  }))
const describe = (batch) => batch.map((c) => `${c.name} (${c.provider}/${c.model})`).join(", ")

const completed = []
const attempted = []
if (cfg.challengers != null) {
  log(`checking premises with ${describe(selected)}`)
  attempted.push(...selected)
  completed.push(...(await parallel(selected.map((c) => () => challenge(c)))).filter(Boolean))
} else {
  // One challenger per family keeps a multi-challenger panel cross-family; a challenger that fails
  // takes its whole family out, since its provider failed.
  const failedFamilies = new Set()
  while (completed.length < count) {
    const families = new Set(completed.map((c) => c.family))
    const batch = []
    for (const entry of selected) {
      if (failedFamilies.has(entry.family) || families.has(entry.family)) continue
      families.add(entry.family)
      batch.push(entry)
      if (families.size === count) break
    }
    if (batch.length === 0) break
    log(`${attempted.length ? "falling back on" : "checking premises with"} ${describe(batch)}`)
    attempted.push(...batch)
    const wave = await parallel(batch.map((c) => () => challenge(c)))
    wave.forEach((result, i) => (result ? completed.push(result) : failedFamilies.add(batch[i].family)))
  }
  if (completed.length > 0 && completed.length < count) {
    log(`warning: requested ${count} distinct-family challengers, only ${completed.length} completed`)
  }
}
if (completed.length === 0) throw new Error("all challengers failed — premise check produced no output")

const requestedCount = cfg.challengers != null ? selected.length : count
const failed = attempted.filter((s) => !completed.some((c) => c.challenger === s.name)).map((s) => s.name)
if (failed.length > 0) log(`warning: challenger(s) failed: ${failed.join(", ")}`)
for (const c of completed) log(`${c.challenger}: ${c.verdict} (${c.challengedPremises.length} premise(s) challenged)`)

// Default challengers passed over. Read from the routed order, because a resume tries completed seats first.
const ran = (name) => completed.some((c) => c.challenger === name)
const order = routed.map((c) => c.name)
const tried = completed.length < count ? order.length : order.findLastIndex(ran)
const fellBackFrom = order.filter((name, i) => i < tried && !ran(name))
const coverageParts = []
if (fellBackFrom.length > 0) coverageParts.push(`Fell back: no result from ${fellBackFrom.join(", ")}.`)
else if (failed.length > 0) coverageParts.push(`Challenger(s) failed: ${failed.join(", ")}.`)
if (completed.length < requestedCount) {
  coverageParts.push(`Incomplete panel: ${completed.length} of ${requestedCount} requested challenger(s) completed.`)
}
const fallbackNote = coverageParts.length > 0 ? `${coverageParts.join(" ")}\n\n` : ""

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
    fallbackNote +
    `Premise check by ${only.challenger} (${only.provider}/${only.model}) — verdict: ${only.verdict}.\n\n` +
    `${only.summary}\n\n${premiseLines}`
  return {
    verdict: only.verdict,
    requestedCount,
    challengers: [
      {
        challenger: only.challenger,
        provider: only.provider,
        model: only.model,
        verdict: only.verdict,
        summary: only.summary,
      },
    ],
    failedChallengers: failed,
    challengedPremises,
    missingConstraints: dedupeStrings(only.missingConstraints),
    alternatives: dedupeStrings(only.alternatives),
    fellBackFrom,
    report,
  }
}

phase("Synthesize")
// A resumed run can hold the challenge of a provider that cannot run here now.
const synthProblems = await Promise.all(completed.map((c) => launchProblem(c.provider)))
const source = completed.find((_, i) => !synthProblems[i]) ?? completed[0]
const synthSource = explicitSynth ?? {
  provider: source.provider,
  model: source.model,
  effort: "medium",
  ...(source.claudeProfile ? { claudeProfile: source.claudeProfile } : {}),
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
  `Consolidate ${completed.length} of ${requestedCount} independent premise checks of the plan below.\n` +
    `${coverageParts.length > 0 ? `Coverage caveats: ${coverageParts.join(" ")}\n` : ""}` +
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
    ...(synthSource.provider === "acp-antigravity" && planReadRoots ? { antigravityReadRoots: planReadRoots } : {}),
    label: "synthesize premise check",
    phase: "Synthesize",
    schema: SYNTH_SCHEMA,
  },
)

return {
  verdict: synthesis.verdict,
  requestedCount,
  challengers: completed.map((c) => ({
    challenger: c.challenger,
    provider: c.provider,
    model: c.model,
    verdict: c.verdict,
    summary: c.summary,
  })),
  failedChallengers: failed,
  challengedPremises: (synthesis.challengedPremises || [])
    .slice()
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99)),
  missingConstraints: dedupeStrings(synthesis.missingConstraints || []),
  alternatives: dedupeStrings(synthesis.alternatives || []),
  fellBackFrom,
  report: fallbackNote + synthesis.report,
}
