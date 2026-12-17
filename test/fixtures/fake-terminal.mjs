// The process behind a fake bb relay terminal (fake-bb.mjs `terminal create --id`): runs <command>
// as the fake VM, appends its stdout and stderr to <dir>/terminals/<id>.out as a PTY would merge
// them, feeds it what `terminal send` appends to <id>.in, and writes its exit code to <id>.exit.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { join } from "node:path"

const [dir, id, home, hostId, command] = process.argv.slice(2)
const base = join(dir, "terminals", id)
const child = spawn("sh", ["-c", command], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, HOME: home, OMEGACODE_HOME: join(home, ".omegacode"), CODEX_HOME: join(home, ".codex"), FAKE_BB_VM_HOST: hostId, FIXTURE_HOST_ID: hostId },
})
child.stdin.on("error", () => {})
for (const stream of [child.stdout, child.stderr]) stream.on("data", (b) => appendFileSync(base + ".out", b))
let offset = 0
const feed = setInterval(() => {
  if (!existsSync(base + ".in")) return
  const input = readFileSync(base + ".in")
  if (input.length > offset) child.stdin.write(input.subarray(offset))
  offset = input.length
}, 10)
child.on("close", (code) => {
  clearInterval(feed)
  writeFileSync(base + ".exit", String(code ?? 255))
  process.exit(0)
})
