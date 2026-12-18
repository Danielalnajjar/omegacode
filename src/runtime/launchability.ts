// Before a local agent's first launch, the run checks that this machine can start its provider:
// Crew's machine table must set this machine up for it (when the table has a row for the machine
// and models the provider), and the worker's executable must resolve here. A refusal names the
// hosts the table sets up for the provider, so an unsupported request fails before any launch
// instead of as `spawn agy ENOENT` mid-run. Placement stays the workflow's choice: nothing moves
// an agent to another machine or swaps its provider or model.

import { accessSync, constants, existsSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"
import type { ProviderId } from "../dsl/types.js"
import { hostsFor, loadMachineTable, localEntry, tableModels, type MachineEntry, type MachineSources } from "../remote/machines.js"

/**
 * The thread-VM template this guest was made from, by its image marker: Boat's verified base
 * (as bb-origin's isThreadVm) or an Incus thread image. Their host ids are new each time, so the
 * table's template row, not a host id, describes them.
 */
export function threadTemplate(): string | undefined {
  if (process.platform !== "linux") return undefined
  if (existsSync("/etc/thread-vm/base-verified")) return "boat-thread-vm-worktree"
  if (existsSync("/etc/thread-vm/incus-image-build.json")) return "incus-thread-worktree"
  return undefined
}

/** What the check knows about this machine; absent when the machine table cannot be read. */
export interface LocalPlace {
  table: MachineEntry[]
  tablePath: string
  /** This machine's row; absent when the table has none (a machine Crew does not place on). */
  entry?: MachineEntry
}

/** Read the table and find this machine's row. A missing or unreadable table leaves only the executable check. */
export async function readLocalPlace(sources: MachineSources, template: string | undefined): Promise<LocalPlace | undefined> {
  const tablePath = sources.tablePath()
  let table: MachineEntry[]
  try {
    table = loadMachineTable(tablePath)
  } catch {
    return undefined
  }
  const hostId = template ? undefined : await sources.localHostId().catch(() => undefined)
  const entry = localEntry(table, hostId, template)
  return { table, tablePath, ...(entry ? { entry } : {}) }
}

/**
 * Whether a command resolves here: an executable file at an absolute path, or a bare name found
 * on PATH. A relative path is taken as resolving: the worker spawns it from the agent's own
 * directory, which this check does not know.
 */
export function resolvesHere(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const executable = (path: string): boolean => {
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  // Workers spawn without a shell, so on Windows libuv tries the bare name, then .com and .exe.
  const names = platform === "win32" ? [command, `${command}.com`, `${command}.exe`] : [command]
  if (isAbsolute(command)) return names.some(executable)
  if (command.includes("/") || (platform === "win32" && command.includes("\\"))) return true
  return (env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && names.some((name) => executable(join(dir, name))))
}

/**
 * Why this machine cannot launch `provider`, or undefined when it can. `executable` is the command
 * the provider's worker would spawn (undefined: the worker resolves its own, as the Claude SDK does).
 */
export function launchProblem(provider: ProviderId, place: LocalPlace | undefined, executable: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const where = place?.entry?.label ?? "this machine"
  let reason: string | undefined
  if (place?.entry?.providers && tableModels(provider) && !place.entry.providers.includes(provider)) {
    reason = `the machine table ${place.tablePath} does not set ${where} up for it`
  } else if (executable !== undefined && !resolvesHere(executable, env)) {
    reason = `${executable} is not installed here (not found on PATH)`
  }
  if (reason === undefined) return undefined
  const hosts = place && tableModels(provider) ? hostsFor(place.table, provider).filter((label) => label !== place.entry?.label) : []
  const elsewhere = hosts.length > 0 ? ` Hosts set up for ${provider}: ${hosts.join(", ")}; run this agent on one of them.` : ""
  return `${provider} cannot run on ${where}: ${reason}.${elsewhere}`
}
