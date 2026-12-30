#!/usr/bin/env node
import { spawn } from "node:child_process"
import { once } from "node:events"
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, type Stats } from "node:fs"
import { get as httpGet } from "node:http"
import { homedir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { newRunId, runWorkflow, type RunOutcome, type RunOverrides } from "./runtime/run.js"
import { compileWorkflowBody, parseWorkflow, WorkflowSyntaxError } from "./runtime/sandbox.js"
import { listWorkflows, resolveWorkflowName, WorkflowNotFoundError } from "./runtime/registry.js"
import { dataRoot, Journal, JournalNotFoundError, listRunIds, ResumePreconditionError, runDir } from "./runtime/journal.js"
import { agentOutcomes, describeLost, describeRefusals, expectedLogPath, isValidRunId, listRuns, loadRunStatus, parseEvents, type AgentCounts, type AgentSnapshot, type RunStatusSnapshot } from "./runtime/run-store.js"
import { requestSkip, requestStop } from "./runtime/skip.js"
import { WorkflowError } from "./runtime/primitives.js"
import { keptCli } from "./remote/build.js"
import { MachineError } from "./remote/machines.js"
import { parseTtl, releaseLeftInstaboxes, type InstaboxOptions } from "./remote/instabox.js"
import { startViewer } from "./server/serve.js"
import { AgentError, AgentInterrupted } from "./worker/index.js"
import { proveClaudeIsolation } from "./worker/claude-preflight.js"
import { proveGrokIsolation } from "./worker/grok-preflight.js"
import { MODELS, type ModelFamily } from "./dsl/models.js"
import { DEFAULTS, PROVIDER_IDS, type Effort, type Sandbox } from "./dsl/types.js"
import { postOtlpTraces, projectRunToOtlp } from "./otel/export.js"

export interface Flags {
  _: string[]
  [k: string]: string | boolean | string[]
}

/** Raised for malformed CLI input; main() prints `.message` cleanly (no stack). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UsageError"
  }
}

/**
 * Flags that are pure booleans — they never take a value, so the token after them is NEVER
 * consumed. Without this set, `--fake <file>` would silently swallow the file (running REAL
 * billed agents), and `--json <x>`/`--open <x>`/`--no-serve <x>` would silently disable the
 * flag. `--flag=true`/`--flag=false` is still accepted for explicitness.
 */
const BOOLEAN_FLAGS = new Set([
  "fake",
  "json",
  "start-json",
  "detach",
  "open",
  "no-serve",
  "prune",
  "prune-stale",
  "idle-shutdown",
  "claude",
  "agents",
  "help",
  "project",
  "force",
])

/**
 * Parse `argv` into positionals (`_`) and flags. Supports `--flag value`, `--flag=value`, and
 * bare booleans. Known boolean flags (BOOLEAN_FLAGS) never consume the next token. A value-taking
 * flag with no value (end of argv, or followed by another `--flag`) throws a UsageError rather
 * than silently becoming `true` (which previously e.g. turned `--resume` into a fresh run).
 */
export function parseArgs(argv: string[]): Flags {
  const flags: Flags = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--") {
      // everything after `--` is positional
      for (let j = i + 1; j < argv.length; j++) (flags._ as string[]).push(argv[j]!)
      break
    }
    if (a.startsWith("--")) {
      const body = a.slice(2)
      const eq = body.indexOf("=")
      if (eq >= 0) {
        const key = body.slice(0, eq)
        const value = body.slice(eq + 1)
        if (BOOLEAN_FLAGS.has(key)) flags[key] = parseBool(key, value)
        else flags[key] = value
        continue
      }
      const key = body
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true
        continue
      }
      const next = argv[i + 1]
      if (next === undefined || next === "--" || next.startsWith("--")) {
        throw new UsageError(`--${key} requires a value`)
      }
      flags[key] = next
      i++
    } else {
      ;(flags._ as string[]).push(a)
    }
  }
  return flags
}

function parseBool(key: string, value: string): boolean {
  if (value === "true" || value === "") return true
  if (value === "false") return false
  throw new UsageError(`--${key} is a boolean flag; expected true/false, got "${value}"`)
}

function str(v: string | boolean | string[] | undefined): string | undefined {
  return typeof v === "string" ? v : undefined
}

/** Number() but empty/whitespace is NaN, not 0 — `--keep=` must not parse as 0 (= prune ALL runs). */
function toNumber(raw: string): number {
  return raw.trim() === "" ? NaN : Number(raw)
}

/** Parse a flag as a non-negative integer, throwing a friendly UsageError otherwise. */
function intFlag(flags: Flags, name: string): number | undefined {
  const raw = str(flags[name])
  if (raw === undefined) return undefined
  const n = toNumber(raw)
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a non-negative integer, got "${raw}"`)
  return n
}

/** Parse a flag as a positive integer (>= 1). */
function positiveIntFlag(flags: Flags, name: string): number | undefined {
  const n = intFlag(flags, name)
  if (n !== undefined && n < 1) throw new UsageError(`--${name} must be a positive integer (>= 1), got "${str(flags[name])}"`)
  return n
}

/** Parse a flag as a non-negative finite number. */
function numberFlag(flags: Flags, name: string): number | undefined {
  const raw = str(flags[name])
  if (raw === undefined) return undefined
  const n = toNumber(raw)
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a non-negative number, got "${raw}"`)
  return n
}

const PROVIDERS = PROVIDER_IDS
const SANDBOXES: Sandbox[] = ["read-only", "workspace-write", "danger-full-access"]
const EFFORTS: Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"]

function enumFlag<T extends string>(flags: Flags, name: string, allowed: readonly T[]): T | undefined {
  const raw = str(flags[name])
  if (raw === undefined) return undefined
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new UsageError(`--${name} must be one of ${allowed.join(", ")}, got "${raw}"`)
  }
  return raw as T
}

/** Resolve --port, defaulting to 4123. Must be a valid TCP port (1-65535). */
function portFlag(flags: Flags): number {
  const raw = str(flags.port)
  if (raw === undefined) return 4123
  const n = toNumber(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError(`--port must be an integer 1-65535, got "${raw}"`)
  return n
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const flags = parseArgs(argv)
  const cmd = (flags._ as string[])[0]
  if (flags.help === true) return printHelp()

  switch (cmd) {
    case "run": {
      // The run goes on from its own copy of this build, so an install meanwhile changes nothing for it.
      const kept = await keptCli()
      if (!kept) return cmdRun(flags)
      process.argv[1] = kept
      await import(pathToFileURL(kept).href)
      return
    }
    case "status":
      return cmdStatus(flags)
    case "wait":
      return cmdWait(flags)
    case "skip":
      return cmdSkip(flags)
    case "stop":
      return cmdStop(flags)
    case "otel-export":
      return cmdOtelExport(flags)
    case "serve":
      return cmdServe(flags)
    case "runs":
      return cmdRuns(flags)
    case "workflows":
      return cmdWorkflows(flags)
    case "save":
      return cmdSave(flags)
    case "validate":
      return cmdValidate(flags)
    case "claude-preflight": {
      const config = str(flags.config), profile = str(flags["profile-id"])
      if (!config || !profile) throw new UsageError("claude-preflight requires --config and --profile-id")
      const receipt = await proveClaudeIsolation(config, profile)
      console.log(JSON.stringify(receipt))
      if (!receipt.passed) process.exitCode = 1
      return
    }
    case "grok-preflight": {
      const config = str(flags.config)
      if (!config) throw new UsageError("grok-preflight requires --config")
      const receipt = await proveGrokIsolation(config)
      console.log(JSON.stringify(receipt))
      if (!receipt.passed) process.exitCode = 1
      return
    }
    case "remote": {
      // Internal: the far end of a remote agent, started over SSH by a run on another machine.
      const { remoteMain } = await import("./remote/helper.js")
      return remoteMain((flags._ as string[])[1])
    }
    case "remote-relay": {
      // Internal: one remote call from a run inside a thread VM, carried by a BB terminal.
      const { relayMain } = await import("./remote/relay.js")
      return relayMain((flags._ as string[])[1], (flags._ as string[])[2])
    }
    case "instabox-reap": {
      // Internal: deletes a run's thread VMs once its process is gone or its TTL has passed.
      const { reaperMain } = await import("./remote/instabox.js")
      return reaperMain((flags._ as string[])[1], (flags._ as string[])[2])
    }
    case "capabilities":
      return cmdCapabilities(flags)
    case "doctor":
      return cmdDoctor()
    case "install-skill":
      return cmdInstallSkill(flags)
    case "guide":
      return cmdGuide()
    case undefined:
    case "help":
    case "--help":
      return printHelp()
    default:
      console.error(`Unknown command: ${cmd}`)
      printHelp()
      process.exitCode = 1
  }
}

/** Static integration contract: no provider process, auth, or model call. */
function cmdCapabilities(flags: Flags): void {
  const capabilities = { schemaVersion: 1, codexPermissions: true, claudeIsolation: true, grokIsolation: true, antigravityReadRoots: true, providers: PROVIDER_IDS }
  console.log(flags.json === true
    ? JSON.stringify(capabilities)
    : `OmegaCode capabilities (schema 1): codexPermissions, claudeIsolation, grokIsolation, antigravityReadRoots; providers: ${PROVIDER_IDS.join(", ")}`)
}

async function cmdServe(flags: Flags): Promise<void> {
  const port = portFlag(flags)
  const host = str(flags.host)
  const idleShutdown = flags["idle-shutdown"] === true
  const { url, close } = await startViewer({
    port,
    host,
    idleShutdown,
    // The library never exits the process itself (L21) — without this handler an --idle-shutdown
    // viewer (what ensureViewer auto-spawns per run) closes its server when idle but lingers
    // forever as a zombie process, kept alive by the SIGINT/SIGTERM listeners below.
    onIdle: (h) => {
      void h
        .close()
        .catch(() => {})
        .finally(() => process.exit(0))
    },
  })
  process.stderr.write(`viewer: ${url}  (reading ${join(dataRoot(), "runs")})\n${idleShutdown ? "idle-shutdown on; " : ""}ctrl-c to stop\n`)
  // Stop on the first SIGINT/SIGTERM: close the server and exit so supervisors can terminate us.
  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      void close()
        .catch(() => {})
        .finally(() => resolveStop())
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
  })
}

/** Is a viewer already serving on this port? */
function viewerUp(port: number): Promise<boolean> {
  return new Promise((res) => {
    const req = httpGet({ host: "127.0.0.1", port, path: "/api/runs", timeout: 500 }, (r) => {
      r.resume()
      res(r.statusCode === 200)
    })
    req.on("error", () => res(false))
    req.on("timeout", () => {
      req.destroy()
      res(false)
    })
  })
}

/**
 * Ensure a viewer is running on `port` (reuse if up, else spawn one detached with idle-shutdown).
 * Returns the base URL, or undefined if the viewer never came up — callers must NOT claim a URL on
 * undefined (a dead URL is worse than none). Under tsx (dev / running from source via the loader)
 * the detached `node dist/cli.js` spawn can't be relied on, so we skip the spawn and only reuse an
 * already-running viewer.
 */
async function ensureViewer(port: number): Promise<string | undefined> {
  const url = `http://127.0.0.1:${port}/`
  if (await viewerUp(port)) return url
  // Spawn this module's own on-disk path — NOT process.argv[1], which npm installs as a bin
  // SYMLINK (the child must be the real runnable .js however we were invoked). Running from a .ts
  // entrypoint means we're under a loader (tsx) that the detached node child won't have; spawning
  // `node <thisfile.ts>` would fail. Don't promise a URL we can't deliver.
  const entry = fileURLToPath(import.meta.url)
  if (entry.endsWith(".ts")) return undefined

  const child = spawn(process.execPath, [entry, "serve", "--port", String(port), "--idle-shutdown"], {
    detached: true,
    stdio: "ignore",
  })
  child.on("error", () => {}) // spawn ENOENT etc. arrive async; swallow so we don't crash the run
  child.unref()
  for (let i = 0; i < 50; i++) {
    if (await viewerUp(port)) return url
    await new Promise((r) => setTimeout(r, 100))
  }
  // Never came up — report failure so the caller doesn't print a dead URL.
  return undefined
}

/**
 * The opener command for a platform. win32: `start` is a cmd.exe builtin, not an executable, so it
 * must go through `cmd /c start "" <url>` (the empty "" is the window-title arg `start` expects
 * before the URL); spawning `start` directly always ENOENTs.
 */
export function browserOpenCommand(platform: NodeJS.Platform, url: string): [string, string[]] {
  if (platform === "darwin") return ["open", [url]]
  if (platform === "win32") return ["cmd", ["/c", "start", "", url]]
  return ["xdg-open", [url]]
}

export function openBrowser(url: string): void {
  const [cmd, args] = browserOpenCommand(process.platform, url)
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" })
    // ENOENT (no `xdg-open`, etc.) is delivered as an async 'error' event that the try/catch can't
    // see — without this listener it becomes an uncaught exception that crashes the CLI mid-run.
    child.on("error", () => {})
    child.unref()
  } catch {
    // ignore — the URL is already printed
  }
}

async function cmdRuns(flags: Flags): Promise<void> {
  const dir = join(dataRoot(), "runs")
  if (!existsSync(dir)) {
    console.log("(no runs yet)")
    return
  }
  const ids = readdirSync(dir).filter((d) => d.startsWith("wf_"))

  if (flags.prune === true) {
    // A non-numeric/negative --keep used to become NaN → slice(NaN) → delete EVERY run (journals
    // and all). Validate it as a non-negative integer first.
    const keep = intFlag(flags, "keep") ?? 50
    const byAge = ids
      .map((id) => ({ id, at: statSync(join(dir, id)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    const remove = byAge.slice(keep)
    let bytes = 0
    for (const r of remove) {
      bytes += dirSize(join(dir, r.id))
      rmSync(join(dir, r.id), { recursive: true, force: true })
    }
    console.log(`pruned ${remove.length} run(s) (${(bytes / 1e6).toFixed(1)} MB); kept ${Math.min(keep, byAge.length)} newest`)
    return
  }

  if (flags["prune-stale"] === true) {
    const stale = ids.filter((id) => isStaleRun(dir, id))
    let bytes = 0
    for (const id of stale) {
      bytes += dirSize(join(dir, id))
      rmSync(join(dir, id), { recursive: true, force: true })
    }
    console.log(`pruned ${stale.length} stale run(s) (${(bytes / 1e6).toFixed(1)} MB)`)
    return
  }

  const summaries = await listRuns()
  for (const { runId, status, agents, name } of summaries) {
    if (!runId.startsWith("wf_")) continue
    console.log(`${runId}  ${status.padEnd(10)} ${String(agents).padStart(3)} agents  ${name ?? ""}`)
  }
}

/**
 * A run stuck at "started" whose heartbeat is missing or older than 20s — its process died
 * (SIGKILL / crash / closed terminal) without writing a terminal event. The deadman switch.
 */
function isStaleRun(runsBase: string, id: string): boolean {
  const rd = join(runsBase, id)
  let lastRunStatus: string | undefined
  try {
    const lines = readFileSync(join(rd, "events.jsonl"), "utf8").trim().split("\n")
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i]!.match(/"type":"run","status":"([a-z]+)"/)
      if (m) {
        lastRunStatus = m[1]
        break
      }
    }
  } catch {
    return false
  }
  if (lastRunStatus !== "started") return false
  let beat = 0
  try {
    beat = statSync(join(rd, ".heartbeat")).mtimeMs
  } catch {
    // no heartbeat file
  }
  return Date.now() - beat > 20_000
}

function dirSize(dir: string): number {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    total += e.isDirectory() ? dirSize(p) : statSync(p).size
  }
  return total
}

/** Resolve a CLI `--model` flag: `models.<family>` maps through `MODELS`, otherwise pass verbatim. */
export function resolveModelFlag(raw: string): string {
  if (!raw.startsWith("models.")) return raw
  const key = raw.slice("models.".length)
  if (Object.hasOwn(MODELS, key)) return MODELS[key as ModelFamily]
  throw new UsageError(`unknown model family "${raw}"; expected one of: ${Object.keys(MODELS).map((k) => `models.${k}`).join(", ")}`)
}

async function cmdRun(flags: Flags): Promise<void> {
  const file = (flags._ as string[])[1]
  if (!file) {
    console.error("omegacode run: missing workflow file or name")
    printHelp()
    process.exitCode = 1
    return
  }
  // Resolve now, not in runWorkflow: a registry name (e.g. `omegacode run code-review`) must
  // become a real file path before the run starts. The resume hints below keep printing the
  // user's original arg — names re-resolve on the next invocation.
  const resolvedFile = resolveFileOrName(file)
  const overrides: RunOverrides = {}
  const provider = enumFlag(flags, "provider", PROVIDERS)
  if (provider) overrides.provider = provider
  const rawModel = str(flags.model)
  const hasModel = rawModel !== undefined && rawModel.length > 0
  if ((overrides.provider === undefined) !== !hasModel) {
    const given = overrides.provider !== undefined ? `--provider ${overrides.provider} was given without --model` : `--model ${rawModel} was given without --provider`
    throw new UsageError(`${given}; set --provider and --model together, or omit both to use the workflow defaults. Run \`omegacode run --help\` for all flags.`)
  }
  if (hasModel) overrides.model = resolveModelFlag(rawModel)
  const effort = enumFlag(flags, "effort", EFFORTS)
  if (effort) overrides.effort = effort
  const sandbox = enumFlag(flags, "sandbox", SANDBOXES)
  if (sandbox) overrides.sandbox = sandbox
  const cwd = str(flags.cwd)
  if (cwd) overrides.cwd = resolve(cwd)
  const concurrency = positiveIntFlag(flags, "concurrency")
  if (concurrency !== undefined) overrides.concurrency = concurrency
  const agentTimeoutMs = intFlag(flags, "agent-timeout-ms")
  if (agentTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(agentTimeoutMs)) throw new UsageError("--agent-timeout-ms must be a non-negative safe integer")
    overrides.agentTimeoutMs = agentTimeoutMs
  }
  const budget = numberFlag(flags, "budget")
  if (budget !== undefined) overrides.budget = budget
  const codexThreadStartConcurrency = positiveIntFlag(flags, "codex-thread-start-concurrency")
  if (codexThreadStartConcurrency !== undefined) overrides.codexThreadStartConcurrency = codexThreadStartConcurrency
  const instabox: InstaboxOptions = {}
  const instaboxMax = positiveIntFlag(flags, "instabox-max")
  if (instaboxMax !== undefined) instabox.max = instaboxMax
  const instaboxTtl = str(flags["instabox-ttl"])
  if (instaboxTtl !== undefined) {
    try {
      instabox.ttlMs = parseTtl(instaboxTtl)
    } catch (err) {
      throw new UsageError((err as Error).message)
    }
  }
  const instaboxProject = str(flags["instabox-project"])
  if (instaboxProject) instabox.project = instaboxProject

  // --resume, if present, must carry a runId — a bare `--resume` used to silently start a fresh run.
  const resumeRunId = str(flags.resume)
  if (resumeRunId !== undefined && resumeRunId.length === 0) throw new UsageError("--resume requires a runId")
  const forcedRunId = str(flags["run-id"])
  if (forcedRunId !== undefined && forcedRunId.length === 0) throw new UsageError("--run-id requires a runId")

  let args: unknown
  const argsStr = str(flags.args)
  if (argsStr !== undefined) {
    try {
      args = JSON.parse(argsStr)
    } catch (err) {
      throw new UsageError(`--args is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const argsFile = str(flags["args-file"])
  if (argsFile) {
    let raw: string
    try {
      raw = readFileSync(resolve(argsFile), "utf8")
    } catch {
      throw new UsageError(`--args-file not found: ${argsFile}`)
    }
    try {
      args = JSON.parse(raw)
    } catch (err) {
      throw new UsageError(`--args-file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Auto-start the viewer (unless --no-serve) and surface the run's URL. Under --json the
  // viewer still comes up, but stdout stays pure JSON: the `view:` line is suppressed and the
  // URL is returned in the JSON `url` field instead.
  const wantServe = flags["no-serve"] !== true
  const port = portFlag(flags)
  // ensureViewer returns undefined when the viewer never came up — never claim a dead URL.
  const base = wantServe ? await ensureViewer(port).catch(() => undefined) : undefined
  if (flags.detach === true) {
    await launchDetachedRun({ resolvedFile, flags, argsStr, argsFile, overrides, instabox, resumeRunId, base })
    return
  }
  const startJson = flags["start-json"] === true
  const onStart =
    base || startJson
      ? (runId: string) => {
          const u = base ? `${base}#/run/${runId}` : null
          if (startJson) {
            process.stderr.write(JSON.stringify({ type: "run.started", runId, runDir: runDir(runId), url: u }) + "\n")
          }
          if (u && flags.json !== true) process.stderr.write(`view: ${u}\n`)
          if (u && flags.open === true) openBrowser(u)
        }
      : undefined

  const outcome = await runWorkflow({
    file: resolvedFile,
    args,
    overrides,
    runId: forcedRunId,
    resumeRunId,
    fake: typeof flags.fake === "boolean" ? flags.fake : undefined,
    quiet: flags.json === true,
    onStart,
    instabox,
  })

  if (flags.json === true) {
    const url = base ? `${base}#/run/${outcome.runId}` : undefined
    process.stdout.write(JSON.stringify({
      runId: outcome.runId, status: outcome.status, agentCounts: outcome.agentCounts, refused: outcome.refused, lost: outcome.lost,
      agents: await agentOutcomes(outcome.runId), url,
      result: outcome.result, error: outcome.error, errorCode: outcome.errorCode,
    }, null, 2) + "\n")
    warnFailedAgents(outcome)
    setRunExitCode(outcome)
  } else if (hasResult(outcome.status)) {
    const r = outcome.result
    process.stdout.write((typeof r === "string" ? r : JSON.stringify(r, null, 2)) + "\n")
    process.stderr.write(`agents: ${outcome.agentCounts.done} done, ${failedCount(outcome)}, ${outcome.agentCounts.unfinished} unfinished\n`)
    process.stderr.write(`\nrunId: ${outcome.runId} — resume with: omegacode run ${file} --resume ${outcome.runId}\n`)
    warnFailedAgents(outcome)
    setRunExitCode(outcome)
  } else {
    process.stderr.write(`\n${outcome.status}: ${outcome.error ?? ""}\nresume with: omegacode run ${file} --resume ${outcome.runId}\n`)
    warnFailedAgents(outcome)
    process.exitCode = 1
  }
}

async function launchDetachedRun(opts: {
  resolvedFile: string
  flags: Flags
  argsStr?: string
  argsFile?: string
  overrides: RunOverrides
  instabox: InstaboxOptions
  resumeRunId?: string
  base?: string
}): Promise<void> {
  const forcedRunId = str(opts.flags["run-id"])
  if (forcedRunId) throw new UsageError("--run-id is internal and cannot be combined with --detach")

  let runId: string
  if (opts.resumeRunId) {
    if (!isValidRunId(opts.resumeRunId)) throw new UsageError(`invalid --resume runId: ${opts.resumeRunId}`)
    if (!Journal.exists(opts.resumeRunId)) throw new JournalNotFoundError(opts.resumeRunId, listRunIds())
    runId = opts.resumeRunId
  } else {
    runId = newRunId()
    while (existsSync(runDir(runId))) runId = newRunId()
  }

  const rd = runDir(runId)
  mkdirSync(rd, { recursive: true })
  const logPath = expectedLogPath(runId)
  const childArgs = buildDetachedChildArgs(opts.resolvedFile, runId, opts)
  const entry = fileURLToPath(import.meta.url)
  const eventPath = join(rd, "events.jsonl")
  const eventSize = () => statSync(eventPath, { throwIfNoEntry: false })?.size ?? 0
  const offset = opts.resumeRunId ? eventSize() : undefined
  const logFd = openSync(logPath, "a")
  try {
    const child = spawn(process.execPath, [...process.execArgv, entry, ...childArgs], {
      cwd: process.cwd(),
      detached: true,
      env: process.env,
      stdio: ["ignore", logFd, logFd],
    })
    await once(child, "spawn")
    child.unref()
    // A resume reuses a run ID, so wait would otherwise see the previous verdict until
    // the child passes preflight and publishes its own start in the same event stream.
    if (offset !== undefined) {
      const deadline = Date.now() + 60_000
      for (;;) {
        const stopped = child.exitCode !== null || child.signalCode !== null
        if (eventSize() > offset) {
          const attempt = parseEvents(readFileSync(eventPath).subarray(offset).toString("utf8"))
          if (attempt.some((e) => e.type === "run" && e.status === "started")) break
        }
        if (stopped || Date.now() >= deadline) {
          throw new UsageError(`could not confirm start of detached resume ${runId}; see ${logPath}`)
        }
        await sleep(50)
      }
    }
  } finally {
    closeSync(logFd)
  }

  const url = opts.base ? `${opts.base}#/run/${runId}` : undefined
  if (url && opts.flags.open === true) openBrowser(url)
  const payload = {
    runId,
    status: "started",
    detached: true,
    runDir: rd,
    logPath,
    url,
    statusCommand: `omegacode status ${runId} --json`,
    waitCommand: `omegacode wait ${runId} --json`,
  }
  if (opts.flags.json === true) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n")
    return
  }
  process.stdout.write(`runId: ${runId}\nrunDir: ${rd}\nlog: ${logPath}\n`)
  if (url) process.stdout.write(`view: ${url}\n`)
  process.stdout.write(`status: ${payload.statusCommand}\nwait: ${payload.waitCommand}\n`)
}

function buildDetachedChildArgs(
  resolvedFile: string,
  runId: string,
  opts: {
    flags: Flags
    argsStr?: string
    argsFile?: string
    overrides: RunOverrides
    instabox: InstaboxOptions
    resumeRunId?: string
  },
): string[] {
  const out = ["run", resolvedFile, "--json", "--no-serve"]
  if (opts.resumeRunId) out.push("--resume", opts.resumeRunId)
  else out.push("--run-id", runId)
  if (opts.flags.fake === true) out.push("--fake")
  else if (opts.flags.fake === false) out.push("--fake=false")
  if (opts.argsStr !== undefined) out.push("--args", opts.argsStr)
  if (opts.argsFile) out.push("--args-file", resolve(opts.argsFile))
  appendValue(out, "provider", opts.overrides.provider)
  appendValue(out, "model", opts.overrides.model)
  appendValue(out, "effort", opts.overrides.effort)
  appendValue(out, "sandbox", opts.overrides.sandbox)
  appendValue(out, "cwd", opts.overrides.cwd)
  appendValue(out, "concurrency", opts.overrides.concurrency)
  appendValue(out, "agent-timeout-ms", opts.overrides.agentTimeoutMs)
  appendValue(out, "budget", opts.overrides.budget)
  appendValue(out, "codex-thread-start-concurrency", opts.overrides.codexThreadStartConcurrency)
  appendValue(out, "instabox-max", opts.instabox.max)
  appendValue(out, "instabox-ttl", opts.instabox.ttlMs === undefined ? undefined : `${opts.instabox.ttlMs / 1000}s`)
  appendValue(out, "instabox-project", opts.instabox.project)
  return out
}

function appendValue(args: string[], name: string, value: string | number | null | undefined): void {
  if (value === undefined || value === null) return
  args.push(`--${name}`, String(value))
}

/** How long `skip` waits for the run to confirm; the run looks for requests every second. */
const SKIP_CONFIRM_MS = 30_000
/** How long `stop` waits: a remote agent may take 2 minutes to hand back its commits, and each VM's release as long. */
const STOP_TIMEOUT_MS = 10 * 60_000

const isTerminalAgent = (a: AgentSnapshot): boolean => a.state === "done" || a.state === "failed" || a.state === "skipped"

async function cmdStatus(flags: Flags): Promise<void> {
  const runId = (flags._ as string[])[1]
  if (!runId) return commandError(flags, "usage: omegacode status <runId> [--json]")
  if (!isValidRunId(runId)) return commandError(flags, `invalid runId: ${runId}`)
  const snapshot = await loadRunStatus(runId)
  if (!snapshot) return commandError(flags, `run not found: ${runId}`)
  writeStatus(snapshot, flags)
}

/** End one agent of a live run: its agent() returns null, and the rest of the run goes on. */
async function cmdSkip(flags: Flags): Promise<void> {
  const [, runId, name] = flags._ as string[]
  if (!runId || !name) return commandError(flags, "usage: omegacode skip <runId> <agent label | index> [--json]")
  if (!isValidRunId(runId)) return commandError(flags, `invalid runId: ${runId}`)
  const snapshot = await loadRunStatus(runId)
  if (!snapshot) return commandError(flags, `run not found: ${runId}`)
  if (snapshot.status !== "started") return commandError(flags, `run ${runId} is ${snapshot.status}; only a live run's agents can be skipped`)
  const list = (agents: AgentSnapshot[]) => agents.map((a) => `  [${a.index}] ${a.label} (${a.state})`).join("\n")
  const live = snapshot.agents.filter((a) => a.state === "running" || a.state === "sending-checkout")
  const matches = live.filter((a) => a.label === name || String(a.index) === name)
  if (matches.length !== 1) {
    return commandError(flags, matches.length === 0
      ? `no started, unfinished agent "${name}" in ${runId}; those that can be skipped:\n${list(live) || "  none"}`
      : `"${name}" names ${matches.length} agents; use an index:\n${list(matches)}`)
  }
  let agent = matches[0]!
  requestSkip(runId, agent.index)
  const report = (message: string): void => {
    process.stdout.write(flags.json === true ? JSON.stringify({ runId, index: agent.index, label: agent.label, state: agent.state }) + "\n" : message + "\n")
  }
  const where = `[${agent.index}] ${agent.label}`
  const until = Date.now() + SKIP_CONFIRM_MS
  while (Date.now() < until) {
    await sleep(500)
    const now = await loadRunStatus(runId)
    agent = now?.agents.find((a) => a.index === agent.index) ?? agent
    if (agent.state === "skipped") return report(`skipped ${where}; its agent() returns null`)
    if (isTerminalAgent(agent)) return commandError(flags, `${where} was already finishing: ${agent.state}`)
    if (now?.status !== "started") return commandError(flags, `run ${runId} ended (${now?.status}) before ${where} was skipped`)
  }
  commandError(flags, `${where} has not stopped after ${SKIP_CONFIRM_MS / 1000}s; the request stands, check omegacode status ${runId}`)
}

async function cmdWait(flags: Flags): Promise<void> {
  const runId = (flags._ as string[])[1]
  if (!runId) return commandError(flags, "usage: omegacode wait <runId> [--json] [--poll-ms <N>] [--timeout-ms <N>] [--stale-debounce-ms <N>]")
  if (!isValidRunId(runId)) return commandError(flags, `invalid runId: ${runId}`)
  const pollMs = positiveIntFlag(flags, "poll-ms") ?? 1000
  const timeoutMs = intFlag(flags, "timeout-ms")
  const staleDebounceMs = intFlag(flags, "stale-debounce-ms")
  const ended = await waitForEnd(runId, { pollMs, timeoutMs, staleDebounceMs })
  if (!ended) return commandError(flags, `run not found: ${runId}`)
  const { snapshot, timedOut } = ended
  writeStatus(timedOut ? { ...snapshot, status: "stale", error: `timed out after ${timeoutMs}ms` } : snapshot, flags)
  if (timedOut) process.exitCode = 1
  else setRunExitCode(snapshot)
}

/** Poll a run until it has ended or `timeoutMs` is over; undefined when there is no such run. */
async function waitForEnd(runId: string, o: { pollMs: number; timeoutMs?: number; staleDebounceMs?: number; onLive?: () => void }): Promise<{ snapshot: RunStatusSnapshot; timedOut: boolean } | undefined> {
  const start = Date.now()
  let staleSince: number | undefined
  for (;;) {
    const snapshot = await loadRunStatus(runId)
    if (!snapshot) return undefined
    const now = Date.now()
    // A stale heartbeat must persist for the debounce window before it counts as terminal:
    // right after a machine sleep the first poll usually beats the next heartbeat write.
    if (snapshot.status === "stale") {
      const since = (staleSince ??= now)
      if (now - since >= (o.staleDebounceMs ?? 12_000)) return { snapshot, timedOut: false }
    } else {
      staleSince = undefined
      if (isTerminalStatus(snapshot.status)) return { snapshot, timedOut: false }
    }
    if (o.timeoutMs !== undefined && now - start >= o.timeoutMs) return { snapshot, timedOut: true }
    o.onLive?.()
    await sleep(o.pollMs)
  }
}

/** End a whole run, and return once it is recorded as over and its instaboxes are released. */
async function cmdStop(flags: Flags): Promise<void> {
  const runId = (flags._ as string[])[1]
  if (!runId) return commandError(flags, "usage: omegacode stop <runId> [--json] [--timeout-ms <N>]")
  if (!isValidRunId(runId)) return commandError(flags, `invalid runId: ${runId}`)
  const timeoutMs = intFlag(flags, "timeout-ms") ?? STOP_TIMEOUT_MS
  // Asked again on each poll: a resume that was just starting clears requests made before it.
  const ended = await waitForEnd(runId, { pollMs: 500, timeoutMs, onLive: () => requestStop(runId) })
  if (!ended) return commandError(flags, `run not found: ${runId}`)
  const { snapshot, timedOut } = ended
  if (timedOut) return commandError(flags, `run ${runId} has not ended after ${timeoutMs / 1000}s (${snapshot.status}); the request stands. A run started by a build without \`stop\` never sees it`)
  const left = await releaseLeftInstaboxes(runId)
  if (left.length > 0) return commandError(flags, `run ${runId} has ended (${snapshot.status}), but not every instabox is released yet; its reaper goes on: ${left.join("; ")}`)
  writeStatus(snapshot, flags)
}

async function cmdOtelExport(flags: Flags): Promise<void> {
  const runId = (flags._ as string[])[1]
  if (!runId) return commandError(flags, "usage: omegacode otel-export <runId> [--endpoint <url|->]")
  if (!isValidRunId(runId)) return commandError(flags, `invalid runId: ${runId}`)
  const endpoint = str(flags.endpoint) ?? "-"
  const payload = projectRunToOtlp(runId)
  if (endpoint === "-") {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n")
    return
  }
  try {
    new URL(endpoint)
  } catch {
    throw new UsageError(`--endpoint must be a URL or -, got "${endpoint}"`)
  }
  await postOtlpTraces(endpoint, payload)
}

function isTerminalStatus(status: RunStatusSnapshot["status"]): boolean {
  return hasResult(status) || status === "failed" || status === "interrupted" || status === "stale"
}

/** The workflow ran to its end and returned a result, with or without all of its agents. */
function hasResult(status: RunStatusSnapshot["status"]): boolean {
  return status === "completed" || status === "incomplete"
}

/** A run that lost agents but has its result: neither the success of 0 nor the missing result of 1. */
const INCOMPLETE_EXIT_CODE = 3

function setRunExitCode(run: { status: RunStatusSnapshot["status"]; agentCounts: AgentCounts }): void {
  if (!hasResult(run.status)) process.exitCode = 1
  else {
    if (run.status === "incomplete") process.exitCode = INCOMPLETE_EXIT_CODE
    failWhenNoAgentSucceeded(run.agentCounts)
  }
}

type RunFailures = Pick<RunOutcome, "runId" | "agentCounts" | "refused" | "lost" | "error"> & { status: RunStatusSnapshot["status"] }

/** Names the agents that failed. */
function warnFailedAgents(run: RunFailures): void {
  warnRefusedAgents(run)
  if (run.lost.length === 0) return
  process.stderr.write(`warning: ${describeLost(run.lost)}\n`)
  if (run.status !== "incomplete") return
  process.stderr.write(`Unless the workflow handled the failure, their results are null. Rerun only them: repeat the original omegacode run command, including its --args or --args-file and provider flags, with --resume ${run.runId}\n`)
}

/** Calls that never started. A resume refuses them again until what the reason names is fixed. */
function warnRefusedAgents(run: RunFailures): void {
  if (run.refused.length === 0) return
  const line = describeRefusals(run.refused)
  // A run in which none started says so in its own error.
  if (!run.error?.includes(line)) process.stderr.write(`warning: ${line}. Fix the cause before you resume the run\n`)
}

function failedCount({ agentCounts, refused }: Pick<RunFailures, "agentCounts" | "refused">): string {
  return `${agentCounts.failed} failed${refused.length > 0 ? ` (${refused.length} refused before starting)` : ""}`
}

/**
 * A run whose every agent failed delivered no work, yet its workflow can still complete because
 * parallel and pipeline turn agent failures into null. There is no result worth reading then,
 * so run and wait exit 1; an incomplete run with at least one finished agent exits 3.
 */
function failWhenNoAgentSucceeded(counts: AgentCounts): void {
  if (counts.done > 0 || counts.failed === 0) return
  process.stderr.write(`error: all ${counts.failed} agent(s) failed and none finished; treating the run as failed\n`)
  process.exitCode = 1
}

function writeStatus(snapshot: RunStatusSnapshot, flags: Flags): void {
  warnFailedAgents(snapshot)
  if (flags.json === true) {
    process.stdout.write(JSON.stringify(snapshot, null, 2) + "\n")
    return
  }
  process.stdout.write(`${snapshot.runId}  ${snapshot.status}\n`)
  process.stdout.write(`agents: ${snapshot.agentCounts.done} done, ${failedCount(snapshot)}, ${snapshot.agentCounts.unfinished} unfinished${snapshot.agentCounts.skipped > 0 ? `, ${snapshot.agentCounts.skipped} skipped` : ""}\n`)
  process.stdout.write(`runDir: ${snapshot.runDir}\n`)
  if (snapshot.workflowFile) process.stdout.write(`workflow: ${snapshot.workflowFile}\n`)
  if (snapshot.error) process.stdout.write(`error: ${snapshot.error}\n`)
}

function commandError(flags: Flags, message: string): void {
  if (flags.json === true) process.stdout.write(JSON.stringify({ error: message }, null, 2) + "\n")
  else process.stderr.write(message + "\n")
  process.exitCode = 1
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function cmdValidate(flags: Flags): Promise<void> {
  const file = (flags._ as string[])[1]
  if (!file) {
    console.error("usage: omegacode validate <file.workflow.js | name>")
    process.exitCode = 1
    return
  }
  const absFile = resolveFileOrName(file)
  const { meta, body } = parseWorkflow(readFileSync(absFile, "utf8"))
  compileWorkflowBody(body, absFile)
  console.log(`ok: "${meta.name}" — ${meta.description}`)
  if (meta.phases) console.log("phases: " + meta.phases.map((p) => p.title).join(" → "))
}

/**
 * Resolve a `run`/`validate` positional that is either a file path or a registry name. An
 * existing path always wins. An arg that LOOKS like a path (separator, or a .js suffix) but
 * doesn't exist is an error — it must not silently fall through to a registry lookup, which
 * would run some same-named workflow instead of the file the user meant.
 */
function resolveFileOrName(arg: string): string {
  const abs = resolve(arg)
  if (existsSync(abs)) return abs
  if (arg.includes("/") || arg.includes(sep) || arg.endsWith(".js")) {
    throw new UsageError(`workflow file not found: ${arg}`)
  }
  return resolveWorkflowName(arg)
}

async function cmdWorkflows(flags: Flags): Promise<void> {
  const entries = listWorkflows()
  if (flags.json === true) {
    process.stdout.write(JSON.stringify(entries, null, 2) + "\n")
    return
  }
  if (entries.length === 0) {
    console.log("(no saved workflows — use `omegacode save <file>` to add one)")
    return
  }
  const width = Math.max(...entries.map((e) => e.name.length))
  for (const e of entries) {
    console.log(`${e.name.padEnd(width)}  ${`[${e.tier}]`.padEnd(9)}  ${e.description}`)
  }
}

async function cmdSave(flags: Flags): Promise<void> {
  const file = (flags._ as string[])[1]
  if (!file) {
    console.error("usage: omegacode save <file.workflow.js> [--project] [--force]")
    process.exitCode = 1
    return
  }
  const absFile = resolve(file)
  if (!existsSync(absFile)) throw new UsageError(`file not found: ${file}`)

  // Parse to validate the workflow AND to get its name — the registry resolves by meta.name,
  // so meta.name IS the saved name (there is deliberately no --name flag: a filename-only
  // rename would not change what `omegacode run <name>` matches).
  const { meta } = parseWorkflow(readFileSync(absFile, "utf8"))
  const name = meta.name
  if (name.includes("/") || name.includes("\\") || name.includes("..") || name.startsWith(".") || name.includes("\0")) {
    throw new UsageError(`meta.name is not a safe filename: "${name}"`)
  }

  const useProject = flags.project === true
  const destDir = useProject ? join(process.cwd(), ".omegacode", "workflows") : join(dataRoot(), "workflows")
  const dest = join(destDir, name + ".workflow.js")
  if (existsSync(dest) && flags.force !== true) {
    throw new UsageError(`${useProject ? "project" : "user"} workflow "${name}" already exists at ${dest} — use --force to overwrite`)
  }
  mkdirSync(destDir, { recursive: true })
  copyFileSync(absFile, dest)
  console.log(`saved "${name}" → ${dest}`)
}

async function cmdDoctor(): Promise<void> {
  const { execFileSync } = await import("node:child_process")
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { versionAtLeast } = await import("./worker/subprocess-jsonl.js")
  const { OPENCODE_MIN_VERSION } = await import("./worker/opencode.js")
  const { PI_MIN_VERSION } = await import("./worker/pi.js")
  const { MUSE_MIN_VERSION } = await import("./worker/muse.js")
  const { GROK_MIN_VERSION } = await import("./worker/grok.js")
  const { ANTIGRAVITY_MIN_VERSION } = await import("./worker/antigravity-acp.js")
  const { isAntigravityProfileSignedIn, listAntigravityProfiles, sanitizeAntigravitySpawnEnv } = await import("./worker/antigravity-profiles.js")

  const check = (bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): string => {
    try {
      return (
        execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: opts.env, cwd: opts.cwd, timeout: 10_000 })
          .trim()
          .split("\n")[0] ?? "ok"
      )
    } catch {
      return "NOT FOUND"
    }
  }
  // Flag below-minimum versions: the workers refuse them at runtime (provider_outdated), so the
  // doctor row should say so up front rather than let the first paid run discover it.
  const withMin = (out: string, min: string, hint: string): string => {
    if (out === "NOT FOUND" || versionAtLeast(out, min)) return out
    return `${out} — OUTDATED (< ${min}); ${hint}`
  }

  // Doctor must resolve binaries the same way the runtime does (env overrides), or it reports
  // NOT FOUND for a binary the factory would happily spawn.
  const codexBin = process.env.CODEX_BIN ?? "codex"
  const opencodeBin = process.env.OPENCODE_BIN ?? "opencode"
  const piBin = process.env.PI_BIN ?? "pi"
  const museBin = process.env.MUSE_BIN ?? "muse"
  const grokBin = process.env.GROK_BIN ?? "grok"
  const agyBin = process.env.AGY_BIN ?? "agy"

  // pi probes run isolated (scratch agent dir, neutral cwd): old binaries wrote lock files and a
  // repo-local .pi even on --version, and 0.79.1 is not confirmed clean.
  const piScratch = mkdtempSync(join(tmpdir(), "omegacode-doctor-pi-"))
  let piOut: string
  try {
    piOut = check(piBin, ["--version"], { env: { ...process.env, PI_CODING_AGENT_DIR: piScratch }, cwd: tmpdir() })
  } finally {
    rmSync(piScratch, { recursive: true, force: true })
  }

  const agyOut = withMin(
    check(agyBin, ["--version"], { env: { ...sanitizeAntigravitySpawnEnv(process.env), AGY_CLI_DISABLE_AUTO_UPDATE: "1" } }),
    ANTIGRAVITY_MIN_VERSION,
    "upgrade the Antigravity CLI (agy)",
  )
  const agyProfiles = listAntigravityProfiles().map((p) =>
    isAntigravityProfileSignedIn(p) ? p.label : `${p.label} [unsigned]`,
  )

  console.log("omegacode doctor")
  console.log(`  fake worker     : ok`)
  console.log(`  codex           : ${check(codexBin, ["--version"])}`)
  console.log(`  claude-code     : ${check("claude", ["--version"])}`)
  console.log(`  opencode        : ${withMin(check(opencodeBin, ["--version"]), OPENCODE_MIN_VERSION, "upgrade the opencode CLI")}`)
  console.log(`  pi              : ${withMin(piOut, PI_MIN_VERSION, "bun add -g @earendil-works/pi-coding-agent")}`)
  console.log(`  grok            : ${withMin(check(grokBin, ["--version"]), GROK_MIN_VERSION, "upgrade the grok CLI")}`)
  console.log(`  muse            : ${withMin(check(museBin, ["--version"]), MUSE_MIN_VERSION, "upgrade the Muse CLI")}`)
  console.log(`  acp-cursor      : ${check(process.env.CURSOR_AGENT_BIN ?? "cursor-agent", ["--version"])}`)
  console.log(`  acp-antigravity : ${agyOut} (profiles: ${agyProfiles.join(", ")})`)
  console.log(`  data dir        : ${dataRoot()}`)
}

/**
 * The single source of truth for the skill + guide: skill/SKILL.md and skill/references/, resolved relative to
 * the CLI — true both from source (src/cli.ts → repo/skill) and the build (dist/cli.js →
 * package/skill). `install-skill` and `guide` both read it through here.
 */
function readSkill(): string {
  const src = join(skillDir(), "SKILL.md")
  if (!existsSync(src)) throw new Error(`skill source not found at ${src}`)
  return readFileSync(src, "utf8")
}

function skillDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "skill")
}

async function cmdGuide(): Promise<void> {
  // Print the authoring guide: the skill body, minus the YAML frontmatter, and the skill's reference files.
  const references = join(skillDir(), "references")
  process.stdout.write([
    readSkill().replace(/^---\n[\s\S]*?\n---\n+/, ""),
    ...readdirSync(references).sort().map((name) => readFileSync(join(references, name), "utf8")),
  ].join("\n"))
}

async function cmdInstallSkill(flags: Flags): Promise<void> {
  const wantClaude = flags.claude === true
  const wantAgents = flags.agents === true
  const both = !wantClaude && !wantAgents // default: install to both
  const targets: string[] = []
  if (both || wantClaude) targets.push(join(homedir(), ".claude", "skills"))
  if (both || wantAgents) targets.push(join(homedir(), ".agents", "skills"))
  for (const base of targets) {
    try {
      console.log(linkSkill(skillDir(), join(base, "omegacode")))
    } catch (err) {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
      process.exitCode = 1
    }
  }
}

/**
 * Make `dest` a link to the package's skill directory, so refreshing the package refreshes the
 * skill. An existing link is repointed. An existing directory is replaced only when it holds nothing
 * but omegacode's own SKILL.md (the copy earlier versions wrote) or nothing at all; anything else is
 * refused, so no hand-added file is lost. The source SKILL.md is read first, so a broken install
 * throws before `dest` moves; the old entry is then staged aside by rename and deleted only after
 * the new link verifies, so any failure in between renames it back byte-for-byte.
 */
export function linkSkill(source: string, dest: string): string {
  const sourceSkill = join(source, "SKILL.md")
  let sourceStat: Stats
  try {
    sourceStat = lstatSync(sourceSkill)
  } catch {
    throw new Error(`skill source not found at ${sourceSkill}`)
  }
  if (!sourceStat.isFile()) throw new Error(`skill source is not a file at ${sourceSkill}`)
  readFileSync(sourceSkill, "utf8") // prove it readable, as the copy this replaces did; the link serves it
  const target = realpathSync(source)
  const existing = lstatOrUndefined(dest)
  if (existing?.isSymbolicLink() && resolvesTo(dest, target) && isFileAt(join(dest, "SKILL.md"))) {
    return `skill already linked → ${dest} → ${target}`
  }
  if (existing && !existing.isSymbolicLink()) {
    const skill = join(dest, "SKILL.md")
    const entries = existing.isDirectory() ? readdirSync(dest) : []
    // An empty directory holds nothing to lose; a lone SKILL.md must be omegacode's own copy.
    const ownCopy = existing.isDirectory() && (entries.length === 0 ||
      (entries.length === 1 && entries[0] === "SKILL.md" && lstatSync(skill).isFile() && isOmegacodeSkill(readFileSync(skill, "utf8"))))
    if (!ownCopy) {
      throw new Error(`refusing to replace ${dest}: it holds more than omegacode's own SKILL.md; move its other contents and rerun install-skill`)
    }
  }
  let staged: string | undefined
  if (existing) {
    staged = `${dest}.replaced-by-install-skill`
    if (lstatOrUndefined(staged)) {
      throw new Error(`refusing to replace ${dest}: ${staged} already exists (an interrupted install-skill may have left it); inspect it, move it away, and rerun`)
    }
    renameSync(dest, staged)
  } else {
    mkdirSync(dirname(dest), { recursive: true })
  }
  try {
    symlinkSync(target, dest, DIR_LINK)
    if (!resolvesTo(dest, target) || !isFileAt(join(dest, "SKILL.md"))) {
      throw new Error(`linked ${dest} → ${target}, but the link does not resolve to the package's SKILL.md`)
    }
  } catch (err) {
    try { unlinkSync(dest) } catch { /* the link may never have been created */ }
    if (staged) renameSync(staged, dest)
    throw err
  }
  if (staged) rmSync(staged, { recursive: true, force: true })
  return `linked skill → ${dest} → ${target}`
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
}

function isFileAt(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

// A junction needs no privilege on Windows; POSIX ignores the type.
const DIR_LINK = process.platform === "win32" ? "junction" : "dir"

function resolvesTo(path: string, target: string): boolean {
  try {
    return realpathSync(path) === target
  } catch {
    return false
  }
}

function isOmegacodeSkill(text: string): boolean {
  // Both delimiters must be complete lines, so a hand-written `---notes` never reads as frontmatter.
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  return frontmatter !== null && /^name:[ \t]*omegacode[ \t]*$/m.test(frontmatter[1]!)
}

function printHelp(): void {
  console.log(`omegacode — run JS workflow files that orchestrate coding agents

A workflow is a .js file: \`export const meta = {...}\` then a body using the injected
DSL — agent() / parallel() / pipeline() / phase() / log() / now() / random() / budget / args / models.
Each agent() spawns a real provider agent; choose the provider per call or inherit the run default.

Usage:
  omegacode run <file.workflow.js | name> [options]   Run a workflow (by path or saved name)
      --args '<json>' | --args-file <f>    input exposed as the \`args\` global
      --provider ${PROVIDER_IDS.join("|")}   default provider (per-agent opts override)
      --model <m>                          default model (id or models.<family>) — set together with --provider (both or neither)
      --effort <e>  --sandbox read-only|workspace-write|danger-full-access
      --cwd <dir>  --concurrency <N>       working dir; max concurrent agents (default ${DEFAULTS.concurrency}); on a BB
                                           machine each waits while memory is short
      --agent-timeout-ms <N>               per-agent wall-clock limit (default ${DEFAULTS.agentTimeoutMs}; 0 disables)
      --budget <N>                         output-token ceiling (enables budget.*)
      Codex workers start with MCP servers and plugins disabled. Enable per agent with
      codexMcpServers: ["server-name"] or codexPlugins: ["plugin-id@marketplace"].
      --codex-thread-start-concurrency <N> cap simultaneous thread initialization, not model turns (default 16)
      --instabox-max <N> --instabox-ttl <30m|1h|3600s>   allow up to N instabox-N machines (thread VMs this
                                           run creates and deletes); both required, TTL at most 24h
      --instabox-project <id>              BB project for those VMs (default: \`bb status\` project)
                                           size per VM: meta.instaboxSizes, e.g. { "instabox-2": "large" }
                                           (small|default|large|xlarge; none = project default; xlarge Team-only)
      --resume <runId>                     replay completed agents (same file & args), re-run unfinished
      --fake                               run with a fake worker (no real agents)
      --json                               print {runId,status,agents,url,result,error} as JSON (viewer still starts)
      --detach                             launch in the background; with --json print immediate launch JSON
      --start-json                         print {"type":"run.started",runId,runDir,url} on stderr at launch
      --open                               also open the browser to this run
      --no-serve                           don't auto-start the viewer

  By default \`run\` auto-starts the viewer (if not already up) and prints the run's URL
  (with --json the URL is in the JSON \`url\` field and the \`view:\` line is suppressed).
  Foreground \`run --json\` prints terminal JSON after completion. Detached \`run --detach --json\`
  prints launch JSON (on resume, after the new attempt starts); use \`wait --json\` for terminal detached JSON.
  Codex workers use a fresh stdio app-server per OmegaCode run.

  omegacode serve [--port 4123] [--host h] [--idle-shutdown]   Live read-only web viewer of all runs
  omegacode status <runId> [--json]             Read native status from events.jsonl + heartbeat
  omegacode wait <runId> [--json] [--poll-ms N] [--timeout-ms N] [--stale-debounce-ms N]   Wait for a terminal native status
  omegacode skip <runId> <label|index> [--json]   End one agent of a live run; its agent() returns null, the rest go on
  omegacode stop <runId> [--json] [--timeout-ms N]   End a run: abort its agents, keep their work, release its instaboxes; returns once it is over
  omegacode otel-export <runId> [--endpoint <url|->]   Export OTLP/HTTP JSON (default: stdout)
  omegacode runs [--prune --keep <N>] [--prune-stale]   List runs (--prune old, --prune-stale dead)
  omegacode workflows [--json]                  List saved/named workflows (project, user, builtin)
  omegacode save <file.workflow.js> [--project] [--force]   Save a workflow under its meta.name
  omegacode validate <file.workflow.js | name>  Check meta and compile the body without running
  omegacode capabilities [--json]               Report integration support without provider/auth probes
  omegacode doctor                              Check provider availability, versions, and data dir
  omegacode guide                               Print the full authoring guide (the skill and its references)
  omegacode install-skill [--claude] [--agents] Link agent skill dirs to this package's authoring skill

Named workflows resolve by meta.name across three tiers (highest first): project
(.omegacode/workflows/ from cwd up to the repo root), user (~/.omegacode/workflows/), and the
package built-ins. \`run\`/\`validate\` accept a bare name — anything with a path separator or
.js suffix is treated as a file path. Workflows read their parameters from --args:
  omegacode run deep-research --args '"<question>"'
  omegacode run code-review [--args '{"target": "<ref|path>", "level": "high|xhigh|max"}']

Runs persist to ~/.omegacode/runs/<id>/. The guide and the install-skill skill are both
the package's skill/ directory — run \`omegacode guide\` to read it.`)
}

/**
 * Decide whether an error is an expected, user-facing message (print clean) vs. an internal bug
 * (print the stack). Classify by typed error class — not by matching the prose of `.message`,
 * which silently regressed every time a message was reworded.
 */
export function isUserFacingError(err: unknown): boolean {
  if (
    err instanceof UsageError ||
    err instanceof WorkflowSyntaxError ||
    err instanceof WorkflowNotFoundError ||
    err instanceof WorkflowError ||
    err instanceof AgentError ||
    err instanceof AgentInterrupted ||
    err instanceof JournalNotFoundError ||
    err instanceof ResumePreconditionError ||
    err instanceof MachineError
  ) {
    return true
  }
  // The determinism lint is the one user-facing message still thrown as a bare Error (from run.ts,
  // which this subsystem doesn't own). Match its stable prefix until it gets its own error class.
  return err instanceof Error && err.message.startsWith("determinism lint failed:")
}

/**
 * Are we the CLI entrypoint (vs. imported as a module, e.g. from tests)? npm installs `bin`
 * entries as SYMLINKS, and Node realpath-resolves the entry module — so import.meta.url is the
 * real dist/cli.js while argv[1] keeps the symlink path. A plain path comparison never matches
 * there, turning the installed CLI into a silent no-op; compare against the realpath of argv[1].
 */
function invokedDirectly(): boolean {
  const argv1 = process.argv[1]
  if (argv1 === undefined) return false
  const self = fileURLToPath(import.meta.url)
  if (self === resolve(argv1)) return true // direct invocation (also covers --preserve-symlinks-main)
  try {
    return self === realpathSync(argv1)
  } catch {
    return false // argv[1] isn't on disk — definitely not this module
  }
}

// Only run main() when invoked as the CLI entrypoint — importing this module must not start the program.
if (invokedDirectly()) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err)
    // Expected user errors (usage / lint / syntax / provider) print clean; unexpected print the stack.
    console.error(isUserFacingError(err) || !(err instanceof Error) ? msg : (err.stack ?? msg))
    process.exitCode = 1
  })
}
