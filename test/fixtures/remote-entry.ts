// The far end of a remote agent in tests: the real `omegacode remote` helper, with a scripted
// worker that acts on the prompt inside the remote worktree. Started by the tests' local
// transport in place of `ssh <host> omegacode remote <command>`.
//
//   commit:<file>      write <file> and commit it
//   dirty:<file>       write <file> and leave it uncommitted
//   hang               wait until aborted
//   resumable:<file>   commit <file> and hang; in a checkout that has it, commit second-<file> and finish
//   handover:<file>    commit <file>, leave dirty-<file> uncommitted and a command running, then hang (with ":quota", hit the usage
//                      limit); told it takes over from an earlier worker, commit second-<file> and finish
//   fail-retryable     fail with a retryable provider error
//   (anything else)    answer with text; structured output when a schema is given
// On a fake bb VM marked no-login ($HOME/no-login), every call fails as a missing login; with
// $FIXTURE_QUOTA=1, every call fails as an exhausted usage limit.
// Each run appends its prompt to $OMEGACODE_HOME/calls.log, a sign-in check "<provider> Reply with
// OK" to signin.log. `hello` reports $FIXTURE_HOST_ID.

import { execFileSync, spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { remoteMain } from "../../src/remote/helper.ts"
import { AgentError, AgentInterrupted, type Worker, type WorkerFactory } from "../../src/worker/index.ts"
import { emptyUsage, type AgentSpec } from "../../src/dsl/types.ts"
import { synthesize } from "../../src/worker/fake.ts"

const worker: Worker = {
  id: "codex",
  async runAgent(spec: AgentSpec, ctx) {
    // Sign-in checks are logged apart, so calls.log stays the agents' own calls.
    const log = spec.prompt === "Reply with OK" ? "signin.log" : "calls.log"
    // A sign-in check can be a fresh VM's first call, before anything made its OmegaCode home.
    mkdirSync(process.env.OMEGACODE_HOME!, { recursive: true })
    appendFileSync(join(process.env.OMEGACODE_HOME!, log), `${spec.prompt === "Reply with OK" ? `${spec.provider} ` : ""}${spec.prompt}\n`)
    if (existsSync(join(process.env.HOME!, "no-login"))) {
      throw new AgentError({ provider: spec.provider, code: "auth_failed", message: "Not logged in. Run `codex login` first." })
    }
    if (process.env.FIXTURE_QUOTA === "1") {
      throw new AgentError({ provider: spec.provider, code: "usageLimitExceeded", message: "You've hit your usage limit. Try again later.", retryable: false })
    }
    ctx.onProgress({ kind: "text", text: `working on ${spec.prompt} in ${spec.cwd}` })
    const takesOver = spec.prompt.startsWith("You are taking over")
    const [verb, arg, how] = spec.prompt.split("\n").at(-1)!.split(":")
    const git = (args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", ...args], { cwd: spec.cwd })
    if (verb === "commit") {
      writeFileSync(join(spec.cwd, arg!), `${spec.prompt}\n`)
      git(["add", arg!])
      // Even when an earlier attempt's commit already has the file.
      git(["commit", "-q", "--allow-empty", "-m", `add ${arg}`])
    } else if (verb === "dirty") {
      writeFileSync(join(spec.cwd, arg!), `${spec.prompt}\n`)
    } else if (verb === "resumable" && existsSync(join(spec.cwd, arg!))) {
      writeFileSync(join(spec.cwd, `second-${arg}`), `${spec.instructions}\n`)
      git(["add", "."])
      git(["commit", "-q", "-m", `add second-${arg}`])
    } else if (verb === "handover" && takesOver) {
      const left = Number(readFileSync(join(process.env.OMEGACODE_HOME!, "left.pid"), "utf8"))
      if (await Promise.resolve().then(() => process.kill(left, 0)).catch(() => false)) throw new Error("the stopped worker's command still runs")
      writeFileSync(join(spec.cwd, `second-${arg}`), spec.prompt)
      git(["add", `second-${arg}`])
      git(["commit", "-q", "-m", `add second-${arg}`])
    } else if (verb === "handover") {
      writeFileSync(join(spec.cwd, arg!), "first\n")
      git(["add", arg!])
      git(["commit", "-q", "-m", `add ${arg}`])
      writeFileSync(join(spec.cwd, `dirty-${arg}`), "half\n")
      // In a session of its own, as Claude's commands are, so it outlives the runner's process group.
      const left = spawn("sleep", ["300"], { cwd: spec.cwd, detached: true, stdio: "ignore" })
      left.unref()
      writeFileSync(join(process.env.OMEGACODE_HOME!, "left.pid"), String(left.pid))
      if (how === "quota") throw new AgentError({ provider: spec.provider, code: "success", message: "You've hit your session limit", accountLimit: true, usage: { ...emptyUsage(), outputTokens: 3 } })
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }))
      throw new AgentInterrupted(undefined, { ...emptyUsage(), outputTokens: 7 })
    } else if (verb === "hang" || verb === "resumable") {
      if (verb === "resumable") {
        writeFileSync(join(spec.cwd, arg!), "first\n")
        git(["add", arg!])
        git(["commit", "-q", "-m", `add ${arg}`])
      }
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }))
      throw new AgentInterrupted()
    } else if (verb === "fail-retryable") {
      throw new AgentError({ provider: spec.provider, code: "server_overloaded", message: "busy", retryable: true, usage: { ...emptyUsage(), outputTokens: 3 } })
    }
    const structured = spec.schema ? synthesize(spec.schema) : undefined
    return { text: `did ${spec.prompt}`, ...(structured === undefined ? {} : { structured }), status: "completed", usage: { ...emptyUsage(), outputTokens: 5 } }
  },
  async prepareAgentCall() {
    return (spec, ctx) => this.runAgent(spec, ctx)
  },
  async shutdown() {},
}

const factory: WorkerFactory = { get: () => worker, async shutdownAll() {} }

// Started as `<entry> <command>` by the tests' local transport, or as `<entry> remote <command>`
// through OMEGACODE_REMOTE_COMMAND over the fake ssh.
await remoteMain(process.argv[2] === "remote" ? process.argv[3] : process.argv[2], { factory: () => factory, hostId: async () => process.env.FIXTURE_HOST_ID, commitPollMs: 200 })
