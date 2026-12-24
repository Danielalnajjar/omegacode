// The shell a read-only Claude agent gets: any command may run, but the operating system refuses every
// write outside a scratch directory, every network connection and every local service socket. What the
// command text says does not matter, so quoting or an unusual flag cannot get past it.

import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readOnlyCommand } from "./plain-command.js"

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

/** Local sockets reach services that act outside the sandbox (systemd, docker, ssh, tmux), and a read-only
 *  mount does not stop connect(). This allows only IP and netlink sockets, which --unshare-net leaves
 *  without a route out, and connected socket pairs; a datagram pair could still send to a service. Classic BPF, as bwrap --seccomp reads it. */
export function socketFilter(arch: string = process.arch): Uint8Array | undefined {
  const abi = arch === "x64" ? { audit: 0xc000003e, socket: 41, socketpair: 53 } : arch === "arm64" ? { audit: 0xc00000b7, socket: 198, socketpair: 199 } : undefined
  if (!abi) return undefined
  const LOAD = 0x20, EQ = 0x15, GE = 0x35, AND = 0x54, RETURN = 0x06
  const ALLOW = 0x7fff0000, DENY = 0x00050001, KILL = 0x80000000
  const program: [code: number, ifTrue: number, ifFalse: number, k: number][] = [
    [LOAD, 0, 0, 4], [EQ, 1, 0, abi.audit], [RETURN, 0, 0, KILL],
    [LOAD, 0, 0, 0],
    [GE, 12, 0, 0x40000000], // the x32 calls, which carry other numbers
    [EQ, 11, 0, 425], // io_uring_setup, which can open sockets without socket()
    [EQ, 5, 0, abi.socket],
    [EQ, 0, 8, abi.socketpair],
    [LOAD, 0, 0, 24], [AND, 0, 0, 0xf], // the type, without its flags
    [EQ, 5, 0, 1], [EQ, 4, 5, 5], // stream or seqpacket
    [LOAD, 0, 0, 16], // the family
    [EQ, 2, 0, 2], [EQ, 1, 0, 10], [EQ, 0, 1, 16],
    [RETURN, 0, 0, ALLOW], [RETURN, 0, 0, DENY],
  ]
  const bytes = new DataView(new ArrayBuffer(program.length * 8))
  program.forEach(([code, ifTrue, ifFalse, k], i) => {
    bytes.setUint16(i * 8, code, true)
    bytes.setUint8(i * 8 + 2, ifTrue)
    bytes.setUint8(i * 8 + 3, ifFalse)
    bytes.setUint32(i * 8 + 4, k, true)
  })
  return new Uint8Array(bytes.buffer)
}

function linuxCommand(command: string, filter: Uint8Array): string {
  const octal = [...filter].map((byte) => "\\" + byte.toString(8).padStart(3, "0")).join("")
  // --dev gives the command its own /dev, whose /dev/shm is memory that goes away with it.
  const script = "exec bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid --unshare-ipc --unshare-net --new-session --die-with-parent "
    + "--setenv TMPDIR /dev/shm --setenv GIT_OPTIONAL_LOCKS 0 --seccomp 9 -- /bin/bash -c \"$1\" 9< <(printf " + quote(octal) + ")"
  return ["/bin/bash", "-c", script, "read-only-shell", command].map(quote).join(" ")
}

const SEATBELT = [
  "(version 1)", "(deny default)",
  "(allow process-exec) (allow process-fork) (allow signal (target same-sandbox)) (allow process-info* (target same-sandbox))",
  "(allow file-read*) (allow sysctl-read) (allow ipc-posix-sem) (allow pseudo-tty)",
  "(allow mach-lookup (global-name \"com.apple.system.opendirectoryd.libinfo\"))",
  "(allow file-write* (subpath (param \"SCRATCH\")))",
  "(allow file-write-data file-ioctl (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/dtracehelper\") (regex #\"^/dev/ttys[0-9]+$\"))",
].join("\n")

function macCommand(command: string): string {
  // Each step is checked before the trap: `cd ""` succeeds in place, so an unnoticed mktemp failure would delete the working directory.
  const script = "made=$(/usr/bin/mktemp -d) && [ -n \"$made\" ] && scratch=$(cd \"$made\" && pwd -P) && [ -n \"$scratch\" ] || exit 1; trap 'rm -rf \"$scratch\"' EXIT; "
    + "TMPDIR=$scratch GIT_OPTIONAL_LOCKS=0 /usr/bin/sandbox-exec -D SCRATCH=\"$scratch\" -p " + quote(SEATBELT) + " /bin/bash -c \"$1\""
  return ["/bin/bash", "-c", script, "read-only-shell", command].map(quote).join(" ")
}

function build(command: string): string | undefined {
  if (process.platform === "darwin") return existsSync("/usr/bin/sandbox-exec") ? macCommand(command) : undefined
  const filter = process.platform === "linux" ? socketFilter() : undefined
  return filter && linuxCommand(command, filter)
}

let available: boolean | undefined
/** Whether this host can start the sandbox; false without bubblewrap or where user namespaces are off. */
export function sandboxAvailable(): boolean {
  if (available === undefined) {
    const probe = build("true")
    available = probe !== undefined && spawnSync("/bin/bash", ["-c", probe], { stdio: "ignore", timeout: 10_000 }).status === 0
  }
  return available
}

export const READ_ONLY_SHELL_NOTE = "This agent is read-only: a shell command can write only under $TMPDIR, which is emptied after the command, and has no network. "
  + "A gh command that only reads GitHub gets the network when it stands alone or is piped into plain readers such as jq, head or grep, without variables, substitution, unquoted wildcards or file redirects."

/** The command to run in place of a read-only agent's, or why it may not run. */
export function readOnlyShell(command: string, confined = sandboxAvailable()): { command: string } | { denied: string } {
  if (!command.trim()) return { denied: "An empty command is not allowed in read-only mode" }
  const plain = readOnlyCommand(command)
  // gh needs the network, so it runs outside the sandbox, as the exact arguments that were checked.
  if (plain?.programs.some(([program]) => /(?:^|\/)gh$/.test(program!.text)) && !plain.programs.flat().some((word) => word.glob)) return { command: plain.rendered }
  if (!confined) {
    return plain ? { command } : { denied: "This host has no sandbox for a read-only shell (Linux needs bubblewrap), so only plain read commands are allowed "
      + "in read-only mode: listed readers such as git log, rg, find or cat, without variables, substitution or redirects to a file" }
  }
  const wrapped = build(command)!
  return { command: /\bgh\b/.test(command) ? wrapped + " || { code=$?; echo " + quote(READ_ONLY_SHELL_NOTE) + " >&2; (exit $code); }" : wrapped }
}
