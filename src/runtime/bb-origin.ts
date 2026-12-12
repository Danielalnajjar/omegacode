import fs, { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { runDir, type Journal, type LoadedJournal } from "./journal.js"
import { parseOrigin, ProviderGate, type DispatchOrigin } from "./provider-gate.js"

export function isThreadVm(): boolean {
  return process.platform === "linux" && fs.existsSync("/etc/thread-vm/base-verified")
}

export const BB_ORIGIN_FILENAME = "bb-origin.json"

export interface BbRunOrigin {
  schemaVersion: 1
  threadId: string
  projectId: string | null
  environmentId: string | null
  capturedAt: number
}

function combine(a: DispatchOrigin, b: DispatchOrigin): DispatchOrigin {
  if (!a || !b) return a ?? b
  return {
    threadIds: [...new Set([...a.threadIds, ...b.threadIds])],
    crewIds: [...new Set([...a.crewIds, ...b.crewIds])],
  }
}

function inheritedOrigin(): DispatchOrigin {
  const { OMEGACODE_BB_ORIGIN, BB_THREAD_ID, BB_PROJECT_ID, BB_ENVIRONMENT_ID, BB_THREAD_STORAGE } = process.env
  let nested: DispatchOrigin = null
  if (OMEGACODE_BB_ORIGIN !== undefined) {
    try {
      nested = parseOrigin(JSON.parse(OMEGACODE_BB_ORIGIN))
    } catch {
      return { threadIds: [], crewIds: [] }
    }
    if (!nested || !nested.threadIds.length) return nested ?? { threadIds: [], crewIds: [] }
  }
  if (BB_THREAD_ID !== undefined) {
    return combine(nested, parseOrigin({ threadIds: [BB_THREAD_ID.trim()], crewIds: [] }))
  }
  if (nested) return nested
  return BB_PROJECT_ID || BB_ENVIRONMENT_ID || BB_THREAD_STORAGE ? { threadIds: [], crewIds: [] } : null
}

function recordedOrigin(file: string): DispatchOrigin {
  try {
    const bb = JSON.parse(readFileSync(file, "utf8"))
    return parseOrigin({ threadIds: [bb.schemaVersion === 1 && bb.threadId], crewIds: [] })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    return parseOrigin(undefined)
  }
}

// A resume can add an originating thread, never replace the original. The
// create-only BB file is also the attribution source for pre-gate journals.
export function runGate(runId: string, capturedAt: number, journal: Journal, loaded: LoadedJournal): ProviderGate {
  const file = join(runDir(runId), BB_ORIGIN_FILENAME)
  const prior = loaded.origin ? parseOrigin(loaded.origin) : recordedOrigin(file)
  // A thread VM without attribution is not a standalone shell. A trusted
  // resume can supply a missing thread; it cannot remove any known scope.
  const origin = combine(prior, inheritedOrigin()) ?? (isThreadVm() ? { threadIds: [], crewIds: [] } : null)
  const persist = () => journal.append({ type: "origin", origin })
  if (loaded.meta && origin && !isDeepStrictEqual(origin, loaded.origin)) persist()
  const threadId = origin?.threadIds[0]
  if (threadId) {
    const bb: BbRunOrigin = {
      schemaVersion: 1, threadId, capturedAt,
      projectId: process.env.BB_PROJECT_ID?.trim() || null,
      environmentId: process.env.BB_ENVIRONMENT_ID?.trim() || null,
    }
    try {
      writeFileSync(file, JSON.stringify(bb, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    } catch (err) {
      // The journal already owns recoverable attribution.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") process.stderr.write(`warning: could not write ${BB_ORIGIN_FILENAME} for ${runId}\n`)
    }
  }
  return new ProviderGate(origin, persist)
}
