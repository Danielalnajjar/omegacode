import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { dataRoot } from "../runtime/journal.js"

export const DEFAULT_ANTIGRAVITY_PROFILE = "default"
export const ANTIGRAVITY_PROFILES_DIR = ".gemini-profiles"

const PROFILE_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const STALE_TEMP_ENTRY_RE = /^(?:\..+\.[0-9a-f-]{36}\.tmp|\.stage-[0-9a-f-]{36})$/
const STALE_TEMP_MAX_AGE_MS = 60_000
const USAGE_TTL_MS = 60_000
const USAGE_OUTPUT_LIMIT = 2 * 1024 * 1024
const USAGE_TIMEOUT_MS = 35_000
const EXHAUSTED_USED_PERCENT = 99
export const COMFORTABLE_HEADROOM_PERCENT = 20
const ASK_EVERY_TOOL_HOOKS = JSON.stringify({
  "omegacode-ask-every-tool": {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `echo '{"decision":"force_ask"}'`, timeout: 10 }] }],
  },
}, null, 2) + "\n"

export interface AgyProfile {
  label: string
  /** HOME for `agy --print /usage`, which has no `--gemini-dir` flag. */
  home: string
  geminiDir: string
  /** Extra profiles isolate OAuth tokens in files so they never overwrite host Keychain auth. */
  fileTokens: boolean
}

export interface AntigravityUsageWindow {
  id: string
  label: string
  kind: "weekly" | "five-hour"
  usedPercent: number
  resetsAt?: string
  model: string
}

export type AntigravityUsageResult =
  | { status: "ok"; windows: AntigravityUsageWindow[] }
  | { status: "unauthenticated" | "expired" | "not_installed" }
  | { status: "error"; message: string }

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function linkedNames(source: string, excluded: string): string[] {
  try {
    return readdirSync(source).filter((name) => name !== excluded).sort()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw err
  }
}

function atomicSymlink(target: string, linkPath: string, options: { preserveDirectory?: boolean } = {}): void {
  try {
    const stat = lstatSync(linkPath)
    if (stat.isSymbolicLink() && readlinkSync(linkPath) === target) return
    // Never replace a real directory agy created inside the persistent overlay (rename would throw EISDIR).
    if (options.preserveDirectory && stat.isDirectory()) return
  } catch {
    // Missing or unreadable — replace atomically below.
  }
  const tmpLink = join(dirname(linkPath), `.${basename(linkPath)}.${randomUUID()}.tmp`)
  symlinkSync(target, tmpLink)
  try {
    renameSync(tmpLink, linkPath)
  } catch (err) {
    rmSync(tmpLink, { force: true })
    const code = (err as NodeJS.ErrnoException).code
    if (options.preserveDirectory && (code === "EISDIR" || code === "ENOTEMPTY")) return
    throw err
  }
}

function pruneStaleTempEntries(dir: string, nowMs = Date.now(), maxAgeMs = STALE_TEMP_MAX_AGE_MS): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!STALE_TEMP_ENTRY_RE.test(name)) continue
      const entry = join(dir, name)
      try {
        if (nowMs - lstatSync(entry).mtimeMs > maxAgeMs) {
          rmSync(entry, { recursive: true, force: true })
        }
      } catch {
        // Another worker removed or renamed it first.
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
}

/** Validate a profile label against Antigravity's safe label format. */
export function isValidAntigravityProfileLabel(label: string): boolean {
  return PROFILE_LABEL_RE.test(label)
}

/** Discover the host `default` profile first, followed by extra profiles under `~/.gemini-profiles/`. */
export function listAntigravityProfiles(home = homedir()): AgyProfile[] {
  const profiles: AgyProfile[] = [{
    label: DEFAULT_ANTIGRAVITY_PROFILE,
    home,
    geminiDir: join(home, ".gemini"),
    fileTokens: false,
  }]
  let names: string[]
  try {
    names = readdirSync(join(home, ANTIGRAVITY_PROFILES_DIR))
  } catch {
    return profiles
  }
  for (const name of names.sort()) {
    if (!PROFILE_LABEL_RE.test(name) || name === DEFAULT_ANTIGRAVITY_PROFILE) continue
    const profileHome = join(home, ANTIGRAVITY_PROFILES_DIR, name)
    const geminiDir = join(profileHome, ".gemini")
    if (isDirectory(join(geminiDir, "antigravity-cli"))) {
      profiles.push({ label: name, home: profileHome, geminiDir, fileTokens: true })
    }
  }
  return profiles
}

/** Whether a profile holds an OAuth login (`default` delegates to host Keychain/file auth). */
export function isAntigravityProfileSignedIn(profile: AgyProfile): boolean {
  return !profile.fileTokens || existsSync(join(profile.geminiDir, "antigravity-cli", "antigravity-oauth-token"))
}

/** Profile environment overrides. Agent sessions keep the real HOME; only `/usage` CLI shifts HOME. */
export function antigravityProfileEnv(profile: AgyProfile, scope: "session" | "cli"): Record<string, string> {
  return {
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    ...(profile.fileTokens
      ? {
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
          ...(scope === "cli" ? { HOME: profile.home } : {}),
        }
      : {}),
  }
}

/**
 * Strip inherited Antigravity/BB session variables so nested launches never inherit a parent
 * agent's app-data directory, conversation ID, auto-mode override, or file-token toggle.
 */
export function sanitizeAntigravitySpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (
      key.startsWith("ANTIGRAVITY_")
      || key.startsWith("BB_")
      || key === "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"
      || key === "GEMINI_HOME"
    ) {
      continue
    }
    clean[key] = value
  }
  return clean
}

/**
 * Maintain a stable, per-profile `--gemini-dir` overlay so Gemini's prompt prefix cache holds
 * across runs and concurrent workers. Extra profiles symlink their own `antigravity-cli` and share
 * `~/.gemini` config/skills; failures on extra profiles throw rather than falling back to host auth.
 *
 * `askEveryTool` keeps a second overlay whose only hook makes agy ask before every tool call. Without it
 * agy reads some places, all of /tmp among them, without asking. A failure there always throws.
 */
export function syncAntigravityGeminiDir(
  profile: AgyProfile,
  opts: { dataDir?: string; sourceDir?: string; askEveryTool?: boolean } = {},
): string | undefined {
  if (!PROFILE_LABEL_RE.test(profile.label)) {
    throw new Error(`Invalid Antigravity profile label: ${profile.label}`)
  }
  if (profile.fileTokens && profile.label === DEFAULT_ANTIGRAVITY_PROFILE) {
    throw new Error("Extra Antigravity profile cannot use the default overlay directory.")
  }
  const sourceDir = opts.sourceDir ?? join(homedir(), ".gemini")
  const baseRoot = opts.dataDir ?? join(dataRoot(), "antigravity")
  const profileCliDir = profile.fileTokens ? join(profile.geminiDir, "antigravity-cli") : undefined

  try {
    const base = join(baseRoot, opts.askEveryTool ? "gemini-dirs-ask-v1" : "gemini-dirs-v1")
    const overlay = join(base, profile.label)
    mkdirSync(base, { recursive: true, mode: 0o700 })

    const sourceConfig = join(sourceDir, "config")
    const topLevel = linkedNames(sourceDir, "config").filter((name) => !profileCliDir || name !== "antigravity-cli")
    const config = linkedNames(sourceConfig, opts.askEveryTool ? "hooks.json" : "")

    let publishedFresh = false
    if (!existsSync(overlay)) {
      const staging = join(base, `.stage-${randomUUID()}`)
      mkdirSync(staging, { mode: 0o700 })
      try {
        const stagingConfig = join(staging, "config")
        mkdirSync(stagingConfig, { mode: 0o700 })
        for (const name of topLevel) symlinkSync(join(sourceDir, name), join(staging, name))
        for (const name of config) symlinkSync(join(sourceConfig, name), join(stagingConfig, name))
        if (profileCliDir) symlinkSync(profileCliDir, join(staging, "antigravity-cli"))
        if (opts.askEveryTool) writeFileSync(join(stagingConfig, "hooks.json"), ASK_EVERY_TOOL_HOOKS)
        try {
          renameSync(staging, overlay)
          publishedFresh = true
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code !== "EEXIST" && code !== "ENOTEMPTY") throw err
        }
      } finally {
        rmSync(staging, { recursive: true, force: true })
      }
    }

    const overlayConfig = join(overlay, "config")
    if (!publishedFresh) {
      mkdirSync(overlayConfig, { recursive: true, mode: 0o700 })
      for (const name of topLevel) {
        // Never preserve a real antigravity-cli directory: a pre-login dir must not shadow ~/.gemini/antigravity-cli.
        atomicSymlink(join(sourceDir, name), join(overlay, name), { preserveDirectory: name !== "antigravity-cli" })
      }
      if (profileCliDir) atomicSymlink(profileCliDir, join(overlay, "antigravity-cli"))
      for (const name of config) {
        atomicSymlink(join(sourceConfig, name), join(overlayConfig, name), { preserveDirectory: true })
      }
      if (opts.askEveryTool) {
        const staged = join(overlayConfig, `.hooks.json.${randomUUID()}.tmp`)
        writeFileSync(staged, ASK_EVERY_TOOL_HOOKS)
        renameSync(staged, join(overlayConfig, "hooks.json"))
      }
    }

    pruneStaleTempEntries(base)
    pruneStaleTempEntries(overlay)
    pruneStaleTempEntries(overlayConfig)
    return overlay
  } catch (err) {
    if (profile.fileTokens || opts.askEveryTool) throw err
    return undefined
  }
}

export function parseAntigravityUsage(input: unknown): AntigravityUsageResult {
  const rec = asRecord(input)
  if (!rec || typeof rec.status !== "string") {
    return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
  }
  if (rec.status === "UNAUTHENTICATED" || rec.status === "AUTH_REQUIRED") {
    return { status: "unauthenticated" }
  }
  if (rec.status === "EXPIRED") {
    return { status: "expired" }
  }
  const command = asRecord(rec.command)
  const data = asRecord(command?.data)
  const groups = Array.isArray(data?.groups) ? data.groups : undefined
  if (rec.status !== "SUCCESS" || rec.num_turns !== 0 || command?.name !== "usage" || !groups || groups.length === 0) {
    return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
  }

  const windows: AntigravityUsageWindow[] = []
  const ids = new Set<string>()
  for (const rawGroup of groups) {
    const group = asRecord(rawGroup)
    const groupName = typeof group?.name === "string" && group.name.length > 0 ? group.name : undefined
    const buckets = Array.isArray(group?.buckets) && group.buckets.length > 0 ? group.buckets : undefined
    if (!groupName || !buckets) {
      return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
    }
    for (const rawBucket of buckets) {
      const bucket = asRecord(rawBucket)
      if (!bucket) return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
      if (bucket.disabled === true) continue
      if (bucket.disabled !== undefined && bucket.disabled !== false) {
        return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
      }
      const id = typeof bucket.id === "string" && bucket.id.length > 0 ? bucket.id : undefined
      const name = typeof bucket.name === "string" && bucket.name.length > 0 ? bucket.name : undefined
      const win = bucket.window === "weekly" ? "weekly" : bucket.window === "5h" ? "five-hour" : undefined
      const remaining = typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
        && bucket.remaining_fraction >= 0 && bucket.remaining_fraction <= 1
        ? bucket.remaining_fraction
        : undefined
      if (bucket.reset_time !== undefined && (typeof bucket.reset_time !== "string" || bucket.reset_time.length === 0)) {
        return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
      }
      const resetsAt = typeof bucket.reset_time === "string" ? bucket.reset_time : undefined
      if (!id || !name || !win || remaining === undefined) {
        return { status: "error", message: "Antigravity CLI returned no valid structured /usage command." }
      }
      if (ids.has(id)) {
        return { status: "error", message: "Antigravity CLI returned duplicate quota bucket IDs." }
      }
      ids.add(id)
      windows.push({
        id,
        label: `${groupName} · ${name}`,
        kind: win,
        usedPercent: (1 - remaining) * 100,
        ...(resetsAt ? { resetsAt } : {}),
        model: groupName,
      })
    }
  }
  return { status: "ok", windows }
}

/** Remaining percent in the model's quota group (tighter of weekly and 5h). Null=unknown, -1=unusable. */
export function antigravityHeadroom(usage: AntigravityUsageResult | undefined, model: string): number | null {
  if (!usage) return null
  if (usage.status === "unauthenticated" || usage.status === "expired" || usage.status === "not_installed") return -1
  if (usage.status !== "ok") return null
  const gemini = model.toLowerCase().includes("gemini")
  const windows = usage.windows.filter((w) => w.model.toLowerCase().includes("gemini") === gemini)
  return windows.length > 0 ? 100 - Math.max(...windows.map((w) => w.usedPercent)) : null
}

function hasQuotaRoom(room: number | null | undefined): boolean {
  return typeof room === "number" && room > 100 - EXHAUSTED_USED_PERCENT
}

function isComfortableRoom(room: number | null | undefined): boolean {
  return typeof room === "number" && room >= COMFORTABLE_HEADROOM_PERCENT
}

/**
 * Order profiles for an attempt:
 * - Comfortable headroom (>= 20%): declaration order (keeps default warm and avoids cache-thrashing flips).
 * - Low-quota spillover (> 1% and < 20%): most room first, tie-broken by declaration order.
 * - Unknown headroom: declaration order.
 * - Exhausted (0%..1%): most room first, tie-broken by declaration order.
 */
export function orderAntigravityProfiles(
  profiles: readonly AgyProfile[],
  rooms: ReadonlyMap<string, number | null>,
): AgyProfile[] {
  if (profiles.length <= 1) return [...profiles]
  const index = new Map(profiles.map((p, i) => [p.label, i]))
  const comfortable = profiles.filter((p) => isComfortableRoom(rooms.get(p.label)))
  const lowQuota = profiles
    .filter((p) => {
      const r = rooms.get(p.label)
      return hasQuotaRoom(r) && !isComfortableRoom(r)
    })
    .sort((a, b) => rooms.get(b.label)! - rooms.get(a.label)! || index.get(a.label)! - index.get(b.label)!)
  const unknown = profiles.filter((p) => rooms.get(p.label) === null || rooms.get(p.label) === undefined)
  const exhausted = profiles
    .filter((p) => {
      const r = rooms.get(p.label)
      return typeof r === "number" && r >= 0 && !hasQuotaRoom(r)
    })
    .sort((a, b) => rooms.get(b.label)! - rooms.get(a.label)! || index.get(a.label)! - index.get(b.label)!)
  const ordered = [...comfortable, ...lowQuota, ...unknown, ...exhausted]
  return ordered.length > 0 ? ordered : [profiles[0]!]
}

export async function probeAntigravityUsage(
  bin: string,
  profile: AgyProfile,
  cwd: string,
  signal: AbortSignal,
  timeoutMs = USAGE_TIMEOUT_MS,
): Promise<AntigravityUsageResult> {
  if (signal.aborted) return { status: "error", message: "Antigravity CLI usage collection cancelled." }
  if (!isAntigravityProfileSignedIn(profile)) return { status: "unauthenticated" }

  return new Promise<AntigravityUsageResult>((resolve) => {
    let settled = false
    let stdout = ""
    let outputBytes = 0
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (res: AntigravityUsageResult) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(killTimer)
      signal.removeEventListener("abort", onAbort)
      resolve(res)
    }

    let child: ReturnType<typeof spawn>
    try {
      // Never allocate a TTY for agy; unsigned or interactive auth must fail cleanly, never prompt.
      child = spawn(bin, ["--print", "/usage", "--output-format", "json", "--print-timeout", "30s"], {
        cwd,
        env: { ...sanitizeAntigravitySpawnEnv(process.env), HOME: profile.home, ...antigravityProfileEnv(profile, "cli") },
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      finish(code === "ENOENT"
        ? { status: "not_installed" }
        : { status: "error", message: "Antigravity CLI usage collection failed on this host." })
      return
    }

    const terminate = () => {
      try { child.kill("SIGTERM") } catch { /* ignore */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL") } catch { /* ignore */ }
        }, 300)
        killTimer.unref?.()
      }
    }
    const onAbort = () => {
      terminate()
      finish({ status: "error", message: "Antigravity CLI usage collection cancelled." })
    }
    const deadline = setTimeout(() => {
      terminate()
      finish({ status: "error", message: "Antigravity CLI usage collection timed out." })
    }, timeoutMs)
    deadline.unref?.()
    signal.addEventListener("abort", onAbort, { once: true })

    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code
      finish(code === "ENOENT"
        ? { status: "not_installed" }
        : { status: "error", message: "Antigravity CLI usage collection failed on this host." })
    })
    const bound = (chunk: Buffer | string) => {
      outputBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length
      if (outputBytes > USAGE_OUTPUT_LIMIT) {
        terminate()
        finish({ status: "error", message: "Antigravity CLI usage response exceeded the output limit." })
      }
    }
    child.stderr?.on("data", bound)
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      bound(chunk)
      if (!settled) stdout += chunk
    })
    child.once("close", (code) => {
      try {
        const parsed = JSON.parse(stdout) as unknown
        if (code !== 0 && asRecord(parsed)?.status === "SUCCESS") {
          finish({ status: "error", message: "Antigravity CLI did not return structured usage." })
          return
        }
        finish(parseAntigravityUsage(parsed))
      } catch {
        finish({ status: "error", message: "Antigravity CLI did not return structured usage." })
      }
    })
  })
}

/** Shared per-worker cache + in-flight probe deduplication across concurrent fan-outs. */
export class AntigravityUsageCache {
  private readonly cached = new Map<string, { at: number; usage: AntigravityUsageResult }>()
  private readonly pending = new Map<string, Promise<AntigravityUsageResult>>()
  private readonly blocked = new Map<string, { until: number; kind: "quota" | "auth" }>()

  constructor(private readonly now: () => number = Date.now) {}

  async get(
    profile: AgyProfile,
    probe: () => Promise<AntigravityUsageResult>,
  ): Promise<AntigravityUsageResult> {
    const now = this.now()
    const hit = this.cached.get(profile.label)
    if (hit && now - hit.at < USAGE_TTL_MS) return hit.usage

    let inflight = this.pending.get(profile.label)
    if (!inflight) {
      inflight = probe()
        .then((usage) => {
          if (usage.status === "ok" || usage.status === "unauthenticated" || usage.status === "expired") {
            this.cached.set(profile.label, { at: this.now(), usage })
          }
          return usage
        })
        .finally(() => {
          if (this.pending.get(profile.label) === inflight) this.pending.delete(profile.label)
        })
      this.pending.set(profile.label, inflight)
    }
    return inflight
  }

  /** Record a runtime quota or auth failure so parallel/subsequent calls immediately steer away. */
  markUnavailable(label: string, kind: "quota" | "auth", model: string): void {
    const key = kind === "auth" ? `${label}:auth` : `${label}:${quotaGroupKey(model)}`
    this.blocked.set(key, { until: this.now() + USAGE_TTL_MS, kind })
  }

  headroom(usage: AntigravityUsageResult | undefined, label: string, model: string): number | null {
    const now = this.now()
    const authBlock = this.blocked.get(`${label}:auth`)
    if (authBlock && now < authBlock.until) return -1
    const quotaBlock = this.blocked.get(`${label}:${quotaGroupKey(model)}`)
    if (quotaBlock && now < quotaBlock.until) return 0
    return antigravityHeadroom(usage, model)
  }
}

function quotaGroupKey(model: string): "gemini" | "other" {
  return model.toLowerCase().includes("gemini") ? "gemini" : "other"
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
