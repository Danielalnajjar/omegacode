// Built-in: streamed finder -> independent skeptical verifier -> ranked report.
// Each review angle spawns a finder whose candidate findings immediately stream into per-finding
// verifiers (CONFIRMED / PLAUSIBLE / REFUTED) without waiting for slower finders.
// Run with: omegacode run finder-verifier [--args '{"target": "<ref|path|diff>", "finder": {"provider": "acp-antigravity"}, "verifier": {"provider": "claude-code", "model": "opus"}}']

export const meta = {
  name: "finder-verifier",
  description:
    "Parallel lens finders streamed directly to skeptical verifiers (CONFIRMED / PLAUSIBLE / REFUTED), then deduped ranked report.",
  defaultSandbox: "read-only",
  phases: [
    { title: "Find", detail: "parallel lens finders inspect the target" },
    { title: "Verify", detail: "independent skeptical verifier checks each candidate finding" },
    { title: "Report", detail: "dedupe, rank, and summarize surviving findings" },
  ],
}

const DEFAULT_TARGET =
  "the current branch in its entirety — every change relative to its merge-base with the " +
  "repository's default branch (git merge-base, then git diff <base>...HEAD), plus any " +
  "uncommitted changes; if already on the default branch, the most recent commit plus any " +
  "uncommitted changes"

const DEFAULT_ANGLES = [
  "correctness — logic errors, wrong conditions, off-by-ones, broken control flow",
  "security/boundaries — injection, traversal, unsafe deserialization, secrets, authz or sandbox gaps",
  "error-handling/resources — swallowed errors, missing edge/null cases, leaks, races on shutdown",
  "api-contracts/tests — breaking changes, type/schema mismatches, changed behavior with missing or wrong tests",
]

const PROVIDER_DEFAULTS = {
  codex: { model: models.astra, effort: "medium" },
  "acp-antigravity": { model: models.geminiNeon, effort: "high" },
  muse: { model: models.museEmber, effort: "xhigh" },
  "claude-code": { model: models.opus, effort: "high" },
  "acp-cursor": { model: models.grok, effort: "high" },
  grok: { model: models.grokBuildFast, effort: "high" },
}

const resolveModelRef = (raw) => {
  const trimmed = raw.trim()
  return Object.prototype.hasOwnProperty.call(models, trimmed) ? models[trimmed] : trimmed
}

const cleanProfile = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

const resolveOptionalSpec = (input, topClaudeProfile, fieldName, fallbackSpec, defaultEffort) => {
  if (input === undefined) {
    if (!fallbackSpec) return {}
    if (!defaultEffort) return fallbackSpec
    return { ...fallbackSpec, effort: defaultEffort }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`finder-verifier: "${fieldName}" must be an object with { provider, model?, effort?, claudeProfile? }`)
  }
  const provider = typeof input.provider === "string" ? input.provider.trim() : ""
  if (!provider) {
    throw new Error(`finder-verifier: "${fieldName}.provider" must be a non-empty string`)
  }
  const defaults = PROVIDER_DEFAULTS[provider]
  let model
  if (input.model !== undefined) {
    if (typeof input.model !== "string" || !input.model.trim()) {
      throw new Error(`finder-verifier: "${fieldName}.model" must be a non-empty string when provided`)
    }
    model = resolveModelRef(input.model)
  } else if (defaults) {
    model = defaults.model
  } else {
    throw new Error(`finder-verifier: "${fieldName}.model" is required for provider "${provider}"`)
  }
  const effort =
    input.effort !== undefined
      ? (() => {
          if (typeof input.effort !== "string" || !input.effort.trim()) {
            throw new Error(`finder-verifier: "${fieldName}.effort" must be a non-empty string when provided`)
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
  }
}

if (args !== undefined && typeof args !== "string" && (typeof args !== "object" || args === null || Array.isArray(args))) {
  throw new Error(
    `finder-verifier expects a target string or JSON object { target?, focus?, angles?, finder?, verifier?, synthesizer?, claudeProfile?, maxPerAngle?, maxReport? }`,
  )
}

const cfg = typeof args === "object" && args !== null ? args : {}
let target = DEFAULT_TARGET
if (typeof args === "string") {
  if (!args.trim()) throw new Error(`finder-verifier: string args target must be non-empty`)
  target = args.trim()
} else if (cfg.target !== undefined) {
  if (typeof cfg.target !== "string" || !cfg.target.trim()) {
    throw new Error(`finder-verifier: "target" must be a non-empty string when provided`)
  }
  target = cfg.target.trim()
}

let focus = ""
if (cfg.focus !== undefined) {
  if (typeof cfg.focus !== "string" || !cfg.focus.trim()) {
    throw new Error(`finder-verifier: "focus" must be a non-empty string when provided`)
  }
  focus = cfg.focus.trim()
}

let angles = DEFAULT_ANGLES
if (cfg.angles !== undefined) {
  if (!Array.isArray(cfg.angles) || cfg.angles.length === 0 || cfg.angles.some((a) => typeof a !== "string" || !a.trim())) {
    throw new Error(`finder-verifier: "angles" must be a non-empty array of non-empty strings`)
  }
  angles = cfg.angles.map((a) => a.trim())
}

const maxPerAngle = cfg.maxPerAngle === undefined ? 8 : cfg.maxPerAngle
if (!Number.isInteger(maxPerAngle) || maxPerAngle < 1) {
  throw new Error(`finder-verifier: "maxPerAngle" must be an integer >= 1`)
}

const maxReport = cfg.maxReport === undefined ? 15 : cfg.maxReport
if (!Number.isInteger(maxReport) || maxReport < 1) {
  throw new Error(`finder-verifier: "maxReport" must be an integer >= 1`)
}

if (cfg.claudeProfile !== undefined && (typeof cfg.claudeProfile !== "string" || !cfg.claudeProfile.trim())) {
  throw new Error(`finder-verifier: "claudeProfile" must be a non-empty string when provided`)
}
const topClaudeProfile = cleanProfile(cfg.claudeProfile)

const finderSpec = resolveOptionalSpec(cfg.finder, topClaudeProfile, "finder", null)
const verifierSpec = resolveOptionalSpec(cfg.verifier, topClaudeProfile, "verifier", cfg.finder !== undefined ? finderSpec : null)
const synthSpec = resolveOptionalSpec(
  cfg.synthesizer,
  topClaudeProfile,
  "synthesizer",
  verifierSpec,
  cfg.synthesizer?.effort ? undefined : "medium",
)
if (topClaudeProfile && ![finderSpec, verifierSpec, synthSpec].some((s) => s.provider === "claude-code")) {
  log(`warning: top-level "claudeProfile" ("${topClaudeProfile}") ignored because finder/verifier/synthesizer do not select provider "claude-code"`)
}

const FINDING_SCHEMA = {
  type: "object",
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["file", "title", "why", "severity"],
        properties: {
          file: { type: "string" },
          line: { type: "number" },
          title: { type: "string" },
          why: { type: "string" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
        },
      },
    },
  },
}

const VERDICT_SCHEMA = {
  type: "object",
  required: ["verdict", "reason"],
  properties: {
    verdict: { type: "string", enum: ["CONFIRMED", "PLAUSIBLE", "REFUTED"] },
    reason: { type: "string" },
  },
}

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const angleLabel = (angle) => angle.split(/\s+[—-]\s+/)[0].trim().slice(0, 40)
const focusBlock = focus ? `\nFocus / context:\n${focus}\n` : ""

phase("Find")
log(`finding across ${angles.length} angle(s) on ${target}`)

const angleResults = await pipeline(
  angles,
  (angle) =>
    agent(
      `Inspect ${target} strictly through this review angle:\n${angle}\n${focusBlock}\n` +
        `Read the actual files and surrounding context before flagging anything. Report up to ` +
        `${maxPerAngle} concrete candidate findings: file, line when known, short title, why it is a ` +
        `real problem through this angle, and severity (critical|high|medium|low). Skip style nits.`,
      {
        ...finderSpec,
        ...(finderSpec.provider === undefined || finderSpec.provider === "acp-antigravity" ? { antigravityAllow: ["git"] } : {}),
        label: `find: ${angleLabel(angle)}`,
        phase: "Find",
        schema: FINDING_SCHEMA,
      },
    ),
  (review, angle) => {
    const candidates = Array.isArray(review?.findings) ? review.findings.slice(0, maxPerAngle) : []
    if (candidates.length === 0) {
      return { candidateCount: 0, refutedCount: 0, unverifiedCount: 0, surviving: [] }
    }
    const name = angleLabel(angle)
    return parallel(
      candidates.map((candidate) => () =>
        agent(
          `You are an independent skeptical verifier checking one candidate finding in ${target}.\n` +
            `Read the actual code first — prove or refute the claim from real source lines.\n` +
            `Verdicts:\n` +
            `- CONFIRMED: reproduced against live code; issue is real and unmitigated.\n` +
            `- PLAUSIBLE: could not refute, but requires a runtime check or unseen path to prove.\n` +
            `- REFUTED: false positive, mis-read code, handled elsewhere, intended contract, or absent.\n` +
            `Default toward REFUTED when vague or unanchored.\n\n` +
            `Candidate finding (JSON):\n${JSON.stringify({ ...candidate, angle: name }, null, 2)}`,
          {
            ...verifierSpec,
            ...(verifierSpec.provider === undefined || verifierSpec.provider === "acp-antigravity" ? { antigravityAllow: ["git"] } : {}),
            label: `verify: ${candidate.title.slice(0, 40)}`,
            phase: "Verify",
            schema: VERDICT_SCHEMA,
          },
        ).then((v) =>
          v.verdict === "REFUTED"
            ? { refuted: true }
            : { refuted: false, finding: { ...candidate, angle: name, verdict: v.verdict, verdictReason: v.reason } },
        ),
      ),
    ).then((checks) => {
      let refutedCount = 0
      let unverifiedCount = 0
      const surviving = []
      for (const item of checks) {
        if (!item) unverifiedCount += 1 // verifier failed — track explicitly instead of silently dropping
        else if (item.refuted) refutedCount += 1
        else surviving.push(item.finding)
      }
      return { candidateCount: candidates.length, refutedCount, unverifiedCount, surviving }
    })
  },
)

const completedAngles = angleResults.filter(Boolean)
if (completedAngles.length === 0) throw new Error("all finder agents failed — nothing to verify or report")

const failedAngles = angles.filter((_, idx) => !angleResults[idx])
if (failedAngles.length > 0) {
  log(`warning: ${failedAngles.length} angle(s) failed during Find/Verify: ${failedAngles.join("; ")}`)
}
const partialFields = failedAngles.length > 0 ? { completedAngles: completedAngles.length, failedAngles } : {}
// Prepended in code: whether a reader sees missing coverage must not depend on the report writer.
const coverageNotice =
  failedAngles.length > 0
    ? `Incomplete coverage: ${completedAngles.length}/${angles.length} review angles completed. These angles did not ` +
      `finish, so nothing was checked or ruled out for them (separate from unverified candidates, whose verifier failed):\n` +
      `${failedAngles.map((angle) => `- ${angle}`).join("\n")}\n\n`
    : ""

phase("Verify")
const totalCandidates = completedAngles.reduce((sum, a) => sum + a.candidateCount, 0)
const refutedCount = completedAngles.reduce((sum, a) => sum + a.refutedCount, 0)
const unverifiedCount = completedAngles.reduce((sum, a) => sum + a.unverifiedCount, 0)
const surviving = completedAngles.flatMap((a) => a.surviving)
if (unverifiedCount > 0) {
  log(`warning: ${unverifiedCount} candidate(s) could not be verified due to verifier failures`)
}
log(`${surviving.length} surviving / ${totalCandidates} candidate(s) (${refutedCount} refuted, ${unverifiedCount} unverified)`)

phase("Report")
const ranked = surviving
  .slice()
  .sort(
    (a, b) =>
      (a.verdict === b.verdict ? 0 : a.verdict === "CONFIRMED" ? -1 : 1) ||
      (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99) ||
      a.file.localeCompare(b.file),
  )
const findings = ranked.slice(0, maxReport)

if (findings.length === 0) {
  return {
    target,
    angles: angles.length,
    ...partialFields,
    totalCandidates,
    refutedCount,
    unverifiedCount,
    findings: [],
    report: `${coverageNotice}Checked ${target} across ${completedAngles.length}/${angles.length} angles: ${totalCandidates} candidate(s), ${refutedCount} refuted, ${unverifiedCount} unverified, 0 surviving findings.`,
  }
}

const report = await agent(
  `Produce a concise, deduplicated findings report for ${target}. ${totalCandidates} candidate finding(s) ` +
    `were checked; ${refutedCount} were refuted, ${unverifiedCount} could not be verified (verifier failed), ` +
    `and ${findings.length} survived (${ranked.length} total before the ${maxReport} cap).\n` +
    `Open with a 2-3 sentence assessment, then list deduplicated findings preserving CONFIRMED before ` +
    `PLAUSIBLE and severity order (severity, verdict, file:line, issue, fix direction in one sentence).\n\n` +
    (coverageNotice
      ? `This notice is placed above your report; do not repeat it, and do not imply those angles were covered:\n${coverageNotice}`
      : "") +
    `Surviving findings (JSON):\n${JSON.stringify(findings, null, 2)}`,
  {
    ...synthSpec,
    effort: synthSpec.effort ?? "medium",
    label: "write report",
    phase: "Report",
  },
)

return {
  target,
  angles: angles.length,
  ...partialFields,
  totalCandidates,
  refutedCount,
  unverifiedCount,
  findings,
  report: `${coverageNotice}${report}`,
}
