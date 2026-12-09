import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { emptyUsage, type AgentResult, type AgentSpec, type Effort, type Sandbox } from "../dsl/types.js"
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
import { bashWriteOutsideCwd, isReadOnlyBash, withinCwd } from "./claude.js"
import { encodeNotification, encodeResult, type JsonRpcId } from "./codex-protocol.js"
import { AgentError, AgentInterrupted, type Worker, type WorkerContext } from "./index.js"
import { JsonRpcResponseError, JsonRpcStdioClient, StdioTransportError } from "./jsonrpc-stdio.js"
import { assertValidSchema, parseJsonLoose } from "./schema.js"
import { DEFAULT_KILL_GRACE_MS, DEFAULT_STALL_TIMEOUT_MS } from "./subprocess-jsonl.js"

const PROVIDER = "acp-antigravity" as const
export const ANTIGRAVITY_MIN_VERSION = "1.5.13"

const SETUP_TIMEOUT_MS = 60_000
const DEFAULT_USAGE_TIMEOUT_MS = 15_000
const MAX_BACKGROUND_CONTINUATIONS = 5
const AUTH_REQUIRED = "Antigravity ACP requires a signed-in agy profile on this host"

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

  constructor(private readonly opts: AntigravityAcpWorkerOptions = {}) {
    this.usageCache = new AntigravityUsageCache(opts.now)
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

    const cwd = await realpath(spec.cwd).catch(() => {
      throw failure("invalid_config", "Antigravity ACP could not resolve the working directory")
    })
    if (ctx.signal.aborted) throw new AgentInterrupted()

    const controller = new AbortController()
    const abort = () => controller.abort()
    ctx.signal.addEventListener("abort", abort, { once: true })
    const attempt = this.runWithProfiles(spec, requestedModel, cwd, { ...ctx, signal: controller.signal })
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

  private async runWithProfiles(
    spec: AgentSpec,
    requestedModel: string,
    cwd: string,
    ctx: WorkerContext,
  ): Promise<AgentResult> {
    const bin = this.opts.bin ?? process.env.AGY_BIN ?? "agy"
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
        return await this.runAttempt(spec, requestedModel, cwd, home, bin, profile, geminiDir, ctx)
      } catch (err) {
        if (ctx.signal.aborted || err instanceof AgentInterrupted) throw new AgentInterrupted()
        const isProfileFallbackError = err instanceof AgentError
          && (err.code === "quota_exceeded" || err.code === "rate_limited" || err.code === "auth_required")
        if (!isProfileFallbackError) throw err

        this.usageCache.markUnavailable(
          profile.label,
          err.code === "auth_required" ? "auth" : "quota",
          requestedModel,
        )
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
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)])
    const rooms = new Map<string, number | null>()

    await Promise.all(signedIn.map(async (profile) => {
      const usage = await this.usageCache
        .get(profile, () => probeFn(bin, profile, cwd, probeSignal))
        .catch((): AntigravityUsageResult => ({ status: "error", message: "probe failed" }))
      rooms.set(profile.label, this.usageCache.headroom(usage, profile.label, requestedModel))
    }))

    return orderAntigravityProfiles(signedIn, rooms)
  }

  private async runAttempt(
    spec: AgentSpec,
    requestedModel: string,
    cwd: string,
    home: string,
    bin: string,
    profile: AgyProfile,
    geminiDir: string | undefined,
    ctx: WorkerContext,
  ): Promise<AgentResult> {
    const args = geminiDir ? ["acp", "--gemini-dir", geminiDir] : ["acp"]
    const env: NodeJS.ProcessEnv = {
      ...sanitizeAntigravitySpawnEnv(process.env),
      GEMINI_HOME: join(home, ".gemini"),
      ...antigravityProfileEnv(profile, "session"),
    }

    const openToolCalls = new Map<string, ToolCallState>()
    const backgroundToolCalls = new Map<string, ToolCallState>()
    let sessionId: string | undefined
    let prompting = false
    let text = ""
    let sawAnswerBytes = false
    let sawToolCall = false
    let sawReasoning = false
    let lastUsedTokens: number | undefined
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

    const client = new JsonRpcStdioClient({
      bin,
      args,
      cwd,
      env,
      requestTimeoutMs: this.opts.requestTimeoutMs ?? SETUP_TIMEOUT_MS,
      // Never retain credential-bearing diagnostics from native stderr in thrown errors.
      stderrLimit: 0,
      onServerRequest: (id, method, params) => {
        const frame = serverReply(
          id,
          method,
          params,
          spec.sandbox,
          cwd,
          prompting ? sessionId : undefined,
          openToolCalls,
        )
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
          case "tool_call": {
            sawToolCall = true
            const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined
            if (!callId) return
            const state: ToolCallState = {
              toolCallId: callId,
              kind: readString(update.kind),
              title: readString(update.title),
              status: readString(update.status),
              rawInput: update.rawInput,
              rawOutput: update.rawOutput,
              content: update.content,
              locations: update.locations,
            }
            ctx.onProgress({ kind: "tool", id: callId, name: callName(state), input: state.rawInput })
            if (isTerminalToolStatus(state.status)) {
              ctx.onProgress({
                kind: "tool-result",
                id: callId,
                name: callName(state),
                output: extractToolOutput(state),
                isError: state.status !== "completed",
              })
            } else {
              openToolCalls.set(callId, state)
            }
            return
          }
          case "tool_call_update": {
            sawToolCall = true
            const callId = typeof update.toolCallId === "string" ? update.toolCallId : undefined
            if (!callId) return
            const open = openToolCalls.get(callId)
            const bg = open === undefined ? backgroundToolCalls.get(callId) : undefined
            if (bg !== undefined) {
              const merged = mergeToolCall(bg, update)
              if (!isTerminalToolStatus(merged.status)) {
                backgroundToolCalls.set(callId, merged)
                return
              }
              backgroundToolCalls.delete(callId)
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
            const merged = mergeToolCall(open ?? { toolCallId: callId }, update)
            if (isTerminalToolStatus(merged.status)) {
              openToolCalls.delete(callId)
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

    let closePromise: Promise<void> | undefined
    const close = () => closePromise ??= client.close(this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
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
      if (supportsSystemPromptAppend && spec.instructions) {
        sessionParams._meta = { antigravity: { systemPrompt: { append: spec.instructions } } }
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
      let continuations = 0
      let priorText = ""
      let nextPrompt = buildPrompt(spec, !supportsSystemPromptAppend)

      for (;;) {
        prompting = true
        const result = asRecord(await client.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: nextPrompt }],
        }, promptTimeoutMs))
        prompting = false

        const stopReason = typeof result?.stopReason === "string" ? result.stopReason : undefined
        if (stopReason !== "end_turn") {
          for (const [id, call] of openToolCalls) {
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

        if (openToolCalls.size === 0) break

        for (const [id, call] of openToolCalls) backgroundToolCalls.set(id, call)
        openToolCalls.clear()
        await waitForBackgroundCalls(bgTimeoutMs)

        if (continuations >= MAX_BACKGROUND_CONTINUATIONS) {
          throw failure("turn_incomplete", "Antigravity exceeded background command continuation limit")
        }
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
      if (err instanceof JsonRpcResponseError) {
        throw classifyRpcError(err)
      }
      if (err instanceof StdioTransportError) {
        if (err.code === "request_timeout") {
          cancel()
          throw failure("request_timeout", err.message)
        }
        if (err.code === "spawn_failed" && /ENOENT|not found|EACCES/i.test(err.message)) {
          throw failure("binary_not_found", `cannot execute "${bin}" — is agy installed and on PATH?`)
        }
        throw failure("transport_error", "Antigravity ACP stdio failed; check the agy executable and login")
      }
      throw err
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
      await client.request("session/set_model", { sessionId, modelId: selection.wireId })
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
    await client.request("session/set_mode", { sessionId, modeId: targetMode })
  }
}

export function evaluatePermissionDecision(
  sandbox: Sandbox,
  cwd: string,
  toolCall: Record<string, unknown> | undefined,
): "allow_once" | "reject_once" {
  if (sandbox === "danger-full-access") return "allow_once"

  const kind = readString(toolCall?.kind)
  const rawInput = asRecord(toolCall?.rawInput)
  const locations = Array.isArray(toolCall?.locations) ? toolCall.locations : []

  if (kind === "think") return "allow_once"

  if (sandbox === "read-only") {
    if (kind === "read" || kind === "search") {
      const paths = extractPaths(locations, rawInput, READ_PATH_KEYS)
      return paths.length > 0 && paths.every((p) => withinCwd(cwd, p)) ? "allow_once" : "reject_once"
    }
    if (kind === "execute") {
      const cmd = readCommand(rawInput)
      if (!cmd || !isReadOnlyBash(cmd)) return "reject_once"
      return rawInputCwdAllowed(cwd, rawInput) ? "allow_once" : "reject_once"
    }
    return "reject_once"
  }

  // workspace-write
  if (kind === "read" || kind === "search") {
    const paths = extractPaths(locations, rawInput, READ_PATH_KEYS)
    return paths.length > 0 && paths.every((p) => withinCwd(cwd, p)) ? "allow_once" : "reject_once"
  }
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const paths = extractPaths(locations, rawInput, WRITE_PATH_KEYS)
    return paths.length > 0 && paths.every((p) => withinCwd(cwd, p)) ? "allow_once" : "reject_once"
  }
  if (kind === "execute") {
    const cmd = readCommand(rawInput)
    if (!cmd) return "reject_once"
    if (bashWriteOutsideCwd(cwd, cmd) !== undefined) return "reject_once"
    return rawInputCwdAllowed(cwd, rawInput) ? "allow_once" : "reject_once"
  }
  return "reject_once"
}

function serverReply(
  id: JsonRpcId,
  method: string,
  params: unknown,
  sandbox: Sandbox,
  cwd: string,
  activeSession?: string,
  openToolCalls?: ReadonlyMap<string, ToolCallState>,
): string {
  if (method === "session/request_permission") {
    const request = asRecord(params)
    const rawCall = asRecord(request?.toolCall)
    const callId = readString(rawCall?.toolCallId)
    const prior = callId ? openToolCalls?.get(callId) : undefined
    const call: Record<string, unknown> | undefined = rawCall || prior
      ? {
          ...(prior ? {
            kind: prior.kind,
            title: prior.title,
            rawInput: prior.rawInput,
            locations: prior.locations,
          } : {}),
          ...rawCall,
        }
      : undefined
    const options: unknown[] = Array.isArray(request?.options) ? request.options : []
    const active = activeSession !== undefined && request?.sessionId === activeSession
    const wanted = active ? evaluatePermissionDecision(sandbox, cwd, call) : "reject_once"
    const option = options.map(asRecord).find((candidate) =>
      candidate?.kind === wanted && typeof candidate.optionId === "string",
    )
    return encodeResult(id, {
      outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" },
    })
  }
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Client method not supported" } })
}

function extractPaths(locations: unknown[], rawInput: Record<string, unknown> | undefined, keys: string[]): string[] {
  const out: string[] = []
  for (const loc of locations) {
    const path = readString(asRecord(loc)?.path)
    if (path) out.push(path)
  }
  if (rawInput) {
    for (const key of keys) {
      const val = rawInput[key]
      if (typeof val === "string" && val.trim()) out.push(val.trim())
    }
  }
  return out
}

function readCommand(rawInput: Record<string, unknown> | undefined): string | undefined {
  if (!rawInput) return undefined
  const cmd = rawInput.CommandLine ?? rawInput.command
  return typeof cmd === "string" && cmd.trim() ? cmd : undefined
}

function rawInputCwdAllowed(cwd: string, rawInput: Record<string, unknown> | undefined): boolean {
  if (!rawInput) return true
  for (const key of ["Cwd", "cwd"]) {
    if (key in rawInput && rawInput[key] !== undefined) {
      const val = rawInput[key]
      if (typeof val !== "string" || !val.trim() || !withinCwd(cwd, val.trim())) return false
    }
  }
  return true
}

function buildPrompt(spec: AgentSpec, includeInstructions: boolean): string {
  return [
    includeInstructions ? spec.instructions : undefined,
    spec.prompt,
    spec.schema && `Write the answer as a single JSON value conforming to this JSON Schema:\n${JSON.stringify(spec.schema)}`,
  ].filter(Boolean).join("\n\n")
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
