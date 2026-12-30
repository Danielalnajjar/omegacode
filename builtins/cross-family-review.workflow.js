// Built-in: blind multi-family code review with synthesis across a complete panel.
// Defaults follow shared/routes/routes.json review/second-opinion ordering (Gemini Neon high,
// Claude Opus high, Codex Astra medium; no automatic fourth choice and no Sol auto-selection).
// Callers can exclude author/prior reviewer families or override reviewers/count.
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
  "acp-antigravity": { family: "gemini", name: "Gemini", model: models.geminiNeon, effort: "high" },
  "claude-code": { family: "claude", name: "Claude", model: models.opus, effort: "high" },
  codex: { family: "codex", name: "Codex", model: models.astra, effort: "medium" },
  muse: { family: "muse", name: "Muse", model: models.museEmber, effort: "xhigh" },
  "acp-cursor": { family: "grok", name: "Grok", model: models.grok, effort: "high" },
  grok: { family: "grok", name: "Grok", model: models.grokBuildFast, effort: "high" },
}

const DEFAULT_PANEL = ["acp-antigravity", "claude-code", "codex"].map((provider) => ({
  provider,
  ...PROVIDER_DEFAULTS[provider],
}))

const normalizeFamily = (raw) => {
  const token = String(raw || "").trim().toLowerCase()
  if (token === "codex" || token === "openai" || token === "gpt") return "codex"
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

const isRetiredSolModel = (model) => {
  const base = model.trim().toLowerCase().split("/").pop() ?? ""
  return base === "sol" || /^gpt-\d+(?:\.\d+)*-sol(?:$|[-:])/.test(base)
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
  if (isRetiredSolModel(model)) {
    throw new Error(
      `cross-family-review: ${fallbackLabel}.model "${model}" is retired (Sol); omit model for default (${models.astra}) or pass a current model`,
    )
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
  // ACP catalogs can offer another family's models (e.g. Claude through Antigravity).
  const family = normalizeFamily(model.match(/(?:^|\/)(gpt|claude|gemini|muse|grok)-/i)?.[1] ?? provider)
  const defaultName = defaults && family !== defaults.family ? model : defaults?.name ?? provider
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : defaultName
  const profile = cleanProfile(input.claudeProfile) ?? topClaudeProfile
  return {
    family,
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
const isExcluded = (entry) => excludedFamilies.has(entry.family) || excludedFamilies.has(normalizeFamily(entry.provider))

let pool
if (cfg.reviewers != null) {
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
} else {
  const eligible = DEFAULT_PANEL.filter((entry) => !isExcluded(entry))
  if (eligible.length === 0) {
    throw new Error(
      `cross-family-review: exclusions (${rawExclusions.join(", ") || "none"}) left no eligible reviewers; loosen exclusions or supply "reviewers"`,
    )
  }
  pool = eligible.map((entry) => ({
    ...entry,
    ...(entry.provider === "claude-code" && topClaudeProfile ? { claudeProfile: topClaudeProfile } : {}),
  }))
}
const targetCount = cfg.reviewers && cfg.count === undefined ? pool.length : count
const eligibleFamilies = new Set(pool.map((r) => r.family)).size
if (eligibleFamilies < targetCount) {
  throw new Error(`cross-family-review: requested ${targetCount} distinct reviewer families, only ${eligibleFamilies} eligible`)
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

phase("Review")

// Resolve once, including the complete manifest even for changes over the normal file-list cap.
const change = await gitDiff({ target: explicitTarget, listAllFiles: true })
const changedPaths = change.files.map((f) => f.path)
if (!changedPaths.length || changedPaths.length !== change.fileCount) {
  throw new Error("cross-family-review: missing or incomplete file list for the change")
}

const findingFields = {
  file: { type: "string" },
  line: { type: "number" },
  title: { type: "string" },
  why: { type: "string" },
  severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
  origin: { type: "string", enum: ["introduced", "pre-existing"] },
  baseEvidence: { type: "string" },
}
const requiredFields = ["file", "title", "why", "severity", "origin"]

const originRule = change.kind === "path"
  ? "This standalone path has no comparison base. Treat in-scope defects as introduced."
  : "Mark origin introduced for defects introduced or newly reached by this change, even in unchanged code. " +
    "Explain the new trigger in why. For pre-existing defects, verify the same behavior was already reachable " +
    "in the comparison base and cite the base commit, path and unchanged behavior in baseEvidence " +
    "(use git show <base>:<path> as needed). An unchanged line alone does not prove unchanged reachability. " +
    "Include concrete pre-existing defects you see in changed files as non-blocking notes."
const verdictRule = "Use needs-changes only for confirmed introduced high or critical findings; " +
  "comment for non-blocking findings, approve if clean."

const normalizeFinding = (finding) => {
  if (change.kind !== "path" && finding.origin === "pre-existing" && finding.baseEvidence?.trim()) {
    return finding
  }
  const { baseEvidence, ...rest } = finding
  return { ...rest, origin: "introduced" }
}

// Only confirmed findings belong in the final list. Votes alone cannot block a change.
const reviewVerdict = (findings, proposed) => {
  if (findings.some((f) => f.origin === "introduced" && (f.severity === "high" || f.severity === "critical"))) {
    return "needs-changes"
  }
  return findings.length || proposed !== "approve" ? "comment" : "approve"
}

const formatFinding = (f) => {
  const note = f.origin === "pre-existing" ? " (non-blocking note)" : ""
  const base = f.origin === "pre-existing" ? " Base: " + f.baseEvidence : ""
  return `- [${f.severity}, ${f.origin}]${note} ${f.file}${f.line ? `:${f.line}` : ""} — ${f.title}: ${f.why}${base}`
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
        required: requiredFields,
        properties: findingFields,
      },
    },
  },
}

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }

const focusBlock = focus ? "\nReview focus / context:\n" + focus + "\n" : ""

const fileList = change.files
  .map((f) => (change.kind === "diff" ? "- " + f.path + " (+" + f.additions + " -" + f.deletions + ")" : "- " + f.path))
  .join("\n")
const stats = change.fileCount + " files, +" + change.additions + " -" + change.deletions

let changeBlock
if (change.kind === "path") {
  changeBlock =
    "The target is a file or directory, not a diff: " + change.label + ". Read every file under it (" +
    change.fileCount + " tracked files):\n" + fileList
} else if (change.diff !== null) {
  changeBlock =
    "The change under review is " + change.label + ": " + stats + ". It was computed for you; do not run git " +
    "to find it. Changed files:\n" + fileList + "\n\nThe complete diff follows.\n\n<diff>\n" + change.diff + "\n</diff>"
} else {
  changeBlock =
    "The change under review is " + change.label + ": " + stats + ", " + change.bytes + " bytes — too large to " +
    "inline. It was computed for you; do not run git to find it. The complete diff is in the file " +
    change.diffFile + "; read all of it (in chunks if needed) before judging. Changed files:\n" + fileList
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
  originRule + " Confirm each finding against the code before reporting it. " + verdictRule + "\n\n" +
  "Also attest what you read. Set diffRead to \"read\" only if you read the entire change above, and list " +
  "in filesRead every file you examined using its repository-relative path (use the new path for renames). " +
  "If you could not read it (no file access, missing file, " +
  "truncated), set diffRead to \"could_not_read\" and say why in unreadableReason; do not guess at a verdict " +
  "for a change you did not read."

// A reviewer that did not read the change must not read as a clean review.
const unreadableReason = (res) => {
  if (res.diffRead !== "read") return res.unreadableReason || "reported it could not read the change"
  if (!Array.isArray(res.filesRead) || res.filesRead.length === 0) {
    return "claimed to have read the change but listed no files it examined"
  }
  const read = new Set(res.filesRead.map((path) => path.replace(/^\.\//, "")))
  const missing = changedPaths.find((path) => !read.has(path))
  if (missing) return "did not list " + missing + " in filesRead"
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

const reviewKey = (r) => `review:${JSON.stringify([r.name, r.provider, r.model, r.effort, r.claudeProfile ?? "", change.fingerprint])}`
// A lift must not displace completed fallback seats while resuming synthesis.
const completedSeat = r => reviewCompleted(reviewKey(r))
if (cfg.reviewers == null) {
  const problems = await Promise.all(pool.map((r) => (completedSeat(r) ? undefined : launchProblem(r.provider))))
  pool.forEach((r, i) => problems[i] && log(`skipping ${r.name}: ${problems[i]}`))
  pool = pool.filter((_, i) => !problems[i])
  if (pool.length < targetCount) {
    throw new Error(
      `cross-family-review: requested ${targetCount} distinct reviewer families, only ${pool.length} can run here: ${problems.filter(Boolean).join(" ")}`,
    )
  }
}
if (cfg.reviewers == null || pool.filter(completedSeat).length === targetCount) {
  pool.sort((a, b) => Number(completedSeat(b)) - Number(completedSeat(a)))
}
const reviews = []
const failed = new Set()
while (reviews.length < targetCount) {
  // Alternate routes for the same family may replace a failure, never fill two seats.
  const families = new Set(reviews.map((r) => r.family))
  const batch = []
  for (const r of pool) {
    if (failed.has(r.name) || families.has(r.family)) continue
    families.add(r.family)
    batch.push(r)
    if (families.size === targetCount) break
  }
  if (families.size < targetCount) break
  const prefix = failed.size === 0 ? "reviewing" : "falling back on"
  log(`${prefix} ${target} with ${batch.map((r) => `${r.name} (${r.provider}/${r.model})`).join(", ")}`)
  const wave = await parallel(
    batch.map((r) => () =>
      agent(reviewPrompt, {
        provider: r.provider,
        model: r.model,
        effort: r.effort,
        sandbox: "read-only",
        ...(r.claudeProfile ? { claudeProfile: r.claudeProfile } : {}),
        ...(r.provider === "acp-antigravity"
          ? {
              ...(change.kind === "diff" ? { antigravityAllow: ["git"] } : {}),
              ...(change.diffFile ? { antigravityReadRoots: [change.diffFile] } : {}),
            }
          : {}),
        key: reviewKey(r),
        label: `review: ${r.name}`,
        phase: "Review",
        schema: REVIEW_SCHEMA,
      }).then((res) => {
        const rawFindings = res.findings || []
        const ranked = rawFindings.map(normalizeFinding)
        // The verdict only sees kept findings, so the cap must never drop a blocking one first.
        if (ranked.length > maxFindings) {
          const rank = (f) => (f.origin === "introduced" ? 0 : 10) + (SEVERITY_RANK[f.severity] ?? 9)
          ranked.sort((a, b) => rank(a) - rank(b))
        }
        const findings = ranked.slice(0, maxFindings)
        const droppedFindings = rawFindings.length - findings.length
        if (droppedFindings > 0) {
          log(`warning: ${r.name} returned ${rawFindings.length} findings; capped to ${maxFindings} (${droppedFindings} dropped)`)
        }
        return {
          reviewer: r.name,
          family: r.family,
          provider: r.provider,
          model: r.model,
          // Antigravity model variants can pin the effort. Reuse the known-working pair.
          effort: r.provider === "acp-antigravity" ? r.effort : "medium",
          claudeProfile: r.claudeProfile,
          verdict: res.verdict,
          assessment: res.assessment,
          unreadable: unreadableReason(res),
          findings,
          droppedFindings,
        }
      }),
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
  for (const [i, r] of wave.entries()) {
    if (r) reviews.push({ ...r, verdict: reviewVerdict(r.findings, r.verdict) })
    else failed.add(batch[i].name)
  }
}

if (reviews.length < targetCount) {
  const reason = reviews.length === 0 ? "all reviewers failed" : `completed only ${reviews.length} of ${targetCount} reviews`
  throw new Error(`cross-family-review: ${reason}; failed: ${[...failed].join(", ")}`)
}
if (failed.size) log(`warning: reviewer(s) failed: ${[...failed].join(", ")}`)
for (const r of reviews) log(`${r.reviewer}: ${r.verdict}, ${r.findings.length} finding(s)${r.droppedFindings > 0 ? ` (${r.droppedFindings} dropped by cap)` : ""}`)
const totalDropped = reviews.reduce((sum, r) => sum + r.droppedFindings, 0)
const capNote = totalDropped > 0 ? `\n\nNote: ${totalDropped} additional finding(s) were omitted by the per-reviewer cap (${maxFindings}).` : ""

if (reviews.length === 1) {
  const only = reviews[0]
  const findings = only.findings
    .map((f) => ({ ...f, foundBy: [only.reviewer] }))
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99) || a.file.localeCompare(b.file))
  const findingsLines =
    findings.length === 0
      ? "No findings reported."
      : findings
          .map(formatFinding)
          .join("\n")
  const report =
    `Single-family review by ${only.reviewer} (${only.provider}/${only.model}) — verdict: ${only.verdict}.\n\n` +
    `${only.assessment}\n\n${findingsLines}${capNote}`
  return {
    target,
    reviewers: reviews.map((r) => ({
      reviewer: r.reviewer,
      provider: r.provider,
      model: r.model,
      assessment: r.assessment,
      verdict: r.verdict,
      findingCount: r.findings.length,
      ...(r.droppedFindings > 0 ? { droppedFindings: r.droppedFindings } : {}),
    })),
    findings,
    ...(totalDropped > 0 ? { droppedFindings: totalDropped } : {}),
    change: changeSummary,
    verdict: only.verdict,
    report,
  }
}

phase("Synthesize")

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
        required: [...requiredFields, "foundBy"],
        properties: {
          ...findingFields,
          foundBy: { type: "array", items: { type: "string", enum: reviews.map((r) => r.reviewer) } },
        },
      },
    },
  },
}

const synthesize = (synthSource) => agent(
  `You are synthesizing ${reviews.length} independent full code reviews of ${target}, each from a ` +
    `different reviewer. Review input SHA-256: ${change.fingerprint}. Merge them into one picture:\n` +
    `1. Match findings that describe the same underlying issue — even when worded differently or ` +
    `pointing at slightly different lines — and merge them into one finding with foundBy listing ` +
    `every reviewer that caught it. Consensus findings are highest confidence; rank them first, ` +
    `then by severity.\n` +
    `2. Keep findings only one reviewer caught, attributed via foundBy. Spot-check dubious ones ` +
    `against the actual code and drop clear false positives (mention dropped ones in report).\n` +
    `3. Call out material disagreements between reviewers explicitly.\n` +
    `4. Confirm each retained finding and its origin against the code for ${change.label}. ${originRule} ` +
    `Keep only confirmed findings in findings; discuss unconfirmed ones in report. Retain pre-existing ` +
    `findings with base evidence; the workflow appends them as non-blocking notes to your report. ${verdictRule}\n\n` +
    `Reviews (JSON):\n${JSON.stringify(
      reviews.map((r) => ({ reviewer: r.reviewer, verdict: r.verdict, assessment: r.assessment, findings: r.findings })),
      null,
      2,
    )}`,
  {
    provider: synthSource.provider,
    model: synthSource.model,
    effort: synthSource.effort,
    sandbox: "read-only",
    ...(synthSource.claudeProfile ? { claudeProfile: synthSource.claudeProfile } : {}),
    ...(synthSource.provider === "acp-antigravity"
      ? {
          ...(change.kind === "diff" ? { antigravityAllow: ["git"] } : {}),
          ...(change.diffFile ? { antigravityReadRoots: [change.diffFile] } : {}),
        }
      : {}),
    label: "synthesize",
    phase: "Synthesize",
    schema: SYNTHESIS_SCHEMA,
  },
)

// A pinned synthesizer is mandatory. Otherwise try only the reviewers that read the change.
// parallel converts ordinary worker failures to null without swallowing cancellation or limits.
let synthesis
if (explicitSynth) {
  synthesis = await synthesize(explicitSynth)
} else {
  for (const reviewer of reviews) {
    // A resumed run can hold the review of a provider that cannot run here now.
    if (await launchProblem(reviewer.provider)) continue
    const [result] = await parallel([() => synthesize(reviewer)])
    if (result) {
      synthesis = result
      break
    }
    log(`warning: synthesis failed with ${reviewer.reviewer}`)
  }
}
if (!synthesis) throw new Error("cross-family-review: synthesis failed — no combined review")

const findings = (synthesis.findings || [])
  .map(normalizeFinding)
  .sort(
    (a, b) =>
      (b.foundBy || []).length - (a.foundBy || []).length ||
      (SEVERITY_RANK[a.severity] ?? 99) - (SEVERITY_RANK[b.severity] ?? 99) ||
      a.file.localeCompare(b.file),
  )

const notes = findings.filter((f) => f.origin === "pre-existing").map(formatFinding)

return {
  target,
  reviewers: reviews.map((r) => ({
    reviewer: r.reviewer,
    provider: r.provider,
    model: r.model,
    assessment: r.assessment,
    verdict: r.verdict,
    findingCount: r.findings.length,
    ...(r.droppedFindings > 0 ? { droppedFindings: r.droppedFindings } : {}),
  })),
  findings,
  ...(totalDropped > 0 ? { droppedFindings: totalDropped } : {}),
  change: changeSummary,
  verdict: reviewVerdict(findings, synthesis.verdict),
  report: [synthesis.report + capNote, ...notes].join("\n\n"),
}
