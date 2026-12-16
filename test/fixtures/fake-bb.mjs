#!/usr/bin/env node
// A stand-in for the `bb` CLI (select it with BB_CLI) for instabox tests. A holder thread spawned
// on boat-thread-vm-worktree gets a "VM": a directory under $FAKE_BB_DIR/vms whose HOME carries
// its own BB host id; archiving the thread destroys it. Every call is appended to
// $FAKE_BB_DIR/calls.log. With $FAKE_BB_VM_HOST set (by the fake ssh), `status` answers as that
// VM. $FAKE_BB_HOLDER_FAIL=1 makes each holder's turn fail; $FAKE_BB_NO_LOGIN=1 marks each new
// VM as having no provider login for OmegaCode's own calls; $FAKE_BB_SPAWN_FAIL=<suffix> fails the
// spawn of a title ending in it. `plugin rpc call thread-vm availability` answers available unless
// $FAKE_BB_XLARGE_UNAVAILABLE holds a refusal reason for size xlarge.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

const dir = process.env.FAKE_BB_DIR
const args = process.argv.slice(2)
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n")
const flag = (name) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}
appendFileSync(join(dir, "calls.log"), JSON.stringify(args) + "\n")

// Concurrent calls share state.json: hold a directory lock while reading and writing it.
const lock = join(dir, "state.lock")
for (;;) {
  try {
    mkdirSync(lock)
    break
  } catch {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
const statePath = join(dir, "state.json")
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { threads: [], terminals: [] }
// Write and rename: tests read state.json without the lock.
const save = () => {
  writeFileSync(statePath + ".tmp", JSON.stringify(state, null, 2))
  renameSync(statePath + ".tmp", statePath)
}
const liveVms = () => state.threads.filter((t) => t.vm && !t.archivedAt).map((t) => t.vm)
let failure
const [noun, verb] = args
if (noun === "status") {
  out(process.env.FAKE_BB_VM_HOST
    ? { thread: { environment: { hostId: process.env.FAKE_BB_VM_HOST } } }
    : { project: { id: "proj_fake" }, thread: { environment: { hostId: "host_local" } } })
} else if (noun === "plugin" && verb === "rpc" && args[2] === "call" && args[3] === "thread-vm" && args[4] === "availability") {
  const input = JSON.parse(readFileSync(flag("--input-file"), "utf8"))
  const reason = input.size === "xlarge" ? process.env.FAKE_BB_XLARGE_UNAVAILABLE : undefined
  out(reason ? { available: false, reason } : { available: true, reason: null })
} else if (noun === "machine" && verb === "list") {
  // As in BB, thread VMs are ephemeral machines, listed only with --all.
  out([{ id: "host_local", name: "Local", status: "connected" }, ...(args.includes("--all") ? liveVms().map((vm) => ({ id: vm.hostId, name: vm.hostId, status: "connected" })) : [])])
} else if (noun === "thread" && verb === "spawn" && !flag("--model")) {
  // As in BB: a thread-VM provider has no machine yet to list a default model from.
  failure = "Failed to create thread: HTTP 400: Pick a model"
} else if (noun === "thread" && verb === "spawn" && process.env.FAKE_BB_SPAWN_FAIL && flag("--title")?.endsWith(process.env.FAKE_BB_SPAWN_FAIL)) {
  failure = "spawn failed"
} else if (noun === "thread" && verb === "spawn") {
  const id = `thr_${randomBytes(5).toString("hex")}`
  const home = join(dir, "vms", id)
  mkdirSync(join(home, ".bb"), { recursive: true })
  const vm = { hostId: `host_${id.slice(4)}`, dns: `thread-vm-${id.slice(4)}.tail1234.ts.net`, home }
  writeFileSync(join(home, ".bb", "host-id"), vm.hostId)
  if (process.env.FAKE_BB_NO_LOGIN === "1") writeFileSync(join(home, "no-login"), "")
  const thread = { id, title: flag("--title"), projectId: flag("--project"), parentThreadId: null, visibility: flag("--visibility"), environmentProvider: flag("--environment-provider"), provider: flag("--provider"), model: flag("--model") ?? null, status: "pending", archivedAt: null, shows: 0, vm }
  state.threads.push(thread)
  save()
  out({ id, status: thread.status, title: thread.title, projectId: thread.projectId, environmentId: null })
} else if (noun === "thread" && verb === "show") {
  const thread = state.threads.find((t) => t.id === args[2])
  if (!thread) failure = `thread ${args[2]} not found`
  else {
    // First show: VM still provisioning; second: ready and the holder's turn done.
    thread.shows += 1
    if (thread.shows >= 2 && thread.status === "pending") thread.status = process.env.FAKE_BB_HOLDER_FAIL === "1" ? "error" : "idle"
    save()
    const ready = thread.shows >= 2
    out({
      thread: { id: thread.id, title: thread.title, status: thread.status, archivedAt: thread.archivedAt, failedTurn: thread.status === "error" ? { message: "Your access token could not be refreshed because your refresh token has expired." } : null },
      environment: thread.archivedAt ? null : { id: `env_${thread.id.slice(4)}`, hostId: thread.vm.hostId, status: ready ? "ready" : "provisioning", statusMessage: null },
    })
  }
} else if (noun === "thread" && verb === "list") {
  const offset = Number(flag("--offset") ?? 0)
  const limit = Number(flag("--limit") ?? 200)
  out(state.threads.filter((t) => !t.archivedAt).slice(offset, offset + limit).map((t) => ({ id: t.id, title: t.title, status: t.status, archivedAt: t.archivedAt })))
} else if (noun === "thread" && verb === "archive") {
  const thread = state.threads.find((t) => t.id === args[2])
  if (!thread) failure = `thread ${args[2]} not found`
  else {
    const already = thread.archivedAt !== null
    thread.archivedAt ??= Date.now()
    save()
    out({ ok: true, threadId: thread.id, alreadyArchived: already, archivedAt: thread.archivedAt, archivedThreadIds: already ? [] : [thread.id] })
  }
} else if (noun === "terminal" && verb === "create") {
  const vm = liveVms().find((v) => v.hostId === flag("--machine"))
  if (!vm) failure = `machine ${flag("--machine")} not found`
  else {
    const terminalId = `term_${randomBytes(5).toString("hex")}`
    state.terminals.push({ terminalId, hostId: vm.hostId, command: flag("--command"), open: true })
    save()
    out({ terminalId, hostId: vm.hostId, status: "running" })
  }
} else if (noun === "terminal" && verb === "close") {
  const terminal = state.terminals.find((t) => t.terminalId === args[2])
  if (!terminal) failure = `terminal ${args[2]} not found`
  else {
    terminal.open = false
    save()
    out({ ok: true })
  }
} else if (noun === "terminal" && verb === "run") {
  const vm = liveVms().find((v) => v.hostId === flag("--machine"))
  if (!vm) failure = `machine ${flag("--machine")} not found`
  else out({ exitCode: 0, output: `guest\r\n${JSON.stringify({ Self: { DNSName: `${vm.dns}.` } })}\r\n` })
} else {
  failure = `fake bb does not support: ${args.join(" ")}`
}
rmdirSync(lock)
if (failure) {
  out({ ok: false, error: { code: "not_found", message: failure } })
  process.exitCode = 1
}
