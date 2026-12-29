// Unit + smoke tests for the CLI: argument parsing, per-flag validation, error classification,
// the entrypoint symlink guard, and an end-to-end --fake spawn. Filesystem-touching parts are
// scoped to a temp OMEGACODE_HOME (plus a temp bundle under node_modules/.cache for the
// symlinked-bin suite); nothing here ever reads or writes the real ~/.omegacode.

import { strict as assert } from "node:assert"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { get as httpGet } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PROVIDER_IDS } from "../src/dsl/types.js"
import { fileURLToPath } from "node:url"
import { after, before, describe, test } from "node:test"

import { parseArgs, resolveModelFlag, UsageError, isUserFacingError, browserOpenCommand, openBrowser, linkSkill } from "../src/cli.ts"
import { crewFixture } from "./crew-fixture.ts"
import { MODELS } from "../src/dsl/models.ts"
import { WorkflowSyntaxError } from "../src/runtime/sandbox.ts"
import { WorkflowError } from "../src/runtime/primitives.ts"
import { JournalNotFoundError, ResumePreconditionError } from "../src/runtime/journal.ts"
import { AgentError, AgentInterrupted } from "../src/worker/index.ts"

const CLI_ENTRY = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

describe("parseArgs — positionals", () => {
  test("collects bare positionals into _", () => {
    const f = parseArgs(["run", "wf.js"])
    assert.deepEqual(f._, ["run", "wf.js"])
  })

  test("empty argv yields empty _", () => {
    assert.deepEqual(parseArgs([])._, [])
  })

  test("everything after -- is positional", () => {
    const f = parseArgs(["run", "--", "--not-a-flag", "x"])
    assert.deepEqual(f._, ["run", "--not-a-flag", "x"])
  })
})

describe("parseArgs — value flags", () => {
  test("--flag value form", () => {
    const f = parseArgs(["run", "--provider", "codex"])
    assert.equal(f.provider, "codex")
    assert.deepEqual(f._, ["run"])
  })

  test("--flag=value form", () => {
    const f = parseArgs(["run", "--provider=codex"])
    assert.equal(f.provider, "codex")
  })

  test("--flag=value preserves '=' inside the value", () => {
    const f = parseArgs(["run", "--args=a=b=c"])
    assert.equal(f.args, "a=b=c")
  })

  test("--flag= sets an empty string (distinct from a missing flag)", () => {
    const f = parseArgs(["run", "--resume="])
    assert.equal(f.resume, "")
  })

  test("a value-taking flag with no value throws UsageError (M20: bare --resume)", () => {
    assert.throws(() => parseArgs(["run", "--resume"]), UsageError)
  })

  test("a value-taking flag followed by another --flag throws (does not silently become true)", () => {
    assert.throws(() => parseArgs(["run", "--resume", "--fake"]), UsageError)
  })

  test("a value-taking flag at end of argv throws", () => {
    assert.throws(() => parseArgs(["run", "--port"]), UsageError)
  })
})

describe("parseArgs — boolean flags never consume the next token (M18)", () => {
  test("--fake does not swallow the following positional", () => {
    const f = parseArgs(["run", "--fake", "wf.js"])
    assert.equal(f.fake, true)
    assert.deepEqual(f._, ["run", "wf.js"])
  })

  test("--json, --start-json, --detach, --open, --no-serve stay boolean and leave the next token alone", () => {
    const f = parseArgs(["run", "--json", "--start-json", "--detach", "--open", "--no-serve", "wf.js"])
    assert.equal(f.json, true)
    assert.equal(f["start-json"], true)
    assert.equal(f.detach, true)
    assert.equal(f.open, true)
    assert.equal(f["no-serve"], true)
    assert.deepEqual(f._, ["run", "wf.js"])
  })

  test("--fake as the last token is true", () => {
    const f = parseArgs(["run", "wf.js", "--fake"])
    assert.equal(f.fake, true)
  })

  test("--fake=true / --fake=false explicit forms", () => {
    assert.equal(parseArgs(["run", "--fake=true"]).fake, true)
    assert.equal(parseArgs(["run", "--fake=false"]).fake, false)
  })

  test("--fake=garbage throws UsageError", () => {
    assert.throws(() => parseArgs(["run", "--fake=garbage"]), UsageError)
  })

  test("prune-stale / idle-shutdown / claude / agents are booleans", () => {
    const f = parseArgs(["runs", "--prune-stale", "next"])
    assert.equal(f["prune-stale"], true)
    assert.deepEqual(f._, ["runs", "next"])
  })

  test("codex worker process flags do not swallow the workflow path", () => {
    const f = parseArgs([
      "run",
      "wf.js",
      "--codex-thread-start-concurrency",
      "12",
    ])
    assert.equal(f["codex-thread-start-concurrency"], "12")
    assert.deepEqual(f._, ["run", "wf.js"])
  })
})

describe("isUserFacingError — typed classification (L17)", () => {
  test("UsageError is user-facing", () => {
    assert.equal(isUserFacingError(new UsageError("x")), true)
  })
  test("WorkflowSyntaxError is user-facing", () => {
    assert.equal(isUserFacingError(new WorkflowSyntaxError("x")), true)
  })
  test("WorkflowError is user-facing", () => {
    assert.equal(isUserFacingError(new WorkflowError("x")), true)
  })
  test("AgentError / AgentInterrupted are user-facing", () => {
    assert.equal(isUserFacingError(new AgentError({ provider: "codex", code: "x", message: "y" })), true)
    assert.equal(isUserFacingError(new AgentInterrupted()), true)
  })
  test("determinism lint bare Error is user-facing by its stable prefix", () => {
    assert.equal(isUserFacingError(new Error("determinism lint failed: Date.now() → use now()")), true)
  })
  test("an arbitrary internal Error is NOT user-facing (would print a stack)", () => {
    assert.equal(isUserFacingError(new Error("Cannot read properties of undefined")), false)
  })
  test("a reworded user message is still classified by class, not prose", () => {
    // The old regex keyed on phrases like "must be the first statement"; a reword used to flip
    // these to a raw stack. Now the class decides regardless of wording.
    assert.equal(isUserFacingError(new WorkflowSyntaxError("totally different wording")), true)
  })
  test("JournalNotFoundError / ResumePreconditionError (typo'd --resume) are user-facing", () => {
    assert.equal(isUserFacingError(new JournalNotFoundError("wf_typo")), true)
    assert.equal(isUserFacingError(new ResumePreconditionError("workflow file changed")), true)
  })
  test("non-Error values are not user-facing (main prints String(err) for them anyway)", () => {
    assert.equal(isUserFacingError("a string"), false)
    assert.equal(isUserFacingError(undefined), false)
  })
})

describe("resolveModelFlag", () => {
  test("resolves every models.<family> key, passes literal ids verbatim, and rejects unknown or prototype keys", () => {
    for (const [key, id] of Object.entries(MODELS)) {
      assert.equal(resolveModelFlag(`models.${key}`), id)
    }
    assert.equal(resolveModelFlag("openrouter/anthropic/claude-sonnet-4.5"), "openrouter/anthropic/claude-sonnet-4.5")
    for (const bad of ["models.nope", "models.toString", "models."]) {
      assert.throws(() => resolveModelFlag(bad), (err) => {
        assert.ok(err instanceof UsageError)
        assert.match(err.message, new RegExp(`unknown model family "${bad.replace(".", "\\.")}"`))
        return true
      })
    }
  })
})

describe("browserOpenCommand — platform forms (H13)", () => {
  test("darwin uses `open <url>`", () => {
    assert.deepEqual(browserOpenCommand("darwin", "http://x/"), ["open", ["http://x/"]])
  })
  test("win32 uses `cmd /c start \"\" <url>` (start is a cmd builtin, not an exe)", () => {
    assert.deepEqual(browserOpenCommand("win32", "http://x/"), ["cmd", ["/c", "start", "", "http://x/"]])
  })
  test("linux/other uses `xdg-open <url>`", () => {
    assert.deepEqual(browserOpenCommand("linux", "http://x/"), ["xdg-open", ["http://x/"]])
  })

  test("openBrowser never throws even when the opener binary is missing (H13)", async () => {
    // Strip PATH so the opener spawn ENOENTs. The async 'error' event must be swallowed, not crash
    // the process. We assert no unhandled error fires within a short window.
    const savedPath = process.env.PATH
    let unhandled: unknown
    const onUnhandled = (e: unknown): void => {
      unhandled = e
    }
    process.on("uncaughtException", onUnhandled)
    try {
      process.env.PATH = ""
      assert.doesNotThrow(() => openBrowser("http://127.0.0.1:1/"))
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(unhandled, undefined)
    } finally {
      process.env.PATH = savedPath
      process.removeListener("uncaughtException", onUnhandled)
    }
  })
})

// --- spawn helpers: run node with arbitrary args / the CLI from source under tsx ---

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

function runNode(nodeArgs: string[], env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

function runCli(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  return runNode(["--import", "tsx", CLI_ENTRY, ...args], env)
}

function startEvent(stderr: string): any {
  const line = stderr
    .split("\n")
    .find((l) => l.trim().startsWith('{"type":"run.started"'))
  assert.ok(line, `missing run.started stderr event; stderr=${stderr}`)
  return JSON.parse(line)
}

/** Does GET /api/runs on this port answer 200? An independent probe of a claimed viewer URL. */
function apiUp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpGet({ host: "127.0.0.1", port, path: "/api/runs", timeout: 1000 }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on("error", () => resolve(false))
    req.on("timeout", () => {
      req.destroy()
      resolve(false)
    })
  })
}

describe("CLI end-to-end (--fake)", () => {
  let home: string
  let wf: string

  before(() => {
    home = mkdtempSync(join(tmpdir(), "omegacode-cli-test-"))
    wf = join(home, "smoke.workflow.js")
    writeFileSync(
      wf,
      `export const meta = { name: "smoke", description: "fake smoke test" }\n` +
        `const a = await agent("say hi")\n` +
        `return a\n`,
    )
  })

  after(() => {
    rmSync(home, { recursive: true, force: true })
  })

  test("--fake --no-serve --json runs a real workflow and emits JSON (M18: --fake not swallowed)", async () => {
    const r = await runCli(["run", wf, "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `nonzero exit; stderr=${r.stderr}`)
    const out = JSON.parse(r.stdout)
    assert.equal(out.status, "completed")
    assert.match(out.runId, /^wf_/)
    assert.match(String(out.result), /fake/)
    // --no-serve means no viewer; URL must be absent rather than a dead link (M22).
    assert.equal(out.url, undefined)
    assert.doesNotMatch(r.stderr, /"type":"run\.started"/)
  })

  test("completed run reports an agent failure that pipeline converted to null", async () => {
    const failing = join(home, "failed-agent.workflow.js")
    writeFileSync(failing,
      `export const meta = { name: "failed-agent", description: "fake pipeline failure" }\n` +
      `const impossible = { type: "object", required: ["n"], properties: { n: { type: "integer", minimum: 5, maximum: 2 } } }\n` +
      `return await pipeline(["good", "bad"], async (item) => item === "bad"\n` +
      `  ? await agent("bad", { schema: impossible }) : await agent("good"))\n`,
    )
    const run = await runCli(["run", failing, "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(run.code, 0, run.stderr)
    const outcome = JSON.parse(run.stdout)
    assert.equal(outcome.status, "completed")
    assert.equal(outcome.result[1], null)
    assert.deepEqual(outcome.agentCounts, { done: 1, failed: 1, unfinished: 0, skipped: 0 })
    assert.deepEqual(outcome.agents.map((a: { label: string; state: string }) => [a.label, a.state]), [["good", "done"], ["bad", "failed"]])
    assert.match(outcome.agents[1].error, /could not synthesize/)
    assert.deepEqual(outcome.lost, [{ label: "bad", error: outcome.agents[1].error }])
    const rerun = `warning: 1 agent(s) failed: ${outcome.agents[1].error.split("\n")[0]} (bad)\nUnless the workflow handled the failure, their results are null. Rerun only them: repeat the original omegacode run command, including its --args or --args-file and provider flags, with --resume ${outcome.runId}\n`
    assert.ok(run.stderr.includes(rerun), run.stderr)

    const status = await runCli(["status", outcome.runId, "--json"], { OMEGACODE_HOME: home })
    assert.equal(status.code, 0, status.stderr)
    assert.deepEqual(JSON.parse(status.stdout).agentCounts, outcome.agentCounts)
    assert.equal(status.stderr, rerun)
  })

  test("cross-family-review exits 1 when the target cannot be resolved to a diff, before any reviewer runs", async () => {
    const notRepo = mkdtempSync(join(tmpdir(), "omegacode-not-a-repo-"))
    try {
      const run = await runCli(["run", "cross-family-review", "--fake", "--no-serve", "--cwd", notRepo, "--args", '{"count":1}'], { OMEGACODE_HOME: home })
      assert.equal(run.code, 1, run.stdout + run.stderr)
      assert.match(run.stderr, /gitDiff: .* is not inside a git repository/)
    } finally {
      rmSync(notRepo, { recursive: true, force: true })
    }
  })

  test("a completed run in which every agent failed exits 1 from run and wait, with and without --json", async () => {
    const allFailed = join(home, "all-failed.workflow.js")
    writeFileSync(allFailed,
      `export const meta = { name: "all-failed", description: "every agent fails inside parallel" }\n` +
      `const impossible = { type: "object", required: ["n"], properties: { n: { type: "integer", minimum: 5, maximum: 2 } } }\n` +
      `return await parallel([1, 2].map((n) => () => agent("bad " + n, { schema: impossible })))\n`,
    )
    const message = /all 2 agent\(s\) failed and none finished/
    const json = await runCli(["run", allFailed, "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(json.code, 1, json.stderr)
    const outcome = JSON.parse(json.stdout)
    assert.equal(outcome.status, "completed")
    assert.deepEqual(outcome.agentCounts, { done: 0, failed: 2, unfinished: 0, skipped: 0 })
    assert.match(json.stderr, message)

    const text = await runCli(["run", allFailed, "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(text.code, 1, text.stderr)
    assert.match(text.stderr, message)

    const launch = await runCli(["run", allFailed, "--fake", "--no-serve", "--detach", "--json"], { OMEGACODE_HOME: home })
    assert.equal(launch.code, 0, launch.stderr)
    const { runId } = JSON.parse(launch.stdout)
    const waited = await runCli(["wait", runId, "--json", "--poll-ms", "50", "--timeout-ms", "10000"], { OMEGACODE_HOME: home })
    assert.equal(waited.code, 1, waited.stderr)
    assert.equal(JSON.parse(waited.stdout).status, "completed")
    assert.match(waited.stderr, message)
  })

  test("stop ends a live detached run and returns once it is recorded as interrupted; stopping it again is no error", async () => {
    const endless = join(home, "endless.workflow.js")
    writeFileSync(endless, `export const meta = { name: "endless", description: "never returns" }\nwhile (true) await gitDiff({ target: "HEAD" }).catch(() => null)\n`)
    const launch = await runCli(["run", endless, "--fake", "--no-serve", "--detach", "--json"], { OMEGACODE_HOME: home })
    const { runId } = JSON.parse(launch.stdout)
    for (let i = 0; i < 2; i++) {
      const stop = await runCli(["stop", runId, "--json"], { OMEGACODE_HOME: home })
      assert.equal(stop.code, 0, stop.stdout + stop.stderr)
      const ended = JSON.parse(stop.stdout)
      assert.equal(ended.status, "interrupted")
      assert.equal(ended.error, "ended by omegacode stop")
    }
  })

  test("a run whose agents were all refused before starting fails; one with some refused completes and says why", async () => {
    const bad = `agent("bad " + n, { provider: "claude-code", model: models.sonnet, codexPlugins: ["x@y"] })`
    const write = (name: string, body: string) => {
      const path = join(home, `${name}.workflow.js`)
      writeFileSync(path, `export const meta = { name: "${name}", description: "refused agents" }\n${body}\n`)
      return path
    }
    const all = write("all-refused", `return await parallel([1, 2].map((n) => () => ${bad}))`)
    const why = /2 agent\(s\) refused before starting: .*codexPlugins are codex-only.* \(bad 1, bad 2\)/
    const json = await runCli(["run", all, "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(json.code, 1, json.stderr)
    const outcome = JSON.parse(json.stdout)
    assert.equal(outcome.status, "failed")
    assert.match(outcome.error, why)
    assert.deepEqual(outcome.agentCounts, { done: 0, failed: 2, unfinished: 0, skipped: 0 })
    assert.deepEqual(outcome.refused.map((r: { label: string }) => r.label), ["bad 1", "bad 2"])

    const waited = await runCli(["wait", outcome.runId], { OMEGACODE_HOME: home })
    assert.equal(waited.code, 1, waited.stderr)
    assert.match(waited.stdout, why)
    assert.match(waited.stdout, /0 done, 2 failed \(2 refused before starting\)/)

    const some = write("some-refused", `return await parallel([() => agent("good"), ...[1, 2].map((n) => () => ${bad})])`)
    const partial = await runCli(["run", some, "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(partial.code, 0, partial.stderr)
    assert.match(partial.stderr, why)
    assert.match(partial.stderr, /1 done, 2 failed \(2 refused before starting\)/)

    // Its resume replays the finished agent and is refused the same calls: the same outcome, not a failed restart.
    const runId = /runId: (\S+)/.exec(partial.stderr)![1]!
    const resumed = await runCli(["run", some, "--resume", runId, "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(resumed.code, 0, resumed.stderr)
    assert.match(resumed.stderr, why)
  })

  test("run --json exits 1 when the workflow fails", async () => {
    const bad = join(home, "json-throws.workflow.js")
    writeFileSync(bad, `export const meta = { name: "json-throws", description: "throws in body" }\nthrow new Error("boom in foreground json")\n`)
    const r = await runCli(["run", bad, "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1, r.stderr)
    assert.equal(JSON.parse(r.stdout).status, "failed")
  })

  test("--fake --no-serve --json --start-json emits start event on stderr and final JSON on stdout", async () => {
    const r = await runCli(["run", wf, "--fake", "--no-serve", "--json", "--start-json"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(r.code, 0, `nonzero exit; stderr=${r.stderr}`)
    const out = JSON.parse(r.stdout)
    const started = startEvent(r.stderr)
    assert.equal(started.type, "run.started")
    assert.equal(started.runId, out.runId)
    assert.equal(started.runDir, join(home, "runs", out.runId))
    assert.equal(started.url, null)
    assert.equal(out.status, "completed")
  })

  test("--fake --no-serve --detach --json returns launch JSON; wait/status read terminal native state", async () => {
    const launch = await runCli(["run", wf, "--fake", "--no-serve", "--detach", "--json"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(launch.code, 0, `stderr=${launch.stderr}`)
    const started = JSON.parse(launch.stdout)
    assert.equal(started.status, "started")
    assert.equal(started.detached, true)
    assert.match(started.runId, /^wf_/)
    assert.equal(started.runDir, join(home, "runs", started.runId))
    assert.equal(started.logPath, join(home, "runs", started.runId, "run.log"))
    assert.equal(started.url, undefined)

    const waited = await runCli(["wait", started.runId, "--json", "--poll-ms", "50", "--timeout-ms", "10000"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(waited.code, 0, `stderr=${waited.stderr}`)
    const done = JSON.parse(waited.stdout)
    assert.equal(done.runId, started.runId)
    assert.equal(done.status, "completed")
    assert.match(String(done.result), /fake/)

    const status = await runCli(["status", started.runId, "--json"], { OMEGACODE_HOME: home })
    assert.equal(status.code, 0, `stderr=${status.stderr}`)
    assert.equal(JSON.parse(status.stdout).status, "completed")
  })

  test("detached resume cannot acknowledge an old result before the new attempt starts", async () => {
    const env = { OMEGACODE_HOME: home }
    const cmd = ["run", wf, "--fake", "--no-serve", "--json"]
    const initial = await runCli(cmd, env)
    assert.equal(initial.code, 0, initial.stderr)
    const { runId } = JSON.parse(initial.stdout)
    const resume = [...cmd, "--detach", "--resume", runId]
    const rejected = await runCli([...resume, "--args", '{"count":2}'], env)
    assert.equal(rejected.code, 1, rejected.stdout)
    assert.doesNotMatch(rejected.stdout, /"started"/)
    assert.match(rejected.stderr, /resume.*run\.log/)

    const accepted = await runCli(resume, env)
    assert.equal(accepted.code, 0, accepted.stderr)
    const log = readFileSync(join(home, "runs", runId, "events.jsonl"), "utf8")
    assert.equal(log.match(/"status":"started"/g)?.length, 2)
    const waited = await runCli(["wait", runId, "--json", "--timeout-ms", "10000"], env)
    assert.equal(waited.code, 0, waited.stderr)
  })

  test("wait --json exits nonzero and reports a failed detached workflow", async () => {
    const bad = join(home, "throws.workflow.js")
    writeFileSync(
      bad,
      `export const meta = { name: "throws", description: "throws in body" }\n` +
        `throw new Error("boom from detached child")\n`,
    )
    const launch = await runCli(["run", bad, "--fake", "--no-serve", "--detach", "--json"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(launch.code, 0, `stderr=${launch.stderr}`)
    const started = JSON.parse(launch.stdout)
    const waited = await runCli(["wait", started.runId, "--json", "--poll-ms", "50", "--timeout-ms", "10000"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(waited.code, 1)
    const out = JSON.parse(waited.stdout)
    assert.equal(out.status, "failed")
    assert.match(out.error, /boom from detached child/)
  })

  test("detached workflow load errors become terminal failed status, not stale", async () => {
    const bad = join(home, "invalid.workflow.js")
    writeFileSync(bad, `export default async function workflow() { return "missing meta" }\n`)
    const launch = await runCli(["run", bad, "--fake", "--no-serve", "--detach", "--json"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(launch.code, 0, `stderr=${launch.stderr}`)
    const started = JSON.parse(launch.stdout)

    const waited = await runCli(["wait", started.runId, "--json", "--poll-ms", "50", "--timeout-ms", "10000"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(waited.code, 1)
    const out = JSON.parse(waited.stdout)
    assert.equal(out.status, "failed")
    assert.match(out.error, /must be the first statement/)
  })

  test("status/wait treat a stale heartbeat as a terminal stale run", async () => {
    const runId = "wf_stale000001"
    const rd = join(home, "runs", runId)
    mkdirSync(rd, { recursive: true })
    const old = Date.now() - 60_000
    writeFileSync(join(rd, "events.jsonl"), JSON.stringify({ t: old, type: "run", status: "started", runId, workflowFile: wf }) + "\n")
    writeFileSync(join(rd, ".heartbeat"), String(old))
    const oldDate = new Date(old)
    utimesSync(join(rd, ".heartbeat"), oldDate, oldDate)

    const status = await runCli(["status", runId, "--json"], { OMEGACODE_HOME: home })
    assert.equal(status.code, 0, `stderr=${status.stderr}`)
    assert.equal(JSON.parse(status.stdout).status, "stale")

    const waited = await runCli(["wait", runId, "--json", "--poll-ms", "50", "--timeout-ms", "1000", "--stale-debounce-ms", "200"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(waited.code, 1)
    assert.equal(JSON.parse(waited.stdout).status, "stale")
  })

  test("wait debounces a transiently stale heartbeat", async () => {
    const runId = "wf_stale000002"
    const rd = join(home, "runs", runId)
    mkdirSync(rd, { recursive: true })
    const old = Date.now() - 60_000
    writeFileSync(join(rd, "events.jsonl"), JSON.stringify({ t: old, type: "run", status: "started", runId, workflowFile: wf }) + "\n")
    writeFileSync(join(rd, ".heartbeat"), String(old))
    const oldDate = new Date(old)
    utimesSync(join(rd, ".heartbeat"), oldDate, oldDate)

    const waited = runCli(["wait", runId, "--json", "--poll-ms", "50", "--timeout-ms", "10000", "--stale-debounce-ms", "2000"], {
      OMEGACODE_HOME: home,
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const now = Date.now()
    writeFileSync(join(rd, ".heartbeat"), String(now))
    writeFileSync(join(rd, "events.jsonl"), JSON.stringify({ t: old, type: "run", status: "started", runId, workflowFile: wf }) + "\n" + JSON.stringify({ t: now, type: "run", status: "completed", runId }) + "\n")

    const result = await waited
    assert.equal(result.code, 0, `stderr=${result.stderr}`)
    assert.equal(JSON.parse(result.stdout).status, "completed")
  })

  test("wait --stale-debounce-ms 0 keeps immediate stale", async () => {
    const runId = "wf_stale000003"
    const rd = join(home, "runs", runId)
    mkdirSync(rd, { recursive: true })
    const old = Date.now() - 60_000
    writeFileSync(join(rd, "events.jsonl"), JSON.stringify({ t: old, type: "run", status: "started", runId, workflowFile: wf }) + "\n")
    writeFileSync(join(rd, ".heartbeat"), String(old))
    const oldDate = new Date(old)
    utimesSync(join(rd, ".heartbeat"), oldDate, oldDate)

    const waited = await runCli(["wait", runId, "--json", "--poll-ms", "50", "--stale-debounce-ms", "0"], {
      OMEGACODE_HOME: home,
    })
    assert.equal(waited.code, 1)
    assert.equal(JSON.parse(waited.stdout).status, "stale")
  })

  test("--fake works even when the workflow file follows --fake directly (regression for M18)", async () => {
    // Old parseArgs: `--fake <file>` swallowed the file as --fake's value → no file → usage error,
    // OR (worse, with the file elsewhere) ran REAL agents. Here the file is the token after --fake.
    const r = await runCli(["run", "--fake", wf, "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    const out = JSON.parse(r.stdout)
    assert.equal(out.status, "completed")
  })

  test("invalid --provider exits 1 with a friendly message, not a stack (M5)", async () => {
    const r = await runCli(["run", wf, "--provider", "claude", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--provider must be one of/)
    assert.doesNotMatch(r.stderr, /at \w+ \(/) // no stack frames
  })

  // Regression: new provider ids must round-trip through CLI admission.
  test("subprocess providers are accepted by --provider (fake round-trip)", async () => {
    const crew = crewFixture(home)
    crew.set("open", [])
    for (const provider of PROVIDER_IDS) {
      const r = await runCli(["run", wf, "--provider", provider, "--model", "openrouter/foo/bar", "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home, ...crew.env })
      assert.equal(r.code, 0, `stderr=${r.stderr}`)
      assert.equal(JSON.parse(r.stdout).status, "completed")
    }
  })

  test("a lone --provider (or lone --model) is rejected — both-or-neither at the CLI site", async () => {
    const p = await runCli(["run", wf, "--provider", "muse", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(p.code, 1)
    assert.match(p.stderr, /--provider muse was given without --model; set --provider and --model together, or omit both to use the workflow defaults\. Run `omegacode run --help` for all flags\./)
    assert.doesNotMatch(p.stderr, /at \w+ \(/) // user-facing, no stack frames
    const m = await runCli(["run", wf, "--model", "gpt-5.5", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(m.code, 1)
    assert.match(m.stderr, /--model gpt-5\.5 was given without --provider; set --provider and --model together/)
    const mFamily = await runCli(["run", wf, "--model", "models.grok", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(mFamily.code, 1)
    assert.match(mFamily.stderr, /--model models\.grok was given without --provider; set --provider and --model together/)
  })

  test("--model models.<family> resolves through MODELS and rejects unknown families cleanly", async () => {
    const crew = crewFixture(home)
    crew.set("open", [])
    for (const [provider, family, expectedModel] of [
      ["acp-antigravity", "models.geminiNeon", MODELS.geminiNeon],
      ["acp-cursor", "models.grok", MODELS.grok],
    ] as const) {
      const r = await runCli(["run", wf, "--provider", provider, "--model", family, "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home, ...crew.env })
      assert.equal(r.code, 0, `stderr=${r.stderr}`)
      const out = JSON.parse(r.stdout)
      assert.equal(out.status, "completed")
      const events = readFileSync(join(home, "runs", out.runId, "events.jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line))
      const agentEvent = events.find((e) => e.type === "agent")
      assert.ok(agentEvent, "expected an agent event in events.jsonl")
      assert.equal(agentEvent.provider, provider)
      assert.equal(agentEvent.model, expectedModel)
    }
    const bad = await runCli(["run", wf, "--provider", "codex", "--model", "models.nope", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /unknown model family "models\.nope"/)
    assert.doesNotMatch(bad.stderr, /at \w+ \(/)
  })

  test("run --help prints the full help, including every run flag, and does not run the workflow", async () => {
    for (const argv of [["run", "--help"], ["run", wf, "--help", "--fake", "--no-serve"]]) {
      const r = await runCli(argv, { OMEGACODE_HOME: home })
      assert.equal(r.code, 0, `stderr=${r.stderr}`)
      assert.ok(r.stdout.startsWith("omegacode — run JS workflow files"), r.stdout)
      for (const flag of ["--args", "--args-file", "--provider", "--model", "--effort", "--sandbox", "--cwd", "--concurrency", "--agent-timeout-ms", "--budget", "--resume", "--fake", "--json", "--detach", "--start-json", "--open", "--no-serve"]) {
        assert.match(r.stdout, new RegExp(`${flag}\\b`), `help is missing ${flag}`)
      }
    }
  })

  test("doctor resolves bins via env overrides and flags below-minimum versions as OUTDATED", { skip: process.platform === "win32" }, async () => {
    // Regression: Muse doctor uses MUSE_BIN and exposes outdated versions without a real CLI.
    // Stub binaries: opencode and grok report outdated versions, pi a current one.
    const ocStub = join(home, "fake-opencode")
    const piStub = join(home, "fake-pi")
    const museStub = join(home, "fake-muse")
    writeFileSync(museStub, "#!/bin/sh\necho 1.2.0\n")
    chmodSync(museStub, 0o755)
    const grokStub = join(home, "fake-grok")
    const agyStub = join(home, "fake-agy")
    writeFileSync(ocStub, "#!/bin/sh\necho 1.15.0\n")
    writeFileSync(piStub, "#!/bin/sh\necho 0.79.1\n")
    writeFileSync(grokStub, "#!/bin/sh\necho 'grok 0.2.100'\n")
    writeFileSync(agyStub, "#!/bin/sh\n[ \"$AGY_CLI_DISABLE_AUTO_UPDATE\" = \"1\" ] || exit 2\necho 1.5.12\n")
    chmodSync(ocStub, 0o755)
    chmodSync(piStub, 0o755)
    chmodSync(grokStub, 0o755)
    chmodSync(agyStub, 0o755)
    const r = await runCli(["doctor"], { OMEGACODE_HOME: home, OPENCODE_BIN: ocStub, PI_BIN: piStub, GROK_BIN: grokStub, MUSE_BIN: museStub, AGY_BIN: agyStub })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    assert.match(r.stdout, /muse\s+: 1\.2\.0 — OUTDATED \(< 1\.3\.0\)/)
    assert.match(r.stdout, /opencode\s+: 1\.15\.0 — OUTDATED \(< 1\.16\.2\)/)
    assert.match(r.stdout, /pi\s+: 0\.79\.1\n/)
    assert.doesNotMatch(r.stdout, /pi\s+: 0\.79\.1 — OUTDATED/)
    assert.match(r.stdout, /grok\s+: grok 0\.2\.100 — OUTDATED \(< 0\.2\.112\)/)
    assert.match(r.stdout, /acp-antigravity\s+: 1\.5\.12 — OUTDATED \(< 1\.5\.13\).*\(profiles: default/)

    writeFileSync(agyStub, "#!/bin/sh\n[ \"$AGY_CLI_DISABLE_AUTO_UPDATE\" = \"1\" ] || exit 2\necho 1.5.23\n")
    chmodSync(agyStub, 0o755)
    const r2 = await runCli(["doctor"], { OMEGACODE_HOME: home, OPENCODE_BIN: ocStub, PI_BIN: piStub, GROK_BIN: grokStub, MUSE_BIN: museStub, AGY_BIN: agyStub })
    assert.equal(r2.code, 0, `stderr=${r2.stderr}`)
    assert.match(r2.stdout, /acp-antigravity\s+: 1\.5\.23 \(profiles: default/)
  })

  test("a meta.defaultProvider typo is rejected at run setup, even under --fake", async () => {
    const bad = join(home, "bad-default-provider.workflow.js")
    writeFileSync(
      bad,
      `export const meta = { name: "bad", description: "typo'd provider", defaultProvider: "open-code", defaultModel: "m" }\n` +
        `return await agent("say hi")\n`,
    )
    const r = await runCli(["run", bad, "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /invalid provider "open-code"/)
  })

  test("validate compiles the body: an unterminated template literal fails, a valid workflow passes", async () => {
    const bad = join(home, "unterminated-template.workflow.js")
    writeFileSync(bad, `export const meta = { name: "bad-body", description: "stray backtick" }\nconst x = \`unterminated\nreturn x\n`)
    const r = await runCli(["validate", bad], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /Unexpected end of input/)
    assert.doesNotMatch(r.stdout, /^ok:/m)

    const ok = await runCli(["validate", wf], { OMEGACODE_HOME: home })
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /^ok: "smoke"/m)
  })

  test("invalid --sandbox (typo for read-only) is rejected (H14)", async () => {
    const r = await runCli(["run", wf, "--sandbox", "readonly", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--sandbox must be one of/)
  })

  test("invalid --concurrency (0) is rejected as not a positive integer (M12)", async () => {
    const r = await runCli(["run", wf, "--concurrency", "0", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--concurrency must be a positive integer/)
  })

  test("invalid --concurrency (NaN) is rejected — would have hung the run forever (M12)", async () => {
    const r = await runCli(["run", wf, "--concurrency", "abc", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--concurrency must be/)
  })

  test("invalid --codex-thread-start-concurrency is rejected", async () => {
    const r = await runCli(["run", wf, "--codex-thread-start-concurrency", "0", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--codex-thread-start-concurrency must be a positive integer/)
  })

  test("invalid --budget (abc → NaN) is rejected instead of silently disabling the budget (M20)", async () => {
    const r = await runCli(["run", wf, "--budget", "abc", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--budget must be a non-negative number/)
  })

  test("empty --budget= is rejected, not silently 0 (Number('') === 0)", async () => {
    const r = await runCli(["run", wf, "--budget=", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--budget must be a non-negative number/)
  })

  test("invalid --effort is rejected (M20)", async () => {
    const r = await runCli(["run", wf, "--effort", "turbo", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--effort must be one of/)
  })

  test("--effort none (codex's no-reasoning level) is accepted", async () => {
    const r = await runCli(["run", wf, "--effort", "none", "--fake", "--no-serve", "--json"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    assert.equal(JSON.parse(r.stdout).status, "completed")
  })

  test("bare --resume (no runId) is rejected, not a silent fresh run (M20)", async () => {
    const r = await runCli(["run", wf, "--resume", "--fake", "--no-serve"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--resume requires a value/)
  })

  test("invalid --port (no value) is rejected with a usage message, not a socket stack (M20)", async () => {
    const r = await runCli(["run", wf, "--fake", "--port"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--port requires a value/)
  })

  test("out-of-range --port is rejected", async () => {
    const r = await runCli(["run", wf, "--fake", "--no-serve", "--port", "99999"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--port must be an integer/)
  })

  test("malformed --args JSON is a friendly usage error, not a stack", async () => {
    const r = await runCli(["run", wf, "--fake", "--no-serve", "--args", "{not json}"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--args is not valid JSON/)
    assert.doesNotMatch(r.stderr, /at Object\./)
  })

  test("valid --args JSON is accepted", async () => {
    const r = await runCli(["run", wf, "--fake", "--no-serve", "--json", "--args", '{"x":1}'], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    assert.equal(JSON.parse(r.stdout).status, "completed")
  })
})

describe("ensureViewer never claims a dead URL (M22)", () => {
  let home: string
  let wf: string

  before(() => {
    home = mkdtempSync(join(tmpdir(), "omegacode-viewer-test-"))
    wf = join(home, "smoke.workflow.js")
    writeFileSync(
      wf,
      `export const meta = { name: "smoke", description: "fake smoke test" }\n` + `return await agent("hi")\n`,
    )
  })

  after(() => {
    rmSync(home, { recursive: true, force: true })
  })

  test("when no viewer is up and none can be spawned, url is absent and no view: line is printed", async () => {
    // Under tsx (this spawn) the entry is a .ts file, so ensureViewer cannot self-spawn a viewer;
    // with nothing on the port it must report failure. The old code returned the URL regardless
    // (after a 5s stall) and the CLI printed a dead link.
    const port = String(20000 + Math.floor(Math.random() * 20000))
    const r = await runCli(["run", wf, "--fake", "--json", "--port", port], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    const out = JSON.parse(r.stdout)
    assert.equal(out.status, "completed")
    assert.equal(out.url, undefined)
    assert.doesNotMatch(r.stderr, /view:/)
  })

  test("when a viewer IS already up on the port, its URL is reused and claimed", async () => {
    const port = String(20000 + Math.floor(Math.random() * 20000))
    const server = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, "serve", "--port", port], {
      env: { ...process.env, OMEGACODE_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    })
    try {
      await new Promise<void>((res, rej) => {
        const t = setTimeout(() => rej(new Error("serve never printed its banner")), 8000)
        server.stderr.on("data", (d) => {
          if (String(d).includes("viewer:")) {
            clearTimeout(t)
            res()
          }
        })
        server.on("error", rej)
      })
      const r = await runCli(["run", wf, "--fake", "--json", "--port", port], { OMEGACODE_HOME: home })
      assert.equal(r.code, 0, `stderr=${r.stderr}`)
      const out = JSON.parse(r.stdout)
      assert.equal(out.status, "completed")
      assert.equal(out.url, `http://127.0.0.1:${port}/#/run/${out.runId}`)
    } finally {
      server.kill("SIGTERM")
      await new Promise((res) => server.on("close", res))
    }
  })

  test("when a viewer is up, --start-json URL matches final JSON and runDir honors OMEGACODE_HOME", async () => {
    const port = String(20000 + Math.floor(Math.random() * 20000))
    const runHome = mkdtempSync(join(tmpdir(), "omegacode-start-home-"))
    const server = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, "serve", "--port", port], {
      env: { ...process.env, OMEGACODE_HOME: runHome },
      stdio: ["ignore", "pipe", "pipe"],
    })
    try {
      await new Promise<void>((res, rej) => {
        const t = setTimeout(() => rej(new Error("serve never printed its banner")), 8000)
        server.stderr.on("data", (d) => {
          if (String(d).includes("viewer:")) {
            clearTimeout(t)
            res()
          }
        })
        server.on("error", rej)
      })
      const r = await runCli(["run", wf, "--fake", "--json", "--start-json", "--port", port], {
        OMEGACODE_HOME: runHome,
      })
      assert.equal(r.code, 0, `stderr=${r.stderr}`)
      const out = JSON.parse(r.stdout)
      const started = startEvent(r.stderr)
      assert.equal(out.url, `http://127.0.0.1:${port}/#/run/${out.runId}`)
      assert.equal(started.url, out.url)
      assert.equal(started.runDir, join(runHome, "runs", out.runId))
      assert.equal(await apiUp(Number(port)), true, "claimed url but /api/runs does not answer")
    } finally {
      server.kill("SIGTERM")
      await new Promise((res) => server.on("close", res))
      rmSync(runHome, { recursive: true, force: true })
    }
  })
})

describe("CLI invoked through a bin symlink (M22/L17)", () => {
  // npm installs `bin` entries as SYMLINKS, and Node realpath-resolves the entry module — so
  // import.meta.url is the real cli file while argv[1] keeps the symlink path. The old entrypoint
  // guard compared the two as plain path strings, never matched through a symlink, and the
  // installed CLI exited 0 having printed NOTHING; ensureViewer's self-spawned `serve` child died
  // the same way (5s stall every run, viewer never auto-starting). tsx realpaths the entry
  // identically, so the bug reproduces from source; the suite below repeats it against a built bin.
  const posix = process.platform !== "win32" // symlinkSync needs privileges on Windows
  let dir = ""

  before(() => {
    if (!posix) return
    dir = mkdtempSync(join(tmpdir(), "omegacode-symlink-test-"))
  })

  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test("help through a symlinked entry prints help, not a silent exit-0 no-op", { skip: !posix }, async () => {
    const link = join(dir, "omegacode-link.ts") // .ts name so tsx transpiles it; the TARGET is the real entry
    symlinkSync(CLI_ENTRY, link)
    const r = await runNode(["--import", "tsx", link, "help"])
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    assert.match(r.stdout, /omegacode — run JS workflow files/)
  })
})

describe("npm-installed bin symlink against a built entry (M22/L17 e2e)", () => {
  // The published failure mode end-to-end: bundle the CLI to a real .js (what dist/cli.js is),
  // invoke it through an extension-less symlink (exactly what `npm install -g` creates), and check
  // both halves: main() runs at all (L17), and `run` self-spawns the viewer through the symlink
  // and only then claims a URL (M22). The bundle is written under node_modules/.cache so its
  // external imports still resolve against this repo's node_modules; packaging.test.ts stubs
  // dist/cli.js, so nothing else exercises a real built entry behind a symlink.
  const root = fileURLToPath(new URL("..", import.meta.url))
  const esbuild = join(root, "node_modules", ".bin", "esbuild")
  // Needs symlinks (privileged on Windows) and the esbuild binary (a tsup transitive dep).
  const canRun = process.platform !== "win32" && existsSync(esbuild)
  const port = 20000 + Math.floor(Math.random() * 20000)
  let outDir = ""
  let home = ""
  let bin = ""
  let wf = ""

  before(() => {
    if (!canRun) return
    const cache = join(root, "node_modules", ".cache")
    mkdirSync(cache, { recursive: true })
    outDir = mkdtempSync(join(cache, "omegacode-bin-test-"))
    execFileSync(
      esbuild,
      [
        join(root, "src", "cli.ts"),
        "--bundle",
        "--format=esm",
        "--platform=node",
        "--packages=external",
        `--outfile=${join(outDir, "cli.js")}`,
      ],
      { stdio: "pipe" },
    )
    home = mkdtempSync(join(tmpdir(), "omegacode-bin-home-"))
    bin = join(home, "omegacode") // extension-less symlink, exactly like npm's bin install
    symlinkSync(join(outDir, "cli.js"), bin)
    wf = join(home, "smoke.workflow.js")
    writeFileSync(
      wf,
      `export const meta = { name: "smoke", description: "fake smoke test" }\n` + `return await agent("hi")\n`,
    )
  })

  after(() => {
    if (!canRun) return
    // Reap the detached idle-shutdown viewer the M22 test self-spawned. Match by argv (the unique
    // outDir path) rather than by port: an idle viewer closes its server, so a port lookup can
    // miss a process that hasn't exited yet. Best effort — pgrep exits 1 when nothing matches.
    try {
      const pids = execFileSync("pgrep", ["-f", outDir], { encoding: "utf8" }).trim().split("\n").filter(Boolean)
      for (const pid of pids) process.kill(Number(pid), "SIGTERM")
    } catch {
      // nothing to reap
    }
    if (home) rmSync(home, { recursive: true, force: true })
    if (outDir) rmSync(outDir, { recursive: true, force: true })
  })

  test("L17: the symlinked bin prints help — the old guard made it a silent exit-0 no-op", { skip: !canRun }, async () => {
    const r = await runNode([bin, "help"])
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    assert.match(r.stdout, /omegacode — run JS workflow files/)
  })

  test("M22: run through the symlinked bin self-spawns the viewer and claims a LIVE url", { skip: !canRun }, async () => {
    const r = await runNode([bin, "run", wf, "--fake", "--json", "--port", String(port)], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    const out = JSON.parse(r.stdout)
    assert.equal(out.status, "completed")
    // The url must be claimed (the self-spawn survived the symlink — the old guard silently killed
    // the child, stalling the full 5s poll and never starting a viewer) and must actually answer.
    assert.equal(out.url, `http://127.0.0.1:${port}/#/run/${out.runId}`)
    assert.equal(await apiUp(port), true, "claimed url but /api/runs does not answer")
  })
})

describe("CLI runs --prune --keep validation (H12)", () => {
  let home: string

  before(() => {
    home = mkdtempSync(join(tmpdir(), "omegacode-prune-test-"))
    // Seed three run dirs with the minimum the lister/pruner inspects.
    const runs = join(home, "runs")
    for (const id of ["wf_aaaaaa", "wf_bbbbbb", "wf_cccccc"]) {
      const d = join(runs, id)
      writeFileSync(ensureDir(d, "journal.jsonl"), "")
    }
  })

  after(() => {
    rmSync(home, { recursive: true, force: true })
  })

  test("--prune --keep abc is rejected (would have NaN→slice(NaN)→delete ALL runs)", async () => {
    const r = await runCli(["runs", "--prune", "--keep", "abc"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--keep must be a non-negative integer/)
    // And the runs must still be there.
    const after = await runCli(["runs"], { OMEGACODE_HOME: home })
    assert.match(after.stdout, /wf_aaaaaa/)
    assert.match(after.stdout, /wf_cccccc/)
  })

  test("--prune --keep -1 (negative) is rejected", async () => {
    const r = await runCli(["runs", "--prune", "--keep=-1"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--keep must be a non-negative integer/)
  })

  test("--prune --keep= (empty) is rejected — Number('') is 0, which would prune EVERYTHING", async () => {
    const r = await runCli(["runs", "--prune", "--keep="], { OMEGACODE_HOME: home })
    assert.equal(r.code, 1)
    assert.match(r.stderr, /--keep must be a non-negative integer/)
    const after = await runCli(["runs"], { OMEGACODE_HOME: home })
    assert.match(after.stdout, /wf_aaaaaa/)
    assert.match(after.stdout, /wf_bbbbbb/)
    assert.match(after.stdout, /wf_cccccc/)
  })

  test("--prune --keep 10 keeps all three (fewer than the cap) and reports it", async () => {
    const r = await runCli(["runs", "--prune", "--keep", "10"], { OMEGACODE_HOME: home })
    assert.equal(r.code, 0, `stderr=${r.stderr}`)
    assert.match(r.stdout, /pruned 0 run\(s\)/)
    const after = await runCli(["runs"], { OMEGACODE_HOME: home })
    assert.match(after.stdout, /wf_aaaaaa/)
  })
})

describe("CLI serve stops on a single SIGTERM (M19)", () => {
  let home: string

  before(() => {
    home = mkdtempSync(join(tmpdir(), "omegacode-serve-test-"))
  })

  after(() => {
    rmSync(home, { recursive: true, force: true })
  })

  test("serve closes and exits on the first SIGTERM", async () => {
    // A high, likely-free port; the test only cares that serve exits on the signal, not the port.
    const port = String(20000 + Math.floor(Math.random() * 20000))
    const child = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, "serve", "--port", port], {
      env: { ...process.env, OMEGACODE_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    })
    // Wait for the "viewer: ..." banner so we know the server is listening before we signal it.
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("serve never printed its banner")), 8000)
      child.stderr.on("data", (d) => {
        if (String(d).includes("viewer:")) {
          clearTimeout(t)
          res()
        }
      })
      child.on("error", rej)
    })
    const exited = new Promise<number | null>((res) => child.on("close", (code) => res(code)))
    child.kill("SIGTERM")
    const code = await Promise.race([
      exited,
      new Promise<"timeout">((res) => setTimeout(() => res("timeout"), 5000)),
    ])
    if (code === "timeout") {
      child.kill("SIGKILL")
      assert.fail("serve did not exit within 5s of a single SIGTERM")
    }
    // Process exited cleanly after the signal (close() resolved → main() returned).
    assert.ok(code === 0 || code === null, `unexpected exit code ${code}`)
  })
})

describe("CLI misc commands", () => {
  test("no args prints help and exits 0", async () => {
    const r = await runCli([])
    assert.equal(r.code, 0)
    assert.match(r.stdout, /omegacode — run JS workflow files/)
  })

  test("unknown command exits 1", async () => {
    const r = await runCli(["frobnicate"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /Unknown command: frobnicate/)
  })

  test("run with no file prints the full help and exits 1", async () => {
    const r = await runCli(["run"])
    assert.equal(r.code, 1)
    assert.match(r.stderr, /omegacode run: missing workflow file or name/)
    assert.match(r.stdout, /--args-file <f>/)
  })
})

describe("install-skill links the agent skill dirs to the package skill", () => {
  const DIR_LINK = process.platform === "win32" ? "junction" : "dir"
  const OWN_SKILL = "---\nname: omegacode\ndescription: an older copy\n---\n# old\n"

  function fixture(): { temp: string; source: string; dest: string } {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "omega-skill-link-")))
    const source = join(temp, "package", "skill")
    mkdirSync(source, { recursive: true })
    writeFileSync(join(source, "SKILL.md"), "---\nname: omegacode\n---\n# current\n")
    return { temp, source, dest: join(temp, "home", ".agents", "skills", "omegacode") }
  }

  function assertLinked(dest: string, source: string): void {
    assert.equal(lstatSync(dest).isSymbolicLink(), true, `${dest} is not a link`)
    assert.equal(realpathSync(dest), source)
    assert.match(readFileSync(join(dest, "SKILL.md"), "utf8"), /# current/)
  }

  test("creates the link, then reports it already linked", () => {
    const { temp, source, dest } = fixture()
    try {
      assert.match(linkSkill(source, dest), /^linked skill/)
      assertLinked(dest, source)
      assert.match(linkSkill(source, dest), /^skill already linked/)
      assertLinked(dest, source)
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  test("replaces an empty directory, which holds nothing to lose", () => {
    const { temp, source, dest } = fixture()
    try {
      mkdirSync(dest, { recursive: true })
      linkSkill(source, dest)
      assertLinked(dest, source)
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  test("replaces an earlier copy that holds only omegacode's SKILL.md", () => {
    const { temp, source, dest } = fixture()
    try {
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, "SKILL.md"), OWN_SKILL)
      linkSkill(source, dest)
      assertLinked(dest, source)
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  test("repoints a link that resolves elsewhere", () => {
    const { temp, source, dest } = fixture()
    try {
      const other = join(temp, "other-skill")
      mkdirSync(other)
      writeFileSync(join(other, "SKILL.md"), OWN_SKILL)
      mkdirSync(join(dest, ".."), { recursive: true })
      symlinkSync(other, dest, DIR_LINK)
      linkSkill(source, dest)
      assertLinked(dest, source)
      assert.equal(readFileSync(join(other, "SKILL.md"), "utf8"), OWN_SKILL, "repointing touched the old link's target")
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  for (const [name, files] of [
    ["an extra file", { "SKILL.md": OWN_SKILL, "notes.md": "mine\n" }],
    ["another skill's SKILL.md", { "SKILL.md": "---\nname: something-else\n---\n" }],
    ["a SKILL.md whose frontmatter never closes on its own line", { "SKILL.md": "---\nname: omegacode\n---notes I keep here\n" }],
  ] as const) {
    test(`refuses a directory holding ${name}, naming the path and changing nothing`, () => {
      const { temp, source, dest } = fixture()
      try {
        mkdirSync(dest, { recursive: true })
        for (const [file, text] of Object.entries(files)) writeFileSync(join(dest, file), text)
        assert.throws(() => linkSkill(source, dest), (err: Error) => err.message.includes(`refusing to replace ${dest}`))
        assert.equal(lstatSync(dest).isDirectory(), true)
        assert.deepEqual(readdirSync(dest).sort(), Object.keys(files).sort())
        for (const [file, text] of Object.entries(files)) assert.equal(readFileSync(join(dest, file), "utf8"), text)
      } finally { rmSync(temp, { recursive: true, force: true }) }
    })
  }

  test("a package whose SKILL.md is a directory fails loudly and leaves the existing skill in place", () => {
    const { temp, source, dest } = fixture()
    try {
      rmSync(join(source, "SKILL.md"))
      mkdirSync(join(source, "SKILL.md"))
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, "SKILL.md"), OWN_SKILL)
      assert.throws(() => linkSkill(source, dest), /skill source is not a file/)
      assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), OWN_SKILL)
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  test("a leftover staged entry is refused by name and the existing skill stays in place", () => {
    const { temp, source, dest } = fixture()
    try {
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, "SKILL.md"), OWN_SKILL)
      mkdirSync(`${dest}.replaced-by-install-skill`)
      assert.throws(() => linkSkill(source, dest), (err: Error) => err.message.includes(`${dest}.replaced-by-install-skill`))
      assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), OWN_SKILL)
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  test("a non-writable parent fails before anything is deleted", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const { temp, source, dest } = fixture()
    const parent = join(dest, "..")
    try {
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, "SKILL.md"), OWN_SKILL)
      chmodSync(parent, 0o555)
      assert.throws(() => linkSkill(source, dest))
      assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), OWN_SKILL, "the failed migration deleted the prior skill")
    } finally {
      chmodSync(parent, 0o755)
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test("a package without SKILL.md fails loudly and leaves the existing skill in place", () => {
    const { temp, source, dest } = fixture()
    try {
      rmSync(join(source, "SKILL.md"))
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, "SKILL.md"), OWN_SKILL)
      assert.throws(() => linkSkill(source, dest), /skill source not found/)
      assert.equal(lstatSync(dest).isDirectory(), true)
      assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), OWN_SKILL)
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })

  test("the command links both homes to this package's skill and exits 1 when one is refused", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "omega-skill-home-")))
    try {
      const packageSkill = fileURLToPath(new URL("../skill", import.meta.url))
      const refused = join(home, ".agents", "skills", "omegacode")
      mkdirSync(refused, { recursive: true })
      writeFileSync(join(refused, "notes.md"), "mine\n")
      const r = await runCli(["install-skill"], { HOME: home, USERPROFILE: home })
      assert.equal(r.code, 1, r.stdout)
      assert.ok(r.stderr.includes(`refusing to replace ${refused}`), r.stderr)
      assert.equal(realpathSync(join(home, ".claude", "skills", "omegacode")), realpathSync(packageSkill))
      rmSync(refused, { recursive: true })
      const again = await runCli(["install-skill", "--agents"], { HOME: home, USERPROFILE: home })
      assert.equal(again.code, 0, again.stderr)
      assert.equal(realpathSync(refused), realpathSync(packageSkill))
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
})

// tiny helper: create the dir for `join(dir, leaf)` and return that full path
function ensureDir(dir: string, leaf: string): string {
  mkdirSync(dir, { recursive: true })
  return join(dir, leaf)
}


// Regression: static capabilities include every provider without spawning it.
test("capabilities reports named-permission support without provider or auth probes", () => {
  const home = mkdtempSync(join(tmpdir(), "omega-capabilities-"))
  try {
    const output = execFileSync(process.execPath, ["--import", "tsx", CLI_ENTRY, "capabilities", "--json"], {
      encoding: "utf8",
      env: { ...process.env, OMEGACODE_HOME: join(home, "untouched"), CODEX_HOME: join(home, "no-codex-home"), OMEGACODE_CODEX_BIN: join(home, "no-codex-bin") },
    })
    assert.deepEqual(JSON.parse(output), { schemaVersion: 1, codexPermissions: true, claudeIsolation: true, grokIsolation: true, antigravityReadRoots: true, providers: [...PROVIDER_IDS] })
    assert.equal(existsSync(join(home, "untouched")), false)
    assert.equal(existsSync(join(home, "no-codex-home")), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test("CLI forwards the per-agent timeout through detached launch and validates its value", async () => {
  const home = mkdtempSync(join(tmpdir(), "omega-cli-agent-timeout-"))
  try {
    const file = join(home, "timeout.workflow.js")
    writeFileSync(file, `export const meta = { name: "timeout-cli", description: "test" };\nreturn await agent("hello")`)
    const env = { OMEGACODE_HOME: home }
    const invalid = await runCli(["run", file, "--agent-timeout-ms", "-1", "--fake", "--no-serve"], env)
    assert.equal(invalid.code, 1)
    assert.match(invalid.stderr, /--agent-timeout-ms must be a non-negative integer/)
    const launch = await runCli(["run", file, "--agent-timeout-ms", "123", "--fake", "--detach", "--json", "--no-serve"], env)
    assert.equal(launch.code, 0, launch.stderr)
    const runId = JSON.parse(launch.stdout).runId
    const done = await runCli(["wait", runId, "--json", "--poll-ms", "20", "--timeout-ms", "10000"], env)
    assert.equal(done.code, 0, done.stderr)
    const meta = JSON.parse(readFileSync(join(home, "runs", runId, "journal.jsonl"), "utf8").split("\n")[0]!)
    assert.equal(meta.agentTimeoutMs, 123)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
