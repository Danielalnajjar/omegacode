// Deterministic review input for workflows: resolve a review target to the real change set with git, in
// the host process. Reviewers run on providers with different tools (Cursor's read-only Ask mode has no
// terminal), so a workflow must not ask them to run git themselves.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { promisify } from "node:util"
import type { GitDiffFile, GitDiffOptions, GitDiffResult } from "../dsl/types.js"

const run = promisify(execFile)

/** Inline cap: larger diffs are written to a file and listed by file instead. */
export const DEFAULT_MAX_INLINE_BYTES = 120_000
const MAX_FILE_LIST = 300
const STALE_MS = 24 * 60 * 60_000

export class GitDiffError extends Error {}

async function git(cwd: string, args: string[], ok: number[] = [0]): Promise<string> {
  try {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 512 * 1024 * 1024, encoding: "utf8" })
    return stdout
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string }
    if (typeof e.code === "number" && ok.includes(e.code)) return e.stdout ?? ""
    throw new GitDiffError(`git ${args.join(" ")} failed: ${(e.stderr ?? "").trim() || String(err)}`)
  }
}

async function verifies(cwd: string, rev: string): Promise<boolean> {
  try {
    await run("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { cwd })
    return true
  } catch {
    return false
  }
}

async function defaultBranchRef(cwd: string): Promise<string> {
  const head = (await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], [0, 1])).trim()
  for (const ref of [head, "origin/main", "origin/master", "main", "master"]) {
    if (ref && (await verifies(cwd, ref))) return ref
  }
  throw new GitDiffError("cannot find the repository's default branch (origin/HEAD, main or master)")
}

/** Staged, unstaged and untracked changes against `base`, as one patch. */
async function workingTreeDiff(cwd: string, base: string): Promise<string> {
  const tracked = await git(cwd, ["diff", "--no-color", "--no-ext-diff", base])
  const untracked = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean)
  let out = tracked
  for (const f of untracked) {
    out += await git(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", f], [0, 1])
  }
  return out
}

function parseFiles(diff: string): GitDiffFile[] {
  const files: GitDiffFile[] = []
  let current: GitDiffFile | undefined
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      current = { path: m ? m[2]! : line.slice(11), additions: 0, deletions: 0 }
      files.push(current)
    } else if (current && line.startsWith("+") && !line.startsWith("+++")) {
      current.additions++
    } else if (current && line.startsWith("-") && !line.startsWith("---")) {
      current.deletions++
    }
  }
  return files
}

async function writeDiffFile(cwd: string, diff: string, fingerprint: string): Promise<string> {
  const dir = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "omegacode-review"])).trim()
  await mkdir(dir, { recursive: true })
  for (const name of readdirSync(dir)) {
    try {
      const p = join(dir, name)
      if (Date.now() - statSync(p).mtimeMs > STALE_MS) unlinkSync(p)
    } catch {}
  }
  const file = join(dir, `review-${fingerprint.slice(0, 16)}.diff`)
  await writeFile(file, diff)
  return file
}

export async function resolveGitDiff(requestedCwd: string, opts: GitDiffOptions = {}): Promise<GitDiffResult> {
  // Expand symlinks and Windows 8.3 short names once, so every later path comparison agrees with git's.
  let cwd = requestedCwd
  try {
    cwd = realpathSync.native(requestedCwd)
  } catch {}
  const maxInline = opts.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES
  const fileLimit = opts.listAllFiles ? undefined : MAX_FILE_LIST
  let root: string
  try {
    root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim()
  } catch (err) {
    throw new GitDiffError(`${cwd} is not inside a git repository, so there is no diff to review (${(err as Error).message})`)
  }
  const target = opts.target?.trim()
  let label: string
  let diff: string

  if (!target) {
    const def = await defaultBranchRef(cwd)
    let base = (await git(cwd, ["merge-base", "HEAD", def])).trim()
    const head = (await git(cwd, ["rev-parse", "HEAD"])).trim()
    if (base === head) {
      // On the default branch itself: review the latest commit plus uncommitted changes.
      base = (await verifies(cwd, "HEAD~1")) ? "HEAD~1" : (await git(cwd, ["hash-object", "-t", "tree", "/dev/null"])).trim()
      label = `the latest commit on ${def} plus uncommitted changes (base ${base.slice(0, 12)})`
    } else {
      label = `this branch against ${def} (merge-base ${base.slice(0, 12)}) plus uncommitted changes`
    }
    diff = await workingTreeDiff(cwd, base)
  } else if (target.includes("..")) {
    const [a, b] = target.split(/\.{2,3}/)
    for (const side of [a, b]) {
      if (side && !(await verifies(cwd, side))) throw new GitDiffError(`target "${target}": "${side}" is not a commit in this repository`)
    }
    label = `the change ${target}`
    diff = await git(cwd, ["diff", "--no-color", "--no-ext-diff", target])
  } else if (await verifies(cwd, target)) {
    label = `commit ${target}`
    diff = await git(cwd, ["show", "--no-color", "--no-ext-diff", "--format=fuller", "--patch", target])
  } else {
    const abs = isAbsolute(target) ? target : resolve(cwd, target)
    // git reports the real toplevel; compare real paths (macOS /var, Windows short names).
    const rel = existsSync(abs) ? relative(realpathSync.native(root), realpathSync.native(abs)) : ".."
    if (!rel.startsWith("..") && !isAbsolute(rel)) {
      // The index covers committed and staged contents. Include unstaged changes too:
      // the reviewer will open the working files, not the index versions.
      const index = await git(root, ["ls-files", "--stage", "-z", "--", rel || "."])
      const tracked = index.split("\0").filter(Boolean).map(entry => entry.slice(entry.indexOf("\t") + 1))
      if (!tracked.length) throw new GitDiffError(`target "${target}" has no tracked files to review`)
      const unstaged = await git(root, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--full-index", "--", rel || "."])
      return {
        kind: "path",
        fingerprint: createHash("sha256").update(index).update(unstaged).digest("hex"),
        label: `the file or directory ${rel || "."}`,
        files: tracked.slice(0, fileLimit).map((p) => ({ path: p, additions: 0, deletions: 0 })),
        fileCount: tracked.length,
        additions: 0,
        deletions: 0,
        bytes: 0,
        diff: null,
        diffFile: null,
      }
    }
    throw new GitDiffError(
      `target "${target}" is not a ref range, a commit, or a path in this repository; pass one of those, or omit target for the current branch`,
    )
  }

  if (!diff.trim()) throw new GitDiffError(`${label} has no changes; there is nothing to review`)
  const parsed = parseFiles(diff)
  const fingerprint = createHash("sha256").update(diff).digest("hex")
  const bytes = Buffer.byteLength(diff)
  const inline = bytes <= maxInline
  return {
    kind: "diff",
    fingerprint,
    label,
    files: parsed.slice(0, fileLimit),
    fileCount: parsed.length,
    additions: parsed.reduce((n, f) => n + f.additions, 0),
    deletions: parsed.reduce((n, f) => n + f.deletions, 0),
    bytes,
    diff: inline ? diff : null,
    diffFile: inline ? null : await writeDiffFile(cwd, diff, fingerprint),
  }
}
