import { execFile, type ExecFileException } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { AgentSpec } from "../dsl/types.js"
import { BB_OUTAGE_WAIT_MS, BbOutage, isBbOutage, throughBbOutage } from "./bb-outage.js"
import { AgentError, AgentInterrupted } from "./index.js"

export const CLAUDE_PROFILE_AUTH_CONFLICTS = {
  defined: ["CLAUDE_SECURESTORAGE_CONFIG_DIR"],
  nonEmpty: [
    "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "ANTHROPIC_BASE_URL", "ANTHROPIC_UNIX_SOCKET", "CLAUDE_CODE_CUSTOM_OAUTH_URL", "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
    "CLAUDE_CODE_HOST_CREDS_FILE",
    "ANTHROPIC_CONFIG_DIR", "ANTHROPIC_PROFILE",
    "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_WORKSPACE_ID",
    "ANTHROPIC_SERVICE_ACCOUNT_ID", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE", "ANTHROPIC_SCOPE",
    "ANTHROPIC_CUSTOM_HEADERS",
  ],
  truthy: [
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_GATEWAY",
  ],
} as const

const truthy = (value: string | undefined): boolean => value !== undefined && !/^(?:|0|false|no|off)$/i.test(value.trim())

/** The first variable in env that sets Claude's authentication itself, if any. */
export function claudeAuthOverride(env: NodeJS.ProcessEnv): string | undefined {
  return CLAUDE_PROFILE_AUTH_CONFLICTS.defined.find((name) => env[name] !== undefined)
    ?? CLAUDE_PROFILE_AUTH_CONFLICTS.nonEmpty.find((name) => Boolean(env[name]?.trim()))
    ?? CLAUDE_PROFILE_AUTH_CONFLICTS.truthy.find((name) => truthy(env[name]))
}

/**
 * Whether env brings a Claude login of its own. On a thread VM, a BB Claude thread's CLAUDE_CONFIG_DIR
 * holds no credential, so there the folder is no login and Subscription Picker chooses the profile.
 * Only Linux keeps the credential in the folder; elsewhere the folder's name selects a Keychain item.
 */
export function inheritsClaudeLogin(env: NodeJS.ProcessEnv): boolean {
  if (claudeAuthOverride(env)) return true
  const dir = env.CLAUDE_CONFIG_DIR?.trim()
  return Boolean(dir) && (process.platform !== "linux" || existsSync(join(dir!, ".credentials.json")))
}

export function assertNoClaudeProfileAuthConflict(env: NodeJS.ProcessEnv): void {
  const key = claudeAuthOverride(env)
  if (key) throw new AgentError({
    provider: "claude-code", code: "claude_profile_auth_conflict",
    message: `${key} overrides selected-profile authentication; remove or disable it for this run. No fallback occurred`,
  })
}

export interface OmegaProfile { profileId: string; label: string; configDir: string; claudeCodeExecutable: string }
export type ClaudeProfileResolver = (profileId: string, signal: AbortSignal) => Promise<OmegaProfile>

/**
 * Why `bb` failed: its first stderr line, else its exit code. An address, and any unbroken run of 16
 * or more token characters, is masked, so no credential can reach a log through it.
 */
function bbFailure(error: ExecFileException, stderr: string): string {
  const line = stderr.split("\n").map((l) => l.replace(/[\x00-\x1f\x7f]/g, "").trim()).find(Boolean)
  if (!line) return typeof error.code === "string" ? error.code : `exit ${error.code ?? error.signal}`
  return line.replace(/\S+@\S+/g, "[redacted]").replace(/[\w+=-]{16,}/g, "[redacted]").slice(0, 300).replace(/\.$/, "")
}

const RESOLVER_TIMEOUT_MS = 10_000
const RESOLVER_RETRY_DELAYS_MS = [1_000, 2_000]

// A loaded host can push `bb subscription resolve-omega` past its timeout, and a BB restart cuts the
// machine off for a while, so only those two are retried; every other failure is terminal. A retry
// asks for the same profile, never another one.
export function resolveClaudeProfile(profileId: string, signal: AbortSignal, runExecFile: typeof execFile = execFile, outageWaitMs = BB_OUTAGE_WAIT_MS): Promise<OmegaProfile> {
  return throughBbOutage(() => resolveClaudeProfileThroughTimeouts(profileId, signal, runExecFile), signal, outageWaitMs).catch(rethrowOutage)
}

/** An outage is no verdict on the account, so its code is not one the sign-in check stops a run for. */
function rethrowOutage(error: unknown): never {
  throw error instanceof BbOutage ? new AgentError({ provider: "claude-code", code: "bb_disconnected", message: `Cannot look up the Claude profile: ${error.message}` }) : error
}

async function resolveClaudeProfileThroughTimeouts(profileId: string, signal: AbortSignal, runExecFile: typeof execFile): Promise<OmegaProfile> {
  for (const delayMs of RESOLVER_RETRY_DELAYS_MS) {
    try {
      return await resolveClaudeProfileOnce(profileId, signal, runExecFile)
    } catch (error) {
      if (!(error instanceof ResolverTimeout)) throw error
    }
    await abortableDelay(delayMs, signal)
  }
  try {
    return await resolveClaudeProfileOnce(profileId, signal, runExecFile)
  } catch (error) {
    throw error instanceof ResolverTimeout ? unavailable("resolver command timed out") : error
  }
}

class ResolverTimeout extends Error {}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AgentInterrupted())
    const onAbort = () => { clearTimeout(timer); reject(new AgentInterrupted()) }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve() }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function resolveClaudeProfileOnce(profileId: string, signal: AbortSignal, runExecFile: typeof execFile): Promise<OmegaProfile> {
  return new Promise((resolve, reject) => {
    let callbackDone = false
    let closeDone = false
    let outcome: { error: ExecFileException | null; stdout: string; stderr: string } | undefined
    const settle = () => {
      if (!callbackDone || !closeDone || !outcome) return
      if (signal.aborted || outcome.error?.code === "ABORT_ERR") return reject(new AgentInterrupted())
      if (outcome.error?.killed && outcome.error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new ResolverTimeout())
      if (outcome.error && isBbOutage(outcome.stdout, outcome.stderr)) return reject(new BbOutage(bbFailure(outcome.error, outcome.stderr)))
      if (outcome.error) {
        const cause = outcome.error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "resolver output exceeded its limit" : `resolver command failed: ${bbFailure(outcome.error, outcome.stderr)}`
        return reject(unavailable(cause))
      }
      try {
        const value: unknown = JSON.parse(outcome.stdout)
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error()
        const record = value as Record<string, unknown>
        if (Object.keys(record).sort().join(",") !== "claudeCodeExecutable,configDir,label,profileId"
          || typeof record.profileId !== "string" || typeof record.label !== "string" || typeof record.configDir !== "string"
          || typeof record.claudeCodeExecutable !== "string"
          || !record.label.trim() || !record.configDir.trim() || !record.claudeCodeExecutable.trim()
          || record.profileId !== profileId) throw new Error()
        resolve({
          profileId: record.profileId,
          label: record.label,
          configDir: record.configDir,
          claudeCodeExecutable: record.claudeCodeExecutable,
        })
      } catch {
        reject(unavailable("resolver returned an invalid response"))
      }
    }
    let child
    try {
      child = runExecFile("bb", ["subscription", "resolve-omega", "--profile-id", profileId, "--json"], {
        shell: false, signal, killSignal: "SIGKILL", maxBuffer: 64 * 1024, timeout: RESOLVER_TIMEOUT_MS, encoding: "utf8",
      }, (error, stdout, stderr) => { outcome = { error, stdout, stderr }; callbackDone = true; settle() })
    } catch {
      reject(unavailable("resolver command failed"))
      return
    }
    child.once("close", () => { closeDone = true; settle() })
  })
}

export type ClaudeProfilePicker = (signal: AbortSignal) => Promise<string | null>

/**
 * Subscription Picker's choice of a Claude profile for an agent that names none, or null on a host without `bb`,
 * where the agent keeps the host's own Claude login.
 */
export function pickClaudeProfile(signal: AbortSignal, runExecFile: typeof execFile = execFile, outageWaitMs = BB_OUTAGE_WAIT_MS): Promise<string | null> {
  return throughBbOutage(() => pickClaudeProfileOnce(signal, runExecFile), signal, outageWaitMs).catch(rethrowOutage)
}

function pickClaudeProfileOnce(signal: AbortSignal, runExecFile: typeof execFile): Promise<string | null> {
  return new Promise((resolve, reject) => {
    try {
      runExecFile("bb", ["subscription", "resolve-omega", "--auto", "--job", "opus", "--json"], {
        shell: false, signal, killSignal: "SIGKILL", maxBuffer: 64 * 1024, timeout: RESOLVER_TIMEOUT_MS, encoding: "utf8",
      }, (error, stdout, stderr) => {
        if (signal.aborted || error?.code === "ABORT_ERR") return reject(new AgentInterrupted())
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return resolve(null)
        if (error && !error.killed && isBbOutage(stdout, stderr)) return reject(new BbOutage(bbFailure(error, stderr)))
        if (error) return reject(unavailable(error.killed ? "the picker timed out" : `the picker failed: ${bbFailure(error, stderr)}`))
        try {
          const profileId: unknown = (JSON.parse(stdout) as Record<string, unknown>).profileId
          if (typeof profileId !== "string" || !profileId.trim() || profileId.trim() !== profileId) throw new Error()
          resolve(profileId)
        } catch {
          reject(unavailable("the picker returned an invalid response"))
        }
      })
    } catch {
      reject(unavailable("the picker failed"))
    }
  })
}

function unavailable(cause: string): AgentError {
  return new AgentError({ provider: "claude-code", code: "claude_profile_unavailable", message: `Selected Claude profile is unavailable: ${cause}. Repair it with Subscription Picker; no fallback occurred` })
}

export interface PreparedClaudeProfile {
  env: NodeJS.ProcessEnv
  label: string
}

export function prepareClaudeProfile(spec: AgentSpec, signal: AbortSignal, resolver: ClaudeProfileResolver, env = process.env): Promise<PreparedClaudeProfile> {
  if (!spec.claudeProfile) throw new Error("claudeProfile is required")
  const snapshot = { ...env }
  assertNoClaudeProfileAuthConflict(snapshot)
  return resolver(spec.claudeProfile, signal).then((profile) => ({
    env: Object.freeze({
      ...snapshot,
      CLAUDE_CONFIG_DIR: profile.configDir,
      CLAUDE_CODE_EXECUTABLE: profile.claudeCodeExecutable,
    }),
    label: profile.label,
  }))
}
