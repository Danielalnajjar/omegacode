// A stand-in for `tailscale ssh` in instabox tests: `tailscale ssh user@<tailnet name> <command>` runs
// <command> here as the fake bb VM with that name (its own HOME, OmegaCode data, Codex home and BB
// host id). Real `tailscale ssh` passes every argument after the destination to ssh as the remote
// command, so an option or "--" there fails as the guest shell would. An unknown or released VM
// fails as an unresolvable host. A `lost` or `suspended` file in a VM's home ends its connections and refuses new
// ones; a `dropped` file ends the open `run` once and is removed.

import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs"
import { spawn } from "node:child_process"
import { join } from "node:path"

const dir = process.env.FAKE_BB_DIR
const args = process.argv.slice(2)
const [target, command, ...extra] = args
if (!target?.includes("@") || command === undefined || command.startsWith("-") || extra.length > 0) {
  process.stderr.write(`bash: ${command}: invalid option (fake tailscale ssh takes exactly user@host and one command: ${JSON.stringify(args)})\n`)
  process.exit(127)
}
const host = target.split("@").pop()
const thread = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).threads.find((t) => t.vm?.dns === host && !t.archivedAt)
if (!thread) {
  process.stderr.write(`ssh: Could not resolve hostname ${host}: Name or service not known\n`)
  process.exit(255)
}
const vm = thread.vm
appendFileSync(join(dir, "ssh.log"), JSON.stringify({ argv: args }) + "\n")
const child = spawn("sh", ["-c", command], {
  stdio: "inherit",
  env: { ...process.env, HOME: vm.home, OMEGACODE_HOME: join(vm.home, ".omegacode"), CODEX_HOME: join(vm.home, ".codex"), FAKE_BB_VM_HOST: vm.hostId, FIXTURE_HOST_ID: vm.hostId },
})
child.on("exit", (code) => process.exit(code ?? 255))
setInterval(() => {
  const dropped = join(vm.home, "dropped")
  const once = command.endsWith(" run") && existsSync(dropped)
  if (!once && !existsSync(join(vm.home, "lost")) && !existsSync(join(vm.home, "suspended"))) return
  if (once) rmSync(dropped)
  child.kill("SIGKILL")
  process.exit(255)
}, 20)
