import { realpathSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, parse, resolve } from "node:path"
import { ANTIGRAVITY_ALLOW, emptyUsage, type AgentResult, type AgentSpec, type AntigravityAllow, type Effort, type Sandbox } from "../dsl/types.js"
import {
  antigravityProfileEnv,
  AntigravityUsageCache,
  isAntigravityProfileSignedIn,
  isValidAntigravityProfileLabel,
  listAntigravityProfiles,
  orderAntigravityProfiles,
  probeAntigravityUsage,
  sanitizeAntigravitySpawnEnv,
  syncAntigravityGeminiDir,
  type AgyProfile,
  type AntigravityUsageResult,
} from "./antigravity-profiles.js"
import { bashWriteOutsideCwd, withinCwd } from "./claude.js"
import { readsOnlyInside } from "./plain-command.js"
import { encodeNotification, encodeResult, type JsonRpcId } from "./codex-protocol.js"
import { AgentError, AgentInterrupted, type Worker, type WorkerContext } from "./index.js"
import { JsonRpcResponseError, JsonRpcStdioClient, StdioTransportError } from "./jsonrpc-stdio.js"
import { assertValidSchema, parseJsonLoose } from "./schema.js"
import { captureStdout, DEFAULT_KILL_GRACE_MS, DEFAULT_STALL_TIMEOUT_MS, versionAtLeast } from "./subprocess-jsonl.js"

const PROVIDER = "acp-antigravity" as const
export const ANTIGRAVITY_MIN_VERSION = "1.5.13"

const SETUP_TIMEOUT_MS = 60_000
const DEFAULT_USAGE_TIMEOUT_MS = 35_000
const MAX_BACKGROUND_CONTINUATIONS = 5
/** agy ends its turn when a call is refused. After this many turns in a row with no allowed call, the next one asks only for the answer. */
const MAX_REFUSAL_CONTINUATIONS = 8
const AUTH_REQUIRED = "Antigravity ACP requires a signed-in agy profile on this host"
const DEV_SINKS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"])

const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh"] as const
type AntigravityEffort = (typeof ANTIGRAVITY_EFFORTS)[number]
const ANTIGRAVITY_EFFORT_SET = new Set<string>(ANTIGRAVITY_EFFORTS)
const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"])

const SANDBOX_TO_MODE: Record<Sandbox, "default" | "accept-edits" | "auto"> = {
  "read-only": "default",
  "workspace-write": "accept-edits",
  "danger-full-access": "auto",
}

const READ_PATH_KEYS = [
  "TargetFile",
  "Path",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
  "SearchDirectory",
  "file_path",
  "filePath",
  "path",
  "dir",
  "directory",
  "cwd",
  "Cwd",
]

const WRITE_PATH_KEYS = [
  "TargetFile",
  "Path",
  "AbsolutePath",
  "TargetPath",
  "DestinationPath",
  "SourcePath",
  "file_path",
  "filePath",
  "path",
  "dest",
  "destination",
  "target",
  "src",
  "source",
]

const PATH_ARRAY_KEYS = [
  "Paths",
  "paths",
  "Files",
  "files",
  "Includes",
  "includes",
  "Directories",
  "directories",
]

class NonFallbackError {
  constructor(readonly cause: unknown) {}
}

export interface AntigravityAcpWorkerOptions {
  bin?: string
  requestTimeoutMs?: number
  promptTimeoutMs?: number
  backgroundTimeoutMs?: number
  killGraceMs?: number
  usageTimeoutMs?: number
  profile?: string
  dataDir?: string
  homeDir?: string
  now?: () => number
  probeUsage?: (bin: string, profile: AgyProfile, cwd: string, signal: AbortSignal) => Promise<AntigravityUsageResult>
}

interface NativeModelEntry {
  family: string
  effort: AntigravityEffort | null
}

interface ResolvedSelection {
  family: string
  effort: AntigravityEffort | undefined
  wireId: string
}

interface ToolCallState {
  toolCallId: string
  name?: string
  kind?: string
  title?: string
  status?: string
  rawInput?: unknown
  rawOutput?: unknown
  content?: unknown
  locations?: unknown
}

export class AntigravityAcpWorker implements Worker {
  readonly id = PROVIDER
  private readonly active = new Map<AbortController, Promise<AgentResult>>()
  private readonly usageCache: AntigravityUsageCache
  private readonly versionChecks = new Map<string, Promise<void>>()

  constructor(private readonly opts: AntigravityAcpWorkerOptions = {}) {
    this.usageCache = new AntigravityUsageCache(opts.now)
  }

  executable(): string {
    return this.opts.bin ?? process.env.AGY_BIN ?? "agy"
  }

  async runAgent(spec: AgentSpec, ctx: WorkerContext): Promise<AgentResult> {
    if (ctx.signal.aborted) throw new AgentInterrupted()
    if (spec.approval !== "never") {
      throw failure("unsupported_option", 'Antigravity ACP requires approval: "never"')
    }
    if (spec.serviceTier !== undefined) {
      throw failure("unsupported_option", "Antigravity ACP does not support serviceTier")
    }
    if (spec.maxTurns !== undefined) {
      throw failure("unsupported_option", "Antigravity ACP does not support maxTurns")
    }
    const requestedModel = spec.model?.trim()
    if (!requestedModel) {
      throw failure("invalid_config", "Antigravity ACP requires an explicit model")
    }
    if (spec.effort !== undefined && !ANTIGRAVITY_EFFORT_SET.has(spec.effort)) {
      throw failure(
        "invalid_config",
        `Antigravity ACP supports effort low|medium|high|xhigh; got ${JSON.stringify(spec.effort)}`,
      )
    }
    if (spec.schema) {
      try {
        assertValidSchema(spec.schema)
      } catch (err) {
        throw failure("invalid_schema", `output schema does not compile: ${(err as Error).message}`)
      }
    }

    if (spec.antigravityReadRoots !== undefined && spec.sandbox !== "read-only") {
      throw failure("unsupported_option", 'antigravityReadRoots requires sandbox: "read-only"')
    }
    if (spec.antigravityAllow !== undefined) {
      if (spec.sandbox !== "read-only") {
        throw failure("unsupported_option", 'antigravityAllow requires sandbox: "read-only"')
      }
      const badAllow = spec.antigravityAllow.find((value) => !(ANTIGRAVITY_ALLOW as readonly string[]).includes(value))
      if (badAllow !== undefined) {
        throw failure("unsupported_option", `antigravityAllow accepts ${ANTIGRAVITY_ALLOW.join(", ")}; got ${JSON.stringify(badAllow)}`)
      }
    }
    const cwd = await realpath(spec.cwd).catch(() => {
      throw failure("invalid_config", "Antigravity ACP could not resolve the working directory")
    })
    const readRoots = spec.sandbox === "read-only"
      ? await Promise.all([spec.cwd, ...(spec.antigravityReadRoots ?? [])].map((root) =>
        realpath(root).catch(() => {
          throw failure("invalid_config", `Antigravity ACP could not resolve the read root ${root}`)
        })))
      : undefined
    const allow = new Set<AntigravityAllow>(spec.sandbox === "read-only" ? (spec.antigravityAllow ?? []) : [])
    if (ctx.signal.aborted) throw new AgentInterrupted()

    const controller = new AbortController()
    const abort = () => controller.abort()
    ctx.signal.addEventListener("abort", abort, { once: true })
    const attempt = this.runWithProfiles(spec, requestedModel, cwd, readRoots, allow, { ...ctx, signal: controller.signal })
    this.active.set(controller, attempt)
    try {
      return await attempt
    } finally {
      ctx.signal.removeEventListener("abort", abort)
      this.active.delete(controller)
    }
  }

  async shutdown(): Promise<void> {
    for (const controller of this.active.keys()) controller.abort()
    await Promise.allSettled(this.active.values())
  }

  private ensureVersion(bin: string, signal: AbortSignal): Promise<void> {
    let pending = this.versionChecks.get(bin)
    if (!pending) {
      pending = captureStdout({
        provider: PROVIDER,
        bin,
        args: ["--version"],
        env: { ...sanitizeAntigravitySpawnEnv(process.env), AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
      }).then((out) => {
        if (!versionAtLeast(out, ANTIGRAVITY_MIN_VERSION)) {
          throw new AgentError({
            provider: PROVIDER,
            code: "provider_outdated",
            message: `agy ${out || "(unknown version)"} is below minimum ${ANTIGRAVITY_MIN_VERSION}; upgrade the Antigravity CLI`,
            retryable: false,
          })
        }
      }).catch((err: unknown) => {
        if (this.versionChecks.get(bin) === pending) this.versionChecks.delete(bin)
        throw err
      })
      this.versionChecks.set(bin, pending)
    }
    return awaitWithAbort(pending, signal)
  }

  private async runWithProfiles(
    spec: AgentSpec,
    requestedModel: string,
    cwd: string,
    readRoots: string[] | undefined,
    allow: ReadonlySet<AntigravityAllow>,
    ctx: WorkerContext,
  ): Promise<AgentResult> {
    const bin = this.executable()
    await this.ensureVersion(bin, ctx.signal)
    const home = this.opts.homeDir ?? homedir()
    const candidates = await this.selectCandidateProfiles(bin, home, requestedModel, cwd, ctx.signal)
    const tried = new Set<string>()
    let lastError: unknown

    for (let i = 0; i < candidates.length; i++) {
      const profile = candidates[i]!
      if (tried.has(profile.label)) continue
      tried.add(profile.label)
      if (ctx.signal.aborted) throw new AgentInterrupted()

      let geminiDir: string | undefined
      try {
        geminiDir = syncAntigravityGeminiDir(profile, {
          dataDir: this.opts.dataDir,
          sourceDir: join(home, ".gemini"),
          askEveryTool: readRoots !== undefined,
        })
      } catch (err) {
        this.usageCache.markUnavailable(profile.label, "auth", requestedModel)
        lastError = failure(
          "invalid_config",
          `Antigravity profile ${profile.label} overlay could not be prepared: ${(err as Error).message}`,
        )
        continue
      }

      try {
        return await this.runAttempt(spec, requestedModel, cwd, readRoots, allow, home, bin, profile, geminiDir, ctx)
      } catch (err) {
        if (err instanceof NonFallbackError) {
          // The runtime must not replay the entire prompt either.
          const cause = err.cause
          if (!(cause instanceof AgentError) || !cause.retryable) throw cause
          const { provider, code, message, usage } = cause
          throw new AgentError({ provider, code, message, usage, retryable: false })
        }
        if (ctx.signal.aborted || err instanceof AgentInterrupted) throw new AgentInterrupted()
        const isProfileFallbackError = err instanceof AgentError
          && (err.code === "quota_exceeded" || err.code === "rate_limited" || err.code === "auth_required")
        if (!isProfileFallbackError) throw err

        // Transient rate-limit/overload tries another profile now without poisoning headroom for 60s.
        if (err.code !== "rate_limited") {
          this.usageCache.markUnavailable(
            profile.label,
            err.code === "auth_required" ? "auth" : "quota",
            requestedModel,
          )
        }
        lastError = err
      }
    }

    if (lastError instanceof Error) throw lastError
    throw failure("auth_required", AUTH_REQUIRED)
  }

  private async selectCandidateProfiles(
    bin: string,
    home: string,
    requestedModel: string,
    cwd: string,
    signal: AbortSignal,
  ): Promise<AgyProfile[]> {
    const signedIn = listAntigravityProfiles(home).filter(isAntigravityProfileSignedIn)
    const explicit = this.opts.profile ?? process.env.ANTIGRAVITY_PROFILE
    if (explicit !== undefined && explicit.trim() !== "") {
      const label = explicit.trim()
      if (!isValidAntigravityProfileLabel(label)) {
        throw failure("invalid_config", `Invalid Antigravity profile label: ${label}`)
      }
      const match = signedIn.find((profile) => profile.label === label)
      if (!match) {
        throw failure("invalid_config", `Requested Antigravity profile ${label} is not available or signed in`)
      }
      return [match]
    }
    if (signedIn.length <= 1) return signedIn

    const probeFn = this.opts.probeUsage
      ?? ((targetBin, profile, targetCwd, probeSignal) =>
        probeAntigravityUsage(targetBin, profile, targetCwd, probeSignal, this.opts.usageTimeoutMs))
    const probeTimeoutMs = this.opts.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS
    const rooms = new Map<string, number | null>()

    await Promise.all(signedIn.map(async (profile) => {
      // Decouple shared probe lifetime from any single caller's signal so aborting one call does not starve siblings.
      const usage = await awaitWithAbort(
        this.usageCache
          .get(profile, () => probeFn(bin, profile, cwd, AbortSignal.timeout(probeTimeoutMs)))
          .catch((): AntigravityUsageResult => ({ status: "error", message: "probe failed" })),
        signal,
      )
      rooms.set(profile.label, this.usageCache.headroom(usage, profile.label, requestedModel))
    }))

    return orderAntigravityProfiles(signedIn, rooms)
  }

  private async runAttempt(
    spec: AgentSpec,
    requestedModel: string,
    cwd: string,
    readRoots: string[] | undefined,
    allow: ReadonlySet<AntigravityAllow>,
    home: string,
    bin: string,
    profile: AgyProfile,
    geminiDir: string | undefined,
    ctx: WorkerContext,
  ): Promise<AgentResult> {
    const targetMode = sandboxToMode(spec.sandbox)
    const args = geminiDir ? ["acp", "--gemini-dir", geminiDir] : ["acp"]
    const env: NodeJS.ProcessEnv = {
      ...sanitizeAntigravitySpawnEnv(process.env),
      ...ctx.gate?.environment(),
      GEMINI_HOME: profile.fileTokens && geminiDir ? geminiDir : join(home, ".gemini"),
      ...antigravityProfileEnv(profile, "session"),
    }

    const openToolCalls = new Map<string, ToolCallState>()
    const backgroundToolCalls = new Map<string, ToolCallState>()
    const completedToolCalls = new Set<string>()
    let sessionId: string | undefined
    let prompting = false
    let continuations = 0
    let text = ""
    let sawAnswerBytes = false
    let sawToolCall = false
    let sawReasoning = false
    let lastUsedTokens: number | undefined
    let violationErr: AgentError | undefined
    const approvedCalls = new Set<string>()
    // A refusal the model has not written anything after.
    let refusedLast = false
    let refusals = 0
    let resolveBgWait: (() => void) | undefined
    let rejectBgWait: ((err: Error) => void) | undefined

    const notifyBackgroundIdle = () => {
      if (backgroundToolCalls.size === 0 && resolveBgWait) {
        const resolve = resolveBgWait
        resolveBgWait = undefined
        rejectBgWait = undefined
        resolve()
      }
    }

    const closeRemainingBackgroundCalls = (reason: string) => {
      for (const [id, call] of backgroundToolCalls) {
        completedToolCalls.add(id)
        ctx.onProgress({
          kind: "tool-result",
          id,
          name: callName(call),
          output: reason,
          isError: true,
        })
      }
      backgroundToolCalls.clear()
    }

    let closePromise: Promise<void> | undefined
    const close = () => closePromise ??= client.close(this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS)

    const tripViolation = (message: string) => {
      if (violationErr) return
      violationErr = failure("invalid_config", message)
      if (sessionId && client.alive) {
        try {
          client.send(encodeNotification("session/cancel", { sessionId }))
        } catch {
          // Close immediately below regardless of notification delivery.
        }
      }
      if (rejectBgWait) {
        const reject = rejectBgWait
        resolveBgWait = undefined
        rejectBgWait = undefined
        reject(violationErr)
      }
      void close()
    }
    // A late notice of agy's starting mode can arrive during the turn. In "default" agy asks before every call, so
    // even a real change to it leaves the sandbox in force.
    const checkMode = (observedMode: string) => {
      if (observedMode === targetMode || observedMode === "default") return
      tripViolation(`Antigravity session mode shifted mid-turn to ${JSON.stringify(observedMode)}; expected ${JSON.stringify(targetMode)}`)
    }
    // The hook that makes agy ask fails open, so a call that ran without asking ends the run.
    const checkApproved = (call: ToolCallState) => {
      if (readRoots && call.status === "completed" && !approvedCalls.has(call.toolCallId)) {
        tripViolation(`Antigravity ran ${JSON.stringify(callName(call))} without asking, so read-only path confinement could not be enforced`)
      }
    }

    const client = new JsonRpcStdioClient({
      bin,
      args,
      cwd,
      env,
      requestTimeoutMs: this.opts.requestTimeoutMs ?? SETUP_TIMEOUT_MS,
      // Never retain credential-bearing diagnostics from native stderr in thrown errors.
      stderrLimit: 0,
      onServerRequest: (id, method, params) => {
        const activeSession = prompting || backgroundToolCalls.size > 0 ? sessionId : undefined
        const { frame, approved, callId } = serverReply(
          id,
          method,
          params,
          spec.sandbox,
          cwd,
          readRoots,
          allow,
          activeSession,
          openToolCalls,
          backgroundToolCalls,
        )
        if (approved) {
          sawToolCall = true
          refusals = 0
          if (callId) approvedCalls.add(callId)
        } else if (method === "session/request_permission") {
          refusedLast = true
        }
        try {
          client.send(frame)
        } catch (err) {
          if (!(err instanceof StdioTransportError)) throw err
          void close()
        }
      },
      onNotification: (method, params) => {
        if (method !== "session/update") return
        const message = asRecord(params)
        if (!message || message.sessionId !== sessionId) return
        const update = asRecord(message.update)
        if (!update || typeof update.sessionUpdate !== "string") return

        switch (update.sessionUpdate) {
          case "current_mode_update": {
            if (!prompting && backgroundToolCalls.size === 0) return
            const mode = readString(update.currentModeId) ?? readString(update.modeId)
            if (mode) checkMode(mode)
            return
          }
          case "config_option_update": {
            if (!prompting && backgroundToolCalls.size === 0) return
            const modeOpt = findConfigOption(optionalConfigOptions(update), "mode", "mode")
            const updatedMode = typeof modeOpt?.currentValue === "string"
              ? modeOpt.currentValue
              : update.configId === "mode" && typeof update.value === "string"
                ? update.value
                : undefined
            if (updatedMode) checkMode(updatedMode)
            return
          }
          case "tool_call": {
            sawToolCall = true
            const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined
            if (!callId || completedToolCalls.has(callId)) return
            const state: ToolCallState = {
              toolCallId: callId,
              name: readString(update.name),
              kind: readString(update.kind),
              title: readString(update.title),
              status: readString(update.status),
              rawInput: update.rawInput,
              rawOutput: update.rawOutput,
              content: update.content,
              locations: update.locations,
            }
            ctx.onProgress({ kind: "tool", id: callId, name: callName(state), input: state.rawInput })
            checkApproved(state)
            if (isTerminalToolStatus(state.status)) {
              completedToolCalls.add(callId)
              ctx.onProgress({
                kind: "tool-result",
                id: callId,
                name: callName(state),
                output: extractToolOutput(state),
                isError: state.status !== "completed",
              })
            } else if (!prompting && backgroundToolCalls.size > 0) {
              backgroundToolCalls.set(callId, state)
            } else {
              openToolCalls.set(callId, state)
            }
            return
          }
          case "tool_call_update": {
            sawToolCall = true
            const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined
            if (!callId || completedToolCalls.has(callId)) return
            const open = openToolCalls.get(callId)
            const bg = open === undefined ? backgroundToolCalls.get(callId) : undefined
            if (bg !== undefined) {
              const merged = mergeToolCall(bg, update)
              checkApproved(merged)
              if (!isTerminalToolStatus(merged.status)) {
                backgroundToolCalls.set(callId, merged)
                return
              }
              backgroundToolCalls.delete(callId)
              completedToolCalls.add(callId)
              ctx.onProgress({
                kind: "tool-result",
                id: callId,
                name: callName(merged),
                output: extractToolOutput(merged),
                isError: merged.status !== "completed",
              })
              notifyBackgroundIdle()
              return
            }
            if (open === undefined && !prompting) return
            const merged = mergeToolCall(open ?? { toolCallId: callId }, update)
            checkApproved(merged)
            if (isTerminalToolStatus(merged.status)) {
              openToolCalls.delete(callId)
              completedToolCalls.add(callId)
              ctx.onProgress({
                kind: "tool-result",
                id: callId,
                name: callName(merged),
                output: extractToolOutput(merged),
                isError: merged.status !== "completed",
              })
            } else if (prompting) {
              openToolCalls.set(callId, merged)
            }
            return
          }
          case "agent_message_chunk": {
            if (!prompting) return
            const content = asRecord(update.content)
            if (content?.type !== "text" || typeof content.text !== "string") return
            text += content.text
            if (content.text.trim()) refusedLast = false
            ctx.onProgress({ kind: "text", text: content.text })
            if (!sawAnswerBytes && content.text.trim()) {
              sawAnswerBytes = true
              ctx.onProgress({ kind: "phase", phase: "antigravity-response" })
            }
            return
          }
          case "agent_thought_chunk": {
            if (!prompting) return
            const content = asRecord(update.content)
            if (content?.type !== "text" || typeof content.text !== "string") return
            sawReasoning = true
            ctx.onProgress({ kind: "reasoning", text: content.text })
            return
          }
          case "usage_update": {
            if (!prompting) return
            if (typeof update.used === "number" && Number.isFinite(update.used)) {
              lastUsedTokens = update.used
            }
            return
          }
        }
      },
      onProcessGone: (err) => {
        if (rejectBgWait) {
          const reject = rejectBgWait
          resolveBgWait = undefined
          rejectBgWait = undefined
          reject(err)
        }
      },
    })

    const cancel = () => {
      if (sessionId && prompting && client.alive) {
        try {
          client.send(encodeNotification("session/cancel", { sessionId }))
        } catch {
          // Teardown below does not rely on a delivered cancel frame.
        }
      }
      if (rejectBgWait) {
        const reject = rejectBgWait
        resolveBgWait = undefined
        rejectBgWait = undefined
        reject(new AgentInterrupted())
      }
      void close()
    }

    const waitForBackgroundCalls = (timeoutMs: number) => {
      if (backgroundToolCalls.size === 0) return Promise.resolve()
      if (ctx.signal.aborted) return Promise.reject(new AgentInterrupted())
      if (!client.alive) return Promise.reject(failure("transport_error", "Antigravity ACP exited while background commands were running"))
      return new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = (fn: () => void) => {
          if (timer) clearTimeout(timer)
          resolveBgWait = undefined
          rejectBgWait = undefined
          fn()
        }
        resolveBgWait = () => done(resolve)
        rejectBgWait = (err: Error) => done(() => reject(err))
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            done(() => reject(failure("request_timeout", `Antigravity background commands timed out after ${timeoutMs}ms`)))
          }, timeoutMs)
          timer.unref?.()
        }
      })
    }

    try {
      if (ctx.signal.aborted) throw new AgentInterrupted()
      ctx.signal.addEventListener("abort", cancel, { once: true })
      client.start()
      if (client.pid !== undefined) ctx.onSpawn?.(client.pid)

      const init = asRecord(await client.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "omegacode", version: "0.1.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }))
      if (init?.protocolVersion !== 1) {
        throw failure("protocol_error", "Antigravity did not negotiate ACP v1")
      }

      const supportsSystemPromptAppend = asRecord(asRecord(asRecord(init.agentCapabilities)?._meta)?.antigravity)
        ?.systemPrompt !== undefined
        && asRecord(asRecord(asRecord(asRecord(init.agentCapabilities)?._meta)?.antigravity)?.systemPrompt)?.append === true

      const sessionParams: Record<string, unknown> = { cwd, mcpServers: [] }
      const instructions = [spec.instructions, readRoots && readRootsRule(readRoots, allow)].filter(Boolean).join("\n\n")
      if (supportsSystemPromptAppend && instructions) {
        sessionParams._meta = { antigravity: { systemPrompt: { append: instructions } } }
      }
      const session = asRecord(await client.request("session/new", sessionParams))
      if (typeof session?.sessionId !== "string" || !session.sessionId) {
        throw failure("protocol_error", "Antigravity did not return an ACP session ID")
      }
      sessionId = session.sessionId

      const selection = resolveModelSelection(requestedModel, spec.effort as AntigravityEffort | undefined, session)
      await applySessionSelection(client, sessionId, session, selection, spec.sandbox)

      const promptTimeoutMs = this.opts.promptTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
      const bgTimeoutMs = this.opts.backgroundTimeoutMs ?? promptTimeoutMs
      let priorText = ""
      let nextPrompt = buildPrompt(spec, supportsSystemPromptAppend ? undefined : instructions)

      for (;;) {
        prompting = true
        const result = asRecord(await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: nextPrompt }],
        }, promptTimeoutMs))
        prompting = false
        if (violationErr) throw violationErr

        const stopReason = typeof result?.stopReason === "string" ? result.stopReason : undefined
        if (stopReason !== "end_turn") {
          for (const [id, call] of openToolCalls) {
            completedToolCalls.add(id)
            ctx.onProgress({
              kind: "tool-result",
              id,
              name: callName(call),
              output: `Turn ended with stop reason: ${stopReason ?? "unknown"}`,
              isError: true,
            })
          }
          openToolCalls.clear()
          closeRemainingBackgroundCalls("Turn interrupted")
          throw failure("turn_incomplete", `Antigravity ended turn with ${stopReason ?? "unknown stopReason"}`)
        }
        const failed = failedTurn(result, text)
        if (failed) throw failed

        if (openToolCalls.size === 0) {
          if (!refusedLast) break
          refusals += 1
          if (refusals > MAX_REFUSAL_CONTINUATIONS + 1) {
            throw failure("turn_incomplete", `Antigravity kept asking for calls that ${spec.sandbox} mode refuses`)
          }
          refusedLast = false
          if (text.trim()) priorText = text
          text = ""
          nextPrompt = refusals > MAX_REFUSAL_CONTINUATIONS
            ? "A call was refused again. Call no more tools. Write your complete final answer now from what you have, and say in it what you could not do."
            : `A call was refused. ${readRoots ? readRootsRule(readRoots, allow) : writeRule(cwd)}\nContinue without the refused call and provide your complete final answer. If you could not do something the task needs, say so in the answer.`
          continue
        }

        for (const [id, call] of openToolCalls) backgroundToolCalls.set(id, call)
        openToolCalls.clear()
        if (continuations >= MAX_BACKGROUND_CONTINUATIONS) {
          throw failure("turn_incomplete", "Antigravity exceeded background command continuation limit")
        }
        await waitForBackgroundCalls(bgTimeoutMs)
        if (violationErr) throw violationErr

        continuations += 1
        if (text.trim()) priorText = text
        text = ""
        nextPrompt = "Background command(s) finished. Continue and provide your complete final answer."
      }

      if (!text.trim() && priorText.trim()) text = priorText
      text = text.trimEnd()
      if (!text.trim()) {
        throw failure("no_result", "Antigravity completed the ACP turn without assistant text")
      }
      if (
        !sawToolCall
        && !sawReasoning
        && continuations === 0
        && (lastUsedTokens === undefined || lastUsedTokens === 0)
        && isSoftQuotaBanner(text.trim())
      ) {
        throw failure("quota_exceeded", "Antigravity profile quota exceeded")
      }

      let structured: unknown
      if (spec.schema) {
        try {
          structured = parseJsonLoose(text)
        } catch {
          // The workflow runtime owns schema validation and corrective retry.
        }
      }
      return { text, structured, status: "completed", usage: emptyUsage() }
    } catch (err) {
      closeRemainingBackgroundCalls("Background command interrupted")
      if (ctx.signal.aborted || err instanceof AgentInterrupted) throw new AgentInterrupted()
      const sideEffectsStarted = sawToolCall || continuations > 0
      const mapped = (() => {
        if (violationErr) return violationErr
        if (err instanceof JsonRpcResponseError) return classifyRpcError(err)
        if (err instanceof StdioTransportError) {
          if (err.code === "request_timeout") {
            cancel()
            return failure("request_timeout", err.message)
          }
          if (err.code === "spawn_failed" && /ENOENT|not found|EACCES/i.test(err.message)) {
            return failure("binary_not_found", `cannot execute "${bin}" — is agy installed and on PATH?`)
          }
          if (err.code === "process_exited") {
            return failure("transport_error", `agy ended before its turn did: ${err.message.split("\n", 1)[0]}`)
          }
          return failure("transport_error", "Antigravity ACP stdio failed; check the agy executable and login")
        }
        return err
      })()
      throw sideEffectsStarted ? new NonFallbackError(mapped) : mapped
    } finally {
      ctx.signal.removeEventListener("abort", cancel)
      closeRemainingBackgroundCalls("Background command interrupted")
      await close()
    }
  }
}

export function sandboxToMode(sandbox: Sandbox): "default" | "accept-edits" | "auto" {
  const mode = SANDBOX_TO_MODE[sandbox]
  // Enforce invariant: `auto` must never run outside `danger-full-access`.
  if (mode === "auto" && sandbox !== "danger-full-access") {
    throw failure("invalid_config", "Antigravity auto mode is allowed only under danger-full-access")
  }
  return mode
}

function resolveModelSelection(
  requestedModel: string,
  requestedEffort: AntigravityEffort | undefined,
  session: Record<string, unknown>,
): ResolvedSelection {
  const models = asRecord(session.models)
  const rawAvailable = Array.isArray(models?.availableModels) ? models.availableModels : []
  const currentModelId = typeof models?.currentModelId === "string" ? models.currentModelId : undefined
  const native = new Map<string, NativeModelEntry>()
  const variantsByFamily = new Map<string, AntigravityEffort[]>()

  for (const item of rawAvailable) {
    const rec = asRecord(item)
    const modelId = readString(rec?.modelId)
    if (!modelId) continue
    if (native.has(modelId)) throw failure("protocol_error", "Antigravity advertised duplicate model IDs")
    const match = EFFORT_SUFFIX_RE.exec(modelId)
    const family = match?.[1] ?? modelId
    const effort = match ? (match[2] as AntigravityEffort) : null
    native.set(modelId, { family, effort })
    if (effort) {
      variantsByFamily.set(family, [...(variantsByFamily.get(family) ?? []), effort])
    } else if (!variantsByFamily.has(family)) {
      variantsByFamily.set(family, [])
    }
  }

  // Fallback for synthetic fixtures that advertise configOptions without models.availableModels.
  if (native.size === 0) {
    const options = optionalConfigOptions(session)
    const modelOpt = findConfigOption(options, "model", "model")
    const effortOpt = findConfigOption(options, "thought_level", "thought_level")
    if (modelOpt && offers(modelOpt, requestedModel)) {
      if (requestedEffort !== undefined && effortOpt && !offers(effortOpt, requestedEffort)) {
        throw failure("invalid_config", `Antigravity has no advertised ${requestedEffort} variant for ${requestedModel}`)
      }
      if (!effortOpt && requestedEffort !== undefined && requestedEffort !== "medium") {
        throw failure(
          "invalid_config",
          `Antigravity model ${requestedModel} does not accept explicit effort ${requestedEffort}`,
        )
      }
      return { family: requestedModel, effort: effortOpt ? requestedEffort : undefined, wireId: requestedModel }
    }
    throw failure("invalid_config", `Antigravity did not advertise model ${requestedModel}`)
  }

  const exact = native.get(requestedModel)
  if (exact) {
    if (exact.effort !== null) {
      if (requestedEffort !== undefined && requestedEffort !== exact.effort) {
        throw failure(
          "invalid_config",
          `Antigravity variant ${requestedModel} pins effort ${exact.effort}; cannot override with ${requestedEffort}`,
        )
      }
      return { family: exact.family, effort: exact.effort, wireId: requestedModel }
    }
    const familyVariants = variantsByFamily.get(requestedModel) ?? []
    if (familyVariants.length === 0) {
      if (requestedEffort !== undefined && requestedEffort !== "medium") {
        throw failure(
          "invalid_config",
          `Antigravity model ${requestedModel} has no effort variants and only accepts default/medium effort (got ${requestedEffort})`,
        )
      }
      // Unsuffixed wire model (such as gemini-pro-orchestrator-neon) has no thought_level variants.
      return { family: requestedModel, effort: undefined, wireId: requestedModel }
    }
  }

  if (variantsByFamily.has(requestedModel)) {
    if (requestedEffort !== undefined) {
      const wireId = `${requestedModel}-${requestedEffort}`
      if (!native.has(wireId)) {
        throw failure(
          "invalid_config",
          `Antigravity has no advertised ${requestedEffort} variant for ${requestedModel}`,
        )
      }
      return { family: requestedModel, effort: requestedEffort, wireId }
    }
    const currentEntry = currentModelId ? native.get(currentModelId) : undefined
    if (currentModelId && currentEntry?.family === requestedModel) {
      return { family: requestedModel, effort: currentEntry.effort ?? undefined, wireId: currentModelId }
    }
    throw failure("invalid_config", `Select an explicit effort for Antigravity model ${requestedModel}`)
  }

  throw failure("invalid_config", `Unknown or unadvertised Antigravity model: ${requestedModel}`)
}

async function applySessionSelection(
  client: JsonRpcStdioClient,
  sessionId: string,
  session: Record<string, unknown>,
  selection: ResolvedSelection,
  sandbox: Sandbox,
): Promise<void> {
  const targetMode = sandboxToMode(sandbox)
  let options = optionalConfigOptions(session)
  const modelOpt = findConfigOption(options, "model", "model")

  const setOption = async (opt: ConfigOption, value: string): Promise<ConfigOption[]> => {
    if (!offers(opt, value)) {
      throw failure("invalid_config", `Antigravity did not offer ${opt.id}=${JSON.stringify(value)}`)
    }
    const reply = await client.request("session/set_config_option", { sessionId, configId: opt.id, value })
    const next = optionalConfigOptions(reply)
    const updated = findConfigOption(next, opt.id, opt.category)
    if (!updated || updated.currentValue !== value) {
      throw failure("invalid_config", `Antigravity did not retain ${opt.id}=${JSON.stringify(value)}`)
    }
    return next
  }

  if (modelOpt) {
    options = await setOption(modelOpt, selection.family)
    if (selection.effort !== undefined) {
      const effortOpt = findConfigOption(options, "thought_level", "thought_level")
        ?? findConfigOption(options, "reasoning", "thought_level")
      if (!effortOpt) {
        throw failure("invalid_config", `Antigravity did not advertise a thought_level selector for ${selection.family}`)
      }
      options = await setOption(effortOpt, selection.effort)
    }
  } else {
    const models = asRecord(session.models)
    if (models?.currentModelId !== selection.wireId) {
      const modelReply = asRecord(await client.request("session/set_model", { sessionId, modelId: selection.wireId }))
      const retainedModel = readString(modelReply?.currentModelId) ?? readString(modelReply?.modelId)
      if (retainedModel && retainedModel !== selection.wireId) {
        throw failure("invalid_config", `Antigravity did not retain model ${selection.wireId}`)
      }
    }
  }

  const modeOpt = findConfigOption(options, "mode", "mode")
  if (modeOpt) {
    options = await setOption(modeOpt, targetMode)
    const verifiedModel = findConfigOption(options, "model", "model")
    if (verifiedModel && verifiedModel.currentValue !== selection.family) {
      throw failure("invalid_config", `Antigravity did not retain model ${selection.family}`)
    }
    if (selection.effort !== undefined) {
      const verifiedEffort = findConfigOption(options, "thought_level", "thought_level")
        ?? findConfigOption(options, "reasoning", "thought_level")
      if (verifiedEffort && verifiedEffort.currentValue !== selection.effort) {
        throw failure("invalid_config", `Antigravity did not retain effort ${selection.effort}`)
      }
    }
    return
  }

  const legacyModes = asRecord(session.modes)
  const availableModes = Array.isArray(legacyModes?.availableModes) ? legacyModes.availableModes : []
  const offersLegacyMode = availableModes.some((m) => asRecord(m)?.id === targetMode)
  if (!offersLegacyMode) {
    throw failure("invalid_config", `Antigravity did not advertise ACP mode ${JSON.stringify(targetMode)}`)
  }
  if (legacyModes?.currentModeId !== targetMode) {
    const modeReply = asRecord(await client.request("session/set_mode", { sessionId, modeId: targetMode }))
    const retainedMode = readString(modeReply?.currentModeId) ?? readString(modeReply?.modeId)
    if (retainedMode && retainedMode !== targetMode) {
      throw failure("invalid_config", `Antigravity did not retain mode ${targetMode}`)
    }
  }
}

/** The path the system opens: ".." after a link leaves the link's target, not the folder that holds the link. */
function followPath(base: string, path: string): string {
  let current = isAbsolute(path) ? parse(path).root : base
  for (const part of path.split(/[\\/]/)) {
    if (part === "" || part === ".") continue
    const next = join(current, part)
    try {
      current = realpathSync(next)
    } catch {
      current = next
    }
  }
  return current
}

export function evaluatePermissionDecision(
  sandbox: Sandbox,
  cwd: string,
  toolCall: Record<string, unknown> | undefined,
  priorToolCall?: Record<string, unknown>,
  readRoots?: readonly string[],
  allow?: ReadonlySet<AntigravityAllow>,
): "allow_once" | "reject_once" {
  if (sandbox === "danger-full-access") return "allow_once"

  const calls = [toolCall, priorToolCall].filter((c): c is Record<string, unknown> => c !== undefined)
  if (calls.length === 0) return "reject_once"

  const kinds = [...new Set(calls.map((c) => readString(c.kind)).filter((k): k is string => k !== undefined))]
  if (kinds.length !== 1) return "reject_once"
  const kind = kinds[0]!

  if (kind === "think") return "allow_once"

  const locations = calls.flatMap((c) => (Array.isArray(c.locations) ? c.locations : []))
  const rawInputs = calls.map((c) => asRecord(c.rawInput)).filter((r): r is Record<string, unknown> => r !== undefined)

  if (sandbox === "read-only") {
    const roots = readRoots ?? [cwd]
    const allowGit = allow?.has("git") ?? false
    const allowWeb = allow?.has("web") ?? false
    // A tool may drop "link/.." from a path before it opens it or let the system follow the link first: both must be inside.
    const insideFrom = (base: string) => (path: string) =>
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(path)
      && [resolve(base, path), followPath(base, path)].every((target) => roots.some((root) => withinCwd(root, target)))
    if (kind === "other") return calls.every((c) => c.title === "Run update_steps") ? "allow_once" : "reject_once"
    if (kind === "read" || kind === "search") {
      const paths = extractPaths(locations, rawInputs, READ_PATH_KEYS)
      if (paths === null) return "reject_once"
      if (paths.length > 0) return paths.every(insideFrom(cwd)) ? "allow_once" : "reject_once"
      return kind === "search" && allowWeb && isWebSearchCall(calls, rawInputs) ? "allow_once" : "reject_once"
    }
    if (kind === "fetch") {
      return allowWeb && isWebFetchCall(locations, rawInputs) ? "allow_once" : "reject_once"
    }
    if (kind === "execute") {
      const allowed = rawInputs.length > 0 && rawInputs.every((input) => {
        const bases = [input.Cwd, input.cwd].filter((dir) => dir !== undefined)
          .map((dir) => typeof dir === "string" ? normalizeCandidatePath(dir) : null)
        const cmds = readCommands([input])
        return cmds !== undefined && (bases.length > 0 ? bases : [cwd]).every((base) =>
          base !== null && insideFrom(cwd)(base)
          && cmds.every((cmd) => readsOnlyInside(cmd, insideFrom(followPath(cwd, base)), { allowGit })))
      })
      return allowed ? "allow_once" : "reject_once"
    }
    return "reject_once"
  }

  // workspace-write
  if (kind === "read" || kind === "search") {
    const paths = extractPaths(locations, rawInputs, READ_PATH_KEYS)
    return paths !== null && paths.length > 0 && paths.every((p) => withinCwd(cwd, p)) && rawInputsCwdAllowed(cwd, rawInputs)
      ? "allow_once"
      : "reject_once"
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const paths = extractPaths(locations, rawInputs, WRITE_PATH_KEYS)
    return paths !== null && paths.length > 0 && paths.every((p) => withinCwd(cwd, p)) && rawInputsCwdAllowed(cwd, rawInputs)
      ? "allow_once"
      : "reject_once"
  }
  if (kind === "execute") {
    const cmds = readCommands(rawInputs)
    if (!cmds || cmds.some((cmd) => antigravityBashOutsideCwd(cwd, cmd) !== undefined)) return "reject_once"
    return rawInputsCwdAllowed(cwd, rawInputs) ? "allow_once" : "reject_once"
  }
  return "reject_once"
}

function serverReply(
  id: JsonRpcId,
  method: string,
  params: unknown,
  sandbox: Sandbox,
  cwd: string,
  readRoots: readonly string[] | undefined,
  allow: ReadonlySet<AntigravityAllow>,
  activeSession?: string,
  openToolCalls?: ReadonlyMap<string, ToolCallState>,
  backgroundToolCalls?: ReadonlyMap<string, ToolCallState>,
): { frame: string; approved: boolean; callId?: string } {
  if (method === "session/request_permission") {
    const request = asRecord(params)
    const rawCall = asRecord(request?.toolCall)
    const callId = readString(rawCall?.toolCallId)
    const prior = callId ? (openToolCalls?.get(callId) ?? backgroundToolCalls?.get(callId)) : undefined
    const priorCall: Record<string, unknown> | undefined = prior
      ? { name: prior.name, kind: prior.kind, title: prior.title, rawInput: prior.rawInput, locations: prior.locations }
      : undefined
    const primaryCall = rawCall ?? priorCall
    const secondaryCall = rawCall ? priorCall : undefined
    const options: unknown[] = Array.isArray(request?.options) ? request.options : []
    const active = activeSession !== undefined && request?.sessionId === activeSession
    const wanted = active ? evaluatePermissionDecision(sandbox, cwd, primaryCall, secondaryCall, readRoots, allow) : "reject_once"
    const option = options.map(asRecord).find((candidate) =>
      candidate?.kind === wanted && typeof candidate.optionId === "string",
    )
    return {
      frame: encodeResult(id, {
        outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" },
      }),
      approved: active && wanted === "allow_once" && option !== undefined,
      callId,
    }
  }
  return {
    frame: JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Client method not supported" } }),
    approved: false,
  }
}

function normalizeCandidatePath(raw: string): string | null {
  const t = raw.trim()
  if (!t) return null
  if (/\$(?:\{?(?:HOME|PWD|OLDPWD)\b|\()/.test(t) || t.includes("`") || (t.startsWith("~") && t !== "~" && !t.startsWith("~/"))) {
    return null
  }
  if (t === "~") return homedir()
  if (t.startsWith("~/")) return join(homedir(), t.slice(2))
  return t
}

function pushNormalizedValue(out: string[], value: unknown): boolean {
  if (typeof value === "string") {
    if (!value.trim()) return true
    const norm = normalizeCandidatePath(value)
    if (norm === null) return false
    out.push(norm)
    return true
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!pushNormalizedValue(out, item)) return false
    }
  }
  return true
}

function extractPaths(
  locations: unknown[],
  rawInputs: Record<string, unknown>[],
  keys: string[],
): string[] | null {
  const out: string[] = []
  for (const loc of locations) {
    const rawPath = asRecord(loc)?.path
    if (typeof rawPath === "string" && rawPath.trim()) {
      const norm = normalizeCandidatePath(rawPath)
      if (norm === null) return null
      out.push(norm)
    }
  }
  const allKeys = [...keys, ...PATH_ARRAY_KEYS]
  for (const rawInput of rawInputs) {
    for (const key of allKeys) {
      if (!pushNormalizedValue(out, rawInput[key])) return null
    }
  }
  return out
}

function readCommands(rawInputs: Record<string, unknown>[]): string[] | undefined {
  const cmds: string[] = []
  for (const rawInput of rawInputs) {
    const cmd = rawInput.CommandLine ?? rawInput.command
    if (typeof cmd === "string" && cmd.trim()) cmds.push(cmd)
    else if (cmd !== undefined) return undefined
  }
  return cmds.length > 0 ? cmds : undefined
}

function rawInputsCwdAllowed(cwd: string, rawInputs: Record<string, unknown>[]): boolean {
  for (const rawInput of rawInputs) {
    for (const key of ["Cwd", "cwd"]) {
      if (key in rawInput && rawInput[key] !== undefined) {
        const val = rawInput[key]
        if (typeof val !== "string" || !val.trim()) return false
        const norm = normalizeCandidatePath(val)
        if (norm === null || !withinCwd(cwd, norm)) return false
      }
    }
  }
  return true
}

function stripShellGroupDelims(token: string): string {
  return token.includes("${")
    ? token.replace(/^[({]+/, "")
    : token.replace(/^[({]+|[)}]+$/g, "")
}

function shellTokens(segment: string): { base: string; args: string[] } | undefined {
  const tokens = segment
    .trim()
    .split(/\s+/)
    .map(stripShellGroupDelims)
    .filter(Boolean)
  let i = 0
  while (
    i < tokens.length
    && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!) || tokens[i] === "env" || tokens[i] === "builtin" || tokens[i] === "command")
  ) {
    i += 1
  }
  const prog = tokens[i]
  if (!prog) return undefined
  const base = prog.split("/").pop() ?? prog
  return { base, args: tokens.slice(i + 1) }
}

function unquoteToken(s: string): string {
  return s.replace(/^['"]|['"]$/g, "")
}

function hasOutsideCd(cwd: string, command: string): boolean {
  for (const seg of command.split(/&&|\|\||\||;|&|\r?\n/)) {
    const parsed = shellTokens(seg)
    if (!parsed || (parsed.base !== "cd" && parsed.base !== "pushd")) continue
    const arg = parsed.args.find((t) => t === "-" || (!t.startsWith("-") && !/[<>]/.test(t)))
    if (arg === "-") return true
    const rawTarget = arg ? unquoteToken(arg) : "~"
    const norm = normalizeCandidatePath(rawTarget)
    if (norm === null || !withinCwd(cwd, norm)) return true
  }
  return false
}

const ANTIGRAVITY_WRITE_PROGS = new Set([
  "rm",
  "rmdir",
  "mkdir",
  "touch",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "mv",
  "cp",
  "ln",
  "install",
])
const TARGET_FLAGS = new Set(["-o", "--output", "-t", "--target-directory"])

function antigravityBashOutsideCwd(cwd: string, command: string): string | undefined {
  const claudeEscape = bashWriteOutsideCwd(cwd, command)
  if (claudeEscape !== undefined) return claudeEscape
  if (hasOutsideCd(cwd, command)) return "cd outside cwd"

  for (const m of command.matchAll(/\d*(?:>>?|>\||&>)\s*([^\s|;&<>]+)/g)) {
    const rawTarget = m[1]!.includes("${") ? m[1]! : m[1]!.replace(/[)}]+$/, "")
    const target = unquoteToken(rawTarget)
    if (!target || DEV_SINKS.has(target)) continue
    const norm = normalizeCandidatePath(target)
    if (norm === null || !withinCwd(cwd, norm)) return target
  }

  for (const seg of command.split(/&&|\|\||\||;|&|\r?\n/)) {
    const parsed = shellTokens(seg)
    if (!parsed) continue
    for (let i = 0; i < parsed.args.length; i += 1) {
      const tok = parsed.args[i]!
      let flagTarget: string | undefined
      if (tok.startsWith("--output=")) flagTarget = tok.slice("--output=".length)
      else if (tok.startsWith("--target-directory=")) flagTarget = tok.slice("--target-directory=".length)
      else if (TARGET_FLAGS.has(tok) && i + 1 < parsed.args.length) {
        flagTarget = parsed.args[i + 1]!
        i += 1
      } else if (!tok.startsWith("--") && (tok.startsWith("-o") || tok.startsWith("-t")) && tok.length > 2) {
        flagTarget = tok.slice(2)
      }
      if (flagTarget !== undefined) {
        const cleaned = unquoteToken(flagTarget)
        if (cleaned && !DEV_SINKS.has(cleaned)) {
          const norm = normalizeCandidatePath(cleaned)
          if (norm === null || !withinCwd(cwd, norm)) return cleaned
        }
      }
    }
    if (ANTIGRAVITY_WRITE_PROGS.has(parsed.base)) {
      for (const arg of parsed.args) {
        if (arg.startsWith("-") || /[<>]/.test(arg)) continue
        const cleaned = unquoteToken(arg)
        if (!cleaned) continue
        const norm = normalizeCandidatePath(cleaned)
        if (norm === null || !withinCwd(cwd, norm)) return cleaned
      }
    }
  }
  return undefined
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new AgentInterrupted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AgentInterrupted())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

function isWebSearchCall(calls: Record<string, unknown>[], rawInputs: Record<string, unknown>[]): boolean {
  return rawInputs.length > 0
    && rawInputs.every((input) => readString(input.query) !== undefined)
    && calls.some((c) => c.name === "search_web" || (typeof c.title === "string" && c.title.endsWith(" on Web")))
    && calls.every((c) => c.name === undefined || c.name === "search_web")
}

function isWebFetchCall(locations: unknown[], rawInputs: Record<string, unknown>[]): boolean {
  const paths = extractPaths(locations, rawInputs, READ_PATH_KEYS)
  if (paths === null || paths.length > 0) return false
  const urls: string[] = []
  for (const input of rawInputs) {
    for (const key of ["Url", "url", "Uri", "uri"]) {
      const value = input[key]
      if (value === undefined) continue
      if (typeof value !== "string" || !value.trim()) return false
      urls.push(value.trim())
    }
  }
  return urls.length > 0 && urls.every((url) => /^https?:\/\//i.test(url))
}

function readRootsRule(readRoots: string[], allow: ReadonlySet<AntigravityAllow>): string {
  const git = allow.has("git")
  const web = allow.has("web")
  const shellAllowed = git
    ? "ls, find, fd, rg, grep, cat, head, tail, wc, sort, uniq, cut, tr, or read-only git (without -C, --git-dir, --work-tree, --no-index or outside paths)"
    : "ls, find, fd, rg, grep, cat, head, tail, wc, sort, uniq, cut or tr"
  const shellBlocked = git
    ? "redirection to files, unquoted wildcards, cd and following links do not"
    : "redirection to files, unquoted wildcards, cd, git and following links do not"
  const other = web
    ? "Web search and HTTP(S) fetch are allowed; every other tool is refused, subagents included."
    : "Every other tool is refused, web search and subagents included."
  return [
    "This run can read only these paths and what is below them:",
    ...new Set(readRoots.map((root) => `- ${root}`)),
    `Read files with read_file. To list or search, run one of ${shellAllowed} with paths inside those roots, quoting every pattern. Pipes between them work; ${shellBlocked}. ${other}`,
  ].join("\n")
}

function writeRule(cwd: string): string {
  return `This run can read, change and run commands only inside ${cwd}; paths outside it, cd out of it, web search and subagents are refused.`
}

function buildPrompt(spec: AgentSpec, instructions: string | undefined): string {
  return [
    instructions,
    spec.prompt,
    spec.schema && `Write the answer as a single JSON value conforming to this JSON Schema:\n${JSON.stringify(spec.schema)}`,
  ].filter(Boolean).join("\n\n")
}

const API_ERROR = /^\u26A0\uFE0F?\s*[A-Z][A-Z_]* \(code \d+\)/
const TRANSIENT_ERROR = /\b(?:UNAVAILABLE|DEADLINE_EXCEEDED)\b/

/**
 * agy ends a turn that failed as if it had completed, with the error as its message behind a warning sign.
 * Such a turn has no usage; one that failed after some model calls can have it, so then only an API error counts.
 */
function failedTurn(result: Record<string, unknown> | undefined, turnText: string): AgentError | undefined {
  const message = turnText.trim()
  if (!message.startsWith("\u26A0") || (result?.usage !== undefined && !API_ERROR.test(message))) return undefined
  if (isSoftQuotaBanner(message) || /RESOURCE_EXHAUSTED/.test(message)) return failure("quota_exceeded", "Antigravity profile quota exceeded")
  const code = TRANSIENT_ERROR.test(message) ? "rate_limited" : "provider_error"
  return new AgentError({
    provider: PROVIDER,
    code,
    message: `Antigravity's turn failed: ${message.replace(/^\u26A0\uFE0F?\s*/, "").slice(0, 300)}`,
    retryable: code === "rate_limited",
  })
}

function isSoftQuotaBanner(text: string): boolean {
  return /^\u26A0\uFE0F?\s*(?:individual\s+)?(?:quota|usage\s+limit)\s+(?:reached|exceeded)\b/i.test(text)
}

function classifyRpcError(err: JsonRpcResponseError): AgentError {
  const msg = err.rpc.message ?? ""
  if (err.rpc.code === -32000 || /unauthenticated|auth(?:entication)?\s*required|invalid_grant|sign in/i.test(msg)) {
    return failure("auth_required", AUTH_REQUIRED, err)
  }
  if (err.rpc.code === 429 || /resource_exhausted|quota|usage limit|limit reached/i.test(msg)) {
    return failure("quota_exceeded", "Antigravity profile quota exceeded", err)
  }
  if (/rate[_ -]?limit|too many requests|overload|unavailable/i.test(msg)) {
    return new AgentError({
      provider: PROVIDER,
      code: "rate_limited",
      message: `Antigravity temporarily rate-limited or overloaded (ACP ${err.rpc.code})`,
      retryable: true,
    })
  }
  return failure("provider_error", "Antigravity rejected an ACP request", err)
}

type ConfigOption = Record<string, unknown> & { id: string; category?: string; currentValue?: unknown }

function optionalConfigOptions(response: unknown): ConfigOption[] {
  const options = asRecord(response)?.configOptions
  if (!Array.isArray(options)) return []
  return options.map(asRecord).filter((option): option is ConfigOption =>
    typeof option?.id === "string" && (option.type === undefined || option.type === "select"),
  )
}

function findConfigOption(options: ConfigOption[], id: string, category?: string): ConfigOption | undefined {
  return options.find((opt) => opt.id === id || (category !== undefined && opt.category === category))
}

function offers(option: ConfigOption, value: string): boolean {
  const choices = option.options
  if (!Array.isArray(choices)) return false
  return choices.some((item) => {
    const choice = asRecord(item)
    return choice?.value === value
      || (Array.isArray(choice?.options) && choice.options.some((nested) => asRecord(nested)?.value === value))
  })
}

function mergeToolCall(prev: ToolCallState, update: Record<string, unknown>): ToolCallState {
  return {
    toolCallId: prev.toolCallId,
    name: readString(update.name) ?? prev.name,
    kind: readString(update.kind) ?? prev.kind,
    title: readString(update.title) ?? prev.title,
    status: readString(update.status) ?? prev.status,
    rawInput: update.rawInput !== undefined ? update.rawInput : prev.rawInput,
    rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev.rawOutput,
    content: update.content !== undefined ? update.content : prev.content,
    locations: update.locations !== undefined ? update.locations : prev.locations,
  }
}

function isTerminalToolStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_TOOL_STATUSES.has(status)
}

function callName(call: ToolCallState): string {
  return call.title ?? call.kind ?? "tool"
}

function extractToolOutput(call: ToolCallState): string | undefined {
  const raw = asRecord(call.rawOutput)
  if (typeof raw?.output === "string") return raw.output
  if (Array.isArray(call.content)) {
    const texts = call.content
      .map((item) => {
        const block = asRecord(item)
        const inner = asRecord(block?.content)
        if (typeof inner?.text === "string") return inner.text
        if (typeof block?.text === "string") return block.text
        return undefined
      })
      .filter((t): t is string => t !== undefined)
    if (texts.length > 0) return texts.join("\n")
  }
  if (call.rawOutput !== undefined) {
    try {
      return JSON.stringify(call.rawOutput)
    } catch {
      return undefined
    }
  }
  return undefined
}

function failure(code: string, message: string, rpc?: JsonRpcResponseError): AgentError {
  return new AgentError({
    provider: PROVIDER,
    code,
    message: rpc ? `${message} (ACP ${rpc.rpc.code})` : message,
  })
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}
