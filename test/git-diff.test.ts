import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { GitDiffError, resolveGitDiff } from "../src/runtime/git-diff.ts"

function repo(t: TestContext): { dir: string; git: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "omega-git-diff-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "t@example.com")
  git("config", "user.name", "t")
  writeFileSync(join(dir, "a.ts"), "export const a = 1\n")
  git("add", "-A")
  git("commit", "-qm", "base")
  return { dir, git }
}

describe("resolveGitDiff", () => {
  test("default target: branch against main plus staged, unstaged and untracked changes", async (t) => {
    const { dir, git } = repo(t)
    git("checkout", "-qb", "feature")
    writeFileSync(join(dir, "a.ts"), "export const a = 1\nexport const b = a / 0\n")
    git("commit", "-qam", "one")
    writeFileSync(join(dir, "a.ts"), "export const a = 1\nexport const b = a / 0\nexport const c = 3\n")
    writeFileSync(join(dir, "new.ts"), "export const fresh = true\n")
    const r = await resolveGitDiff(dir)
    assert.equal(r.kind, "diff")
    assert.deepEqual(r.files.map((f) => f.path).sort(), ["a.ts", "new.ts"])
    assert.ok(r.diff?.includes("a / 0") && r.diff.includes("fresh = true") && r.diff.includes("c = 3"))
    assert.equal(r.diffFile, null)
    assert.equal(r.additions, 3)
  })

  test("default target from a subfolder includes untracked files from the whole repository", async (t) => {
    const { dir } = repo(t)
    mkdirSync(join(dir, "sub"))
    writeFileSync(join(dir, "root-new.ts"), "export const atRoot = true\n")
    writeFileSync(join(dir, "sub", "sub-new.ts"), "export const inSub = true\n")
    const r = await resolveGitDiff(join(dir, "sub"))
    assert.deepEqual(r.files.map((f) => f.path).sort(), ["a.ts", "root-new.ts", "sub/sub-new.ts"])
    assert.ok(r.diff?.includes("+++ b/root-new.ts") && r.diff.includes("+++ b/sub/sub-new.ts"))
  })

  test("default target on the default branch reviews the latest commit", async (t) => {
    const { dir, git } = repo(t)
    writeFileSync(join(dir, "b.ts"), "export const b = 2\n")
    git("add", "-A")
    git("commit", "-qm", "latest")
    const r = await resolveGitDiff(dir)
    assert.deepEqual(r.files.map((f) => f.path), ["b.ts"])
    assert.match(r.label, /latest commit/)
  })

  test("ranges, single commits, and paths resolve; unknown text and empty changes throw", async (t) => {
    const { dir, git } = repo(t)
    git("checkout", "-qb", "feature")
    writeFileSync(join(dir, "b.ts"), "export const b = 2\n")
    git("add", "-A")
    git("commit", "-qm", "b")
    for (const target of ["main..feature", "main...feature", "feature"]) {
      const r = await resolveGitDiff(dir, { target })
      assert.ok(r.diff?.includes("export const b = 2"), target)
    }
    const path = await resolveGitDiff(dir, { target: "a.ts" })
    assert.equal(path.kind, "path")
    assert.deepEqual(path.files.map((f) => f.path), ["a.ts"])
    assert.equal(path.diff, null)

    await assert.rejects(resolveGitDiff(dir, { target: "the whole PR" }), /not a ref range, a commit, or a path/)
    await assert.rejects(resolveGitDiff(dir, { target: "main..nowhere" }), /"nowhere" is not a commit/)
    await assert.rejects(resolveGitDiff(dir, { target: "main..main" }), /no changes/)
  })

  test("manifest uses actual UTF-8 paths, including renames and untracked files", async (t) => {
    const { dir, git } = repo(t)
    git("mv", "a.ts", "café.ts")
    git("commit", "-qm", "rename")
    for (const target of ["HEAD", "HEAD~1..HEAD"]) {
      const changed = await resolveGitDiff(dir, { target })
      assert.deepEqual(changed.files.map(f => f.path), ["café.ts"])
      assert.ok(changed.diff?.includes("rename to"))
      assert.ok(!changed.diff?.includes("\0"))
    }
    writeFileSync(join(dir, "入口.ts"), "new\n")
    const all = await resolveGitDiff(dir)
    assert.deepEqual(all.files.map(f => f.path), ["café.ts", "入口.ts"])
  })

  test("complete manifests are opt-in and fingerprints cover changes beyond the file list cap", async (t) => {
    const { dir, git } = repo(t)
    for (let i = 0; i < 301; i++) writeFileSync(join(dir, `new-${i}.ts`), "one\n")
    git("add", "-A")
    git("commit", "-qm", "many")
    const capped = await resolveGitDiff(dir, { target: "HEAD" })
    const full = await resolveGitDiff(dir, { target: "HEAD", listAllFiles: true, maxInlineBytes: 0 })
    assert.equal(capped.files.length, 300)
    assert.equal(full.files.length, 301)
    assert.equal(full.fingerprint, capped.fingerprint)

    const path = await resolveGitDiff(dir, { target: ".", listAllFiles: true })
    assert.equal(path.files.length, 302)
    writeFileSync(join(dir, path.files.at(-1)!.path), "two\n")
    const edited = await resolveGitDiff(dir, { target: "." })
    assert.notEqual(edited.fingerprint, path.fingerprint)
    git("add", "-A")
    assert.equal((await resolveGitDiff(dir, { target: "." })).fingerprint, edited.fingerprint)
  })

  test("review identity includes the checkout, working directory and target label", async (t) => {
    const { dir, git } = repo(t)
    const other = repo(t).dir
    const file = await resolveGitDiff(dir, { target: "a.ts" })
    assert.notEqual(file.fingerprint, (await resolveGitDiff(other, { target: "a.ts" })).fingerprint)
    git("checkout", "-qb", "feature")
    writeFileSync(join(dir, "a.ts"), "different\n")
    git("commit", "-qam", "change")
    const sub = join(dir, "sub")
    mkdirSync(sub)
    const target = "main..HEAD"
    const patch = await resolveGitDiff(dir, { target })
    for (const same of [await resolveGitDiff(sub, { target }), await resolveGitDiff(dir, { target: "main..feature" })]) {
      assert.equal(same.diff, patch.diff)
      assert.notEqual(same.fingerprint, patch.fingerprint)
    }
  })

  test("path review hashes link text and missing files, and rejects a linked parent", { skip: process.platform === "win32" }, async (t) => {
    const { dir, git } = repo(t)
    const folder = join(dir, "src")
    mkdirSync(folder)
    const link = join(folder, "link")
    symlinkSync("../a.ts", link)
    git("add", "src")
    const fingerprint = async () => (await resolveGitDiff(dir, { target: "src" })).fingerprint
    const first = await fingerprint()
    writeFileSync(join(dir, "a.ts"), "changed target")
    assert.equal(await fingerprint(), first)
    assert.equal((await resolveGitDiff(dir, { target: "src/link" })).files[0]?.path, "src/link")
    unlinkSync(link)
    assert.notEqual(await fingerprint(), first)
    symlinkSync("../missing", link)
    assert.notEqual(await fingerprint(), first)
    unlinkSync(link)
    writeFileSync(link, "regular", { mode: 0o600 })
    const regular = await fingerprint()
    chmodSync(link, 0o700)
    assert.notEqual(await fingerprint(), regular)
    unlinkSync(link)
    mkdirSync(link)
    await assert.rejects(fingerprint(), /non-file/)
    renameSync(folder, join(dir, "moved"))
    symlinkSync("moved", folder)
    await assert.rejects(resolveGitDiff(dir, { target: "." }), /linked parent/i)
  })

  test("a diff over the inline cap is written to a file inside the repository and listed by file", async (t) => {
    const { dir, git } = repo(t)
    git("checkout", "-qb", "feature")
    for (const name of ["x.ts", "y.ts"]) writeFileSync(join(dir, name), "export const v = 1\n".repeat(200))
    git("add", "-A")
    git("commit", "-qm", "big")
    const r = await resolveGitDiff(dir, { target: "main..feature", maxInlineBytes: 100 })
    assert.equal(r.diff, null)
    assert.ok(resolve(r.diffFile!).toLowerCase().startsWith(resolve(realpathSync.native(dir), ".git").toLowerCase()), r.diffFile ?? "")
    assert.equal(readFileSync(r.diffFile!, "utf8").split("diff --git").length - 1, 2)
    assert.deepEqual(r.files.map((f) => [f.path, f.additions]), [["x.ts", 200], ["y.ts", 200]])
    assert.equal(git("status", "--porcelain").trim(), "", "the diff file does not dirty the working tree")
  })

  test("a linked worktree gets its diff file in git metadata it can resolve", async (t) => {
    const { dir, git } = repo(t)
    const wt = join(dir, "..", `wt-${Date.now()}`)
    t.after(() => rmSync(wt, { recursive: true, force: true }))
    git("worktree", "add", "-q", "-b", "feature", wt)
    writeFileSync(join(wt, "z.ts"), "export const z = 1\n".repeat(50))
    execFileSync("git", ["add", "-A"], { cwd: wt })
    execFileSync("git", ["commit", "-qm", "z"], { cwd: wt })
    const r = await resolveGitDiff(wt, { target: "main..feature", maxInlineBytes: 10 })
    assert.ok(r.diffFile && existsSync(r.diffFile))
  })

  test("outside a git repository it throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-not-repo-"))
    try {
      await assert.rejects(resolveGitDiff(dir), (e: unknown) => e instanceof GitDiffError && /not inside a git repository/.test(e.message))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
