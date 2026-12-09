import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import type { AgentSpec, Effort } from "../src/dsl/types.js"
import { AntigravityAcpWorker, evaluatePermissionDecision, sandboxToMode } from "../src/worker/antigravity-acp.ts"
import {
  antigravityHeadroom,
  antigravityProfileEnv,
  listAntigravityProfiles,
  orderAntigravityProfiles,
  parseAntigravityUsage,
  syncAntigravityGeminiDir,
} from "../src/worker/antigravity-profiles.ts"
import { AgentError, AgentInterrupted, type WorkerProgress } from "../src/worker/index.ts"

const posixOnly = { skip: process.platform === "win32" }
const bin = fileURLToPath(new URL("./fixtures/antigravity-acp/agy.cjs", import.meta.url))
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const register = fileURLToPath(new URL("./register.mjs", import.meta.url))
const exec = promisify(execFile)

function makeUsage(geminiRemaining: number, otherRemaining = 1) {
  return {
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: geminiRemaining, reset_time: "2026-12-15T00:00:00Z" },
              { id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: 1, reset_time: "2026-12-09T05:00:00Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly", window: "weekly", remaining_fraction: otherRemaining, reset_time: "2026-12-15T00:00:00Z" },
            ],
          },
        ],
      },
    },
  }
}

function setup(
  t: TestContext,
  opts: {
    extraProfiles?: Array<{ label: string; signedIn?: boolean }>
    env?: Record<string, string>
    requestTimeoutMs?: number
    promptTimeoutMs?: number
    backgroundTimeoutMs?: number
    profile?: string
  } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-agy-fixture-")))
  const home = join(dir, "home")
  const dataDir = join(dir, "omega-data")
  const workspace = join(dir, "workspace")
  const logFile = join(dir, "agy-log.jsonl")
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true })
  mkdirSync(join(home, ".gemini", "config"), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(home, ".gemini", "antigravity-cli", "profile.txt"), "default\n")
  writeFileSync(join(home, ".gemini", "config", "skills.json"), JSON.stringify({ entries: [] }))

  for (const extra of opts.extraProfiles ?? []) {
    const cliDir = join(home, ".gemini-profiles", extra.label, ".gemini", "antigravity-cli")
    mkdirSync(cliDir, { recursive: true })
    writeFileSync(join(cliDir, "profile.txt"), `${extra.label}\n`)
    if (extra.signedIn !== false) {
      writeFileSync(join(cliDir, "antigravity-oauth-token"), `token-${extra.label}`)
    }
  }

  const savedEnv = new Map<string, string | undefined>()
  const setEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  setEnv("FAKE_AGY_LOG", logFile)
  for (const key of [
    "FAKE_AGY_SCENARIO",
    "FAKE_AGY_PERM_PROBES",
    "FAKE_AGY_AUTH_FAIL_PROFILE",
    "FAKE_AGY_QUOTA_FAIL_PROFILE",
    "FAKE_AGY_SOFT_QUOTA_PROFILE",
    "FAKE_AGY_USAGE_MAP",
    "FAKE_AGY_USAGE_LOG",
    "FAKE_AGY_DROP_MODE",
    "FAKE_AGY_LEGACY_WIRE",
    "FAKE_AGY_NO_SYSTEM_PROMPT",
    "FAKE_AGY_BG_STATUS",
    "ANTIGRAVITY_PROFILE",
  ]) {
    setEnv(key, undefined)
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) setEnv(k, v)

  const worker = new AntigravityAcpWorker({
    bin,
    homeDir: home,
    dataDir,
    profile: opts.profile,
    requestTimeoutMs: opts.requestTimeoutMs ?? 3000,
    promptTimeoutMs: opts.promptTimeoutMs ?? 3000,
    backgroundTimeoutMs: opts.backgroundTimeoutMs ?? 3000,
    killGraceMs: 50,
  })

  t.after(async () => {
    try {
      await worker.shutdown()
      rmSync(dir, { recursive: true, force: true })
    } finally {
      for (const [k, v] of savedEnv) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  const spec: AgentSpec = {
    cwd: workspace,
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    effort: "medium",
    sandbox: "read-only",
    approval: "never",
    prompt: "Inspect the fixture",
  }

  const logs = () => existsSync(logFile)
    ? readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>)
    : []

  return { dir, home, dataDir, workspace, worker, spec, logs, setEnv }
}

test("routing-table models, efforts, pinned variants, and legacy wire map strictly without silent downgrade", posixOnly, async (t) => {
  const { worker, spec, logs } = setup(t)
  const ctx = { signal: new AbortController().signal, onProgress() {} }

  for (const [model, effort, expected] of [
    ["gemini-4-neon", "xhigh", "ok:gemini-4-neon:xhigh:default:default"],
    ["gemini-4-hydrogen", "low", "ok:gemini-4-hydrogen:low:default:default"],
    ["gemini-4-carbon", "high", "ok:gemini-4-carbon:high:default:default"],
    ["gemini-pro-orchestrator-neon", "medium", "ok:gemini-pro-orchestrator-neon:none:default:default"],
    ["gemini-pro-orchestrator-neon", undefined, "ok:gemini-pro-orchestrator-neon:none:default:default"],
    ["gemini-4-neon-low", undefined, "ok:gemini-4-neon:low:default:default"],
    ["gemini-4-neon", undefined, "ok:gemini-4-neon:high:default:default"],
  ] as Array<[string, Effort | undefined, string]>) {
    const out = await worker.runAgent({ ...spec, model, effort }, ctx)
    assert.equal(out.text, expected)
  }

  for (const launch of logs().filter((e) => e.type === "launch")) {
    assert.equal(launch.disableAutoUpdate, "1")
    assert.equal(launch.argv.includes("--dangerously-skip-permissions"), false)
  }

  for (const bad of [
    { model: "gemini-4-carbon", effort: "xhigh" as Effort },
    { model: "gemini-4-hydrogen", effort: undefined },
    { model: "gemini-4-neon-high", effort: "low" as Effort },
    { model: "gemini-4-neon", effort: "max" as Effort },
    { model: "gemini-4-neon", effort: "ultra" as Effort },
    { model: "gemini-4-neon", effort: "none" as Effort },
    { model: "gemini-unknown", effort: "medium" as Effort },
  ]) {
    await assert.rejects(worker.runAgent({ ...spec, ...bad }, ctx), { code: "invalid_config" })
  }

  // Legacy wire (models + session/set_model + session/set_mode when configOptions is absent)
  const legacy = setup(t, { env: { FAKE_AGY_LEGACY_WIRE: "1" } })
  const legacyRes = await legacy.worker.runAgent({ ...legacy.spec, model: "gemini-4-hydrogen", effort: "xhigh" }, ctx)
  assert.equal(legacyRes.text, "ok:gemini-4-hydrogen-xhigh:xhigh:default:default")
})

test("CLI capabilities includes acp-antigravity and pre-spawn guards fail before spawning", posixOnly, async (t) => {
  const { dir, workspace, worker, spec, logs } = setup(t)
  const cliArgs = ["--import", register, cli]
  const { stdout: caps } = await exec(process.execPath, [...cliArgs, "capabilities", "--json"], {
    cwd: workspace,
    env: { ...process.env, OMEGACODE_HOME: join(dir, "cli-home"), AGY_BIN: bin },
    timeout: 15_000,
  })
  assert.ok(JSON.parse(caps).providers.includes("acp-antigravity"))

  const ctx = { signal: new AbortController().signal, onProgress() {} }
  await assert.rejects(worker.runAgent({ ...spec, approval: "on-request" }, ctx), { code: "unsupported_option" })
  await assert.rejects(worker.runAgent({ ...spec, serviceTier: "fast" }, ctx), { code: "unsupported_option" })
  await assert.rejects(worker.runAgent({ ...spec, maxTurns: 3 }, ctx), { code: "unsupported_option" })
  await assert.rejects(worker.runAgent({ ...spec, model: "" }, ctx), { code: "invalid_config" })
  await assert.rejects(worker.runAgent({ ...spec, schema: { $ref: "#/missing" } }, ctx), { code: "invalid_schema" })
  assert.deepEqual(logs(), [])
})

test("strict sandbox & mode mapping: read-only fails closed, auto allowed only under danger-full-access", posixOnly, async (t) => {
  assert.equal(sandboxToMode("read-only"), "default")
  assert.equal(sandboxToMode("workspace-write"), "accept-edits")
  assert.equal(sandboxToMode("danger-full-access"), "auto")

  const ctx = { signal: new AbortController().signal, onProgress() {} }
  const { dir, workspace, worker, spec, setEnv } = setup(t, { env: { FAKE_AGY_SCENARIO: "permissions" } })
  const outside = join(dir, "outside.txt")
  const inside = join(workspace, "inside.txt")
  writeFileSync(outside, "secret")
  writeFileSync(inside, "ok")
  const symlinkEscape = join(workspace, "escape-link")
  symlinkSync(dir, symlinkEscape)

  const probes = [
    { id: "edit", toolCall: { kind: "edit", rawInput: { TargetFile: inside } } },
    { id: "delete", toolCall: { kind: "delete", rawInput: { Path: inside } } },
    { id: "move", toolCall: { kind: "move", rawInput: { TargetFile: inside } } },
    { id: "fetch", toolCall: { kind: "fetch", rawInput: { Url: "https://example.com" } } },
    { id: "unknown", toolCall: { kind: "other", rawInput: {} } },
    { id: "exec-ro", toolCall: { kind: "execute", rawInput: { CommandLine: "git status && ls -la" } } },
    { id: "exec-mut", toolCall: { kind: "execute", rawInput: { CommandLine: "touch evil.txt" } } },
    { id: "exec-cwd-out", toolCall: { kind: "execute", rawInput: { CommandLine: "ls", Cwd: dir } } },
    { id: "read-in", toolCall: { kind: "read", rawInput: { AbsolutePath: inside } } },
    { id: "read-out", toolCall: { kind: "read", rawInput: { AbsolutePath: outside } } },
    { id: "read-sym-out", toolCall: { kind: "read", rawInput: { AbsolutePath: join(symlinkEscape, "outside.txt") } } },
    { id: "read-empty", toolCall: { kind: "read", rawInput: {} } },
    { id: "search-in", toolCall: { kind: "search", locations: [{ path: workspace }] } },
    { id: "search-empty", toolCall: { kind: "search", rawInput: {} } },
  ]
  setEnv("FAKE_AGY_PERM_PROBES", JSON.stringify(probes))

  const ro = JSON.parse((await worker.runAgent({ ...spec, sandbox: "read-only" }, ctx)).text) as {
    mode: string
    outcomes: Array<{ id: string; outcome: { outcome: string; optionId: string } }>
  }
  assert.equal(ro.mode, "default")
  const outcomeById = (res: typeof ro) => Object.fromEntries(res.outcomes.map((o) => [o.id, o.outcome.optionId]))
  assert.deepEqual(outcomeById(ro), {
    edit: "do-not-run",
    delete: "do-not-run",
    move: "do-not-run",
    fetch: "do-not-run",
    unknown: "do-not-run",
    "exec-ro": "allow-once",
    "exec-mut": "do-not-run",
    "exec-cwd-out": "do-not-run",
    "read-in": "allow-once",
    "read-out": "do-not-run",
    "read-sym-out": "do-not-run",
    "read-empty": "do-not-run",
    "search-in": "allow-once",
    "search-empty": "do-not-run",
  })

  // workspace-write maps to accept-edits (never auto) and enforces cwd containment incl. symlinks
  const wsProbes = [
    { id: "edit-in", toolCall: { kind: "edit", rawInput: { TargetFile: join(workspace, "sub", "new.txt") } } },
    { id: "edit-out", toolCall: { kind: "edit", rawInput: { TargetFile: outside } } },
    { id: "edit-sym", toolCall: { kind: "edit", rawInput: { TargetFile: join(symlinkEscape, "evil.txt") } } },
    { id: "exec-in", toolCall: { kind: "execute", rawInput: { CommandLine: "echo hi > local.txt" } } },
    { id: "exec-out", toolCall: { kind: "execute", rawInput: { CommandLine: `echo hi > ${outside}` } } },
    { id: "fetch", toolCall: { kind: "fetch", rawInput: {} } },
  ]
  setEnv("FAKE_AGY_PERM_PROBES", JSON.stringify(wsProbes))
  const ws = JSON.parse((await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)).text) as typeof ro
  assert.equal(ws.mode, "accept-edits")
  assert.deepEqual(outcomeById(ws), {
    "edit-in": "allow-once",
    "edit-out": "do-not-run",
    "edit-sym": "do-not-run",
    "exec-in": "allow-once",
    "exec-out": "do-not-run",
    fetch: "do-not-run",
  })

  // danger-full-access maps to auto and picks allow_once (never allow_always)
  const full = JSON.parse((await worker.runAgent({ ...spec, sandbox: "danger-full-access" }, ctx)).text) as typeof ro
  assert.equal(full.mode, "auto")
  assert.equal(Object.values(outcomeById(full)).every((v) => v === "allow-once"), true)
  assert.equal(evaluatePermissionDecision("read-only", workspace, { kind: "edit" }), "reject_once")

  // Fails closed before prompting if session drops requested mode
  setEnv("FAKE_AGY_SCENARIO", undefined)
  setEnv("FAKE_AGY_DROP_MODE", "1")
  await assert.rejects(worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx), { code: "invalid_config" })
})

test("stable per-profile --gemini-dir holds across runs, preserves non-credential dirs, and isolates antigravity-cli", posixOnly, async (t) => {
  const { home, dataDir, worker, spec, logs } = setup(t)
  const ctx = { signal: new AbortController().signal, onProgress() {} }

  await worker.runAgent(spec, ctx)
  const overlayDir = join(dataDir, "gemini-dirs-v1", "default")
  assert.equal(logs()[0].geminiDir, overlayDir)
  assert.equal(lstatSync(join(overlayDir, "antigravity-cli")).isSymbolicLink(), true)
  assert.equal(readlinkSync(join(overlayDir, "antigravity-cli")), join(home, ".gemini", "antigravity-cli"))

  // Real non-credential directory created inside overlay survives source collision
  mkdirSync(join(overlayDir, "history"), { recursive: true })
  writeFileSync(join(overlayDir, "history", "entry.txt"), "keep")
  mkdirSync(join(home, ".gemini", "history"), { recursive: true })

  // Stale crash leftovers > 60s old are pruned
  const staleTmp = join(overlayDir, "config", ".skills.json.00000000-0000-0000-0000-000000000000.tmp")
  writeFileSync(staleTmp, "stale")
  const past = new Date(Date.now() - 120_000)
  utimesSync(staleTmp, past, past)

  await worker.runAgent(spec, ctx)
  const launches = logs().filter((e) => e.type === "launch")
  assert.equal(launches.length, 2)
  assert.equal(launches[1].geminiDir, overlayDir)
  assert.equal(lstatSync(join(overlayDir, "history")).isDirectory(), true)
  assert.equal(readFileSync(join(overlayDir, "history", "entry.txt"), "utf8"), "keep")
  assert.equal(existsSync(staleTmp), false)

  // Extra profile never falls back to host ~/.gemini; default falls back if antigravity-cli is shadowed
  const profiles = listAntigravityProfiles(home)
  assert.deepEqual(profiles.map((p) => p.label), ["default"])
  const badOverlay = join(dataDir, "gemini-dirs-v1", "default")
  rmSync(join(badOverlay, "antigravity-cli"))
  mkdirSync(join(badOverlay, "antigravity-cli"), { recursive: true })
  writeFileSync(join(badOverlay, "antigravity-cli", "stale"), "x")
  assert.equal(syncAntigravityGeminiDir(profiles[0]!, { dataDir, sourceDir: join(home, ".gemini") }), undefined)

  const extra = { label: "secondary", home: join(home, ".gemini-profiles", "secondary"), geminiDir: join(home, ".gemini-profiles", "secondary", ".gemini"), fileTokens: true }
  const extraOverlay = join(dataDir, "gemini-dirs-v1", "secondary")
  mkdirSync(join(extraOverlay, "antigravity-cli"), { recursive: true })
  writeFileSync(join(extraOverlay, "antigravity-cli", "blocker"), "x")
  assert.throws(() => syncAntigravityGeminiDir(extra, { dataDir, sourceDir: join(home, ".gemini") }))
})

test("multi-profile /usage selection, probe deduplication, and runtime quota/auth fallback", posixOnly, async (t) => {
  const usageLog = join(tmpdir(), `omega-agy-usage-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`)
  const { home, dataDir, worker, spec, logs, setEnv } = setup(t, {
    extraProfiles: [
      { label: "secondary", signedIn: true },
      { label: "unsigned", signedIn: false },
    ],
  })
  t.after(() => rmSync(usageLog, { force: true }))
  setEnv("FAKE_AGY_USAGE_LOG", usageLog)

  // Signed-out profile is filtered out without spawning agy --print /usage
  const listed = listAntigravityProfiles(home)
  assert.deepEqual(listed.map((p) => p.label), ["default", "secondary", "unsigned"])
  assert.deepEqual(antigravityProfileEnv(listed[1]!, "session"), {
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
  })
  assert.deepEqual(antigravityProfileEnv(listed[1]!, "cli"), {
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    HOME: listed[1]!.home,
  })

  // default is at 99.8% used (0.2% remaining <= 1% threshold); secondary has 90% remaining -> picks secondary
  setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [home]: makeUsage(0.002),
    [listed[1]!.home]: makeUsage(0.9),
  }))

  const ctx = { signal: new AbortController().signal, onProgress() {} }
  const parallelOut = await Promise.all([
    worker.runAgent(spec, ctx),
    worker.runAgent(spec, ctx),
  ])
  assert.deepEqual(parallelOut.map((r) => r.text), [
    "ok:gemini-4-neon:medium:default:secondary",
    "ok:gemini-4-neon:medium:default:secondary",
  ])
  const launchEvents = logs().filter((e) => e.type === "launch")
  assert.equal(launchEvents.every((l) => l.home === homedir() && l.home !== listed[1]!.home && l.fileTokenStorage === "true"), true)
  assert.equal(launchEvents.every((l) => l.geminiDir === join(dataDir, "gemini-dirs-v1", "secondary")), true)

  // Deduplication: concurrent fan-out probed each signed-in profile at most once (never 'unsigned')
  const usageCalls = readFileSync(usageLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.equal(usageCalls.length, 2)
  assert.deepEqual(usageCalls.map((c) => c.home).sort(), [listed[1]!.home, home].sort())
  assert.equal(usageCalls.some((c) => c.home.includes("unsigned")), false)

  // Runtime quota fallback: secondary fails with 429 RESOURCE_EXHAUSTED -> falls back to default
  const fb = setup(t, {
    extraProfiles: [{ label: "secondary", signedIn: true }],
    env: {
      FAKE_AGY_USAGE_MAP: JSON.stringify({
        [home]: makeUsage(0.5),
        [join(home, ".gemini-profiles", "secondary")]: makeUsage(0.9),
      }),
      FAKE_AGY_QUOTA_FAIL_PROFILE: "secondary",
    },
  })
  const resFb = await fb.worker.runAgent(fb.spec, ctx)
  assert.equal(resFb.text, "ok:gemini-4-neon:medium:default:default")

  // Runtime auth fallback: default fails auth -> falls back to secondary
  const authFb = setup(t, {
    extraProfiles: [{ label: "secondary", signedIn: true }],
    env: {
      FAKE_AGY_USAGE_MAP: JSON.stringify({
        [home]: makeUsage(0.95),
        [join(home, ".gemini-profiles", "secondary")]: makeUsage(0.5),
      }),
      FAKE_AGY_AUTH_FAIL_PROFILE: "default",
    },
  })
  const resAuthFb = await authFb.worker.runAgent(authFb.spec, ctx)
  assert.equal(resAuthFb.text, "ok:gemini-4-neon:medium:default:secondary")

  // Both profiles fail auth -> rejects cleanly without leaking stderr diagnostics
  const authAll = setup(t, { env: { FAKE_AGY_SCENARIO: "auth-new" } })
  await assert.rejects(authAll.worker.runAgent(authAll.spec, ctx), (err: unknown) =>
    err instanceof AgentError && err.code === "auth_required" && !err.message.includes("private-secret-diagnostic"),
  )

  // Usage parser & headroom sanity checks
  const parsedOk = parseAntigravityUsage(makeUsage(0.75, 0.2))
  assert.equal(antigravityHeadroom(parsedOk, "gemini-4-neon"), 75)
  assert.equal(antigravityHeadroom(parsedOk, "claude-opus-5-5"), 20)
  assert.equal(parseAntigravityUsage({ status: "AUTH_REQUIRED" }).status, "unauthenticated")
  assert.deepEqual(
    orderAntigravityProfiles(listed.slice(0, 2), new Map([["default", 0.2], ["secondary", 80]])).map((p) => p.label),
    ["secondary", "default"],
  )
})

test("background commands past end_turn are tracked until completion and continued cleanly (BB PR #9116)", posixOnly, async (t) => {
  const { worker, spec, logs } = setup(t, { env: { FAKE_AGY_SCENARIO: "background" } })
  const events: WorkerProgress[] = []
  const res = await worker.runAgent({
    ...spec,
    schema: { type: "object", properties: { continued: { const: true } }, required: ["continued"] },
  }, {
    signal: new AbortController().signal,
    onProgress: (e) => events.push(e),
  })
  assert.deepEqual(res.structured, { continued: true, model: "gemini-4-neon", mode: "default", profileToken: "default" })
  const prompts = logs().filter((e) => e.method === "session/prompt")
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].params.prompt[0].text, /Background command\(s\) finished/)
  const toolResults = events.filter((e) => e.kind === "tool-result")
  assert.equal(toolResults.length, 1)
  assert.deepEqual(toolResults[0], { kind: "tool-result", id: "bg_1", name: "sleep 5 && echo done", output: "bg_1:completed", isError: false })

  // Failed/cancelled late background update also emits matching isError tool-result before continuing
  const bgFail = setup(t, { env: { FAKE_AGY_SCENARIO: "background", FAKE_AGY_BG_STATUS: "failed" } })
  const failEvents: WorkerProgress[] = []
  await bgFail.worker.runAgent(bgFail.spec, { signal: new AbortController().signal, onProgress: (e) => failEvents.push(e) })
  assert.equal(failEvents.find((e) => e.kind === "tool-result")?.isError, true)

  // Cancelled or max_tokens turn drains open calls without waiting on background
  for (const scenario of ["stop-cancelled", "stop-max-tokens"]) {
    const s = setup(t, { env: { FAKE_AGY_SCENARIO: scenario } })
    const sEvents: WorkerProgress[] = []
    await assert.rejects(s.worker.runAgent(s.spec, { signal: new AbortController().signal, onProgress: (e) => sEvents.push(e) }), {
      code: "turn_incomplete",
    })
    assert.equal(sEvents.filter((e) => e.kind === "tool-result").length, 1)
    assert.equal(sEvents.find((e) => e.kind === "tool-result")?.isError, true)
  }

  // Initial tool_call arriving already in a terminal status closes immediately without waiting as background
  const fast = setup(t, { env: { FAKE_AGY_SCENARIO: "single-terminal-tool" } })
  const fastEvents: WorkerProgress[] = []
  const fastRes = await fast.worker.runAgent(fast.spec, {
    signal: new AbortController().signal,
    onProgress: (e) => fastEvents.push(e),
  })
  assert.equal(fastRes.text, "ok:gemini-4-neon:medium:default:default")
  assert.equal(fast.logs().filter((e) => e.method === "session/prompt").length, 1)
  assert.deepEqual(fastEvents.find((e) => e.kind === "tool-result"), {
    kind: "tool-result",
    id: "fast_1",
    name: "Read package.json",
    output: "fast-done",
    isError: false,
  })
})

test("systemPrompt.append uses _meta when advertised, falls back to prompt, and timeout/abort reap child", posixOnly, async (t) => {
  const ctx = { signal: new AbortController().signal, onProgress() {} }

  const withAppend = setup(t)
  await withAppend.worker.runAgent({ ...withAppend.spec, instructions: "SYS_META_INSTR" }, ctx)
  const sessionNew = withAppend.logs().find((e) => e.method === "session/new")
  assert.equal(sessionNew.params._meta.antigravity.systemPrompt.append, "SYS_META_INSTR")
  const firstPrompt = withAppend.logs().find((e) => e.method === "session/prompt").params.prompt[0].text
  assert.equal(firstPrompt.includes("SYS_META_INSTR"), false)

  const noAppend = setup(t, { env: { FAKE_AGY_NO_SYSTEM_PROMPT: "1" } })
  await noAppend.worker.runAgent({ ...noAppend.spec, instructions: "PROMPT_INSTR" }, ctx)
  const noMetaNew = noAppend.logs().find((e) => e.method === "session/new")
  assert.equal(noMetaNew.params._meta, undefined)
  const fallbackPrompt = noAppend.logs().find((e) => e.method === "session/prompt").params.prompt[0].text
  assert.match(fallbackPrompt, /PROMPT_INSTR/)

  // Timeout cancels and kills process
  const timed = setup(t, { env: { FAKE_AGY_SCENARIO: "timeout" }, promptTimeoutMs: 250 })
  await assert.rejects(timed.worker.runAgent(timed.spec, ctx), { code: "request_timeout" })
  const timedLogs = timed.logs()
  assert.equal(timedLogs.some((e) => e.method === "session/cancel"), true)
  const pid = timedLogs.find((e) => e.type === "launch").pid
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })

  // User abort interrupts turn
  const aborted = setup(t, { env: { FAKE_AGY_SCENARIO: "cancel" } })
  const ac = new AbortController()
  await assert.rejects(aborted.worker.runAgent(aborted.spec, {
    signal: ac.signal,
    onProgress: (e) => { if (e.kind === "reasoning") ac.abort() },
  }), AgentInterrupted)
  assert.equal(aborted.logs().some((e) => e.method === "session/cancel"), true)
})

test("handles real agy 1.5.27 /usage buckets without reset_time, soft quota fallback, and env sanitization", posixOnly, async (t) => {
  // Real agy 1.5.27 omits reset_time on 100%-remaining 3p buckets and on disabled 5h buckets
  const parsedDefault = parseAntigravityUsage({
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-12T21:58:54Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", disabled: true, remaining_fraction: 0.99 },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  })
  assert.equal(parsedDefault.status, "ok")
  if (parsedDefault.status === "ok") {
    assert.equal(parsedDefault.windows.find((w) => w.id === "3p-weekly")?.resetsAt, undefined)
  }
  assert.equal(antigravityHeadroom(parsedDefault, "gemini-4-neon"), 0)
  assert.equal(antigravityHeadroom(parsedDefault, "claude-opus-5-5"), 100)

  const parsedSecondary = parseAntigravityUsage({
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9136, reset_time: "2026-12-15T23:32:33Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.744, reset_time: "2026-12-09T04:32:33Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  })
  assert.equal(parsedSecondary.status, "ok")
  assert.equal(Math.round((antigravityHeadroom(parsedSecondary, "gemini-4-neon") ?? 0) * 10), 744)

  // Present invalid reset_time values are still rejected
  assert.equal(parseAntigravityUsage({
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [{ name: "Gemini Models", buckets: [{ id: "g", name: "W", window: "weekly", remaining_fraction: 0.5, reset_time: "" }] }],
      },
    },
  }).status, "error")

  // Plain-text soft quota exhaustion banner triggers profile fallback to default
  const ctx = { signal: new AbortController().signal, onProgress() {} }
  const softFb = setup(t, {
    extraProfiles: [{ label: "secondary", signedIn: true }],
  })
  softFb.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [softFb.home]: makeUsage(0.5),
    [join(softFb.home, ".gemini-profiles", "secondary")]: makeUsage(0.9),
  }))
  softFb.setEnv("FAKE_AGY_SOFT_QUOTA_PROFILE", "secondary")
  const softRes = await softFb.worker.runAgent(softFb.spec, ctx)
  assert.equal(softRes.text, "ok:gemini-4-neon:medium:default:default")

  // Non-empty reasoning + token usage prevents false-positive soft quota rejection on quoted banner text
  const noFalsePos = setup(t, { env: { FAKE_AGY_SCENARIO: "quota-text-after-reasoning" } })
  const normalRes = await noFalsePos.worker.runAgent(noFalsePos.spec, ctx)
  assert.equal(normalRes.status, "completed")
  assert.equal(normalRes.text, "⚠ Individual quota reached.")

  // Nested Antigravity / BB env vars are stripped from /usage probes and ACP sessions
  const usageLog = join(tmpdir(), `omega-agy-sanitize-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`)
  const san = setup(t, { extraProfiles: [{ label: "secondary", signedIn: true }] })
  t.after(() => rmSync(usageLog, { force: true }))
  const secHome = join(san.home, ".gemini-profiles", "secondary")
  san.setEnv("FAKE_AGY_USAGE_LOG", usageLog)
  san.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [san.home]: makeUsage(0.95),
    [secHome]: makeUsage(0.1),
  }))
  san.setEnv("ANTIGRAVITY_APP_DATA_DIR", "/tmp/parent-app-data")
  san.setEnv("ANTIGRAVITY_BB_AUTO_MODE", "allowed")
  san.setEnv("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "true")
  san.setEnv("GEMINI_HOME", "/tmp/parent-gemini-home")
  san.setEnv("BB_TEST_VAR", "leak")

  const sanRes = await san.worker.runAgent(san.spec, ctx)
  assert.equal(sanRes.text, "ok:gemini-4-neon:medium:default:default")

  const launch = san.logs().find((e) => e.type === "launch")
  assert.equal(launch.antigravityAppDataDir, null)
  assert.equal(launch.antigravityAutoMode, null)
  assert.equal(launch.bbVar, null)
  assert.equal(launch.fileTokenStorage, null)
  assert.equal(launch.geminiHome, join(san.home, ".gemini"))

  const usageCalls = readFileSync(usageLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.equal(usageCalls.length, 2)
  for (const call of usageCalls) {
    assert.equal(call.antigravityAppDataDir, null)
    assert.equal(call.antigravityAutoMode, null)
    assert.equal(call.bbVar, null)
    assert.equal(call.geminiHome, null)
  }
  const defCall = usageCalls.find((c) => c.home === san.home)
  const secCall = usageCalls.find((c) => c.home === secHome)
  assert.equal(defCall?.fileTokens, null)
  assert.equal(secCall?.fileTokens, "true")
})
