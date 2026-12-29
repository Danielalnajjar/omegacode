// Port of Claude Code's built-in `code-review` workflow: one finder agent per review angle, an
// independent verifier per candidate finding (CONFIRMED / PLAUSIBLE / REFUTED), a gap-sweep at
// the higher levels, then a ranked, capped report.
// Run with: omegacode run code-review [--args '{"target": "<ref|path|diff>", "level": "high|xhigh|max"}']

export const meta = {
  name: "code-review",
  description:
    "Multi-agent code review — one finder per angle, independent verification of every finding, gap-sweep at higher levels, ranked report.",
  defaultSandbox: "read-only",
  phases: [
    { title: "Review", detail: "one finder agent per review angle" },
    { title: "Verify", detail: "independent verifier per candidate finding" },
    { title: "Sweep", detail: "hunt for what the angle reviewers missed (xhigh/max)" },
    { title: "Report", detail: "rank, cap, and write up the confirmed findings" },
  ],
}

// Review angles in priority order; each level takes a prefix and scales the caps.
const ANGLES = [
  "correctness — logic errors, wrong conditions, off-by-ones, broken control flow",
  "security — injection, traversal, unsafe deserialization, secrets, authz gaps",
  "error-handling — swallowed errors, missing edge/null cases, bad failure modes",
  "resource-handling — leaks, missing cleanup, unbounded growth, races on shutdown",
  "concurrency — data races, missing awaits, ordering assumptions, deadlocks",
  "api-contracts — breaking changes, type mismatches, violated invariants between modules",
  "performance — accidental O(n²), needless I/O in loops, oversized payloads",
  "test-gaps — changed behavior with no covering test, tests asserting the wrong thing",
]

const LEVEL_PARAMS = {
  high: { angles: 4, maxPerAngle: 8, maxReport: 10, gapSweep: false },
  xhigh: { angles: 6, maxPerAngle: 10, maxReport: 20, gapSweep: true },
  max: { angles: 8, maxPerAngle: 12, maxReport: 30, gapSweep: true },
}

const level = args && typeof args === "object" && typeof args.level === "string" ? args.level : "high"
const params = LEVEL_PARAMS[level]
if (!params) throw new Error(`unknown level "${level}" — expected one of: ${Object.keys(LEVEL_PARAMS).join(", ")}`)

const target =
  args && typeof args === "object" && typeof args.target === "string" && args.target.trim()
    ? args.target.trim()
    : "the uncommitted changes in this repository (git diff HEAD; if empty, review the most recent commit)"

const angles = ANGLES.slice(0, params.angles)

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

// Each candidate gets an independent verifier; CONFIRMED/PLAUSIBLE survive, REFUTED is tracked
// explicitly so a verifier failure (null from parallel) is never conflated with REFUTED.
const verify = (finding) =>
  agent(
    `You are a skeptical senior reviewer double-checking one flagged issue in ${target}. ` +
      `Read the actual code before judging. Verdicts:\n` +
      `- CONFIRMED: you reproduced the reasoning against the real code and the issue is real.\n` +
      `- PLAUSIBLE: you could not refute it, but could not fully confirm it from the code either.\n` +
      `- REFUTED: false positive — mis-read code, already handled, intended behavior, or not present.\n` +
      `Default toward REFUTED when the finding is vague or you cannot locate the code it describes.\n\n` +
      `Finding (JSON):\n${JSON.stringify(finding, null, 2)}`,
    { label: `verify: ${finding.title.slice(0, 40)}`, phase: "Verify", schema: VERDICT_SCHEMA, antigravityAllow: ["git"] },
  ).then((v) =>
    v.verdict === "REFUTED"
      ? { refuted: true }
      : { refuted: false, finding: { ...finding, verdict: v.verdict, verdictReason: v.reason } },
  )

// ---------------------------------------------------------------------------
// Review + Verify — pipeline: each angle's findings go to verification as soon
// as that finder returns, while slower finders are still reading.
// ---------------------------------------------------------------------------
phase("Review")
log(`reviewing ${target} at level ${level}: ${angles.length} angles`)

const angleName = (angle) => angle.split(" — ")[0]

const verifiedByAngle = await pipeline(
  angles,
  (angle) =>
    agent(
      `Review ${target} strictly through this lens:\n${angle}\n\n` +
        `Read the relevant code (and surrounding context) rather than judging from the diff text ` +
        `alone. Report up to ${params.maxPerAngle} concrete findings: file, line when you can ` +
        `pinpoint it, a short title, why it is a real problem through this lens, and a severity ` +
        `(critical|high|medium|low). Only report issues you can point to in the code — no ` +
        `speculation, no style nits.`,
      { label: `find: ${angleName(angle)}`, phase: "Review", schema: FINDING_SCHEMA, antigravityAllow: ["git"] },
    ),
  (review, angle) => {
    const name = angleName(angle)
    const rawFindings = Array.isArray(review?.findings) ? review.findings : []
    const candidates = rawFindings.slice(0, params.maxPerAngle)
    const droppedCandidates = rawFindings.length - candidates.length
    if (droppedCandidates > 0) {
      log(`warning: angle "${name}" returned ${rawFindings.length} candidates; capped to ${params.maxPerAngle} (${droppedCandidates} dropped)`)
    }
    if (candidates.length === 0) {
      return { angle: name, candidateCount: 0, droppedCandidates, refutedCount: 0, unverifiedCount: 0, surviving: [] }
    }
    return parallel(candidates.map((f) => () => verify({ ...f, angle: name }))).then((checks) => {
      let refutedCount = 0
      let unverifiedCount = 0
      const surviving = []
      for (const item of checks) {
        if (!item) unverifiedCount += 1
        else if (item.refuted) refutedCount += 1
        else surviving.push(item.finding)
      }
      return { angle: name, candidateCount: candidates.length, droppedCandidates, refutedCount, unverifiedCount, surviving }
    })
  },
)

const failedAngles = angles.filter((_, i) => !verifiedByAngle[i]).map(angleName)
const completedAngles = verifiedByAngle.filter(Boolean)
if (completedAngles.length === 0) {
  throw new Error(`code-review: all ${angles.length} finder angle(s) failed — nothing to verify or report`)
}
if (failedAngles.length > 0) {
  log(`warning: ${failedAngles.length}/${angles.length} review angle(s) failed: ${failedAngles.join(", ")}`)
}

let totalCandidates = completedAngles.reduce((sum, a) => sum + a.candidateCount, 0)
let droppedCandidates = completedAngles.reduce((sum, a) => sum + a.droppedCandidates, 0)
let refutedCount = completedAngles.reduce((sum, a) => sum + a.refutedCount, 0)
let unverifiedCount = completedAngles.reduce((sum, a) => sum + a.unverifiedCount, 0)
let confirmed = completedAngles.flatMap((a) => a.surviving)
if (unverifiedCount > 0) {
  log(`warning: ${unverifiedCount} candidate(s) could not be verified due to verifier failures`)
}
log(`${confirmed.length} findings survived verification (${totalCandidates} checked, ${refutedCount} refuted, ${unverifiedCount} unverified)`)

// ---------------------------------------------------------------------------
// Sweep (xhigh/max) — one agent hunts for what the per-angle reviewers missed;
// its candidates go through the same verifier.
// ---------------------------------------------------------------------------
if (params.gapSweep) {
  phase("Sweep")
  const sweep = await agent(
    `You are the final gap-sweep on a multi-agent review of ${target}. The angles already ` +
      `covered: ${completedAngles.map((a) => a.angle).join(", ")}${failedAngles.length > 0 ? ` (failed angles: ${failedAngles.join(", ")})` : ""}. Findings already confirmed ` +
      `(do NOT re-report these):\n${JSON.stringify(confirmed.map((f) => ({ file: f.file, title: f.title })), null, 2)}\n\n` +
      `Look for what they missed: cross-cutting issues, interactions between changes, anything in ` +
      `the changed code that no single angle would catch. Up to ${params.maxPerAngle} findings, ` +
      `same bar: concrete, code-anchored, no nits.`,
    { label: "gap-sweep", phase: "Sweep", schema: FINDING_SCHEMA, antigravityAllow: ["git"] },
  )
  const rawSweep = Array.isArray(sweep?.findings) ? sweep.findings : []
  const sweepCandidates = rawSweep.slice(0, params.maxPerAngle)
  const sweepDropped = rawSweep.length - sweepCandidates.length
  if (sweepDropped > 0) {
    log(`warning: gap-sweep returned ${rawSweep.length} candidates; capped to ${params.maxPerAngle} (${sweepDropped} dropped)`)
  }
  const sweepChecks = await parallel(
    sweepCandidates.map((f) => () => verify({ ...f, angle: "gap-sweep" })),
  )
  let sweepUnverified = 0
  for (const item of sweepChecks) {
    if (!item) sweepUnverified += 1
    else if (item.refuted) refutedCount += 1
    else confirmed.push(item.finding)
  }
  totalCandidates += sweepCandidates.length
  droppedCandidates += sweepDropped
  unverifiedCount += sweepUnverified
  if (sweepUnverified > 0) {
    log(`warning: ${sweepUnverified} gap-sweep candidate(s) could not be verified due to verifier failures`)
  }
  log(`${confirmed.length} findings after gap-sweep`)
}

// ---------------------------------------------------------------------------
// Report — rank (CONFIRMED before PLAUSIBLE, then severity), cap, write up.
// ---------------------------------------------------------------------------
phase("Report")

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 }
const ranked = confirmed
  .slice()
  .sort(
    (a, b) =>
      (a.verdict === b.verdict ? 0 : a.verdict === "CONFIRMED" ? -1 : 1) ||
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      a.file.localeCompare(b.file),
  )
const findings = ranked.slice(0, params.maxReport)
const truncatedFindings = ranked.length - findings.length
if (truncatedFindings > 0) log(`reporting top ${params.maxReport} of ${ranked.length} findings (${truncatedFindings} truncated by cap)`)

const coverageCaveats = []
if (failedAngles.length > 0) coverageCaveats.push(`failed angles (${failedAngles.length}/${angles.length}): ${failedAngles.join(", ")}`)
if (unverifiedCount > 0) coverageCaveats.push(`${unverifiedCount} candidate(s) unverified due to verifier failures`)
if (droppedCandidates > 0) coverageCaveats.push(`${droppedCandidates} candidate(s) dropped by per-angle cap (${params.maxPerAngle})`)
if (truncatedFindings > 0) coverageCaveats.push(`${truncatedFindings} surviving finding(s) omitted by report cap (${params.maxReport})`)
// Prepended in code: whether a reader sees missing coverage must not depend on the report writer.
const coverageNotice = coverageCaveats.length > 0 ? `Coverage caveats: ${coverageCaveats.join("; ")}.\n\n` : ""

if (findings.length === 0) {
  return {
    anglesCompleted: completedAngles.length,
    anglesTotal: angles.length,
    failedAngles,
    totalCandidates,
    droppedCandidates,
    refutedCount,
    unverifiedCount,
    truncatedFindings: 0,
    findings: [],
    report: `${coverageNotice}Reviewed ${target} across ${completedAngles.length}/${angles.length} angles at level ${level}: ${totalCandidates} candidate(s), ${refutedCount} refuted, ${unverifiedCount} unverified, 0 surviving findings.`,
  }
}

const report = await agent(
  `Write a concise code-review report for ${target}. Reviewed ${completedAngles.length}/${angles.length} angles ` +
    `(${totalCandidates} candidate(s), ${refutedCount} refuted, ${unverifiedCount} unverified, ${findings.length} reported` +
    `${truncatedFindings > 0 ? `, ${truncatedFindings} omitted by report cap` : ""}).` +
    `${coverageNotice ? `\nThis notice is placed above your report; do not repeat it, and do not imply full coverage: ${coverageNotice}` : "\n"}` +
    `The findings below are already independently verified and ranked — keep that order. For each: ` +
    `severity, verdict (CONFIRMED/PLAUSIBLE), file:line, what is wrong, and a suggested fix direction ` +
    `in a sentence. Open with a 2-3 sentence summary of the overall state of the change.\n\n` +
    `Findings (JSON):\n${JSON.stringify(findings, null, 2)}`,
  { label: "write report", phase: "Report" },
)

return {
  anglesCompleted: completedAngles.length,
  anglesTotal: angles.length,
  failedAngles,
  totalCandidates,
  droppedCandidates,
  refutedCount,
  unverifiedCount,
  truncatedFindings,
  findings,
  report: `${coverageNotice}${report}`,
}
