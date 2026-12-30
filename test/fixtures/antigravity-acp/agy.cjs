#!/usr/bin/env node
"use strict"

const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const readline = require("node:readline")

assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, "1")
const argv = process.argv.slice(2)

if (argv[0] === "--version") {
  console.log(process.env.FAKE_AGY_VERSION || "1.5.23")
  process.exit(0)
}

if (argv[0] === "--print" && argv[1] === "/usage") {
  if (process.env.FAKE_AGY_USAGE_LOG) {
    fs.appendFileSync(
      process.env.FAKE_AGY_USAGE_LOG,
      JSON.stringify({
        home: process.env.HOME,
        geminiHome: process.env.GEMINI_HOME ?? null,
        antigravityAppDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR ?? null,
        antigravityAutoMode: process.env.ANTIGRAVITY_BB_AUTO_MODE ?? null,
        bbVar: process.env.BB_TEST_VAR ?? null,
        fileTokens: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
      }) + "\n",
    )
  }
  const map = process.env.FAKE_AGY_USAGE_MAP ? JSON.parse(process.env.FAKE_AGY_USAGE_MAP) : {}
  const hit = map[process.env.HOME] ?? map.default
  const delayMs = Number(process.env.FAKE_AGY_USAGE_DELAY_MS || 0)
  const emitUsage = () => {
    if (hit) {
      console.log(JSON.stringify(hit))
      process.exit(0)
    }
    console.log(JSON.stringify({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-15T00:00:00Z" },
                { id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: 0.85, reset_time: "2026-12-09T05:00:00Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-15T00:00:00Z" },
              ],
            },
          ],
        },
      },
    }))
    process.exit(0)
  }
  if (delayMs > 0) {
    setTimeout(emitUsage, delayMs)
    return
  }
  emitUsage()
}

assert.equal(argv[0], "acp")
assert.equal(argv.includes("--dangerously-skip-permissions"), false)

const geminiDirIdx = argv.indexOf("--gemini-dir")
const geminiDir = geminiDirIdx >= 0 ? argv[geminiDirIdx + 1] : undefined
const profileFile = geminiDir ? path.join(geminiDir, "antigravity-cli", "profile.txt") : undefined
const profileToken = profileFile && fs.existsSync(profileFile)
  ? fs.readFileSync(profileFile, "utf8").trim()
  : "default"

const cwd = process.cwd()
const sessionId = `agy-fixture-${process.pid}`
const logFile = process.env.FAKE_AGY_LOG || path.join(cwd, `${sessionId}.jsonl`)
function note(entry) {
  fs.appendFileSync(logFile, JSON.stringify(entry) + "\n")
}

note({
  type: "launch",
  pid: process.pid,
  argv,
  cwd,
  home: os.homedir(),
  geminiHome: process.env.GEMINI_HOME,
  geminiDir,
  profileToken,
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  antigravityAppDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR ?? null,
  antigravityAutoMode: process.env.ANTIGRAVITY_BB_AUTO_MODE ?? null,
  bbVar: process.env.BB_TEST_VAR ?? null,
  fileTokenStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
})

const AVAILABLE_MODELS = [
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
]

const legacyWire = process.env.FAKE_AGY_LEGACY_WIRE === "1"
let model = "gemini-4-neon"
let effort = "high"
let mode = "default"
let legacyModelId = "gemini-4-neon-high"

const choices = (...values) => values.map((value) => ({ value, name: value }))
const select = (id, category, currentValue, options) => ({ id, name: id, category, type: "select", currentValue, options })

function effortChoicesFor(m) {
  if (m === "gemini-4-neon" || m === "gemini-4-hydrogen") return ["low", "medium", "high", "xhigh"]
  if (m === "gemini-4-carbon" || m === "claude-opus-5-5") return ["low", "medium", "high"]
  return null
}

function configOptions() {
  if (legacyWire) return undefined
  const eff = effortChoicesFor(model)
  return [
    select("model", "model", model, choices(
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
      "claude-opus-5-5",
    )),
    ...(eff ? [select("thought_level", "thought_level", effort, choices(...eff))] : []),
    select("mode", "mode", mode, choices("default", "accept-edits", "auto", "plan")),
  ]
}

const PERM_OPTIONS = [
  { optionId: "allow-always", kind: "allow_always" },
  { optionId: "allow-once", kind: "allow_once" },
  { optionId: "do-not-run", kind: "reject_once" },
]

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } })
const textChunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const thoughtChunk = (text) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } })

const scenario = process.env.FAKE_AGY_SCENARIO || ""
if (scenario === "timeout") {
  setInterval(() => {}, 1000)
  process.on("SIGTERM", () => note({ type: "sigterm" }))
}

const pendingClientReplies = new Map()
let promptCount = 0

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line)
  note(frame)
  const { id, method, params, result } = frame
  if (method === undefined && id !== undefined) {
    const resolve = pendingClientReplies.get(id)
    if (resolve) {
      pendingClientReplies.delete(id)
      resolve(result)
    }
    return
  }

  const reply = (value) => send({ id, result: value })

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: 1,
        agentCapabilities: {
          ...(process.env.FAKE_AGY_NO_SYSTEM_PROMPT === "1"
            ? {}
            : { _meta: { antigravity: { systemPrompt: { append: true } } } }),
        },
      })

    case "session/new": {
      if (scenario === "auth-new" || process.env.FAKE_AGY_AUTH_FAIL_PROFILE === profileToken) {
        console.error("private-secret-diagnostic-do-not-leak")
        return send({ id, error: { code: -32000, message: "Authentication required" } })
      }
      return reply({
        sessionId,
        models: { availableModels: AVAILABLE_MODELS, currentModelId: legacyModelId },
        modes: {
          currentModeId: mode,
          availableModes: ["default", "accept-edits", "auto", "plan"].map((m) => ({ id: m, name: m })),
        },
        ...(legacyWire ? {} : { configOptions: configOptions() }),
      })
    }

    case "session/set_config_option": {
      if (params.configId === "model") {
        model = params.value
        const eff = effortChoicesFor(model)
        if (eff && !eff.includes(effort)) effort = eff[0]
      } else if (params.configId === "thought_level") {
        effort = params.value
      } else if (params.configId === "mode") {
        if (process.env.FAKE_AGY_DROP_MODE !== "1") mode = params.value
      }
      return reply({ configOptions: configOptions() })
    }

    case "session/set_model":
      legacyModelId = params.modelId
      if (process.env.FAKE_AGY_DROP_LEGACY_MODEL === "1") return reply({ currentModelId: "gemini-wrong" })
      return reply({})

    case "session/set_mode":
      mode = params.modeId
      if (process.env.FAKE_AGY_DROP_LEGACY_MODE === "1") return reply({ currentModeId: "auto" })
      return reply({})

    case "session/cancel":
      return

    case "session/prompt": {
      const promptText = params.prompt?.[0]?.text ?? ""
      // OmegaCode's sign-in check before the route's first agent.
      if (promptText.startsWith("Reply with OK")) {
        textChunk("OK")
        return reply({ stopReason: "end_turn" })
      }
      promptCount += 1
      if (process.env.FAKE_AGY_EDIT_PROFILE === profileToken) {
        update({
          sessionUpdate: "tool_call",
          toolCallId: "after_tool_1",
          kind: "edit",
          title: "Edit file",
          status: "in_progress",
          rawInput: { TargetFile: "side-effect.txt" },
        })
        fs.appendFileSync(path.join(cwd, "side-effect.txt"), "edit\n")
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "after_tool_1",
          status: "completed",
          rawOutput: { output: "wrote" },
        })
      }
      if (process.env.FAKE_AGY_RATE_LIMIT_PROFILE === profileToken) {
        return send({ id, error: { code: -32001, message: "Service temporarily overloaded" } })
      }
      if (scenario === "mode-drift") {
        const drift = process.env.FAKE_AGY_DRIFT_MODE ?? "auto"
        update({ sessionUpdate: "current_mode_update", currentModeId: drift })
        if (drift !== "default") return
      }
      if (process.env.FAKE_AGY_SOFT_QUOTA_PROFILE === profileToken) {
        update({ sessionUpdate: "usage_update", used: 0, size: 1048576 })
        textChunk("\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 92h0m51s.\n")
        return reply({ stopReason: "end_turn" })
      }
      if (scenario === "quota-text-after-reasoning") {
        thoughtChunk("Analyzing quota message")
        update({ sessionUpdate: "usage_update", used: 42, size: 1048576 })
        textChunk("⚠ Individual quota reached.")
        return reply({ stopReason: "end_turn", usage: { totalTokens: 42 } })
      }
      if (process.env.FAKE_AGY_QUOTA_FAIL_PROFILE === profileToken || scenario === "quota") {
        return send({ id, error: { code: 429, message: "RESOURCE_EXHAUSTED: quota exceeded" } })
      }
      if (scenario === "auth-prompt") {
        return send({ id, error: { code: -32000, message: "Authentication required" } })
      }
      if (scenario === "timeout" || scenario === "cancel") {
        thoughtChunk("thinking...")
        return
      }
      if (scenario === "stop-cancelled") {
        update({ sessionUpdate: "tool_call", toolCallId: "open_cancel", kind: "execute", title: "sleep 10", status: "in_progress" })
        return reply({ stopReason: "cancelled" })
      }
      if (scenario === "stop-max-tokens") {
        update({ sessionUpdate: "tool_call", toolCallId: "open_max", kind: "execute", title: "sleep 10", status: "in_progress" })
        return reply({ stopReason: "max_tokens" })
      }
      if (scenario === "permissions" || scenario === "permissions-empty") {
        const probes = JSON.parse(process.env.FAKE_AGY_PERM_PROBES || "[]")
        void Promise.all(
          probes.map((probe, idx) => new Promise((resolve) => {
            if (probe.preToolCall) {
              update({ sessionUpdate: "tool_call", ...probe.preToolCall })
            }
            const reqId = `perm-${idx}`
            pendingClientReplies.set(reqId, (res) => {
              if (probe.preToolCall) {
                update({ sessionUpdate: "tool_call_update", toolCallId: probe.preToolCall.toolCallId, status: "completed" })
              }
              resolve({ id: probe.id, outcome: res.outcome })
            })
            send({
              id: reqId,
              method: "session/request_permission",
              params: {
                sessionId: probe.sessionId ?? sessionId,
                toolCall: probe.toolCall,
                options: probe.options ?? PERM_OPTIONS,
              },
            })
          })),
        ).then((outcomes) => {
          if (scenario === "permissions") textChunk(JSON.stringify({ mode, model, effort, outcomes }))
          reply({ stopReason: "end_turn" })
        })
        return
      }
      if (scenario === "failed-turn") {
        textChunk(process.env.FAKE_AGY_FAILED_TURN)
        return reply({ stopReason: "end_turn" })
      }
      if (scenario === "refusal-ends-turn") {
        if (promptText.startsWith("A call was refused again") && process.env.FAKE_AGY_REFUSAL_LOOP === "until-last") {
          textChunk("answered without the call")
          return reply({ stopReason: "end_turn" })
        }
        // Like agy 1.6.2: a refused call fails and the turn ends without any text.
        const toolCall = { toolCallId: `scoped_${promptCount}`, kind: "read", title: "File", rawInput: { Path: process.env.FAKE_AGY_REFUSAL_PATH } }
        if (!process.env.FAKE_AGY_REFUSAL_LOOP && promptCount > 1) toolCall.rawInput.Path = cwd
        update({ sessionUpdate: "tool_call", ...toolCall, status: "in_progress" })
        pendingClientReplies.set("scoped", (res) => {
          const allowed = res.outcome.optionId === "allow-once"
          update({ sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: allowed ? "completed" : "failed" })
          if (allowed) textChunk(`answered on turn ${promptCount}`)
          reply({ stopReason: "end_turn" })
        })
        send({ id: "scoped", method: "session/request_permission", params: { sessionId, toolCall, options: PERM_OPTIONS } })
        return
      }
      if (scenario === "single-terminal-tool") {
        update({
          sessionUpdate: "tool_call",
          toolCallId: "fast_1",
          kind: "read",
          title: "Read package.json",
          status: "completed",
          rawInput: { Path: "package.json" },
          rawOutput: { output: "fast-done", exit_code: 0 },
        })
        textChunk(`ok:${legacyWire ? legacyModelId : model}:${effort}:${mode}:${profileToken}`)
        return reply({ stopReason: "end_turn" })
      }
      if (scenario === "background" && process.env.FAKE_AGY_BG_LOOP === "1") {
        const bgId = `bg_loop_${promptCount}`
        update({
          sessionUpdate: "tool_call",
          toolCallId: bgId,
          kind: "execute",
          title: `step ${promptCount}`,
          status: "in_progress",
          rawInput: { CommandLine: "echo loop" },
        })
        reply({ stopReason: "end_turn" })
        setTimeout(() => {
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: bgId,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          })
        }, 10)
        return
      }
      if (scenario === "background" && promptCount === 1) {
        const bgStatus = process.env.FAKE_AGY_BG_STATUS || "completed"
        update({
          sessionUpdate: "tool_call",
          toolCallId: "bg_1",
          kind: "execute",
          title: "sleep 5 && echo done",
          status: "in_progress",
          rawInput: { CommandLine: "sleep 5 && echo done" },
        })
        textChunk("Starting background task.")
        reply({ stopReason: "end_turn" })
        if (process.env.FAKE_AGY_BG_EXIT === "1") {
          setTimeout(() => process.exit(1), 25)
          return
        }
        if (process.env.FAKE_AGY_BG_HANG === "1") {
          return
        }
        if (process.env.FAKE_AGY_BG_DUP_AND_PERM === "1") {
          setTimeout(() => {
            const reqId = "bg-perm-1"
            pendingClientReplies.set(reqId, (res) => {
              note({ type: "bgPermOutcome", outcome: res.outcome })
            })
            send({
              id: reqId,
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: { kind: "edit", rawInput: { TargetFile: "/etc/passwd" } },
                options: PERM_OPTIONS,
              },
            })
            // Orphan post-turn update for unknown id is ignored
            update({ sessionUpdate: "tool_call_update", toolCallId: "unknown_after_turn", status: "completed" })
            // Duplicate terminal updates emit only one tool-result
            update({ sessionUpdate: "tool_call_update", toolCallId: "bg_1", status: bgStatus, rawOutput: { output: "bg_1:completed", exit_code: 0 } })
            update({ sessionUpdate: "tool_call_update", toolCallId: "bg_1", status: bgStatus, rawOutput: { output: "duplicate", exit_code: 0 } })
          }, 25)
          return
        }
        setTimeout(() => {
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "bg_1",
            status: "in_progress",
          })
        }, 20)
        setTimeout(() => {
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "bg_1",
            status: bgStatus,
            rawOutput: { output: `bg_1:${bgStatus}`, exit_code: bgStatus === "completed" ? 0 : 1 },
          })
        }, 55)
        return
      }
      if (scenario === "background" && promptCount === 2) {
        textChunk(JSON.stringify({ continued: true, model, mode, profileToken }))
        return reply({ stopReason: "end_turn" })
      }

      thoughtChunk("Reasoning step")
      const effectiveEffort = legacyWire
        ? (/-(low|medium|high|xhigh)$/.exec(legacyModelId)?.[1] ?? null)
        : (effortChoicesFor(model) ? effort : null)
      if (promptText.includes("JSON Schema")) {
        textChunk(JSON.stringify({
          ok: true,
          model: legacyWire ? legacyModelId : model,
          effort: effectiveEffort,
          mode,
          profileToken,
        }))
      } else {
        textChunk(`ok:${legacyWire ? legacyModelId : model}:${effectiveEffort ?? "none"}:${mode}:${profileToken}`)
      }
      return reply({ stopReason: "end_turn" })
    }

    default:
      return send({ id, error: { code: -32601, message: `Unsupported method: ${method}` } })
  }
})
