// A stand-in for `tailscale ssh` (and ssh) in instabox tests: `tailscale ssh user@<tailnet name>
// [ssh options] -- <command>` runs <command> here as the fake bb VM with that name (its own HOME,
// OmegaCode data, Codex home and BB host id). An unknown or released VM fails as an unresolvable host.

import { appendFileSync, readFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { join } from "node:path"

const dir = process.env.FAKE_BB_DIR
const args = process.argv.slice(2)
const target = args.find((a) => a.includes("@"))
const host = target.split("@").pop()
const command = args.slice(args.indexOf("--") + 1).join(" ")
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
