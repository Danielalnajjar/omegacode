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
import { DEFAULTS, type AgentSpec, type Effort } from "../src/dsl/types.js"
import { Journal } from "../src/runtime/journal.ts"
import { Runtime } from "../src/runtime/primitives.ts"
import { AntigravityAcpWorker, evaluatePermissionDecision, sandboxToMode } from "../src/worker/antigravity-acp.ts"
import {
  antigravityHeadroom,
  antigravityProfileEnv,
  COMFORTABLE_HEADROOM_PERCENT,
  listAntigravityProfiles,
  orderAntigravityProfiles,
  parseAntigravityUsage,
  syncAntigravityGeminiDir,
} from "../src/worker/antigravity-profiles.ts"
import { AgentError, AgentInterrupted, type WorkerProgress } from "../src/worker/index.ts"
import { setTestEnv } from "./test-env.ts"

const posixOnly = { skip: process.platform === "win32" }
const SETUP_ENV_BASELINES = new WeakMap<TestContext, Map<string, string | undefined>>()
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

  let savedEnv = SETUP_ENV_BASELINES.get(t)
  if (!savedEnv) {
    savedEnv = new Map<string, string | undefined>()
    SETUP_ENV_BASELINES.set(t, savedEnv)
    const baseline = savedEnv
    t.after(() => {
      for (const [k, v] of baseline) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })
  }
  const setEnv = (key: string, value: string | undefined) => {
    if (!savedEnv!.has(key)) savedEnv!.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  setEnv("FAKE_AGY_LOG", logFile)
  for (const key of [
    "FAKE_AGY_VERSION",
    "FAKE_AGY_SCENARIO",
    "FAKE_AGY_PERM_PROBES",
    "FAKE_AGY_AUTH_FAIL_PROFILE",
    "FAKE_AGY_QUOTA_FAIL_PROFILE",
    "FAKE_AGY_EDIT_PROFILE",
    "FAKE_AGY_RATE_LIMIT_PROFILE",
    "FAKE_AGY_SOFT_QUOTA_PROFILE",
    "FAKE_AGY_USAGE_MAP",
    "FAKE_AGY_USAGE_LOG",
    "FAKE_AGY_USAGE_DELAY_MS",
    "FAKE_AGY_DROP_MODE",
    "FAKE_AGY_DROP_LEGACY_MODEL",
    "FAKE_AGY_DROP_LEGACY_MODE",
    "FAKE_AGY_LEGACY_WIRE",
    "FAKE_AGY_NO_SYSTEM_PROMPT",
    "FAKE_AGY_BG_STATUS",
    "FAKE_AGY_BG_EXIT",
    "FAKE_AGY_BG_HANG",
    "FAKE_AGY_BG_DUP_AND_PERM",
    "FAKE_AGY_BG_LOOP",
    "FAKE_AGY_REFUSAL_PATH",
    "FAKE_AGY_REFUSAL_LOOP",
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
    await worker.shutdown()
    rmSync(dir, { recursive: true, force: true })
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
    { model: "gemini-pro-orchestrator-neon", effort: "low" as Effort },
    { model: "gemini-pro-orchestrator-neon", effort: "high" as Effort },
    { model: "gemini-pro-orchestrator-neon", effort: "xhigh" as Effort },
    { model: "gemini-4-neon", effort: "max" as Effort },
    { model: "gemini-4-neon", effort: "ultra" as Effort },
    { model: "gemini-4-neon", effort: "persistent" as Effort },
    { model: "gemini-4-neon", effort: "none" as Effort },
    { model: "gemini-unknown", effort: "medium" as Effort },
  ]) {
    await assert.rejects(worker.runAgent({ ...spec, ...bad }, ctx), { code: "invalid_config" })
  }

  // Legacy wire (models + session/set_model + session/set_mode when configOptions is absent)
  const legacy = setup(t, { env: { FAKE_AGY_LEGACY_WIRE: "1" } })
  const legacyRes = await legacy.worker.runAgent({ ...legacy.spec, model: "gemini-4-hydrogen", effort: "xhigh" }, ctx)
  assert.equal(legacyRes.text, "ok:gemini-4-hydrogen-xhigh:xhigh:default:default")
  legacy.setEnv("FAKE_AGY_DROP_LEGACY_MODEL", "1")
  await assert.rejects(legacy.worker.runAgent({ ...legacy.spec, model: "gemini-4-hydrogen", effort: "low" }, ctx), { code: "invalid_config" })
  legacy.setEnv("FAKE_AGY_DROP_LEGACY_MODEL", undefined)
  legacy.setEnv("FAKE_AGY_DROP_LEGACY_MODE", "1")
  await assert.rejects(legacy.worker.runAgent({ ...legacy.spec, sandbox: "workspace-write" }, ctx), { code: "invalid_config" })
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

  // Runtime enforces minimum agy version (provider_outdated) before spawning ACP sessions
  const outdated = setup(t, { env: { FAKE_AGY_VERSION: "1.5.12" } })
  await assert.rejects(outdated.worker.runAgent(outdated.spec, ctx), { code: "provider_outdated" })
  assert.equal(outdated.logs().length, 0)
  const okMin = setup(t, { env: { FAKE_AGY_VERSION: "1.5.13" } })
  assert.equal((await okMin.worker.runAgent(okMin.spec, ctx)).text, "ok:gemini-4-neon:medium:default:default")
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
    { id: "exec-ro", toolCall: { kind: "execute", rawInput: { CommandLine: "ls -la" } } },
    { id: "exec-git-default", toolCall: { kind: "execute", rawInput: { CommandLine: "git status" } } },
    { id: "exec-cat-out", toolCall: { kind: "execute", rawInput: { CommandLine: `cat ${outside}` } } },
    { id: "exec-cd-out", toolCall: { kind: "execute", rawInput: { CommandLine: `cd ${dir} && ls` } } },
    { id: "exec-mut", toolCall: { kind: "execute", rawInput: { CommandLine: "touch evil.txt" } } },
    { id: "exec-cwd-out", toolCall: { kind: "execute", rawInput: { CommandLine: "ls", Cwd: dir } } },
    { id: "read-in", toolCall: { kind: "read", rawInput: { AbsolutePath: inside } } },
    { id: "read-out", toolCall: { kind: "read", rawInput: { AbsolutePath: outside } } },
    { id: "read-tilde", toolCall: { kind: "read", rawInput: { AbsolutePath: "~/.ssh/id_rsa" } } },
    { id: "read-home-var", toolCall: { kind: "read", rawInput: { AbsolutePath: "$HOME/.ssh/id_rsa" } } },
    { id: "read-sym-out", toolCall: { kind: "read", rawInput: { AbsolutePath: join(symlinkEscape, "outside.txt") } } },
    { id: "read-empty", toolCall: { kind: "read", rawInput: {} } },
    { id: "search-in", toolCall: { kind: "search", locations: [{ path: workspace }] } },
    { id: "search-out-arr", toolCall: { kind: "search", rawInput: { Paths: [inside, outside] } } },
    { id: "search-empty", toolCall: { kind: "search", rawInput: {} } },
  ]
  setEnv("FAKE_AGY_PERM_PROBES", JSON.stringify(probes))

  const ro = JSON.parse((await worker.runAgent({ ...spec, sandbox: "read-only" }, ctx)).text) as {
    mode: string
    outcomes: Array<{ id: string; outcome: { outcome: string; optionId?: string } }>
  }
  assert.equal(ro.mode, "default")
  const outcomeById = (res: typeof ro) => Object.fromEntries(res.outcomes.map((o) => [o.id, o.outcome.optionId ?? o.outcome.outcome]))
  assert.deepEqual(outcomeById(ro), {
    edit: "do-not-run",
    delete: "do-not-run",
    move: "do-not-run",
    fetch: "do-not-run",
    unknown: "do-not-run",
    "exec-ro": "allow-once",
    "exec-git-default": "do-not-run",
    "exec-cat-out": "do-not-run",
    "exec-cd-out": "do-not-run",
    "exec-mut": "do-not-run",
    "exec-cwd-out": "do-not-run",
    "read-in": "allow-once",
    "read-out": "do-not-run",
    "read-tilde": "do-not-run",
    "read-home-var": "do-not-run",
    "read-sym-out": "do-not-run",
    "read-empty": "do-not-run",
    "search-in": "allow-once",
    "search-out-arr": "do-not-run",
    "search-empty": "do-not-run",
  })

  // workspace-write maps to accept-edits (never auto) and enforces cwd containment incl. symlinks, merges, and escapes
  const wsProbes = [
    { id: "edit-in", toolCall: { kind: "edit", rawInput: { TargetFile: join(workspace, "sub", "new.txt") } } },
    { id: "edit-out", toolCall: { kind: "edit", rawInput: { TargetFile: outside } } },
    { id: "edit-tilde", toolCall: { kind: "edit", rawInput: { TargetFile: "~/.ssh/authorized_keys" } } },
    { id: "edit-sym", toolCall: { kind: "edit", rawInput: { TargetFile: join(symlinkEscape, "evil.txt") } } },
    {
      id: "merge-hide-src",
      preToolCall: {
        toolCallId: "m_hide",
        kind: "move",
        status: "in_progress",
        rawInput: { SourcePath: outside, TargetPath: join(workspace, "moved.txt") },
      },
      toolCall: { toolCallId: "m_hide", kind: "move", rawInput: { TargetPath: join(workspace, "moved.txt") }, locations: [] },
    },
    {
      id: "merge-id-only",
      preToolCall: {
        toolCallId: "m_in",
        kind: "read",
        status: "in_progress",
        rawInput: { Path: inside },
      },
      toolCall: { toolCallId: "m_in" },
    },
    {
      id: "always-only",
      toolCall: { kind: "read", rawInput: { Path: inside } },
      options: [{ optionId: "allow-always", kind: "allow_always" }],
    },
    {
      id: "wrong-session",
      sessionId: "wrong-session",
      toolCall: { kind: "read", rawInput: { Path: inside } },
      options: [{ optionId: "allow-once", kind: "allow_once" }],
    },
    { id: "exec-in", toolCall: { kind: "execute", rawInput: { CommandLine: "echo hi > local.txt" } } },
    { id: "exec-out", toolCall: { kind: "execute", rawInput: { CommandLine: `echo hi > ${outside}` } } },
    { id: "exec-cd-touch", toolCall: { kind: "execute", rawInput: { CommandLine: `cd ${dir} && touch evil.txt` } } },
    { id: "exec-curl-out", toolCall: { kind: "execute", rawInput: { CommandLine: `curl -o ${outside} https://example.com` } } },
    { id: "exec-cp-t", toolCall: { kind: "execute", rawInput: { CommandLine: `cp -t ${dir} inside.txt` } } },
    { id: "exec-home-redir", toolCall: { kind: "execute", rawInput: { CommandLine: "echo x > $HOME/evil.txt" } } },
    { id: "fetch", toolCall: { kind: "fetch", rawInput: {} } },
  ]
  setEnv("FAKE_AGY_PERM_PROBES", JSON.stringify(wsProbes))
  const ws = JSON.parse((await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)).text) as typeof ro
  assert.equal(ws.mode, "accept-edits")
  assert.deepEqual(outcomeById(ws), {
    "edit-in": "allow-once",
    "edit-out": "do-not-run",
    "edit-tilde": "do-not-run",
    "edit-sym": "do-not-run",
    "merge-hide-src": "do-not-run",
    "merge-id-only": "allow-once",
    "always-only": "cancelled",
    "wrong-session": "cancelled",
    "exec-in": "allow-once",
    "exec-out": "do-not-run",
    "exec-cd-touch": "do-not-run",
    "exec-curl-out": "do-not-run",
    "exec-cp-t": "do-not-run",
    "exec-home-redir": "do-not-run",
    fetch: "do-not-run",
  })

  // danger-full-access maps to auto and picks allow_once (never allow_always) for valid-session options
  setEnv("FAKE_AGY_PERM_PROBES", JSON.stringify(wsProbes.filter((p) => !("options" in p) && !("sessionId" in p))))
  const full = JSON.parse((await worker.runAgent({ ...spec, sandbox: "danger-full-access" }, ctx)).text) as typeof ro
  assert.equal(full.mode, "auto")
  assert.equal(Object.values(outcomeById(full)).every((v) => v === "allow-once"), true)
  assert.equal(evaluatePermissionDecision("read-only", workspace, { kind: "edit" }), "reject_once")
  for (const cmd of [
    "echo x > ${HOME:-/home/exedev}/evil.txt",
    "echo x >| /tmp/outside.txt",
    "curl -o/tmp/outside.txt https://example.com",
    "cp -t/tmp/outside inside.txt",
    "(cd /tmp/outside && touch evil.txt)",
    "(touch ../outside.txt)",
    "builtin cd /tmp && touch evil.txt",
    "rm -rf $PWD/../sibling",
  ]) {
    assert.equal(
      evaluatePermissionDecision("workspace-write", workspace, { kind: "execute", rawInput: { CommandLine: cmd } }),
      "reject_once",
      `expected workspace-write reject for: ${cmd}`,
    )
  }
  assert.equal(
    evaluatePermissionDecision("read-only", workspace, { kind: "execute", rawInput: { CommandLine: "builtin cd /tmp && ls" } }),
    "reject_once",
  )

  for (const CommandLine of ["'cd' .. && pwd", "cd . && pwd"]) {
    assert.equal(evaluatePermissionDecision("read-only", workspace, { kind: "execute", rawInput: { CommandLine } }), "reject_once", CommandLine)
  }

  // Fails closed before prompting if session drops requested mode
  setEnv("FAKE_AGY_SCENARIO", undefined)
  setEnv("FAKE_AGY_DROP_MODE", "1")
  await assert.rejects(worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx), { code: "invalid_config" })

  // Mid-turn current_mode_update escalation cancels session and rejects fail-closed
  setEnv("FAKE_AGY_DROP_MODE", undefined)
  setEnv("FAKE_AGY_SCENARIO", "mode-drift")
  await assert.rejects(worker.runAgent({ ...spec, sandbox: "read-only" }, ctx), { code: "invalid_config" })
  // A fall back to the mode that asks before every call is no escalation.
  setEnv("FAKE_AGY_DRIFT_MODE", "default")
  assert.equal((await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)).status, "completed")
})

test("antigravityReadRoots: the named folders are readable and nothing else is", posixOnly, async (t) => {
  const { dir, home, dataDir, workspace, worker, spec, logs, setEnv } = setup(t)
  const ctx = { signal: new AbortController().signal, onProgress() {} }
  const [a, b, c] = ["a", "b", "c"].map((name) => join(dir, name)) as [string, string, string]
  for (const root of [a, b, c]) {
    mkdirSync(root)
    writeFileSync(join(root, "note.txt"), root)
  }
  symlinkSync(c, join(a, "linkdir"))
  symlinkSync(join(c, "note.txt"), join(a, "linkfile"))
  const brief = join(dir, "brief.md")
  writeFileSync(brief, "brief")
  const roots = [workspace, a, b, brief]
  const decide = (toolCall: Record<string, unknown>, allow?: ReadonlySet<"git" | "web">) =>
    evaluatePermissionDecision("read-only", workspace, toolCall, undefined, roots, allow)
  const read = (Path: string) => decide({ kind: "read", rawInput: { Path } })
  const run = (CommandLine: string, Cwd?: string, allow?: ReadonlySet<"git" | "web">) =>
    decide({ kind: "execute", rawInput: { CommandLine, ...(Cwd ? { Cwd } : {}) } }, allow)

  // Default read-only (no readRoots passed) confines to [cwd] and blocks outside reads and cat.
  assert.equal(evaluatePermissionDecision("read-only", workspace, { kind: "read", rawInput: { Path: join(workspace, "ok.txt") } }), "allow_once")
  assert.equal(evaluatePermissionDecision("read-only", workspace, { kind: "read", rawInput: { Path: join(c, "note.txt") } }), "reject_once")
  assert.equal(evaluatePermissionDecision("read-only", workspace, { kind: "execute", rawInput: { CommandLine: `cat ${c}/note.txt` } }), "reject_once")

  for (const path of [join(a, "note.txt"), join(b, "note.txt"), brief, "new.txt", "../a/note.txt"]) assert.equal(read(path), "allow_once", path)
  for (const path of [
    `${a}/linkdir/../c/note.txt`, `${a}/linkdir/../b/../c/note.txt`, `${a}/linkdir/../note.txt`, join(c, "note.txt"), join(a, "linkfile"), join(a, "linkdir", "note.txt"), join(a, "..", "c", "note.txt"), "../c/note.txt", dir, "/etc/hostname",
    `file://${c}/note.txt`, "~/.ssh/id_rsa",
  ]) assert.equal(read(path), "reject_once", path)

  for (const [command, cwd] of [
    [`cat ${a}/note.txt ${b}/note.txt ${brief}`], ["cat note.txt | head -n 5", a], ["ls -la", b], [`rg -n "foo|bar" ${a} | sort | uniq -c`],
    [`find ${a} -name '*.txt'`], [`grep -rn --include='*.txt' note ${a}`], [`cat ../b/note.txt`, a],
  ] as const) assert.equal(run(command, cwd), "allow_once", command)
  for (const [command, cwd] of [
    [`cat ${c}/note.txt`], ["ls", c], ["ls", dir], ["cat ../c/note.txt", a], [`cat ${a}/linkfile`], ["cat linkdir/note.txt", a], [`ls ${a}/linkdir`],
    ["cat *", a], ["cat */note.txt", a], ["cat ~/.ssh/id_rsa"], ["cat $HOME/x"], [`cat < ${c}/note.txt`], [`grep -R note ${a}`], [`grep -nR note ${a}`],
    [`grep --dereference-recursive note ${a}`], [`rg -L note ${a}`], [`rg --follow note ${a}`], [`find -L ${a}`], [`find ${a} -follow`], [`fd -L note ${a}`],
    [`ls -L ${a}`], [`grep -f${c}/note.txt x`, a], [`grep -nf../c/note.txt x`, a], [`rg --file=${c}/note.txt x`, a], [`wc --files0-from=note.txt`, a],
    [`cat ${a}/linkdir/../secret.txt`], ["cat linkdir/../note.txt", a], ["ls", `${a}/linkdir/..`], ["ls", "~"], ["ls", "$HOME"],
    [`grep -rS note ${a}`], [`grep -r -S note ${a}`], [`fd -C ${a}/sub note ../c`], [`fd --base-directory=${a} note`],
    [`cd ${c} && ls`], [`git -C ${c} log`], ["git log"], ["gh pr list"], [`jq . ${a}/note.txt`], [`diff -r ${a} ${b}`], ["touch x", a],
    [`cat ${a}/note.txt; cat ${c}/note.txt`], [`cat ${a}/note.txt > ${a}/copy`],
  ] as const) assert.equal(run(command, cwd), "reject_once", command)

  // Explicit "git" opening allows read-only git in-repo while still blocking outside paths and repo redirects.
  const withGit = new Set<"git" | "web">(["git"])
  for (const [command, cwd] of [
    ["git status"], ["git status --untracked-files=all"], ["git diff HEAD"], ["git diff origin/main...HEAD -- src/a.ts"],
    ["git show 4f7cd06:src/worker/antigravity-acp.ts"], ["git log -n 5 --oneline"], ["git diff -C HEAD~1..HEAD"],
    ["git --no-pager diff HEAD | head -n 5"], ["git merge-base origin/main HEAD"],
  ] as const) assert.equal(run(command, cwd, withGit), "allow_once", `git allow: ${command}`)
  for (const [command, cwd] of [
    [`git -C ${c} log`], [`git -C ${a} diff ../c`], [`git --git-dir=${c}/.git log`], [`git --work-tree=${c} status`],
    [`git diff /dev/null ${c}/note.txt`], [`git diff --no-index ${a}/note.txt ${b}/note.txt`], [`git diff --no-ind ${a}/note.txt ${b}/note.txt`],
    [`git diff -- ${c}/note.txt`], [`git grep -f ${c}/note.txt note`], [`git grep --file=${c}/note.txt note`],
    ["git grep --untracked note"], [`git diff ${a}/linkfile`], ["git -c core.pager=cat log"], ["git checkout ."],
    [`git diff HEAD; cat ${c}/note.txt`],
  ] as const) assert.equal(run(command, cwd, withGit), "reject_once", `git reject: ${command}`)

  // Explicit "web" opening allows search_web and HTTP(S) fetch while blocking local paths and file:// URLs.
  const withWeb = new Set<"git" | "web">(["web"])
  for (const toolCall of [
    { kind: "search", name: "search_web", title: "\"x\" on Web", rawInput: { query: "x" } },
    { kind: "search", title: "\"x\" on Web", rawInput: { query: "x" } },
    { kind: "fetch", rawInput: { Url: "https://example.com" } },
    { kind: "fetch", rawInput: { url: "http://example.com" } },
  ]) assert.equal(decide(toolCall, withWeb), "allow_once", JSON.stringify(toolCall))
  for (const toolCall of [
    { kind: "search", rawInput: {} },
    { kind: "search", name: "grep_search", rawInput: { query: "x" } },
    { kind: "search", title: "\"x\" on Web", rawInput: { query: "x", SearchPath: c } },
    { kind: "fetch", rawInput: { Url: `file://${c}/note.txt` } },
    { kind: "fetch", rawInput: { Url: "https://example.com", Path: c } },
    { kind: "fetch", rawInput: {} },
  ]) assert.equal(decide(toolCall, withWeb), "reject_once", JSON.stringify(toolCall))

  for (const toolCall of [
    { kind: "search", title: "\"x\" on Web", rawInput: { query: "x" } }, { kind: "fetch", rawInput: { Url: "https://example.com" } },
    { kind: "edit", rawInput: { TargetFile: join(a, "note.txt") } }, { kind: "other", title: "Run invoke_subagent", rawInput: { Prompt: "x" } },
    { kind: "execute", rawInput: {} }, { kind: "execute", rawInput: { CommandLine: "ls", Cwd: a, cwd: c } }, { kind: "read", rawInput: {} },
  ]) assert.equal(decide(toolCall), "reject_once", JSON.stringify(toolCall))
  assert.equal(decide({ kind: "other", title: "Run update_steps", rawInput: { steps: [] } }), "allow_once")

  // agy is launched with a hook file of its own that makes it ask for every call; the user's stays untouched.
  const userHooks = join(home, ".gemini", "config", "hooks.json")
  writeFileSync(userHooks, "{}")
  const scoped = { ...spec, antigravityReadRoots: [a, b] }
  setEnv("FAKE_AGY_SCENARIO", "refusal-ends-turn")
  setEnv("FAKE_AGY_REFUSAL_PATH", join(c, "note.txt"))
  assert.equal((await worker.runAgent(scoped, ctx)).text, "answered on turn 2")
  const overlay = join(dataDir, "gemini-dirs-ask-v1", "default")
  assert.equal(logs()[0]!.geminiDir, overlay)
  const hooks = join(overlay, "config", "hooks.json")
  assert.equal(lstatSync(hooks).isFile(), true)
  assert.match(readFileSync(hooks, "utf8"), /force_ask/)
  assert.equal(readFileSync(userHooks, "utf8"), "{}")
  const prompts = logs().filter((entry) => entry.method === "session/prompt").map((entry) => entry.params.prompt[0].text as string)
  assert.equal(prompts.length, 2)
  assert.match(prompts[1]!, /^A call was refused/)
  assert.ok(prompts[1]!.includes(b))

  // An agent that may write is refused outside its cwd in the same way, and goes on in the same way.
  assert.equal((await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)).text, "answered on turn 2")

  setEnv("FAKE_AGY_REFUSAL_LOOP", "until-last")
  assert.equal((await worker.runAgent(scoped, ctx)).text, "answered without the call")
  setEnv("FAKE_AGY_REFUSAL_LOOP", "1")
  await assert.rejects(worker.runAgent(scoped, ctx), { code: "turn_incomplete" })

  // agy ends a turn that failed as if it had completed; its error is no answer.
  setEnv("FAKE_AGY_SCENARIO", "failed-turn")
  setEnv("FAKE_AGY_FAILED_TURN", "⚠ UNAVAILABLE (code 503): The service is currently unavailable.")
  await assert.rejects(worker.runAgent(spec, ctx), (err: AgentError) => err.code === "rate_limited" && /503/.test(err.message))
  setEnv("FAKE_AGY_FAILED_TURN", "⚠ INVALID_ARGUMENT (code 400): bad request")
  await assert.rejects(worker.runAgent(spec, ctx), { code: "provider_error", retryable: false })

  // The hook fails open: a call that completes without having asked ends every read-only run (default included).
  setEnv("FAKE_AGY_SCENARIO", "single-terminal-tool")
  await assert.rejects(worker.runAgent(scoped, ctx), /without asking/)
  await assert.rejects(worker.runAgent(spec, ctx), /without asking/)
  assert.match((await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)).text, /^ok:/)

  await assert.rejects(worker.runAgent({ ...spec, antigravityReadRoots: [join(dir, "missing")] }, ctx), { code: "invalid_config" })
  await assert.rejects(worker.runAgent({ ...spec, sandbox: "workspace-write", antigravityAllow: ["git"] }, ctx), { code: "unsupported_option" })
})

test("stable per-profile --gemini-dir holds across runs, preserves non-credential dirs, and isolates antigravity-cli", posixOnly, async (t) => {
  const { home, dataDir, worker, spec, logs } = setup(t)
  const ctx = { signal: new AbortController().signal, onProgress() {} }

  await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)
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

  await worker.runAgent({ ...spec, sandbox: "workspace-write" }, ctx)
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
  assert.equal(launchEvents.every((l) => l.geminiDir === join(dataDir, "gemini-dirs-ask-v1", "secondary")), true)

  // Deduplication: concurrent fan-out probed each signed-in profile at most once (never 'unsigned')
  const usageCalls = readFileSync(usageLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.equal(usageCalls.length, 2)
  assert.deepEqual(usageCalls.map((c) => c.home).sort(), [listed[1]!.home, home].sort())
  assert.equal(usageCalls.some((c) => c.home.includes("unsigned")), false)

  // Runtime quota fallback: secondary (selected in spillover) fails with 429 RESOURCE_EXHAUSTED -> falls back to default
  const fb = setup(t, {
    extraProfiles: [{ label: "secondary", signedIn: true }],
    env: {
      FAKE_AGY_USAGE_MAP: JSON.stringify({
        [home]: makeUsage(0.1),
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

test("orderAntigravityProfiles keeps declaration order above comfortable headroom and sorts by room only during spillover", posixOnly, async (t) => {
  const mk = (label: string) => ({
    label,
    home: `/tmp/${label}`,
    geminiDir: `/tmp/${label}/.gemini`,
    fileTokens: label !== "default",
  })
  const two = [mk("default"), mk("secondary")]
  const three = [mk("default"), mk("secondary"), mk("tertiary")]

  // No-flip: while default stays >= COMFORTABLE_HEADROOM_PERCENT, declaration order holds even when secondary has more room or crosses by 1%.
  for (const [defRoom, secRoom] of [
    [70, 71],
    [71, 70],
    [69, 70],
    [50, 90],
    [COMFORTABLE_HEADROOM_PERCENT, 99],
  ] as const) {
    assert.deepEqual(
      orderAntigravityProfiles(two, new Map([["default", defRoom], ["secondary", secRoom]])).map((p) => p.label),
      ["default", "secondary"],
      `expected stable declaration order at default=${defRoom}, secondary=${secRoom}`,
    )
  }

  // Spillover: default drops below comfortable threshold -> comfortable secondary takes over.
  assert.deepEqual(
    orderAntigravityProfiles(two, new Map([["default", COMFORTABLE_HEADROOM_PERCENT - 0.1], ["secondary", 80]])).map((p) => p.label),
    ["secondary", "default"],
  )
  // Comfortable profiles keep declaration order ahead of low-quota profiles.
  assert.deepEqual(
    orderAntigravityProfiles(three, new Map([["default", 10], ["secondary", 50], ["tertiary", 90]])).map((p) => p.label),
    ["secondary", "tertiary", "default"],
  )
  // Both profiles in low-quota spillover -> sorted by remaining room descending (declaration order breaks ties).
  assert.deepEqual(
    orderAntigravityProfiles(two, new Map([["default", 8], ["secondary", 15]])).map((p) => p.label),
    ["secondary", "default"],
  )
  assert.deepEqual(
    orderAntigravityProfiles(two, new Map([["default", 15], ["secondary", 8]])).map((p) => p.label),
    ["default", "secondary"],
  )
  assert.deepEqual(
    orderAntigravityProfiles(two, new Map([["default", 10], ["secondary", 10]])).map((p) => p.label),
    ["default", "secondary"],
  )
  // Tiers: comfortable -> low-quota -> unknown -> exhausted.
  assert.deepEqual(
    orderAntigravityProfiles(
      [mk("default"), mk("secondary"), mk("tertiary"), mk("quaternary")],
      new Map<string, number | null>([["default", 0.5], ["secondary", null], ["tertiary", 12], ["quaternary", 45]]),
    ).map((p) => p.label),
    ["quaternary", "tertiary", "secondary", "default"],
  )
  // Edge cases: unknown default yields to comfortable secondary; NaN and -1 (unusable) are excluded;
  // all-unusable falls back to [profiles[0]]; exhausted profiles (<= 1%) sort by room descending after unknown.
  assert.deepEqual(
    orderAntigravityProfiles(two, new Map<string, number | null>([["default", null], ["secondary", 80]])).map((p) => p.label),
    ["secondary", "default"],
  )
  assert.deepEqual(
    orderAntigravityProfiles(three, new Map<string, number | null>([["default", Number.NaN], ["secondary", -1], ["tertiary", 60]])).map((p) => p.label),
    ["tertiary"],
  )
  assert.deepEqual(
    orderAntigravityProfiles(two, new Map<string, number | null>([["default", -1], ["secondary", -1]])).map((p) => p.label),
    ["default"],
  )
  assert.deepEqual(
    orderAntigravityProfiles(three, new Map<string, number | null>([["default", 0.5], ["secondary", 1], ["tertiary", null]])).map((p) => p.label),
    ["tertiary", "secondary", "default"],
  )

  // End-to-end stability: repeated worker calls do not flip between default and secondary when both have comfortable room.
  const ctx = { signal: new AbortController().signal, onProgress() {} }
  const stable = setup(t, { extraProfiles: [{ label: "secondary", signedIn: true }] })
  stable.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [stable.home]: makeUsage(0.65),
    [join(stable.home, ".gemini-profiles", "secondary")]: makeUsage(0.95),
  }))
  const first = await stable.worker.runAgent(stable.spec, ctx)
  const second = await stable.worker.runAgent(stable.spec, ctx)
  assert.equal(first.text, "ok:gemini-4-neon:medium:default:default")
  assert.equal(second.text, "ok:gemini-4-neon:medium:default:default")
})

test("background commands past end_turn are tracked until completion and continued cleanly (BB PR #9116)", posixOnly, async (t) => {
  const { worker, spec, logs } = setup(t, { env: { FAKE_AGY_SCENARIO: "background" } })
  const events: WorkerProgress[] = []
  const res = await worker.runAgent({
    ...spec,
    sandbox: "workspace-write",
    schema: { type: "object", properties: { continued: { const: true } }, required: ["continued"] },
  }, {
    signal: new AbortController().signal,
    onProgress: (e) => events.push(e),
  })
  assert.deepEqual(res.structured, { continued: true, model: "gemini-4-neon", mode: "accept-edits", profileToken: "default" })
  const prompts = logs().filter((e) => e.method === "session/prompt")
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].params.prompt[0].text, /Background command\(s\) finished/)
  const toolResults = events.filter((e) => e.kind === "tool-result")
  assert.equal(toolResults.length, 1)
  assert.deepEqual(toolResults[0], { kind: "tool-result", id: "bg_1", name: "sleep 5 && echo done", output: "bg_1:completed", isError: false })

  // Failed/cancelled late background update also emits matching isError tool-result before continuing
  const bgFail = setup(t, { env: { FAKE_AGY_SCENARIO: "background", FAKE_AGY_BG_STATUS: "failed" } })
  const failEvents: WorkerProgress[] = []
  await bgFail.worker.runAgent({ ...bgFail.spec, sandbox: "workspace-write" }, { signal: new AbortController().signal, onProgress: (e) => failEvents.push(e) })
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
  const fastRes = await fast.worker.runAgent({ ...fast.spec, sandbox: "workspace-write" }, {
    signal: new AbortController().signal,
    onProgress: (e) => fastEvents.push(e),
  })
  assert.equal(fastRes.text, "ok:gemini-4-neon:medium:accept-edits:default")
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
  await withAppend.worker.runAgent({ ...withAppend.spec, sandbox: "workspace-write", instructions: "SYS_META_INSTR" }, ctx)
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

test("Runtime allows Antigravity overload fallback only before an edit and never replays the edit", posixOnly, async (t) => {
  const { worker, spec, dataDir, logs, setEnv } = setup(t, {
    extraProfiles: [{ label: "secondary" }],
    env: { FAKE_AGY_EDIT_PROFILE: "default", FAKE_AGY_RATE_LIMIT_PROFILE: "default" },
  })
  setEnv("OMEGACODE_HOME", dataDir)
  const runId = "wf_agy_overload"
  const retries: string[] = []
  const runtime = new Runtime({
    runId,
    defaults: { ...DEFAULTS, ...spec, sandbox: "workspace-write" },
    factory: { get: () => worker, async shutdownAll() {} },
    journal: new Journal(runId),
    loaded: Journal.load(runId),
    events: {
      emit(e) { if (e.type === "log" && e.message.includes("retrying")) retries.push(e.message) },
      async close() {},
    },
    args: {}, seed: 1, baseTimeMs: 0, signal: new AbortController().signal,
  })
  const { agent } = runtime.globals()
  const launches = () => logs().filter(e => e.type === "launch").map(e => e.profileToken)
  const error = await agent("Edit the file").catch((err: unknown) => err)
  assert.equal(logs().filter(e => e.method === "session/prompt").length, 1)
  assert.deepEqual(launches(), ["default"])
  assert.equal(readFileSync(join(spec.cwd, "side-effect.txt"), "utf8"), "edit\n")
  assert.deepEqual(retries, [])
  assert.ok(error instanceof AgentError)
  assert.equal(error.provider, "acp-antigravity")
  assert.equal(error.code, "rate_limited")
  assert.match(error.message, /overloaded \(ACP -32001\)/)
  assert.equal(error.retryable, false)

  setEnv("FAKE_AGY_EDIT_PROFILE", undefined)
  assert.match(await agent("Inspect the file"), /:secondary$/)
  assert.deepEqual(launches(), ["default", "default", "secondary"])
  assert.deepEqual(retries, [])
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
    [softFb.home]: makeUsage(0.1),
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

  // Extra-profile ACP launch sets GEMINI_HOME to overlay dir (never host ~/.gemini)
  const sanSec = setup(t, { extraProfiles: [{ label: "secondary", signedIn: true }] })
  sanSec.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [sanSec.home]: makeUsage(0.001),
    [join(sanSec.home, ".gemini-profiles", "secondary")]: makeUsage(0.95),
  }))
  const secRes = await sanSec.worker.runAgent(sanSec.spec, ctx)
  assert.equal(secRes.text, "ok:gemini-4-neon:medium:default:secondary")
  assert.equal(sanSec.logs().find((e) => e.type === "launch")?.geminiHome, join(sanSec.dataDir, "gemini-dirs-ask-v1", "secondary"))

  // Quota error AFTER a tool call must NOT re-run side effects on another profile
  const afterTool = setup(t, { extraProfiles: [{ label: "secondary", signedIn: true }] })
  afterTool.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [afterTool.home]: makeUsage(0.1),
    [join(afterTool.home, ".gemini-profiles", "secondary")]: makeUsage(0.9),
  }))
  afterTool.setEnv("FAKE_AGY_EDIT_PROFILE", "secondary")
  afterTool.setEnv("FAKE_AGY_QUOTA_FAIL_PROFILE", "secondary")
  await assert.rejects(afterTool.worker.runAgent({ ...afterTool.spec, sandbox: "workspace-write" }, ctx), { code: "quota_exceeded" })
  assert.equal(afterTool.logs().filter((e) => e.type === "launch").length, 1)

  // Transient rate_limited falls back pre-tool without poisoning secondary headroom for 60s
  const rateFb = setup(t, { extraProfiles: [{ label: "secondary", signedIn: true }] })
  rateFb.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [rateFb.home]: makeUsage(0.1),
    [join(rateFb.home, ".gemini-profiles", "secondary")]: makeUsage(0.9),
  }))
  rateFb.setEnv("FAKE_AGY_RATE_LIMIT_PROFILE", "secondary")
  assert.equal((await rateFb.worker.runAgent(rateFb.spec, ctx)).text, "ok:gemini-4-neon:medium:default:default")
  rateFb.setEnv("FAKE_AGY_RATE_LIMIT_PROFILE", undefined)
  assert.equal((await rateFb.worker.runAgent(rateFb.spec, ctx)).text, "ok:gemini-4-neon:medium:default:secondary")

  // Aborting one caller does not cancel shared /usage probe for concurrent siblings
  const sharedAbort = setup(t, { extraProfiles: [{ label: "secondary", signedIn: true }] })
  sharedAbort.setEnv("FAKE_AGY_USAGE_MAP", JSON.stringify({
    [sharedAbort.home]: makeUsage(0.002),
    [join(sharedAbort.home, ".gemini-profiles", "secondary")]: makeUsage(0.95),
  }))
  sharedAbort.setEnv("FAKE_AGY_USAGE_DELAY_MS", "100")
  const c1 = new AbortController()
  setTimeout(() => c1.abort(), 25)
  const [p1, p2] = await Promise.allSettled([
    sharedAbort.worker.runAgent(sharedAbort.spec, { signal: c1.signal, onProgress() {} }),
    sharedAbort.worker.runAgent(sharedAbort.spec, ctx),
  ])
  assert.equal(p1.status, "rejected")
  assert.ok(p1.reason instanceof AgentInterrupted)
  assert.equal(p2.status, "fulfilled")
  if (p2.status === "fulfilled") assert.equal(p2.value.text, "ok:gemini-4-neon:medium:default:secondary")

  // Explicit invalid or unsigned ANTIGRAVITY_PROFILE rejects cleanly
  const badLabel = setup(t, { env: { ANTIGRAVITY_PROFILE: "../escape" } })
  await assert.rejects(badLabel.worker.runAgent(badLabel.spec, ctx), { code: "invalid_config" })
  const unsignedExplicit = setup(t, {
    extraProfiles: [{ label: "unsigned", signedIn: false }],
    env: { ANTIGRAVITY_PROFILE: "unsigned" },
  })
  await assert.rejects(unsignedExplicit.worker.runAgent(unsignedExplicit.spec, ctx), { code: "invalid_config" })
})

test("background edge cases (perm during wait, duplicate terminal dedup, exit/timeout/loop) and setTestEnv idempotence", posixOnly, async (t) => {
  const ctx = { signal: new AbortController().signal, onProgress() {} }

  // Background permission request evaluated; duplicate terminal & unknown updates deduplicated/ignored
  const bgDup = setup(t, { env: { FAKE_AGY_SCENARIO: "background", FAKE_AGY_BG_DUP_AND_PERM: "1" } })
  const dupEvents: WorkerProgress[] = []
  await bgDup.worker.runAgent({ ...bgDup.spec, sandbox: "workspace-write" }, { signal: ctx.signal, onProgress: (e) => dupEvents.push(e) })
  assert.equal(dupEvents.filter((e) => e.kind === "tool-result").length, 1)
  assert.equal(bgDup.logs().find((e) => e.type === "bgPermOutcome")?.outcome?.optionId, "do-not-run")

  // Process exit during background wait -> transport_error
  const bgExit = setup(t, { env: { FAKE_AGY_SCENARIO: "background", FAKE_AGY_BG_EXIT: "1" } })
  await assert.rejects(bgExit.worker.runAgent({ ...bgExit.spec, sandbox: "workspace-write" }, ctx), { code: "transport_error" })

  // Background wait timeout -> request_timeout
  const bgHang = setup(t, { env: { FAKE_AGY_SCENARIO: "background", FAKE_AGY_BG_HANG: "1" }, backgroundTimeoutMs: 120 })
  await assert.rejects(bgHang.worker.runAgent({ ...bgHang.spec, sandbox: "workspace-write" }, ctx), { code: "request_timeout" })

  // Exceeding continuation cap fails immediately before waiting on 6th background command
  const bgLoop = setup(t, { env: { FAKE_AGY_SCENARIO: "background", FAKE_AGY_BG_LOOP: "1" } })
  await assert.rejects(bgLoop.worker.runAgent({ ...bgLoop.spec, sandbox: "workspace-write" }, ctx), { code: "turn_incomplete" })

  // setTestEnv called twice in the same test restores original pre-test env cleanly
  const beforePath = process.env.PATH
  await t.test("nested setTestEnv baseline restore", (sub) => {
    setTestEnv(sub, { ...process.env, OMEGA_SET_ENV_PROBE: "first" })
    setTestEnv(sub, { ...process.env, OMEGA_SET_ENV_PROBE: "second" })
    assert.equal(process.env.OMEGA_SET_ENV_PROBE, "second")
  })
  assert.equal(process.env.OMEGA_SET_ENV_PROBE, undefined)
  assert.equal(process.env.PATH, beforePath)
})
