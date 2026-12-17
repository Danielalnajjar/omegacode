// A remote call from a run inside a BB thread VM to its instabox machines. The tailnet admits
// members to thread VMs but not one thread VM to another, so such a run reaches its VMs through
// BB terminals instead of Tailscale SSH (ADR 0003, instabox addendum). `omegacode remote-relay
// <host id> <remote command line>` stands in for `ssh <target> <command>`: it opens a terminal on
// the machine running `omegacode remote tty`, sends the command line and this process's stdin
// with `bb terminal send`, and copies what the far side writes back to stdout and stderr, read
// with `bb terminal wait`. A terminal is a PTY, so both directions travel as base64 lines.

import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { remoteCommandLine } from "./client.js"

const exec = promisify(execFile)

/** Printed by the far side once its terminal is in raw mode; nothing is sent before it. */
const READY = "OMEGACODE-TTY-READY"
/** Base64 lines carry at most this many raw bytes. */
const LINE_BYTES = 48 * 1024
/** Input batched into one `bb terminal send`. */
const SEND_BYTES = 256 * 1024
const WAIT_SECONDS = 10
/** `bb terminal wait`'s largest reply; more since the last read is read as raw chunks instead. */
const WAIT_MAX_BYTES = 4 * 1024 * 1024
/** BB terminal ids are term_ and ten of these. */
const TERMINAL_ID_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz"

/** The local command that relays one remote call: this OmegaCode's own CLI, from source under tsx. */
export function relayCommand(): string[] {
  const here = fileURLToPath(import.meta.url)
  // Bundled, this code is dist/cli.js or dist/index.js, both beside cli.js.
  if (here.endsWith(".js")) return [process.execPath, join(dirname(here), "cli.js"), "remote-relay"]
  return [process.execPath, "--import", import.meta.resolve("tsx"), join(dirname(here), "..", "cli.ts"), "remote-relay"]
}

function bbBin(): string {
  return process.env.BB_CLI || "bb"
}

async function bb(args: string[], input?: string): Promise<{ [key: string]: unknown }> {
  const run = exec(bbBin(), args, { timeout: 120_000, maxBuffer: 256 * 1024 * 1024 })
  if (input !== undefined) run.child.stdin?.end(input)
  let stdout: string
  try {
    stdout = (await run).stdout
  } catch (err) {
    // `terminal wait` exits with the command's code or 124 and still prints its JSON.
    stdout = String((err as { stdout?: unknown }).stdout ?? "")
    if (!stdout.trim()) throw new Error(`\`bb ${args.slice(0, 2).join(" ")}\` failed: ${String((err as { stderr?: unknown }).stderr ?? (err as Error).message).trim().split("\n")[0]}`)
  }
  const value = JSON.parse(stdout) as { [key: string]: unknown }
  const error = (value as { ok?: boolean; error?: { message?: string } })
  if (error.ok === false) throw new Error(`\`bb ${args.slice(0, 2).join(" ")}\` failed: ${error.error?.message ?? "no message"}`)
  return value
}

function frames(tag: string, bytes: Buffer): string {
  let out = ""
  for (let i = 0; i < bytes.length; i += LINE_BYTES) out += tag + bytes.subarray(i, i + LINE_BYTES).toString("base64") + "\n"
  return out
}

/** `omegacode remote-relay <host id> <command line>`: exits with the far command's exit code. */
export async function relayMain(hostId: string | undefined, commandLine: string | undefined): Promise<void> {
  if (!hostId || !commandLine) {
    process.stderr.write("usage: omegacode remote-relay <host id> <remote command line>\n")
    process.exit(2)
  }
  const id = "term_" + Array.from(randomBytes(10), (b) => TERMINAL_ID_ALPHABET[b % TERMINAL_ID_ALPHABET.length]).join("")
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await bb(["terminal", "close", id, "--json"]).catch(() => {})
  }
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.once(signal, () => void close().finally(() => process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15))))
  }
  const fail = async (message: string): Promise<never> => {
    process.stderr.write(`omegacode remote-relay: ${message}\n`)
    await close()
    process.exit(255)
  }
  try {
    await bb(["terminal", "create", "--machine", hostId, "--id", id, "--title", "omegacode remote", "--command", remoteCommandLine("tty"), "--json"])
  } catch (err) {
    return fail((err as Error).message)
  }

  // Input waits for the far side's raw mode; it is sent in order, one batch at a time.
  let ready = false
  let pending = frames("C", Buffer.from(commandLine))
  let sending: Promise<void> | undefined
  const flush = (): void => {
    if (!ready || sending || !pending) return
    const batch = pending.slice(0, SEND_BYTES)
    const cut = batch.length < pending.length ? batch.lastIndexOf("\n") + 1 : batch.length
    const text = pending.slice(0, cut)
    pending = pending.slice(cut)
    sending = bb(["terminal", "send", id, "--stdin", "--json"], text).then(
      () => { sending = undefined; flush() },
      (err: Error) => void fail(err.message),
    )
  }
  process.stdin.on("data", (chunk: Buffer) => { pending += frames("D", chunk); flush() })
  process.stdin.on("end", () => { pending += "E\n"; flush() })
  process.stdin.on("error", () => {})

  let seq = 0
  let text = ""
  for (;;) {
    let reply: { [key: string]: unknown }
    try {
      reply = await bb(["terminal", "wait", id, "--since-seq", String(seq), "--regex", "\\n", "--timeout", `${WAIT_SECONDS}s`, "--max-output-bytes", String(WAIT_MAX_BYTES), "--json"])
      if (reply.truncated === true) {
        const raw = await bb(["terminal", "output", id, "--since-seq", String(seq), "--json"])
        const chunks = raw.chunks as { seq: number; dataBase64: string }[] | undefined
        if (raw.truncated === true || !Array.isArray(chunks) || (chunks.length > 0 && chunks[0]!.seq !== seq)) throw new Error(`terminal ${id} dropped output before it was read`)
        reply = { ...raw, output: chunks.map((c) => Buffer.from(c.dataBase64, "base64").toString("latin1")).join("") }
      }
    } catch (err) {
      return fail((err as Error).message)
    }
    if (reply.output === null && reply.nextSeq !== seq) return fail(`terminal ${id} dropped output before it was read`)
    seq = typeof reply.nextSeq === "number" ? reply.nextSeq : seq
    text += String(reply.output ?? "")
    if (!ready) {
      const at = text.indexOf(READY + "\n")
      if (at >= 0) {
        ready = true
        text = text.slice(at + READY.length + 1)
        flush()
      }
    }
    if (ready) {
      let nl: number
      while ((nl = text.indexOf("\n")) >= 0) {
        const line = text.slice(0, nl).replace(/\r$/, "")
        text = text.slice(nl + 1)
        const body = line.slice(1)
        if (line[0] === "O") process.stdout.write(Buffer.from(body, "base64"))
        else if (line[0] === "R") process.stderr.write(Buffer.from(body, "base64"))
        else if (line[0] === "X") {
          closed = true
          await new Promise<void>((resolve) => process.stdout.write("", () => resolve()))
          process.exit(Number(body) || 0)
        }
      }
    }
    if (reply.status === "exited") return fail(`terminal ${id} on ${hostId} ended without an exit report${ready ? "" : ` (before ${READY}): ${text.trim().split("\n").slice(-3).join(" | ")}`}`)
  }
}

/**
 * `omegacode remote tty`, in the terminal the relay opened: puts the terminal in raw mode, reads the
 * command line and its stdin as base64 lines, runs the command, and writes its stdout, stderr and
 * exit code back as lines. Nothing else writes to the terminal.
 */
export async function ttyMain(): Promise<void> {
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  const write = (line: string): Promise<void> => new Promise((resolve) => process.stdout.write(line, () => resolve()))
  let child: ReturnType<typeof spawn> | undefined
  let writes = Promise.resolve()
  const emit = (line: string): void => { writes = writes.then(() => write(line)) }
  const endInput = (): void => { child?.stdin?.end() }
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.once(signal, () => { endInput(); child?.kill("SIGTERM") })
  let text = ""
  process.stdin.on("data", (chunk: Buffer) => {
    text += chunk.toString("latin1")
    let nl: number
    while ((nl = text.indexOf("\n")) >= 0) {
      const line = text.slice(0, nl).replace(/\r$/, "")
      text = text.slice(nl + 1)
      const body = Buffer.from(line.slice(1), "base64")
      if (line[0] === "C" && !child) {
        child = spawn("sh", ["-c", body.toString("utf8")], { stdio: ["pipe", "pipe", "pipe"] })
        child.stdin!.on("error", () => {})
        child.stdout!.on("data", (b: Buffer) => emit(frames("O", b)))
        child.stderr!.on("data", (b: Buffer) => emit(frames("R", b)))
        child.on("close", (code, signal) => {
          emit(`X${code ?? 128 + (signal === "SIGKILL" ? 9 : 15)}\n`)
          void writes.then(() => process.exit(0))
        })
      } else if (line[0] === "D") child?.stdin?.write(body)
      else if (line[0] === "E") endInput()
    }
  })
  // The terminal closed: the relay is gone, which the command reads as EOF.
  process.stdin.on("end", endInput)
  process.stdin.on("error", endInput)
  await write(READY + "\n")
}
