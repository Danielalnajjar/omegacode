import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// A separate executable so the real CLI contract also runs inside the remote runner.
export function crewFixture(dir: string) {
  const cli = join(dir, "bb.cjs")
  const state = join(dir, "crew-state.json")
  const log = join(dir, "rpc.jsonl")
  writeFileSync(log, "")
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
if (args.length !== 8 || args.slice(0,6).join(" ") !== "plugin rpc call crew providerEligibility --input-file" || args[7] !== "--json") process.exit(2)
const input = JSON.parse(fs.readFileSync(args[6]))
const remote = !!process.env.FIXTURE_HOST_ID
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ ...input, remote }) + "\\n")
const { mode, ids } = JSON.parse(fs.readFileSync(${JSON.stringify(state)}))
if (mode === "old") { console.log('{"allowed":true}'); process.exit() }
if (mode === "down") process.exit(1)
const crewIds = [...new Set([...ids, ...(input.originCrewIds || []), ...(remote ? ["remote"] : [])])]
const afterLaunch = mode === "after-launch" && fs.existsSync(process.env.FAKE_AGY_LOG)
const held = (mode === "held" || mode === "no-reason" || afterLaunch || (remote && mode === "far")) && crewIds.includes("w-1001")
  && (input.providerId === "acp-antigravity" || /gemini/i.test(input.model))
console.log(JSON.stringify({ crewIds, allowed: !held, reason: held && mode !== "no-reason" ? "paused in w-1001" : null }))
`, { mode: 0o755 })
  const set = (mode: string, ids = ["w-1001"]) => writeFileSync(state, JSON.stringify({ mode, ids }))
  set("held")
  return {
    env: { BB_CLI: cli, BB_THREAD_ID: "thr_original" }, set,
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)),
  }
}
