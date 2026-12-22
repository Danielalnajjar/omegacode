// How `omegacode skip`, a separate process, reaches the run that owns an agent: one empty file per
// agent index in the run directory, which the run polls.

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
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

/** A request names an agent of one attempt, so a resume starts with none. */
export function clearSkipRequests(runId: string): void {
  rmSync(skipDir(runId), { recursive: true, force: true })
}
