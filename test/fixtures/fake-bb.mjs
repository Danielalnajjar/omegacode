#!/usr/bin/env node
// A stand-in for the `bb` CLI (select it with BB_CLI) for instabox tests. A holder thread spawned
// on boat-thread-vm-worktree gets a "VM": a directory under $FAKE_BB_DIR/vms whose HOME carries
// its own BB host id; archiving the thread destroys it. Every call is appended to
// $FAKE_BB_DIR/calls.log. With $FAKE_BB_VM_HOST set (by the fake ssh), `status` answers as that
// VM. $FAKE_BB_HOLDER_FAIL=1 makes each holder's turn fail; $FAKE_BB_NO_LOGIN=1 marks each new
// VM as having no provider login for OmegaCode's own calls; $FAKE_BB_SPAWN_FAIL=<suffix> fails the
// spawn of a title ending in it. `plugin rpc call thread-vm availability` answers available unless
// $FAKE_BB_XLARGE_UNAVAILABLE holds a refusal reason for size xlarge. A terminal created with --id
// on a VM runs its --command there (fake-terminal.mjs), as OmegaCode's relay terminals need;
// BB takes the first spawn named $FAKE_BB_SPAWN_UNANSWERED but its answer is lost; with
// $FAKE_BB_ARCHIVE_FAIL set, archiving fails. The first VM named $FAKE_BB_STUCK stays in "provisioning". A VM whose home has a `lost` file is disconnected.
// One with a `suspended` file is suspended, its terminals ended, until its
// thread gets a message; with $FAKE_BB_RESUME_FAIL set it stays suspended.
// With $FAKE_BB_MOVED_TO set, only a call whose $BB_SERVER_URL is that address reaches the server.
// `terminal send --stdin` and `terminal wait --since-seq` reach it, with byte offsets as sequences.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const dir = process.env.FAKE_BB_DIR
const args = process.argv.slice(2)
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n")
const flag = (name) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}
appendFileSync(join(dir, "calls.log"), JSON.stringify(args) + "\n")
if (process.env.FAKE_BB_MOVED_TO && process.env.BB_SERVER_URL !== process.env.FAKE_BB_MOVED_TO) {
  process.stderr.write(`Error: Cannot connect to BB server at ${process.env.BB_SERVER_URL} (connect ECONNREFUSED 127.0.0.1:1). Is the server running?\n`)
  process.exit(1)
}

// Relay terminal input and output are files, so a long wait holds no state lock.
const terminalFile = (id, ext) => join(dir, "terminals", id + ext)
if (args[0] === "terminal" && args[1] === "send" && flag("--text") === undefined) {
  appendFileSync(terminalFile(args[2], ".in"), readFileSync(0))
  out({ ok: true })
  process.exit(0)
}
if (args[0] === "terminal" && args[1] === "wait") {
  const id = args[2]
  const since = Number(flag("--since-seq") ?? 0)
  const until = Date.now() + Math.min(Number.parseFloat(flag("--timeout") ?? "10"), 10) * 1000
  for (;;) {
    const exited = existsSync(terminalFile(id, ".exit"))
    const output = existsSync(terminalFile(id, ".out")) ? readFileSync(terminalFile(id, ".out")) : Buffer.alloc(0)
    const fresh = output.subarray(since).toString("latin1")
    if (exited || fresh.includes("\n") || Date.now() > until) {
      out({ terminalId: id, status: exited ? "exited" : "running", observation: exited ? "exited" : fresh.includes("\n") ? "matched" : "timed-out", exitCode: exited ? Number(readFileSync(terminalFile(id, ".exit"), "utf8")) : null, output: fresh, truncated: false, nextSeq: output.length })
      process.exit(0)
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}

// Concurrent calls share state.json: hold a directory lock while reading and writing it.
// A call takes milliseconds, so a lock older than 5 s belongs to a call that was killed.
const lock = join(dir, "state.lock")
for (;;) {
  try {
    mkdirSync(lock)
    break
  } catch {
    const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs
    if (since !== undefined && Date.now() - since > 5000) rmSync(lock, { recursive: true, force: true })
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
const suspended = (vm) => existsSync(join(vm.home, "suspended"))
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
  out([{ id: "host_local", name: "Local", status: "connected" }, ...(args.includes("--all") ? liveVms().map((vm) => ({ id: vm.hostId, name: vm.hostId, status: existsSync(join(vm.home, "lost")) || suspended(vm) ? "disconnected" : "connected", lifecycle: { phase: suspended(vm) ? "suspended" : "active" } })) : [])])
} else if (noun === "machine" && verb === "resume") {
  failure = "HTTP 403: forbidden"
} else if (noun === "thread" && verb === "tell") {
  const vm = state.threads.find((t) => t.id === args[2] && !t.archivedAt)?.vm
  if (!vm) failure = `thread ${args[2]} not found`
  else {
    if (suspended(vm) && !process.env.FAKE_BB_RESUME_FAIL) {
      for (const terminal of state.terminals) if (terminal.hostId === vm.hostId) terminal.open = false
      save()
      rmSync(join(vm.home, "suspended"))
    }
    out({ ok: true })
  }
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
  thread.stuck = process.env.FAKE_BB_STUCK !== undefined && thread.title.endsWith(process.env.FAKE_BB_STUCK) && !state.threads.some((t) => t.title === thread.title)
  state.threads.push(thread)
  const unanswered = process.env.FAKE_BB_SPAWN_UNANSWERED !== undefined && thread.title.endsWith(process.env.FAKE_BB_SPAWN_UNANSWERED) && state.threads.filter((t) => t.title === thread.title).length === 1
  save()
  if (unanswered) failure = "HTTP 503: no answer"
  else out({ id, status: thread.status, title: thread.title, projectId: thread.projectId, environmentId: null })
} else if (noun === "thread" && verb === "show") {
  const thread = state.threads.find((t) => t.id === args[2])
  if (!thread) failure = `thread ${args[2]} not found`
  else {
    // First show: VM still provisioning; second: ready and the holder's turn done.
    thread.shows += 1
    if (thread.shows >= 2 && !thread.stuck && thread.status === "pending") thread.status = process.env.FAKE_BB_HOLDER_FAIL === "1" ? "error" : "idle"
    save()
    const ready = thread.shows >= 2 && !thread.stuck
    out({
      thread: { id: thread.id, title: thread.title, status: thread.status, archivedAt: thread.archivedAt, failedTurn: thread.status === "error" ? { message: "Your access token could not be refreshed because your refresh token has expired." } : null },
      // As in BB: archiving a VM that never came up drops its environment.
      environment: thread.stuck && thread.archivedAt ? null : { id: `env_${thread.id.slice(4)}`, hostId: thread.vm.hostId, status: thread.archivedAt ? "destroyed" : ready ? "ready" : "provisioning", statusMessage: null, hostLifecycle: thread.archivedAt ? "removed" : "active" },
    })
  }
} else if (noun === "thread" && verb === "list") {
  const offset = Number(flag("--offset") ?? 0)
  const limit = Number(flag("--limit") ?? 200)
  out(state.threads.filter((t) => !t.archivedAt).slice(offset, offset + limit).map((t) => ({ id: t.id, title: t.title, status: t.status, archivedAt: t.archivedAt })))
} else if (noun === "thread" && verb === "archive" && process.env.FAKE_BB_ARCHIVE_FAIL) {
  failure = "archive failed"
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
  else if (suspended(vm)) failure = `machine ${vm.hostId} is suspended`
  else {
    const terminalId = flag("--id") ?? `term_${randomBytes(5).toString("hex")}`
    const terminal = { terminalId, hostId: vm.hostId, command: flag("--command"), open: true }
    if (flag("--id")) {
      mkdirSync(join(dir, "terminals"), { recursive: true })
      const host = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "fake-terminal.mjs"), dir, terminalId, vm.home, vm.hostId, terminal.command], { detached: true, stdio: "ignore" })
      host.unref()
      terminal.pid = host.pid
    }
    state.terminals.push(terminal)
    save()
    out({ terminalId, hostId: vm.hostId, status: "running" })
  }
} else if (noun === "terminal" && verb === "send") {
  if (state.terminals.find((t) => t.terminalId === args[2])?.open) out({ ok: true })
  else failure = "HTTP 409: Terminal session is not running"
} else if (noun === "terminal" && verb === "close") {
  const terminal = state.terminals.find((t) => t.terminalId === args[2])
  if (!terminal) failure = `terminal ${args[2]} not found`
  else {
    terminal.open = false
    if (terminal.pid && !existsSync(terminalFile(terminal.terminalId, ".exit"))) {
      try {
        process.kill(terminal.pid)
      } catch {
        // already gone
      }
    }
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
rmSync(lock, { recursive: true, force: true })
if (failure) {
  out({ ok: false, error: { code: failure.startsWith("HTTP 503") ? "http_503" : "not_found", message: failure } })
  process.exitCode = 1
}
