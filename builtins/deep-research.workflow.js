// Port of Claude Code's built-in `deep-research` workflow: fan out web searches, deep-read the
// best sources, adversarially verify every claim with a 3-vote panel, synthesize a cited report.
// Run with: omegacode run deep-research --args '"<question>"'

export const meta = {
  name: "deep-research",
  description:
    "Deep research harness — fan-out web searches, fetch sources, adversarially verify claims, synthesize a cited report.",
  defaultSandbox: "read-only",
  phases: [
    { title: "Scope", detail: "break the question into distinct search directives" },
    { title: "Search", detail: "5 parallel web-search agents" },
    { title: "Fetch", detail: "dedup URLs, deep-read the top sources" },
    { title: "Verify", detail: "3-vote adversarial panel per claim" },
    { title: "Synthesize", detail: "cited report from surviving claims" },
  ],
}

const SEARCHERS = 5
const VOTES_PER_CLAIM = 3
const REFUTATIONS_REQUIRED = 2 // 2 of 3 refute votes kill a claim
const MAX_FETCH = 15
const MAX_VERIFY_CLAIMS = 25

const question =
  typeof args === "string" && args.trim()
    ? args.trim()
    : args && typeof args === "object" && typeof args.question === "string" && args.question.trim()
      ? args.question.trim()
      : null
if (!question) {
  throw new Error(`deep-research needs a question — pass --args '"<question>"' or --args '{"question": "..."}'`)
}

// ---------------------------------------------------------------------------
// Scope — turn the question into SEARCHERS distinct search directives.
// ---------------------------------------------------------------------------
phase("Scope")
log(`scoping: ${question}`)

const scope = await agent(
  `You are scoping a deep web-research project for this question:\n\n${question}\n\n` +
    `Produce exactly ${SEARCHERS} distinct search directives. Each directive is a short instruction ` +
    `for an independent researcher with web search: what to search for and what kind of sources to ` +
    `prefer (primary data, official docs, expert analysis, recent news, contrarian takes, ...). ` +
    `The directives must not overlap — together they should cover the question from genuinely ` +
    `different angles (different sub-questions, source types, or time windows).`,
  {
    label: "scope directives",
    schema: {
      type: "object",
      required: ["directives"],
      properties: {
        directives: { type: "array", minItems: SEARCHERS, maxItems: SEARCHERS, items: { type: "string" } },
      },
    },
  },
)

// ---------------------------------------------------------------------------
// Search — one web-search agent per directive, in parallel. Barrier: the Fetch
// stage dedups URLs ACROSS all searchers before spending deep-read agents.
// ---------------------------------------------------------------------------
phase("Search")

const searches = await parallel(
  scope.directives.map((directive, i) => () =>
    agent(
      `Research question: ${question}\n\nYour directive (#${i + 1} of ${SEARCHERS}):\n${directive}\n\n` +
        `Use your web search tool to find the most authoritative sources bearing on this directive. ` +
        `Return up to 6 sources. For each give the exact URL, its title, and a relevance score 1-5 ` +
        `(5 = directly answers the question with primary evidence). Only return URLs you actually ` +
        `found via search — never construct or guess a URL.`,
      {
        label: `search ${i + 1}: ${directive.slice(0, 40)}`,
        antigravityAllow: ["web"],
        schema: {
          type: "object",
          required: ["sources"],
          properties: {
            sources: {
              type: "array",
              items: {
                type: "object",
                required: ["url", "title", "relevance"],
                properties: {
                  url: { type: "string" },
                  title: { type: "string" },
                  relevance: { type: "number" },
                },
              },
            },
          },
        },
      },
    ),
  ),
)

const failedSearches = scope.directives.filter((_, i) => !searches[i])
if (failedSearches.length === scope.directives.length) {
  throw new Error(`deep-research: all ${scope.directives.length} search agent(s) failed — cannot produce research report`)
}
if (failedSearches.length > 0) {
  log(`warning: ${failedSearches.length}/${scope.directives.length} search agent(s) failed`)
}

// Dedup by URL (highest relevance wins), rank, keep the top MAX_FETCH.
const byUrl = new Map()
for (const s of searches.filter(Boolean).flatMap((r) => r.sources || [])) {
  if (!s || !s.url) continue
  const prev = byUrl.get(s.url)
  if (!prev || s.relevance > prev.relevance) byUrl.set(s.url, s)
}
const ranked = [...byUrl.values()].sort((a, b) => b.relevance - a.relevance)
const sources = ranked.slice(0, MAX_FETCH)
const droppedSources = ranked.length - sources.length
if (droppedSources > 0) log(`dropping ${droppedSources} lower-relevance sources (cap ${MAX_FETCH})`)
log(`${sources.length} unique sources to read`)

// ---------------------------------------------------------------------------
// Fetch — deep-read each source and extract concrete, checkable claims.
// ---------------------------------------------------------------------------
phase("Fetch")

const fetched = await parallel(
  sources.map((src) => () =>
    agent(
      `Research question: ${question}\n\nFetch and read this source:\n${src.title}\n${src.url}\n\n` +
        `Extract the concrete, checkable claims it makes that bear on the research question — facts, ` +
        `numbers, findings, dated events. For each claim include a short supporting quote from the ` +
        `source. Skip opinions, marketing, and anything the source merely speculates about. If the ` +
        `page is unreachable or irrelevant, return an empty list.`,
      {
        label: `fetch: ${src.title.slice(0, 40)}`,
        antigravityAllow: ["web"],
        schema: {
          type: "object",
          required: ["claims"],
          properties: {
            claims: {
              type: "array",
              items: {
                type: "object",
                required: ["claim", "quote"],
                properties: { claim: { type: "string" }, quote: { type: "string" } },
              },
            },
          },
        },
      },
    ).then((r) => (r.claims || []).map((c) => ({ ...c, url: src.url, title: src.title }))),
  ),
)

const failedFetches = sources.filter((_, i) => !fetched[i]).map((s) => s.url)
if (sources.length > 0 && failedFetches.length === sources.length) {
  throw new Error(`deep-research: all ${sources.length} source fetch agent(s) failed — cannot extract claims`)
}
if (failedFetches.length > 0) {
  log(`warning: ${failedFetches.length}/${sources.length} source fetch agent(s) failed`)
}

const allClaims = fetched.filter(Boolean).flat()
const claims = allClaims.slice(0, MAX_VERIFY_CLAIMS)
const droppedClaims = allClaims.length - claims.length
if (droppedClaims > 0) log(`verifying first ${MAX_VERIFY_CLAIMS} of ${allClaims.length} claims (${droppedClaims} dropped by cap)`)
log(`${claims.length} claims to verify`)

// ---------------------------------------------------------------------------
// Verify — a 3-vote adversarial panel per claim; 2 of 3 refutes kill it. Each
// voter gets a different lens so the panel's failure modes are decorrelated.
// ---------------------------------------------------------------------------
phase("Verify")

const LENSES = [
  "Check the claim against the quoted text: does the source actually say this, or is it an overreach/misreading?",
  "Check the claim against your own knowledge and a quick independent web search: is it contradicted elsewhere?",
  "Check the claim's precision: are the numbers, dates, and attributions right, or materially misleading as stated?",
]

const verified = await pipeline(claims, (claim) =>
  parallel(
    LENSES.slice(0, VOTES_PER_CLAIM).map((lens, v) => () =>
      agent(
        `You are a skeptical fact-checker. Your job is to try to REFUTE this claim.\n\n` +
          `Claim: ${claim.claim}\n` +
          `Source: ${claim.title} — ${claim.url}\n` +
          `Supporting quote: "${claim.quote}"\n\n` +
          `${lens}\n\n` +
          `Vote refuted=true if the claim is false, unsupported, or materially misleading; when ` +
          `genuinely uncertain, default to refuted=true.`,
        {
          label: `verify ${v + 1}/${VOTES_PER_CLAIM}: ${claim.claim.slice(0, 32)}`,
          antigravityAllow: ["web"],
          schema: {
            type: "object",
            required: ["refuted", "reason"],
            properties: { refuted: { type: "boolean" }, reason: { type: "string" } },
          },
        },
      ),
    ),
  ).then((votes) => {
    const cast = votes.filter(Boolean)
    const refutes = cast.filter((v) => v.refuted).length
    const voteErrors = VOTES_PER_CLAIM - cast.length
    // A skipped/errored vote counts as a refute: a claim must EARN its place in the report.
    const killed = refutes + voteErrors >= REFUTATIONS_REQUIRED
    return {
      survived: !killed,
      castVotes: cast.length,
      voteErrors,
      entry: killed ? null : { ...claim, refutes, votes: VOTES_PER_CLAIM },
    }
  }),
)

const completedVerifications = verified.filter(Boolean)
const totalCastVotes = completedVerifications.reduce((sum, r) => sum + r.castVotes, 0)
const totalVoteErrors =
  completedVerifications.reduce((sum, r) => sum + r.voteErrors, 0) +
  (claims.length - completedVerifications.length) * VOTES_PER_CLAIM
if (claims.length > 0 && totalCastVotes === 0) {
  throw new Error(`deep-research: all verification agents failed across ${claims.length} claim(s) — cannot verify claims`)
}
if (totalVoteErrors > 0) {
  log(`warning: ${totalVoteErrors} verification vote(s) failed (counted as refutes by policy)`)
}

const survivors = completedVerifications.filter((r) => r.survived).map((r) => r.entry)
log(`${survivors.length} of ${claims.length} claims survived the panel`)

const coverageCaveats = []
if (failedSearches.length > 0) {
  coverageCaveats.push(`${failedSearches.length}/${scope.directives.length} search directive(s) failed`)
}
if (droppedSources > 0) {
  coverageCaveats.push(`${droppedSources} lower-relevance source(s) dropped by MAX_FETCH (${MAX_FETCH})`)
}
if (failedFetches.length > 0) {
  coverageCaveats.push(`${failedFetches.length}/${sources.length} source fetch(es) failed`)
}
if (droppedClaims > 0) {
  coverageCaveats.push(`${droppedClaims} extracted claim(s) not verified due to MAX_VERIFY_CLAIMS (${MAX_VERIFY_CLAIMS})`)
}
if (totalVoteErrors > 0) {
  coverageCaveats.push(`${totalVoteErrors} verification vote(s) errored and counted as refutes`)
}
const coverageSection =
  coverageCaveats.length > 0 ? `\n\nCoverage caveats:\n${coverageCaveats.map((c) => `- ${c}`).join("\n")}` : ""

// ---------------------------------------------------------------------------
// Synthesize — a cited report from the surviving claims only.
// ---------------------------------------------------------------------------
phase("Synthesize")

if (survivors.length === 0) {
  return (
    `# Research report: ${question}\n\n` +
    `No claims survived adversarial verification (${claims.length} candidates, ${VOTES_PER_CLAIM}-vote panel, ` +
    `${REFUTATIONS_REQUIRED} refutes to kill).` +
    (coverageCaveats.length > 0
      ? ` Coverage was incomplete — do not treat this as a clean negative result.${coverageSection}`
      : ` The available sourcing was too weak to answer confidently.`)
  )
}

const report = await agent(
  `Write a well-structured research report answering:\n\n${question}\n\n` +
    `Use ONLY the verified claims below — every factual statement must trace to one of them, cited ` +
    `inline as a markdown link to its source URL. Group related claims into sections, lead with a ` +
    `direct answer, and close with what remains uncertain (claims that were killed, angles that ` +
    `found nothing). Do not introduce facts that are not in the claims.` +
    `${coverageSection ? `\n\nThis section is appended to your report; do not repeat it, and do not imply full coverage:${coverageSection}` : ""}\n\n` +
    `Verified claims (JSON):\n${JSON.stringify(survivors, null, 2)}`,
  { label: "synthesize report" },
)
// Appended in code: disclosure must not depend on the report writer.
return `${report}${coverageSection}`
