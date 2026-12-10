// Deterministic review input for workflows: resolve a review target to the real change set with git, in
// the host process. Reviewers run on providers with different tools (Cursor's read-only Ask mode has no
// terminal), so a workflow must not ask them to run git themselves.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)

/** Inline cap: larger diffs are written to a file and listed by file instead. */
export const DEFAULT_MAX_INLINE_BYTES = 120_000
const MAX_FILE_LIST = 300
const STALE_MS = 24 * 60 * 60_000

export interface GitDiffFile {
  path: string
  additions: number
  deletions: number
}

export interface GitDiffResult {
  /** "diff": a change set; "path": the target is a file or directory to read, with no diff. */
  kind: "diff" | "path"
  /** What the change is, in words: the range, commit, path, or the default-branch comparison. */
  label: string
  /** Changed files (kind "diff") or tracked files under the path (kind "path"), capped at 300. */
  files: GitDiffFile[]
  fileCount: number
  additions: number
  deletions: number
  bytes: number
  /** The whole diff when it fits the inline cap; otherwise null. */
  diff: string | null
  /** Absolute path of the full diff when it is over the inline cap; otherwise null. */
  diffFile: string | null
}

export class GitDiffError extends Error {}

export interface GitDiffOptions {
  /** Ref range ("a..b", "a...b"), single ref/commit, or file/dir path. Omit for the current branch against the default branch plus uncommitted changes. */
  target?: string
  maxInlineBytes?: number
}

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

async function writeDiffFile(cwd: string, diff: string): Promise<string> {
  const dir = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "omegacode-review"])).trim()
  await mkdir(dir, { recursive: true })
  for (const name of readdirSync(dir)) {
    try {
      const p = join(dir, name)
      if (Date.now() - statSync(p).mtimeMs > STALE_MS) unlinkSync(p)
    } catch {}
  }
  const file = join(dir, `review-${createHash("sha256").update(diff).digest("hex").slice(0, 16)}.diff`)
  await writeFile(file, diff)
  return file
}

export async function resolveGitDiff(cwd: string, opts: GitDiffOptions = {}): Promise<GitDiffResult> {
  const maxInline = opts.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES
  let root: string
  try {
    root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim()
  } catch {
    throw new GitDiffError(`${cwd} is not inside a git repository, so there is no diff to review`)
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
    const rel = relative(root, abs)
    if (existsSync(abs) && !rel.startsWith("..") && !isAbsolute(rel)) {
      const tracked = (await git(root, ["ls-files", "-z", "--", rel || "."])).split("\0").filter(Boolean)
      return {
        kind: "path",
        label: `the file or directory ${rel || "."}`,
        files: tracked.slice(0, MAX_FILE_LIST).map((p) => ({ path: p, additions: 0, deletions: 0 })),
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
  const bytes = Buffer.byteLength(diff)
  const inline = bytes <= maxInline
  return {
    kind: "diff",
    label,
    files: parsed.slice(0, MAX_FILE_LIST),
    fileCount: parsed.length,
    additions: parsed.reduce((n, f) => n + f.additions, 0),
    deletions: parsed.reduce((n, f) => n + f.deletions, 0),
    bytes,
    diff: inline ? diff : null,
    diffFile: inline ? null : await writeDiffFile(cwd, diff),
  }
}
