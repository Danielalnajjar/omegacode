import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { isThreadVm } from "../runtime/bb-origin.js"
import { bbJson, MachineError, type RemoteMachine } from "./machines.js"

const exec = promisify(execFile)
export interface InstaBoxLimits { max: number; ttlSeconds: number }

type InstaBox = Extract<RemoteMachine, { controller: string }>

export function planInstaBoxes(names: string[], limits?: InstaBoxLimits): InstaBox[] {
  const labels = [...new Set(names.map(name => name.trim().toLowerCase()).filter(name => /^instabox-[1-9]\d*$/.test(name)))]
  if (!limits && !labels.length) return []
  if (!limits || !Number.isSafeInteger(limits.max) || limits.max < 1 ||
      !Number.isInteger(limits.ttlSeconds) || limits.ttlSeconds < 60 || limits.ttlSeconds > 86400) {
    throw new MachineError("InstaBox requires --instabox-max N and --instabox-ttl 60s..24h")
  }
  if (!labels.length || labels.length > limits.max) {
    throw new MachineError(`meta.machines must name 1..${limits.max} distinct instabox-N machines`)
  }
  if (isThreadVm() || process.env.OMEGACODE_BB_ORIGIN !== undefined || process.env.OMEGACODE_REMOTE_RUNNER || process.env.OMEGACODE_CHILD) {
    throw new MachineError("only a top-level run can request InstaBox machines")
  }
  const controller = process.env.OMEGACODE_THREAD_VM_COMMAND ||
    join(homedir(), process.platform === "linux" ? "code" : "Code", "environment-configuration/scripts/thread-vm.sh")
  return labels.map(label => ({ label, controller, hostId: randomBytes(12).toString("hex") }))
}

/** Record ownership before create: a lost reply doesn't mean creation failed. */
export class InstaBoxLeases {
  private readonly attempted: InstaBox[] = []

  async create(boxes: InstaBox[], ttl: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const status = await bbJson(["status"]) as { project?: { id?: string }; thread?: { parentThreadId?: string | null } }
    if (status?.thread?.parentThreadId) throw new MachineError("a child BB thread cannot request InstaBox machines")
    const project = status?.project?.id
    if (typeof project !== "string" || !/^proj_[\w-]+$/.test(project)) throw new MachineError("missing project id from bb status --json")
    for (const box of boxes) {
      signal.throwIfAborted()
      this.attempted.push(box)
      // Let an in-flight create settle before delete, even on Ctrl-C.
      const { stdout } = await exec(box.controller, ["omega", "create", box.hostId, "--ttl-seconds", String(ttl), "--project", project],
        { timeout: Math.min(ttl, 1200) * 1000, killSignal: "SIGKILL" })
      signal.throwIfAborted()
      const reply = JSON.parse(stdout)
      if (reply?.id !== box.hostId || Object.keys(reply).length !== 1) throw new MachineError(`invalid create reply for ${box.label}`)
    }
  }

  async deleteAll(): Promise<void> {
    const results = await Promise.allSettled(this.attempted.map(deleteBox))
    const failed = this.attempted.filter((_, i) => results[i]!.status === "rejected")
    if (failed.length) throw new MachineError(`InstaBox delete failed for ${failed.map(box => box.hostId).join(", ")}; controller TTL still applies`)
  }
}

async function deleteBox(box: InstaBox): Promise<void> {
  const deadline = Date.now() + 120_000
  for (;;) {
    try {
      await exec(box.controller, ["omega", "delete", box.hostId], {
        timeout: Math.max(1, deadline - Date.now()), killSignal: "SIGKILL",
      })
      return
    } catch (err) {
      const { code, stderr } = err as { code?: number; stderr?: string }
      const busy = (code === 75 && stderr?.startsWith("THREAD_VM_LOCK_HELD:")) ||
        (code === 76 && stderr?.startsWith("THREAD_VM_LEASE_LIVE:"))
      if (!busy || Date.now() + 1000 >= deadline) throw err
      await delay(1000)
    }
  }
}
