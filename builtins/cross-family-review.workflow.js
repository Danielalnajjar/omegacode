// Built-in: blind multi-family code review with synthesis across surviving reviewers.
// Defaults follow shared/routes/routes.json review/second-opinion ordering (Codex, Gemini, Muse,
// Claude, Grok). Callers can exclude author/prior reviewer families or override reviewers/count.
// Run with: omegacode run cross-family-review [--args '{"target": "<ref range|commit|path>", "authorFamily": "codex", "count": 2}']
//
// The change under review is resolved by the host (gitDiff) and handed to every reviewer: inline when it
// fits, otherwise as a file plus an explicit file list. Reviewers never have to run git, so a provider
// without a terminal (Cursor read-only) reviews the same change as the rest. Each reviewer must attest
// that it read the change; any reviewer that could not fails the run instead of reading as clean.

export const meta = {
  name: "cross-family-review",
  description:
    "Blind multi-family code review — independent reviews across distinct model families, then synthesis of consensus, unique catches, and disagreements.",
  defaultSandbox: "read-only",
  phases: [
    { title: "Review", detail: "independent blind reviews across distinct model families" },
    { title: "Synthesize", detail: "merge consensus, attributed unique catches, and disagreements" },
  ],
}

const MAX_FINDINGS_DEFAULT = 15
const DEFAULT_TARGET =
  "the current branch in its entirety — every change relative to its merge-base with the " +
  "repository's default branch, plus any uncommitted changes; if already on the default branch, " +
  "the most recent commit plus any uncommitted changes"

const PROVIDER_DEFAULTS = {
  codex: { family: "codex", name: "Codex", model: models.sol, effort: "high" },
  "acp-antigravity": { family: "gemini", name: "Gemini", model: models.geminiNeon, effort: "high" },
  muse: { family: "muse", name: "Muse", model: models.museEmber, effort: "xhigh" },
  "claude-code": { family: "claude", name: "Claude", model: models.opus, effort: "high" },
  "acp-cursor": { family: "grok", name: "Grok", model: models.grok, effort: "high" },
  grok: { family: "grok", name: "Grok", model: models.grok, effort: "high" },
}

const DEFAULT_PANEL = ["codex", "acp-antigravity", "muse", "claude-code", "acp-cursor"].map((provider) => ({
  provider,
  ...PROVIDER_DEFAULTS[provider],
}))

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
    throw new Error(`cross-family-review: ${fallbackLabel} must be an object with { provider, model?, effort?, name?, claudeProfile? }`)
  }
  const provider = typeof input.provider === "string" ? input.provider.trim() : ""
  if (!provider) {
    throw new Error(`cross-family-review: ${fallbackLabel}.provider must be a non-empty string`)
  }
  const defaults = PROVIDER_DEFAULTS[provider]
  let model
  if (input.model !== undefined) {
    if (typeof input.model !== "string" || !input.model.trim()) {
      throw new Error(`cross-family-review: ${fallbackLabel}.model must be a non-empty string when provided`)
    }
    model = resolveModelRef(input.model)
  } else if (defaults) {
    model = defaults.model
  } else {
    throw new Error(`cross-family-review: ${fallbackLabel}.model is required for provider "${provider}"`)
  }
  const effort =
    input.effort !== undefined
      ? (() => {
          if (typeof input.effort !== "string" || !input.effort.trim()) {
            throw new Error(`cross-family-review: ${fallbackLabel}.effort must be a non-empty string when provided`)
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
    throw new Error(`cross-family-review: "${fieldName}" must be an array of non-empty strings`)
  }
  return val.map((x) => x.trim())
}

if (args !== undefined && typeof args !== "string" && (typeof args !== "object" || args === null || Array.isArray(args))) {
  throw new Error(
    `cross-family-review expects a target string or JSON object { target?, focus?, task?, authorFamily?, excludeFamilies?, skipProviders?, count?, reviewers?, synthesizer?, claudeProfile?, maxFindings? }`,
  )
}

const cfg = typeof args === "object" && args !== null ? args : {}
let target = DEFAULT_TARGET
let explicitTarget
if (typeof args === "string") {
  if (!args.trim()) throw new Error(`cross-family-review: string args target must be non-empty`)
  target = args.trim()
  explicitTarget = target
} else if (cfg.target !== undefined) {
  if (typeof cfg.target !== "string" || !cfg.target.trim()) {
    throw new Error(`cross-family-review: "target" must be a non-empty string when provided`)
  }
  target = cfg.target.trim()
  explicitTarget = target
}

let focus = ""
const rawFocus = cfg.focus !== undefined ? cfg.focus : cfg.task
if (rawFocus !== undefined) {
  if (typeof rawFocus !== "string" || !rawFocus.trim()) {
    throw new Error(`cross-family-review: "focus" / "task" must be a non-empty string when provided`)
  }
  focus = rawFocus.trim()
}

const count = cfg.count === undefined ? 2 : cfg.count
if (!Number.isInteger(count) || count < 1) {
  throw new Error(`cross-family-review: "count" must be an integer >= 1`)
}

const maxFindings = cfg.maxFindings === undefined ? MAX_FINDINGS_DEFAULT : cfg.maxFindings
if (!Number.isInteger(maxFindings) || maxFindings < 1) {
  throw new Error(`cross-family-review: "maxFindings" must be an integer >= 1`)
}

if (cfg.claudeProfile !== undefined && (typeof cfg.claudeProfile !== "string" || !cfg.claudeProfile.trim())) {
  throw new Error(`cross-family-review: "claudeProfile" must be a non-empty string when provided`)
}
const topClaudeProfile = cleanProfile(cfg.claudeProfile)

if (cfg.authorFamily !== undefined && (typeof cfg.authorFamily !== "string" || !cfg.authorFamily.trim())) {
  throw new Error(`cross-family-review: "authorFamily" must be a non-empty string when provided`)
}

const rawExclusions = [
  ...(cfg.authorFamily ? [cfg.authorFamily.trim()] : []),
  ...normalizeStringList(cfg.excludeFamilies, "excludeFamilies"),
  ...normalizeStringList(cfg.skipProviders, "skipProviders"),
]
const excludedFamilies = new Set(rawExclusions.map(normalizeFamily))
const excludedProviders = new Set(rawExclusions.map((x) => x.toLowerCase()))
const isExcluded = (entry) => excludedFamilies.has(entry.family) || excludedProviders.has(entry.provider.toLowerCase())

let pool
let targetCount
if (cfg.reviewers !== undefined) {
  if (!Array.isArray(cfg.reviewers) || cfg.reviewers.length === 0) {
    throw new Error(`cross-family-review: "reviewers" must be a non-empty array when provided`)
  }
  pool = cfg.reviewers.map((r, i) => {
    const spec = resolveSpec(r, topClaudeProfile, undefined, `reviewers[${i}]`)
    if (isExcluded(spec)) {
      throw new Error(
        `cross-family-review: reviewers[${i}] "${spec.name}" (${spec.provider}) conflicts with exclusions (${rawExclusions.join(", ")})`,
      )
    }
    return spec
  })
  if (cfg.count !== undefined && pool.length < count) {
    log(`warning: requested ${count} reviewers, only ${pool.length} supplied`)
  }
  targetCount = cfg.count === undefined ? pool.length : Math.min(count, pool.length)
} else {
  const eligible = DEFAULT_PANEL.filter((entry) => !isExcluded(entry))
  if (eligible.length === 0) {
    throw new Error(
      `cross-family-review: exclusions (${rawExclusions.join(", ") || "none"}) left no eligible reviewers; loosen exclusions or supply "reviewers"`,
    )
  }
  if (eligible.length < count) {
    log(`warning: requested ${count} reviewers, only ${eligible.length} eligible remain after exclusions`)
  }
  pool = eligible.map((entry) => ({
    ...entry,
    ...(entry.provider === "claude-code" && topClaudeProfile ? { claudeProfile: topClaudeProfile } : {}),
  }))
  targetCount = Math.min(count, pool.length)
}

// Disambiguate duplicate reviewer names globally so SYNTHESIS_SCHEMA foundBy enums never collide.
const usedNames = new Set()
pool = pool.map((r) => {
  let candidate = r.name
  if (usedNames.has(candidate)) {
    let n = 2
    while (usedNames.has(`${r.name} #${n}`)) n += 1
    candidate = `${r.name} #${n}`
  }
  usedNames.add(candidate)
  return candidate === r.name ? r : { ...r, name: candidate }
})

const explicitSynth =
  cfg.synthesizer !== undefined ? resolveSpec(cfg.synthesizer, topClaudeProfile, "medium", "synthesizer") : null
if (explicitSynth && isExcluded(explicitSynth)) {
  throw new Error(
    `cross-family-review: synthesizer "${explicitSynth.name}" (${explicitSynth.provider}) conflicts with exclusions (${rawExclusions.join(", ")})`,
  )
}

const REVIEW_SCHEMA = {
  type: "object",
  required: ["verdict", "assessment", "findings", "diffRead", "filesRead"],
  properties: {
    verdict: { type: "string", enum: ["approve", "needs-changes", "comment"] },
    assessment: { type: "string" },
    diffRead: { type: "string", enum: ["read", "could_not_read"] },
    unreadableReason: { type: "string" },
    filesRead: { type: "array", items: { type: "string" } },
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

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }

phase("Review")

const focusBlock = focus ? "\nReview focus / context:\n" + focus + "\n" : ""

// Resolved once by the host, deterministically; throws (failing the run) if nothing can be resolved
// or the change is empty.
const change = await gitDiff(explicitTarget ? { target: explicitTarget } : {})

const fileList = (change.files || [])
  .map((f) => (change.kind === "diff" ? "- " + f.path + " (+" + f.additions + " -" + f.deletions + ")" : "- " + f.path))
  .join("\n")
const moreFiles = change.fileCount > change.files.length ? "\n- … and " + (change.fileCount - change.files.length) + " more files" : ""
const stats = change.fileCount + " files, +" + change.additions + " -" + change.deletions

let changeBlock
if (change.kind === "path") {
  changeBlock =
    "The target is a file or directory, not a diff: " + change.label + ". Read every file under it (" +
    change.fileCount + " tracked files):\n" + fileList + moreFiles
} else if (change.diff !== null) {
  changeBlock =
    "The change under review is " + change.label + ": " + stats + ". It was computed for you; do not run git " +
    "to find it. The complete diff follows.\n\n<diff>\n" + change.diff + "\n</diff>"
} else {
  changeBlock =
    "The change under review is " + change.label + ": " + stats + ", " + change.bytes + " bytes — too large to " +
    "inline. It was computed for you; do not run git to find it. The complete diff is in the file " +
    change.diffFile + "; read all of it (in chunks if needed) before judging. Changed files:\n" + fileList + moreFiles
}

const reviewPrompt =
  "You are conducting a complete, independent code review of " + target + ". Review the WHOLE change, " +
  "not a slice of it: read the full change and enough surrounding code in the working tree to judge it " +
  "in context. Cover correctness, security, error handling, concurrency, resource handling, API " +
  "contracts, performance, and test coverage.\n" + focusBlock + "\n" + changeBlock + "\n\n" +
  "Report up to " + maxFindings + " concrete findings: file, line when you can pinpoint " +
  "it, a short title, why it is a real problem, and a severity (critical|high|medium|low). Only " +
  "report issues you can point to in the code — no speculation, no style nits. Also give an " +
  "overall assessment (2-4 sentences) and verdict (approve|needs-changes|comment).\n\n" +
  "Also attest what you read. Set diffRead to \"read\" only if you read the entire change above, and list " +
  "in filesRead the changed files you examined. If you could not read it (no file access, missing file, " +
  "truncated), set diffRead to \"could_not_read\" and say why in unreadableReason; do not guess at a verdict " +
  "for a change you did not read."

// A reviewer that did not read the change must not read as a clean review.
const unreadableReason = (res) => {
  if (res.diffRead !== "read") return res.unreadableReason || "reported it could not read the change"
  if (change.kind === "diff" && (!Array.isArray(res.filesRead) || res.filesRead.length === 0)) {
    return "claimed to have read the diff but listed no files it examined"
  }
  return null
}
const changeSummary = {
  kind: change.kind,
  label: change.label,
  fileCount: change.fileCount,
  additions: change.additions,
  deletions: change.deletions,
  bytes: change.bytes,
  diffFile: change.diffFile,
}
const changeFingerprint = [change.kind, change.label, change.fileCount, change.additions, change.deletions, change.bytes].join(":")

const reviews = []
let cursor = 0
while (reviews.length < targetCount && cursor < pool.length) {
  const prefix = cursor === 0 ? "reviewing" : "falling back on"
  const batch = pool.slice(cursor, cursor + (targetCount - reviews.length))
  cursor += batch.length
  log(`${prefix} ${target} with ${batch.map((r) => `${r.name} (${r.provider}/${r.model})`).join(", ")}`)
  const wave = await parallel(
    batch.map((r) => () =>
      agent(reviewPrompt, {
        provider: r.provider,
        model: r.model,
        effort: r.effort,
        ...(r.claudeProfile ? { claudeProfile: r.claudeProfile } : {}),
        key: `review:${JSON.stringify([r.name, r.provider, r.model, r.effort, r.claudeProfile ?? "", changeFingerprint])}`,
        label: `review: ${r.name}`,
        phase: "Review",
        schema: REVIEW_SCHEMA,
      }).then((res) => ({
        reviewer: r.name,
        provider: r.provider,
        model: r.model,
        claudeProfile: r.claudeProfile,
        verdict: res.verdict,
        assessment: res.assessment,
        unreadable: unreadableReason(res),
        findings: (res.findings || []).slice(0, maxFindings),
      })),
    ),
  )
  const unread = wave.filter((r) => r && r.unreadable)
  if (unread.length > 0) {
    throw new Error(
      "cross-family-review: " +
        unread.map((r) => r.reviewer + " (" + r.provider + "/" + r.model + "): " + r.unreadable).join("; ") +
        " — refusing to report a review of a change the reviewer could not read",
    )
  }
  for (const r of wave) {
    if (r) reviews.push(r)
  }
}

if (reviews.length === 0) throw new Error("all reviewers failed — nothing to report")

const missing = pool.slice(0, cursor).filter((s) => !reviews.some((r) => r.reviewer === s.name)).map((s) => s.name)
if (missing.length > 0) log(`warning: reviewer(s) failed: ${missing.join(", ")}`)
for (const r of reviews) log(`${r.reviewer}: ${r.verdict}, ${r.findings.length} finding(s)`)

if (reviews.length === 1) {
  const only = reviews[0]
  const findings = only.findings
    .map((f) => ({ ...f, foundBy: [only.reviewer] }))
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99) || a.file.localeCompare(b.file))
  const findingsLines =
    findings.length === 0
      ? "No findings reported."
      : findings
          .map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} — ${f.title}: ${f.why}`)
          .join("\n")
  const report =
    `Single-family review by ${only.reviewer} (${only.provider}/${only.model}) — verdict: ${only.verdict}.\n\n` +
    `${only.assessment}\n\n${findingsLines}`
  return {
    target,
    reviewers: reviews.map((r) => ({
      reviewer: r.reviewer,
      provider: r.provider,
      model: r.model,
      assessment: r.assessment,
      verdict: r.verdict,
      findingCount: r.findings.length,
    })),
    findings,
    change: changeSummary,
    verdict: only.verdict,
    report,
  }
}

phase("Synthesize")
const synthSource = explicitSynth ?? {
  provider: reviews[0].provider,
  model: reviews[0].model,
  effort: "medium",
  ...(reviews[0].claudeProfile ? { claudeProfile: reviews[0].claudeProfile } : {}),
}

const SYNTHESIS_SCHEMA = {
  type: "object",
  required: ["verdict", "report", "findings"],
  properties: {
    verdict: { type: "string", enum: ["approve", "needs-changes", "comment"] },
    report: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["file", "title", "why", "severity", "foundBy"],
        properties: {
          file: { type: "string" },
          line: { type: "number" },
          title: { type: "string" },
          why: { type: "string" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          foundBy: { type: "array", items: { type: "string", enum: reviews.map((r) => r.reviewer) } },
        },
      },
    },
  },
}

const synthesis = await agent(
  `You are synthesizing ${reviews.length} independent full code reviews of ${target}, each from a ` +
    `different reviewer. Merge them into one picture:\n` +
    `1. Match findings that describe the same underlying issue — even when worded differently or ` +
    `pointing at slightly different lines — and merge them into one finding with foundBy listing ` +
    `every reviewer that caught it. Consensus findings are highest confidence; rank them first, ` +
    `then by severity.\n` +
    `2. Keep findings only one reviewer caught, attributed via foundBy. Spot-check dubious ones ` +
    `against the actual code and drop clear false positives (mention dropped ones in report).\n` +
    `3. Call out material disagreements between reviewers explicitly.\n` +
    `4. Return verdict: "needs-changes" if any confirmed/critical/high issue stands or consensus is ` +
    `against merging; "approve" if clean; otherwise "comment".\n\n` +
    `Reviews (JSON):\n${JSON.stringify(
      reviews.map((r) => ({ reviewer: r.reviewer, verdict: r.verdict, assessment: r.assessment, findings: r.findings })),
      null,
      2,
    )}`,
  {
    provider: synthSource.provider,
    model: synthSource.model,
    effort: synthSource.effort,
    ...(synthSource.claudeProfile ? { claudeProfile: synthSource.claudeProfile } : {}),
    label: "synthesize",
    phase: "Synthesize",
    schema: SYNTHESIS_SCHEMA,
  },
)

const findings = (synthesis.findings || [])
  .slice()
  .sort(
    (a, b) =>
      (b.foundBy || []).length - (a.foundBy || []).length ||
      (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99) ||
      a.file.localeCompare(b.file),
  )

return {
  target,
  reviewers: reviews.map((r) => ({
    reviewer: r.reviewer,
    provider: r.provider,
    model: r.model,
    assessment: r.assessment,
    verdict: r.verdict,
    findingCount: r.findings.length,
  })),
  findings,
  change: changeSummary,
  verdict: synthesis.verdict,
  report: synthesis.report,
}
