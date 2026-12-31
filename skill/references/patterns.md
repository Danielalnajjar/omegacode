# Script patterns

Common single-phase workflows you can chain across runs:
- **Understand** — parallel readers over relevant subsystems → structured map
- **Design** — judge panel of N independent approaches → scored synthesis
- **Review** — dimensions → find → adversarially verify (example in SKILL.md)
- **Research** — multi-modal sweep → deep-read → synthesize
- **Migrate** — discover sites → transform each (worktree isolation) → verify

These are stage shapes, not a requirement to launch separate runs. Keep dependent
phases in one workflow when runtime boundaries permit; otherwise carry the scope,
accepted results, and next-stage inputs across explicit bounded handoffs. Routine
continuation belongs to the execution design, not repeated manual reconstruction.

Loop to a count or budget. For a budget-only loop use `budget.total && budget.remaining() > 50_000` as the condition: without a target, remaining() is Infinity. Stop on a skip or failure and return the partial work:
```js
const bugs = []
while (bugs.length < 10) {
  const [search] = await parallelSettled([() => agent("Find bugs in this codebase.", { schema: BUGS_SCHEMA })])
  if (!search.ok || search.value === null)
    return { bugs, gap: search.ok ? 'skipped' : search.error }
  if (!search.value.bugs.length) break
  bugs.push(...search.value.bugs)
  log(`${bugs.length}/10 found`)
}
return { bugs }
```

Review until two complete rounds find nothing new. Use [verifyBatch](../SKILL.md#writing-the-script) and deduplicate against all findings seen, not just confirmed ones. A partial search can produce useful findings but cannot establish that the search is exhausted:
```js
const seen = new Set(), rounds = []
let dry = 0
while (dry < 2) {
  const replies = await parallelSettled(FINDERS.map(f => () =>
    agent(f.prompt, { phase: 'Find', schema: FINDINGS_SCHEMA })))
  const gaps = [], fresh = []
  replies.forEach((r, i) => {
    if (!r.ok || r.value === null) {
      gaps.push({ finder: FINDERS[i].key, reason: r.ok ? 'skipped' : r.error })
      return
    }
    for (const finding of r.value.findings) {
      const id = key(finding)
      if (seen.has(id)) continue
      seen.add(id)
      fresh.push(finding)
    }
  })
  rounds.push({ gaps, ...await verifyBatch(fresh) })
  if (gaps.length) break
  dry = fresh.length ? 0 : dry + 1
}
return { rounds }
```

Quality patterns — common shapes; pick by task and compose freely:
- Adversarial verification: ask what evidence would disprove each finding, then check it. For a requested deeper review, keep each lens's batch results, including gaps. An uncertain answer is not refutation; a missing answer is unverified. If using a majority, count only explicit verdicts against the full panel size and leave no-majority cases unresolved.
- Perspective-diverse verify: when a finding can fail in more than one way, give each verifier a distinct lens (correctness, security, perf, does-it-reproduce) instead of N identical refuters — diversity catches failure modes redundancy can't.
- Judge panel: generate N independent attempts from different angles (e.g. MVP-first, risk-first, user-first), score with parallel judges, synthesize from the winner while grafting the best ideas from runners-up. Beats one-attempt-iterated when the solution space is wide.
- Loop-until-dry: for unknown-size discovery (bugs, issues, edge cases), keep spawning finders until K consecutive complete rounds return nothing new. Simple counters (while count < N) miss the tail.
- Multi-modal sweep: parallel agents each searching a different way (by-container, by-content, by-entity, by-time). Each is blind to what the others surface; useful when one search angle won't find everything.
- Completeness critic: a final agent that asks "what's missing — modality not run, claim unverified, source unread?" What it finds becomes the next round of work.
- No silent caps: if a workflow bounds coverage (top-N, no-retry, sampling), `log()` what was dropped — silent truncation reads as "covered everything" when it didn't.

These patterns aren't exhaustive — compose novel harnesses when the task calls for it (tournament brackets, self-repair loops, staged escalation, whatever fits).
