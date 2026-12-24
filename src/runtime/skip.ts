// How `omegacode skip` and `omegacode stop`, separate processes, reach a live run: empty files in the
// run directory, which the run polls. No signal is sent, so a reused process id can never be hit.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runDir } from "./journal.js"

const skipDir = (runId: string): string => join(runDir(runId), "skip")

export function requestSkip(runId: string, index: number): void {
  mkdirSync(skipDir(runId), { recursive: true })
  writeFileSync(join(skipDir(runId), String(index)), "")
}

/** The agent indices this attempt of the run was asked to end; one stays listed after it has ended. */
export function skipRequests(runId: string): number[] {
  try {
    return readdirSync(skipDir(runId)).map(Number)
  } catch {
    return []
  }
}

const stopFile = (runId: string): string => join(runDir(runId), "stop")

export function requestStop(runId: string): void {
  writeFileSync(stopFile(runId), "")
}

export function stopRequested(runId: string): boolean {
  return existsSync(stopFile(runId))
}

/** A request is for one attempt, so a resume starts with none. */
export function clearRequests(runId: string): void {
  rmSync(skipDir(runId), { recursive: true, force: true })
  rmSync(stopFile(runId), { force: true })
}
