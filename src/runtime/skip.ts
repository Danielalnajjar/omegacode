// How `omegacode skip`, a separate process, reaches the run that owns an agent: one empty file per
// agent index in the run directory, which the run polls and removes.

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runDir } from "./journal.js"

const skipDir = (runId: string): string => join(runDir(runId), "skip")

export function requestSkip(runId: string, index: number): void {
  mkdirSync(skipDir(runId), { recursive: true })
  writeFileSync(join(skipDir(runId), String(index)), "")
}

/** The agent indices asked to end since the last call. */
export function takeSkipRequests(runId: string): number[] {
  let names: string[]
  try {
    names = readdirSync(skipDir(runId))
  } catch {
    return []
  }
  for (const name of names) rmSync(join(skipDir(runId), name), { force: true })
  return names.map(Number)
}
