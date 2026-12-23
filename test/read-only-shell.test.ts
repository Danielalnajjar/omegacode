import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isReadOnlyBash, readOnlyCommand } from "../src/worker/plain-command.ts"
import { readOnlyShell, sandboxAvailable } from "../src/worker/read-only-shell.ts"

const sandboxed = { skip: sandboxAvailable() ? false : "this host cannot start the sandbox (Linux needs bubblewrap and user namespaces)" }

test("macOS always has the sandbox", { skip: process.platform !== "darwin" }, () => assert.equal(sandboxAvailable(), true))

function repo(t: { after: (fn: () => void) => void }): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "read-only-shell-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, stdio: "ignore" })
  git("init", "-q", "work")
  git("init", "-q", "--bare", "origin.git")
  writeFileSync(join(root, "work", "a.txt"), "original\n")
  git("-C", "work", "add", ".")
  git("-C", "work", "commit", "-qm", "first commit")
  git("-C", "work", "remote", "add", "origin", join(root, "origin.git"))
  return join(root, "work")
}
function run(cwd: string, command: string) {
  const shell = readOnlyShell(command)
  assert.ok("command" in shell, command)
  return spawnSync("/bin/bash", ["-c", shell.command], { cwd, encoding: "utf8", timeout: 30_000 })
}

test("a read-only shell cannot change files, refs or a remote, however the command is written", sandboxed, (t) => {
  const cwd = repo(t)
  for (const command of [
    "find . '-delete'", "X=-delete; find . $X", "find . -type f -exec rm {} +", "ls | xargs rm -rf",
    "git 'push' origin HEAD:refs/heads/pushed", "git update-ref refs/heads/made HEAD", "git -c alias.x='!touch made' x",
    "echo changed > a.txt", "python3 -c 'open(\"made\", \"w\")'", "touch ../outside", "touch " + tmpdir() + "/read-only-shell-escape",
  ]) run(cwd, command)
  assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "original\n")
  for (const path of ["made", "../outside", join(tmpdir(), "read-only-shell-escape")]) assert.equal(existsSync(path.startsWith("/") ? path : join(cwd, path)), false, path)
  assert.equal(execFileSync("git", ["for-each-ref", "--format=%(refname)"], { cwd, encoding: "utf8" }).trim().split("\n").length, 1)
  assert.equal(execFileSync("git", ["for-each-ref"], { cwd: join(cwd, "..", "origin.git"), encoding: "utf8" }), "")
})

test("a read-only shell reads freely, computes, and has a scratch directory", sandboxed, (t) => {
  const cwd = repo(t)
  assert.match(run(cwd, "git log --oneline; git status --short; git diff").stdout, /first commit/)
  assert.equal(run(cwd, "sed -n 1p a.txt | tr a-z A-Z").stdout, "ORIGINAL\n")
  assert.equal(run(cwd, "node -e 'console.log(require(\"child_process\").execSync(\"echo child\").toString().trim())'").stdout, "child\n")
  assert.equal(run(cwd, "echo note > \"$TMPDIR/n\"; cat \"$TMPDIR/n\"").stdout, "note\n")
  assert.equal(run(cwd, "exit 7").status, 7)
})

test("a read-only shell reaches neither the network nor local service sockets", sandboxed, async (t) => {
  const { createServer } = await import("node:net")
  const cwd = repo(t)
  const seen: string[] = []
  const listen = async (where: string | number) => {
    const server = createServer((socket) => { seen.push(String(where)); socket.on("error", () => {}); socket.end() })
    await new Promise<void>((resolve) => typeof where === "string" ? server.listen(where, resolve) : server.listen(where, "127.0.0.1", resolve))
    t.after(() => server.close())
    return server
  }
  const sock = join(cwd, "s")
  await listen(sock)
  const port = ((await listen(0)).address() as { port: number }).port
  const { spawn } = await import("node:child_process")
  for (const target of [JSON.stringify(sock), port + ", '127.0.0.1'"]) {
    const js = "require('net').connect(" + target + ").on('connect', () => { console.log('open'); process.exit(0) }).on('error', (e) => { console.log(e.code); process.exit(0) })"
    const shell = readOnlyShell("node -e " + "'" + js.replaceAll("'", "'\\''") + "'")
    assert.ok("command" in shell)
    // Asynchronous, so the server in this process could accept.
    const out = await new Promise<string>((resolve) => {
      let text = ""
      const child = spawn("/bin/bash", ["-c", shell.command], { cwd })
      child.stdout.on("data", (d) => { text += d })
      child.on("close", () => resolve(text.trim()))
    })
    assert.match(out, /^(?:EPERM|EACCES|ECONNREFUSED|ENETUNREACH)$/, target)
  }
  assert.deepEqual(seen, [])
})

test("gh reads run outside the sandbox as exactly the arguments that were checked", () => {
  assert.deepEqual(readOnlyShell("gh pr view 12 --json title | jq '.title' 2>/dev/null", true), { command: "'gh' 'pr' 'view' '12' '--json' 'title' | 'jq' '.title' 2>/dev/null" })
  assert.deepEqual(readOnlyShell("cd /repo && gh search code 'a*b'", true), { command: "'cd' '/repo' && 'gh' 'search' 'code' 'a*b'" })
})

test("a gh command with a wildcard stays in the sandbox instead of reading a literal name", sandboxed, () => {
  const shell = readOnlyShell("gh pr list && cat src/*.ts", true)
  assert.match((shell as { command: string }).command, /bwrap --ro-bind|sandbox-exec/)
})

test("a failed scratch directory stops the macOS shell before its cleanup", { skip: process.platform !== "darwin" }, (t) => {
  const cwd = repo(t)
  const shell = readOnlyShell("true") as { command: string }
  const broken = spawnSync("/bin/bash", ["-c", shell.command.replace("/usr/bin/mktemp -d", "/usr/bin/false")], { cwd, encoding: "utf8" })
  assert.equal(broken.status, 1)
  assert.equal(existsSync(join(cwd, "a.txt")), true)
})

test("a datagram socket pair cannot reach a service socket", { skip: process.platform !== "linux" || !sandboxAvailable() }, () => {
  const python = (type: string) => run(tmpdir(), `python3 -c 'import socket; socket.socketpair(socket.AF_UNIX, socket.${type})'`).status
  assert.equal(python("SOCK_STREAM"), 0)
  assert.equal(python("SOCK_DGRAM"), 1)
  assert.equal(python("SOCK_RAW"), 1)
})

test("a host without the sandbox runs only plain reads", () => {
  assert.deepEqual(readOnlyShell("git diff src/*.ts", false), { command: "git diff src/*.ts" })
  for (const command of ["find . '-delete'", "git 'push'", "fd -x rm {}", "sed -n 1p a.txt", "cat $F", ""]) assert.ok("denied" in readOnlyShell(command, false), command)
})

test("plain reads are judged on their exact arguments", () => {
  for (const command of [
    "git diff HEAD~1 -- 'src/a b.ts'", "git show HEAD:src/a.ts | head -20", "git grep -n \"foo|bar\" -- '*.ts'", "rg -n 'a; b > c' src", "rg --pretty x",
    "fd -e tsx", "find . -name '*.ts' -not -path './x/*' -print0", "cat src/app/[id]/page.tsx", "sort -t, -k2,2nr f", "git remote -v", "git log --oneline --stat",
    "grep x f &>/dev/null || echo none", "git show HEAD@{1}", "git log @{u}..HEAD", "gh run list -w ci.yml", "gh api graphql -f query='query($o: String!) { viewer { login } }'",
  ]) assert.equal(isReadOnlyBash(command), true, command)
  for (const command of [
    "find . '-delete'", "find . \"-exec\" rm {} +", "find . -del\\ete", "fd . -x rm {}", "fd --exec-batch rm", "fd -Hx rm", "git 'push'", "git pu\"sh\"", "git remote add x y",
    "git update-ref refs/heads/x HEAD", "git submodule foreach 'rm -rf .'", "git log --outp x", "git diff --ext-diff", "git grep -O'rm' x", "git grep --open-files=rm x",
    "rg --pre ./x y", "rg --hostname-bin=./x y", "sort --compress-program=./x f", "sort -ro out f", "sort --out=f g", "uniq - out", "uniq a*", "ls *.ts", "tree -ao f",
    "./ls", "\"ls\"x", "cat {a,b}", "cat $F", "cat <f", "cat a >b", "echo \"$(rm x)\"", "ls &", "ls |& rm", "ls | (rm x)", "'ls", "#", "find . $X", "xargs rm", "sed -i s/a/b/ f",
    "gh api -iXDELETE repos/o/r", "gh api repos/o/r -f title=x -q graphql", "gh api repos/o/r -H 'X-HTTP-Method-Override: DELETE'", "gh api graphql -f 'query=mutation { x }'",
    "gh api graphql -F query=@q", "uniq f 2&>/dev/null", "uniq 'a b'{,.out}", "git log {--output=f,'HEAD'}", "ls ~\"/x\"", "gh api --hostname example.org /", "gh api https://example.org/",
    "gh pr view 1 --web", "gh pr view 1 -w", "gh auth status --show-token", "gh auth status -t", "gh pr merge 1", "gh",
  ]) assert.equal(isReadOnlyBash(command), false, command)
  const started = performance.now()
  readOnlyCommand("echo " + "{,".repeat(20_000))
  assert.ok(performance.now() - started < 1000)
  assert.equal(readOnlyCommand("cat ~/x")?.rendered.includes("~"), false)
})
