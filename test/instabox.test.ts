import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"

const flags = ["--instabox-max", "2", "--instabox-ttl", "1h"]
const one = { machines: ["instabox-1"] }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "omega-box-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t",
    "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("commit", "--allow-empty", "-qm", "base")
  const controller = join(root, "controller")
  const bb = join(root, "bb")
  writeFileSync(bb, `#!/bin/sh
[ "$*" = 'status --json' ] || exit 1
if [ -n "$BB_PARENT" ]; then
  echo '{"project":{"id":"proj_fixture"},"thread":{"parentThreadId":"thr_parent"}}'
else
  echo '{"project":{"id":"proj_fixture"},"thread":{"parentThreadId":null}}'
fi
`, { mode: 0o700 })
  writeFileSync(controller, `#!/bin/sh
set -eu
cd "$ROOT"
echo "$*" >> log
[ "$1" = omega ]
case "$2" in
  create)
    [ "$4 $6 $7" = "--ttl-seconds --project proj_fixture" ]
    mkdir "$3"
    echo "$5" > "$3/expiry"
    if [ -n "$BAD_ID" ]; then echo '{"id":"wrong"}'; else printf '{"id":"%s"}\\n' "$3"; fi ;;
  exec)
    [ "$4 $5 $6" = "-- omegacode remote" ]
    [ -f "$3/expiry" ]
    unset BB_THREAD_ID BB_PROJECT_ID
    export BB_CLI="$ROOT/no-guest-bb" OMEGACODE_HOME="$ROOT/$3"
    if ! mkdir "$3/lock"; then echo "THREAD_VM_LOCK_HELD: $3" >&2; exit 75; fi
    trap 'rmdir "$3/lock"' EXIT
    if [ "$7" = run ] && [ -f "$3/calls.log" ] && [ -n "\${SYNC_GUESTS:-}" ]; then
      touch "$3/ready"
      i=0
      until [ "$(ls */ready | wc -l)" -ge 2 ]; do
        i=$((i+1)); [ "$i" -lt 100 ] || exit 1
        sleep 0.05
      done
    fi
    node --import "$REGISTER" "$HELPER" "$7"
    sleep 0.05 ;;
  delete)
    if [ -d "$3/lock" ]; then echo "THREAD_VM_LOCK_HELD: $3" >&2; exit 75; fi
    if [ -n "\${BUSY_DELETE:-}" ]; then
      if [ ! -f "$3/draining" ]; then
        touch "$3/draining"
        echo "THREAD_VM_LOCK_HELD: $3" >&2
        exit "$BUSY_DELETE"
      elif [ ! -f "$3/settled" ]; then
        touch "$3/settled"
        echo "THREAD_VM_LEASE_LIVE: $3" >&2
        exit 76
      fi
    fi
    if [ -f "$3/expiry" ]; then mv "$3/expiry" "$3/deleted"; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  function launch(meta: object, body: string, args = flags, extra = {}) {
    writeFileSync(join(root, "flow.workflow.js"), `export const meta = ${JSON.stringify({ name: "test", description: "test", ...meta })};\n${body}`)
    const child = spawn(process.execPath, ["--import", resolve("test/register.mjs"), resolve("src/cli.ts"),
      "run", "./flow.workflow.js", "--no-serve", "--json", ...args], {
      cwd: root, timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, ROOT: root, BB_CLI: bb, OMEGACODE_THREAD_VM_COMMAND: controller,
        REGISTER: resolve("test/register.mjs"), HELPER: resolve("test/fixtures/remote-entry.ts"), BAD_ID: "", ...extra },
    })
    let output = ""
    child.stdout.on("data", chunk => output += chunk)
    child.stderr.on("data", chunk => output += chunk)
    const done = once(child, "close").then(([code, signal]) => ({ code, signal, output }))
    return { child, done }
  }
  const read = (file: string) => existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : ""
  const ids = () => [...read("log").matchAll(/^omega create (\w+) /gm)].map(match => match[1]!)
  function deleted(count: number) {
    assert.equal(ids().length, count, read("log"))
    assert.equal(new Set(ids()).size, count)
    for (const id of ids()) {
      assert.match(id, /^[0-9a-f]{24}$/)
      assert.equal(read(id + "/deleted"), "3600\n")
    }
  }
  return { git, launch, ids, read, deleted }
}

test("CLI leases declared machines, probes once each, collects both branches before deletion", async t => {
  const f = fixture(t)
  const machines = ["instabox-1", "instabox-2"]
  const result = await f.launch({ machines }, `return await parallel([
    () => agent("commit:a", {machine:"instabox-1", worktree:"one"}),
    () => agent("dirty:b", {machine:"instabox-2", worktree:"two"})
  ])`, flags, { BB_THREAD_ID: "thr_origin", BB_PROJECT_ID: "proj_fixture", EXPECT_ORIGIN: "thr_origin" }).done
  assert.equal(result.code, 0, result.output)
  assert.equal(f.git("show", "one:a"), "commit:a")
  assert.equal(f.git("show", "two:b"), "dirty:b")
  f.deleted(2)
  for (const id of f.ids()) assert.match(f.read(id + "/calls.log"), /^Reply only OK.*\n(commit:a|dirty:b)\n$/)
})

test("same guest collects the first turn before running the second", async t => {
  const f = fixture(t)
  const result = await f.launch(one, `return await parallel([
    () => agent("commit:a", {machine:"instabox-1", worktree:"one"}),
    () => agent("commit:b", {machine:"instabox-1", worktree:"two"})
  ])`).done
  assert.equal(result.code, 0, result.output)
  const steps = [...f.read("log").matchAll(/remote (run|collect)$/gm)].map(match => match[1])
  assert.deepEqual(steps, ["run", "run", "collect", "run", "collect"]) // first run is the probe
  assert.equal(f.git("show", "one:a"), "commit:a")
  assert.equal(f.git("show", "two:b"), "commit:b")
})

test("same-guest execs wait for exit while different guests can run together", async t => {
  const f = fixture(t)
  const result = await f.launch({ machines: ["instabox-1", "instabox-2"] }, `return await parallel([
    () => agent("first", {machine:"instabox-1"}),
    () => agent("second", {machine:"instabox-1"}),
    () => agent("third", {machine:"instabox-2"})
  ])`, [...flags, "--concurrency", "2"], { SYNC_GUESTS: "1" }).done
  assert.equal(result.code, 0, result.output)
  f.deleted(2)
  const [a, b] = f.ids()
  assert.deepEqual(f.read(a + "/calls.log").trim().split("\n").slice(1).sort(), ["first", "second"])
  assert.match(f.read(b + "/calls.log"), /^Reply only OK.*\nthird\n$/)
})

test("delete retries only matching controller contention codes and diagnostics", async t => {
  for (const code of [75, 76]) {
    const f = fixture(t)
    const result = await f.launch(one, "return 1", flags, { BUSY_DELETE: String(code) }).done
    const retries = code === 75
    assert.equal(result.code, retries ? 0 : 1, result.output)
    assert.equal(f.read("log").match(/^omega delete /gm)?.length, retries ? 3 : 1)
    if (retries) f.deleted(1)
    else assert.match(result.output, /InstaBox delete failed/)
  }
})

test("expired second declared provider stops the entire workflow before fanout", async t => {
  const f = fixture(t)
  const route = { machine: "instabox-1" }
  const meta = { ...one, preflight: [route, route, { ...route, provider: "claude-code", model: "test" }] }
  const result = await f.launch(meta, 'return await agent("dirty:x", { machine:"instabox-1" })', flags, { FIXTURE_EXPIRED: "claude-code" }).done
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, /preflight claude-code.*login expired/)
  assert.match(result.output, /"status": "failed"/)
  assert.doesNotMatch(result.output, /agent_start_stalled|"errorCode"/)
  f.deleted(1)
  assert.match(f.read(f.ids()[0] + "/calls.log"), /^(Reply only OK.*\n){2}$/)
})

test("ordinary runs, missing limits, over-cap requests and children never create", async t => {
  const f = fixture(t)
  assert.equal((await f.launch({}, "return 1", []).done).code, 0)
  for (const args of [[], flags.slice(0, 2), [...flags.slice(0, 3), "59s"], [...flags.slice(0, 3), "86401"]]) {
    assert.equal((await f.launch(one, "return 1", args).done).code, 1)
  }
  assert.equal((await f.launch({ machines: ["instabox-1","instabox-2"] }, "return 1", ["--instabox-max","1",...flags.slice(2)]).done).code, 1)
  for (const child of [{ OMEGACODE_CHILD: "1" }, { OMEGACODE_BB_ORIGIN: '{"threadIds":["thr_origin"],"crewIds":[]}' }, { BB_PARENT: "1" }]) {
    assert.equal((await f.launch(one, "return 1", flags, child).done).code, 1)
  }
  assert.equal((await f.launch(one, "return 1", [...flags, "--detach"]).done).code, 1)
  assert.equal((await f.launch(one, "return 1", [...flags, "--fake"]).done).code, 1)
  assert.equal(f.read("log"), "")
})

test("an ambiguous create reply is cleaned up by the original id", async t => {
  const f = fixture(t)
  const result = await f.launch(one, "return 1", flags, { BAD_ID: "1" }).done
  assert.match(result.output, /invalid create reply/)
  f.deleted(1)
})

test("a dynamic sibling's expired login blocks the whole fanout, including the default route", async t => {
  const f = fixture(t)
  const result = await f.launch(one, `
    const provider = "claude-code"
    return await parallel([
      () => agent("dirty:default", {machine:"instabox-1"}),
      () => agent("dirty:other", {machine:"instabox-1", provider, model:"test"})
    ])
  `, flags, { FIXTURE_EXPIRED: "claude-code" }).done
  assert.equal(result.code, 1)
  assert.match(result.output, /preflight claude-code.*login expired/)
  assert.match(result.output, /"status": "failed"/)
  assert.doesNotMatch(result.output, /agent_start_stalled|"errorCode"/)
  f.deleted(1)
  assert.match(f.read(f.ids()[0] + "/calls.log"), /^(Reply only OK.*\n){2}$/)
})

test("dynamic routes outside the declaration are never dispatched", async t => {
  const f = fixture(t)
  const result = await f.launch({ ...one, preflight: [{ machine: "instabox-1" }] }, 'const provider = "claude-code"; return await agent("dirty:x", {machine:"instabox-1", provider, model:"test"})').done
  assert.match(result.output, /declare claude-code on instabox-1 in meta.preflight/)
  f.deleted(1)
  assert.match(f.read(f.ids()[0] + "/calls.log"), /^Reply only OK.*\n$/)
})

test("provider retries never allocate or probe again", async t => {
  const f = fixture(t)
  const result = await f.launch(one, 'return await agent("fail-retryable", {machine:"instabox-1"})').done
  assert.equal(result.code, 1, result.output)
  f.deleted(1)
  assert.match(f.read(f.ids()[0] + "/calls.log"), /^Reply only OK.*\n(fail-retryable\n){4}$/)
})

for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  test(`${signal} during an agent: ${signal === "SIGTERM" ? "delete" : "controller already has hard expiry"}`, async t => {
    const f = fixture(t)
    const { child, done } = f.launch(one, 'return await agent("hang:partial", {machine:"instabox-1", worktree:"salvaged"})')
    const calls = () => f.read(f.ids()[0] + "/calls.log")
    for (let i = 0; i < 300 && !calls().includes("hang") && child.exitCode === null; i++) await delay(50)
    child.kill(signal)
    const result = await done
    assert.match(calls(), /hang/, result.output)
    if (signal === "SIGTERM") {
      assert.match(result.output, /interrupted/)
      f.deleted(1)
      assert.equal(f.git("show", "salvaged:partial"), "interrupted edit")
    } else {
      assert.equal(result.signal, "SIGKILL")
      assert.equal(f.read(f.ids()[0] + "/expiry"), "3600\n")
    }
  })
}
