import { existsSync } from "node:fs"
import { readFile, readdir, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import type { ProviderId } from "../dsl/types.js"
import type { AgentState, Handover, RunErrorCode, WorkflowEvent } from "./events.js"
import { dataRoot, runDir } from "./journal.js"

export type AgentSnapshot = {
  index: number
  phaseIndex?: number
  phaseTitle?: string
  label: string
  provider: ProviderId
  model?: string
  claudeProfileLabel?: string
  /** The workers another account took over from, oldest first; the token counts include theirs. */
  handovers?: Handover[]
  state: AgentState
  cached?: boolean
  durationMs?: number
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
  lastTool?: string
  promptPreview?: string
  resultPreview?: string
  error?: string
  refused?: boolean
  /** The machine of a remote agent; absent for a local one. */
  machine?: string
  /** Where the agent's commits and edits are, when it left any. */
  worktreeBranch?: string
  worktreePath?: string
  t: number
}

/** What a caller needs of one agent once the run is over; `run --json` lists these. */
export type AgentOutcome = Pick<AgentSnapshot, "index" | "label" | "state" | "machine" | "error"> & { branch?: string; worktree?: string }

/** The agents of the run's latest attempt, those it replayed included. */
export async function agentOutcomes(runId: string): Promise<AgentOutcome[]> {
  const events = await readEvents(runId)
  const attempt = events.slice(events.findLastIndex((ev) => ev.type === "run" && ev.status === "started"))
  const indices = new Set(attempt.flatMap((ev) => ev.type === "agent" ? [ev.index] : []))
  return foldSnapshotRaw(runId, events).agents.filter((agent) => indices.has(agent.index))
    .map(({ index, label, state, machine, worktreeBranch, worktreePath, error }) => ({
      index, label, state, machine, branch: worktreeBranch, worktree: worktreePath, ...(state === "done" ? {} : { error }),
    }))
}

/** `incomplete`: the workflow returned its result, but at least one agent failed on the way. */
export type RunStatus = "started" | "completed" | "incomplete" | "failed" | "interrupted" | "unknown" | "stale"

export interface AgentCounts {
  done: number
  failed: number
  unfinished: number
  skipped: number
}

export function countAgentStates(states: Iterable<AgentState>): AgentCounts {
  const counts: AgentCounts = { done: 0, failed: 0, unfinished: 0, skipped: 0 }
  for (const state of states) {
    if (state === "queued" || state === "sending-checkout" || state === "running") counts.unfinished++
    else counts[state]++
  }
  return counts
}

/** An agent() call turned down before any worker started. It also counts as failed. */
export interface Refusal {
  label: string
  error: string
}

/** An agent that started and failed, so its work is missing from the run. Refused calls are listed apart. */
export interface LostAgent {
  label: string
  error: string
}

/** Each reason once, with the calls it stopped. */
function reasonsWithLabels(calls: Array<{ label: string; error: string }>): string[] {
  const byReason = new Map<string, string[]>()
  for (const { label, error } of calls) byReason.set(error, [...(byReason.get(error) ?? []), label])
  return [...byReason].map(([error, labels]) => `${error} (${labels.slice(0, 3).join(", ")}${labels.length > 3 ? `, +${labels.length - 3} more` : ""})`)
}

/** How many calls were refused and why. */
export function describeRefusals(refused: Refusal[]): string {
  return `${refused.length} agent(s) refused before starting: ${reasonsWithLabels(refused).join("; ")}`
}

/** How many agents failed and why, on one line: the first line of each error, and at most 3 different ones. */
export function describeLost(lost: LostAgent[]): string {
  const reasons = reasonsWithLabels(lost.map(({ label, error }) => ({ label, error: error.trim().split("\n", 1)[0]! })))
  return `${lost.length} agent(s) failed: ${reasons.slice(0, 3).join("; ")}${reasons.length > 3 ? `; +${reasons.length - 3} more error(s)` : ""}`
}

export interface PhaseSnapshot {
  index: number
  title: string
  /** Declared in meta.phases but not yet entered by phase() (no agents have run under it). */
  pending?: boolean
  agents: AgentSnapshot[]
}

export interface RunSnapshot {
  runId: string
  status: RunStatus
  agentCounts: AgentCounts
  refused: Refusal[]
  lost: LostAgent[]
  name?: string
  workflowFile?: string
  error?: string
  errorCode?: RunErrorCode
  startedAt?: number
  endedAt?: number
  phases: PhaseSnapshot[]
  agents: AgentSnapshot[]
  logs: Array<{ t: number; message: string }>
}

export interface RunSummary {
  runId: string
  name?: string
  status: RunStatus
  agents: number
  startedAt?: number
  endedAt?: number
}

export interface RunStatusSnapshot extends RunSnapshot {
  runDir: string
  logPath: string
  result?: unknown
}

/** A "started" run whose heartbeat is older than this is treated as dead. */
export const STALE_MS = 20_000

export function runsDir(): string {
  return join(dataRoot(), "runs")
}

/** A run id is one path segment, no separators or traversal. */
export function isValidRunId(id: string): boolean {
  return id.length > 0 && !id.includes("/") && !id.includes("\\") && !id.includes("..") && !id.includes("\0")
}

/** Parse a JSONL blob into WorkflowEvents, skipping blank/unparseable lines. */
export function parseEvents(text: string): WorkflowEvent[] {
  const out: WorkflowEvent[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      out.push(JSON.parse(trimmed) as WorkflowEvent)
    } catch {
      // skip a partial / malformed line
    }
  }
  return out
}

/** Read events.jsonl for a run; returns [] if the file is missing/unreadable. */
export async function readEvents(runId: string): Promise<WorkflowEvent[]> {
  try {
    const text = await readFile(join(runsDir(), runId, "events.jsonl"), "utf8")
    return parseEvents(text)
  } catch {
    return []
  }
}

/** Fold a run's events into a full snapshot with raw status, so the result is cacheable. */
export function foldSnapshotRaw(runId: string, events: WorkflowEvent[]): RunSnapshot {
  return foldSnapshot(runId, events, undefined, true)
}

/**
 * Fold a run's events into a full snapshot: latest agent per index + phases + logs.
 * `lastBeat` is the run's most recent heartbeat mtime (ms); when omitted, staleness falls
 * back to `startedAt`. Pass `raw=true` to skip the deadman entirely.
 */
export function foldSnapshot(runId: string, events: WorkflowEvent[], lastBeat?: number, raw = false): RunSnapshot {
  const agentByIndex = new Map<number, AgentSnapshot>()
  const currentAttemptStates = new Map<number, AgentState>()
  const refused = new Map<number, Refusal>()
  const phaseByIndex = new Map<number, PhaseSnapshot>()
  const logs: Array<{ t: number; message: string }> = []
  let status: RunStatus = "unknown"
  let startedAt: number | undefined
  let endedAt: number | undefined
  let workflowFile: string | undefined
  let workflowName: string | undefined
  let error: string | undefined
  let errorCode: RunErrorCode | undefined

  for (const ev of events) {
    switch (ev.type) {
      case "run": {
        if (ev.status === "started") {
          status = "started"
          endedAt = undefined
          error = undefined
          errorCode = undefined
          currentAttemptStates.clear()
          refused.clear()
          // Refused calls are not journaled, so this attempt may give their indices to other agents.
          for (const [index, agent] of agentByIndex) if (agent.refused) agentByIndex.delete(index)
          if (startedAt === undefined) startedAt = ev.t
          if (ev.workflowFile) workflowFile = ev.workflowFile
          if (ev.workflowName) workflowName = ev.workflowName
        } else {
          status = ev.status
          endedAt = ev.t
          errorCode = ev.errorCode
          error = ev.error
        }
        break
      }
      case "phase": {
        const existing = phaseByIndex.get(ev.index)
        if (existing) {
          existing.title = ev.title
          if (!ev.pending) existing.pending = false
        } else {
          phaseByIndex.set(ev.index, { index: ev.index, title: ev.title, pending: ev.pending === true, agents: [] })
        }
        break
      }
      case "agent": {
        currentAttemptStates.set(ev.index, ev.state)
        if (ev.refused) refused.set(ev.index, { label: ev.label, error: ev.error ?? "" })
        const last = agentByIndex.get(ev.index)
        // An agent that runs again has none of what its earlier attempt left; a replayed one does.
        const prev = last && ev.state === "queued" ? { ...last, error: undefined, machine: undefined, worktreeBranch: undefined, worktreePath: undefined } : last
        const next: AgentSnapshot = {
          index: ev.index,
          phaseIndex: ev.phaseIndex ?? prev?.phaseIndex,
          phaseTitle: ev.phaseTitle ?? prev?.phaseTitle,
          label: ev.label ?? prev?.label ?? "",
          provider: ev.provider ?? prev?.provider ?? "codex",
          model: ev.model ?? prev?.model,
          // Until the account that takes over reports its name, the stopped one's must not stand for it.
          claudeProfileLabel: ev.handover ? undefined : ev.claudeProfileLabel ?? prev?.claudeProfileLabel,
          handovers: ev.handover ? [...(prev?.handovers ?? []), ev.handover] : prev?.handovers,
          state: ev.state,
          cached: ev.cached ?? prev?.cached,
          durationMs: ev.durationMs ?? prev?.durationMs,
          inputTokens: ev.inputTokens ?? prev?.inputTokens,
          outputTokens: ev.outputTokens ?? prev?.outputTokens,
          costUsd: ev.costUsd ?? prev?.costUsd,
          lastTool: ev.lastTool ?? prev?.lastTool,
          promptPreview: ev.promptPreview ?? prev?.promptPreview,
          resultPreview: ev.resultPreview ?? prev?.resultPreview,
          error: ev.error ?? prev?.error,
          refused: ev.refused,
          machine: ev.machine ?? prev?.machine,
          worktreeBranch: ev.worktreeBranch ?? prev?.worktreeBranch,
          worktreePath: ev.worktreePath ?? prev?.worktreePath,
          t: ev.t,
        }
        agentByIndex.set(ev.index, next)
        break
      }
      case "log": {
        logs.push({ t: ev.t, message: ev.message })
        break
      }
    }
  }

  const agents = [...agentByIndex.values()].sort((a, b) => a.index - b.index)
  for (const a of agents) {
    if (a.phaseIndex !== undefined && !phaseByIndex.has(a.phaseIndex)) {
      phaseByIndex.set(a.phaseIndex, { index: a.phaseIndex, title: a.phaseTitle ?? `Phase ${a.phaseIndex}`, agents: [] })
    }
  }
  for (const a of agents) {
    if (a.phaseIndex !== undefined) phaseByIndex.get(a.phaseIndex)?.agents.push(a)
  }
  const phases = [...phaseByIndex.values()].sort((p, q) => p.index - q.index)
  for (const p of phases) {
    p.agents.sort((a, b) => a.index - b.index)
    if (p.agents.length > 0) p.pending = false
  }

  const name = workflowName ?? (workflowFile ? basename(workflowFile).replace(/\.workflow\.[cm]?[jt]s$/i, "").replace(/\.[cm]?[jt]s$/i, "") : undefined)
  const lost = agents.filter((a) => currentAttemptStates.get(a.index) === "failed" && !refused.has(a.index)).map(({ label, error }) => ({ label, error: error ?? "" }))
  const finalStatus = raw ? status : applyDeadman(status, startedAt, lastBeat)
  return { runId, status: finalStatus, agentCounts: countAgentStates(currentAttemptStates.values()), refused: [...refused.values()], lost, name, workflowFile, error, errorCode, startedAt, endedAt, phases, agents, logs }
}

export function applyDeadman(status: RunStatus, startedAt: number | undefined, lastBeat: number | undefined): RunStatus {
  if (status !== "started") return status
  const beat = Math.max(startedAt ?? 0, lastBeat ?? 0)
  if (beat > 0 && Date.now() - beat > STALE_MS) return "stale"
  return status
}

/** Most recent heartbeat mtime (ms) for a run, or 0 if there is no heartbeat file. */
export async function heartbeatMtime(runId: string): Promise<number> {
  try {
    return (await stat(join(runsDir(), runId, ".heartbeat"))).mtimeMs
  } catch {
    return 0
  }
}

export async function runExists(runId: string): Promise<boolean> {
  try {
    await stat(runDir(runId))
    return true
  } catch {
    return false
  }
}

/** Load one status snapshot directly from native run artifacts. */
export async function loadRunStatus(runId: string): Promise<RunStatusSnapshot | null> {
  if (!(await runExists(runId))) return null
  const events = await readEvents(runId)
  const snapshot = foldSnapshot(runId, events, await heartbeatMtime(runId))
  const logPath = join(runDir(runId), "run.log")
  let result: unknown
  if (snapshot.status === "completed" || snapshot.status === "incomplete") {
    try {
      result = JSON.parse(await readFile(join(runDir(runId), "result.json"), "utf8"))
    } catch {
      // No result file (for example, if an older run did not persist one).
    }
  }
  return { ...snapshot, runDir: runDir(runId), logPath, result }
}

/** Summarize a run for list views (raw status; caller applies the deadman). */
export function foldSummary(runId: string, events: WorkflowEvent[]): RunSummary {
  const snap = foldSnapshotRaw(runId, events)
  return {
    runId,
    name: snap.name,
    status: snap.status,
    agents: snap.agents.length,
    startedAt: snap.startedAt,
    endedAt: snap.endedAt,
  }
}

interface CachedSummary {
  size: number
  mtimeMs: number
  summary: RunSummary
}

const summaryCache = new Map<string, CachedSummary>()

/** List all runs (newest first), folding each run's events.jsonl into a summary. */
export async function listRuns(): Promise<RunSummary[]> {
  let entries: Array<{ name: string; isDirectory: () => boolean }>
  try {
    entries = await readdir(runsDir(), { withFileTypes: true })
  } catch {
    return []
  }
  const seen = new Set<string>()
  const summaries: Array<{ summary: RunSummary; mtime: number }> = []
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const runId = ent.name
    seen.add(runId)

    let eventsStat: { size: number; mtimeMs: number } | undefined
    try {
      eventsStat = await stat(join(runsDir(), runId, "events.jsonl"))
    } catch {
      eventsStat = undefined
    }

    let rawSummary: RunSummary | undefined
    if (eventsStat) {
      const cached = summaryCache.get(runId)
      if (cached && cached.size === eventsStat.size && cached.mtimeMs === eventsStat.mtimeMs) {
        rawSummary = cached.summary
      }
    }

    if (!rawSummary) {
      const events = await readEvents(runId)
      if (events.length === 0) {
        let mtime = 0
        try {
          mtime = (await stat(runDir(runId))).mtimeMs
        } catch {
          // ignore
        }
        summaries.push({ summary: { runId, status: "unknown", agents: 0 }, mtime })
        continue
      }
      rawSummary = foldSummary(runId, events)
      if (eventsStat) summaryCache.set(runId, { size: eventsStat.size, mtimeMs: eventsStat.mtimeMs, summary: rawSummary })
    }

    let summary = rawSummary
    if (rawSummary.status === "started") {
      const status = applyDeadman("started", rawSummary.startedAt, await heartbeatMtime(runId))
      if (status !== "started") summary = { ...rawSummary, status }
    }
    summaries.push({ summary, mtime: summary.startedAt ?? 0 })
  }

  for (const key of summaryCache.keys()) if (!seen.has(key)) summaryCache.delete(key)

  summaries.sort((a, b) => {
    const ta = a.summary.startedAt ?? a.mtime
    const tb = b.summary.startedAt ?? b.mtime
    return tb - ta
  })
  return summaries.map((s) => s.summary)
}

export function expectedLogPath(runId: string): string {
  return join(runDir(runId), "run.log")
}

export function resultFileExists(runId: string): boolean {
  return existsSync(join(runDir(runId), "result.json"))
}
