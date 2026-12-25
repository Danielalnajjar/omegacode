// Git worktree isolation for parallel file-mutating agents. Matches Claude Code's behavior:
// create + lock a fresh worktree, and on teardown auto-remove if the agent changed nothing, or
// unlock + preserve the branch for review if it did. Creation is serialized by the caller.
//
// Two correctness rules drive this module:
//   - The base commit is recorded at CREATION time (in the worktree's local git config) and compared
//     against that exact base at teardown. Re-reading HEAD at teardown is wrong: if main advanced,
//     an agent's committed work would show 0-ahead and be force-deleted.
//   - Any failure to determine "did the agent change something" is treated as DIRTY. We preserve on
//     doubt and never force-delete on an undetected state.

import { execFile } from "node:child_process"
import { existsSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs"
import { join, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)

const BASE_CONFIG_KEY = "omegacode.base"
const preexistingBranchConfigKey = (branch: string) => `branch.${branch}.omegacodePreexisting`
/** How the subject of every commit made from an agent's uncommitted changes begins. */
export const SNAPSHOT_SUBJECT = "omegacode: uncommitted changes"

export interface Worktree {
  path: string
  branch: string
  /** The commit this worktree was branched from, recorded at creation (for honest teardown). */
  base?: string
  /** True when the branch already existed before createWorktree; teardown never deletes it. */
  preexistingBranch?: boolean
}

/** The tip of a branch that has commits `HEAD` lacks. A new checkout of it starts there: resetting it would drop them. */
export async function unmergedTip(gitRoot: string, branch: string): Promise<string | undefined> {
  const tip = await headOf(gitRoot, `refs/heads/${branch}`).catch(() => "")
  return tip && !(await contains(gitRoot, "HEAD", tip)) ? tip : undefined
}

/** What an agent is told when its new checkout starts from commits it was not told about. */
export function earlierCommitsNote(branch: string, base: string, start: string): string {
  return `Its branch ${branch} already had commits, from an earlier attempt or other work (\`git log ${base.slice(0, 12)}..${start.slice(0, 12)}\`). They are in this checkout: read them first, build on them, and do not reset or rewrite them.`
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  return stdout.trim()
}

export async function findGitRoot(cwd: string): Promise<string | null> {
  try {
    return await git(cwd, ["rev-parse", "--show-toplevel"])
  } catch {
    return null
  }
}

interface WorktreeArgs {
  gitRoot: string
  runId: string
  index: number
  branch?: string
}

function worktreeLocation(args: WorktreeArgs): { name: string; branch: string; path: string } {
  const name = `${args.runId}-${args.index}`
  return { name, branch: args.branch ?? `aw/${name}`, path: join(args.gitRoot, ".omegacode", "worktrees", name) }
}

/**
 * The checkout a resumed agent carries on in: the worktree its earlier attempt left on disk, else a
 * new one from the newest work saved for it. Files that no longer read as a worktree are set aside.
 */
export async function resumeWorktree(args: WorktreeArgs, saved: HandoverRefs, log: (message: string) => void): Promise<Worktree> {
  const { name, branch, path } = worktreeLocation(args)
  // The path is inside the main checkout, which answers for it when it is no worktree of its own.
  const top = await git(path, ["rev-parse", "--show-toplevel"]).catch(() => "")
  if (top && realpathSync(top) === realpathSync(path)) {
    if (process.platform !== "win32") await stopProcessesIn(path)
    const recordedBase = await git(path, ["config", "--get", BASE_CONFIG_KEY]).catch(() => "")
    const base = recordedBase || await git(args.gitRoot, ["merge-base", "HEAD", await headOf(path)])
    const preexistingBranch = (await git(path, ["config", "--get", preexistingBranchConfigKey(branch)]).catch(() => "")) === "true"
    const currentRef = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")
    if (currentRef === "HEAD") await git(path, ["checkout", "-B", branch])
    await git(args.gitRoot, ["worktree", "lock", path, "--reason", `omegacode ${name}`]).catch(() => {})
    return { path, branch, base, preexistingBranch }
  }
  if (existsSync(path) && readdirSync(path).length > 0) {
    const aside = `${path}-unreadable-${Date.now()}`
    renameSync(path, aside)
    log(`Git cannot read the worktree an earlier attempt left; its files are kept at ${aside}`)
  }
  // The branch may hold commits made after the last handover.
  const tip = await unmergedTip(args.gitRoot, branch)
  if (tip) await saved.keep(tip)
  return createWorktree({ ...args, start: await saved.latest() })
}

/** `start`: branch from this commit, an earlier attempt's saved work, instead of the branch's own commits or `HEAD`. */
export async function createWorktree(args: WorktreeArgs & { start?: string }): Promise<Worktree> {
  const { name, branch, path } = worktreeLocation(args)
  const base = await git(args.gitRoot, ["rev-parse", "HEAD"])
  const preexistingBranch = Boolean(await headOf(args.gitRoot, `refs/heads/${branch}`).catch(() => ""))

  // A crashed prior attempt can leave this exact path/branch behind (H9). `git worktree add` then
  // errors and the agent can never be resumed. Clear any stale registration + dir before adding.
  await pruneStaleWorktree(args.gitRoot, path)

  await git(args.gitRoot, ["worktree", "add", "--detach", path, args.start ?? await unmergedTip(args.gitRoot, branch) ?? base])
  await git(path, ["checkout", "-B", branch])
  // Record the creation base in the worktree's own config so teardown compares against the right
  // commit even though the caller may reconstruct the Worktree object without `base`.
  try {
    await git(path, ["config", BASE_CONFIG_KEY, base])
    if (preexistingBranch) await git(path, ["config", preexistingBranchConfigKey(branch), "true"])
    else await git(path, ["config", "--unset", preexistingBranchConfigKey(branch)]).catch(() => {})
  } catch {
    // best-effort; teardown falls back to the threaded base and, failing that, preserves
  }
  try {
    await git(args.gitRoot, ["worktree", "lock", path, "--reason", `omegacode ${name}`])
  } catch {
    // lock is best-effort
  }
  return { path, branch, base, preexistingBranch }
}

/** Remove a leftover worktree registration/dir from a crashed attempt so a fresh add succeeds. */
async function pruneStaleWorktree(gitRoot: string, path: string): Promise<void> {
  // A prior attempt may have left this exact path registered, locked, and/or on disk. Clean all
  // three defensively (errors ignored) so the subsequent `worktree add` always succeeds. The prior
  // attempt's branch and its commits stay. Its worker can outlive a run that was killed: stop it, or it
  // goes on committing to the branch beside the new one.
  // (Path-matching `worktree list` is unreliable across symlink canonicalization, so we don't gate
  // on it — we just unconditionally clear the target path.)
  // Windows has no way here to list the processes in a directory.
  if (process.platform !== "win32" && existsSync(path)) await stopProcessesIn(path)
  await git(gitRoot, ["worktree", "unlock", path]).catch(() => {})
  await git(gitRoot, ["worktree", "remove", "--force", path]).catch(() => {})
  // A missing-but-locked registration needs prune after the unlock above.
  await git(gitRoot, ["worktree", "prune"]).catch(() => {})
  // If the directory itself still exists (remove failed / it was never registered), clear it.
  if (existsSync(path)) {
    try {
      rmSync(path, { recursive: true, force: true })
    } catch {
      // best-effort; the add below will surface a clear error if it truly can't proceed
    }
    await git(gitRoot, ["worktree", "prune"]).catch(() => {})
  }
}

/** Processes working in `dir` with no terminal of their own; a person's shell there has one. */
async function backgroundProcessesIn(dir: string): Promise<number[]> {
  const root = realpathSync(dir)
  const inside = (cwd: string) => cwd === root || cwd.startsWith(root + sep)
  const pids: string[] = []
  if (process.platform === "linux") {
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        if (inside(readlinkSync(`/proc/${pid}/cwd`))) pids.push(pid)
      } catch {
        // gone, or another user's
      }
    }
  } else {
    // lsof exits 1 when it could not read some process, and still lists the others.
    const { stdout } = await exec("/usr/sbin/lsof", ["-w", "-d", "cwd", "-Fpn"], { maxBuffer: 64 * 1024 * 1024 }).catch((err: { code?: unknown; stdout?: string }) => {
      if (err.code === 1 && err.stdout) return { stdout: err.stdout }
      throw err
    })
    let pid = ""
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1)
      else if (line.startsWith("n") && inside(line.slice(1))) pids.push(pid)
    }
  }
  const others = pids.filter((pid) => Number(pid) !== process.pid)
  if (others.length === 0) return []
  // ps exits 1 when all of them have ended meanwhile.
  const { stdout } = await exec("ps", ["-o", "pid=,tty=", "-p", others.join(",")]).catch((err: { code?: unknown }) => {
    if (err.code === 1) return { stdout: "" }
    throw err
  })
  return stdout.split("\n").map((line) => line.trim().split(/\s+/)).filter(([, tty]) => tty?.startsWith("?")).map(([pid]) => Number(pid))
}

/**
 * End what a stopped worker left running in its checkout. Claude starts each shell command in a session
 * of its own, so one can outlive the worker and its process group and go on writing.
 */
export async function stopProcessesIn(dir: string): Promise<void> {
  const until = Date.now() + 5_000
  for (;;) {
    const pids = await backgroundProcessesIn(dir)
    if (pids.length === 0) return
    if (Date.now() >= until) throw new Error(`processes ${pids.join(", ")} still run in ${dir}`)
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // gone since; one that cannot be killed is still listed next time
      }
    }
    await delay(100)
  }
}

/** Commit anything left uncommitted (tracked, or untracked and not ignored); true if it did. */
export async function snapshot(path: string, message: string, run = git): Promise<boolean> {
  if ((await run(path, ["status", "--porcelain"])).length === 0) return false
  await run(path, ["add", "-A"])
  await run(path, [
    "-c", "user.name=OmegaCode", "-c", "user.email=omegacode@localhost", "-c", "commit.gpgsign=false",
    "commit", "-q", "--no-verify", "-m", message,
  ])
  return true
}

export function headOf(path: string, ref = "HEAD"): Promise<string> {
  return git(path, ["rev-parse", "--verify", "-q", ref])
}

export function contains(cwd: string, head: string, commit: string): Promise<boolean> {
  return git(cwd, ["merge-base", "--is-ancestor", commit, head]).then(() => true, () => false)
}

/**
 * The work each stopped worker of one agent left, on `refs/omegacode/handover/<runId>-<index>/<n>`:
 * its replacement may rewrite the branch, and these commits must survive that.
 */
export class HandoverRefs {
  private readonly prefix: string
  constructor(private readonly gitRoot: string, runId: string, index: number) {
    this.prefix = `refs/omegacode/handover/${runId}-${index}/`
  }

  private async list(): Promise<Array<{ n: number; ref: string; head: string }>> {
    const listed = await git(this.gitRoot, ["for-each-ref", "--format=%(objectname) %(refname)", this.prefix])
    return (listed ? listed.split("\n") : []).map((line) => {
      const [head, ref] = line.split(" ") as [string, string]
      return { n: Number(ref.slice(this.prefix.length)), ref, head }
    }).sort((a, b) => a.n - b.n)
  }

  /** Returns the ref that holds `head`. */
  async keep(head: string): Promise<string> {
    const last = (await this.list()).at(-1)
    if (last?.head === head) return last.ref
    const ref = `${this.prefix}${(last?.n ?? 0) + 1}`
    await git(this.gitRoot, ["update-ref", ref, head])
    return ref
  }

  /** The newest saved work, preferring `newer`, a ref that exists only while a later worker's commits are unpublished. */
  async latest(newer?: string): Promise<string | undefined> {
    const live = newer ? await git(this.gitRoot, ["rev-parse", "--verify", "-q", newer]).catch(() => "") : ""
    return live || (await this.list()).at(-1)?.head
  }

  /** Drop the refs whose commits every one of `heads` contains; returns the ones that still hold work of their own. */
  async release(heads: string[]): Promise<string[]> {
    const own: string[] = []
    for (const { ref, head: kept } of await this.list()) {
      const contained = await Promise.all(heads.map((head) => contains(this.gitRoot, head, kept)))
      if (contained.every(Boolean)) await git(this.gitRoot, ["update-ref", "-d", ref])
      else own.push(ref)
    }
    return own
  }
}

/**
 * What a worker taking over is told, in front of the task: why the earlier one stopped and where its
 * work is. `checkout` is undefined for an agent with no checkout of its own, whose files were never committed.
 */
export async function handoverPrompt(args: {
  task: string
  stopped: string
  readOnly: boolean
  checkout?: { gitRoot: string; base: string; head: string }
}): Promise<string> {
  const { checkout } = args
  let work: string
  if (!checkout) {
    work = args.readOnly
      ? "It could not change files, so there is no work of its to find."
      : "It worked in this same directory, not in a checkout of its own, so nothing was committed for it: its edits, if any, are still in the files. Compare the files (`git status` and `git diff` if this is a Git repository) with the task. Other changes there may belong to the user or to other agents, so leave those alone."
  } else {
    const range = `${checkout.base}..${checkout.head}`
    const commits = (await git(checkout.gitRoot, ["log", "--reverse", "--format=%h %s", range])).split("\n").filter(Boolean)
    const shown = commits.slice(-20)
    work = commits.length === 0
      ? "It left no commits and no changed files."
      : [
        `Its work is already in this checkout, as ${commits.length} commit${commits.length === 1 ? "" : "s"} (\`git log ${checkout.base.slice(0, 12)}..${checkout.head.slice(0, 12)}\`)${shown.length < commits.length ? `; the newest ${shown.length}` : ""}:`,
        ...shown.map((line) => `  ${line}`),
        ...(commits.some((line) => line.includes(SNAPSHOT_SUBJECT))
          ? [`A commit named "${SNAPSHOT_SUBJECT} ..." holds what a worker had not committed when it stopped, so it may be half done.`]
          : []),
      ].join("\n")
  }
  return `You are taking over a task from an earlier worker, which stopped before it finished: ${args.stopped}. You cannot see its session.
${work}
Read that work first. Where it is sound, carry on from it instead of doing it again; correct what is not with new commits, and do not reset or rewrite its commits. Then finish the whole task and answer as if you had done all of it.

The task:

${args.task}`
}

export interface TeardownResult {
  changed: boolean
  preservedBranch?: string
  /** When preserved, where the agent's edits live (for surfacing to the user). */
  preservedPath?: string
}

/** Remove the worktree if clean; preserve (unlock) it if the agent made changes. Never throws. */
export async function teardownWorktree(args: { gitRoot: string; worktree: Worktree }): Promise<TeardownResult> {
  const { gitRoot, worktree } = args

  // Resolve the creation base: prefer a threaded value, else the worktree's recorded config.
  // If we can't establish the base, we cannot prove the work is clean → preserve.
  let base = worktree.base
  if (!base) {
    base = await git(worktree.path, ["config", "--get", BASE_CONFIG_KEY]).catch(() => "")
  }

  // changed === true means PRESERVE. Default to true; only a fully-successful clean check flips it.
  let changed = true
  if (base) {
    try {
      const porcelain = await git(worktree.path, ["status", "--porcelain"])
      const ahead = await git(worktree.path, ["rev-list", "--count", `${base}..HEAD`])
      changed = porcelain.length > 0 || ahead !== "0"
    } catch {
      // Any detection failure is treated as dirty → preserve, never force-delete.
      changed = true
    }
  }

  if (changed) {
    await git(gitRoot, ["worktree", "unlock", worktree.path]).catch(() => {})
    return { changed: true, preservedBranch: worktree.branch, preservedPath: worktree.path }
  }

  const preexistingBranch = worktree.preexistingBranch
    ?? ((await git(worktree.path, ["config", "--get", preexistingBranchConfigKey(worktree.branch)]).catch(() => "")) === "true")

  // Clean: safe to remove. Never delete a branch that pre-existed before createWorktree.
  try {
    await git(gitRoot, ["worktree", "unlock", worktree.path]).catch(() => {})
    await git(gitRoot, ["worktree", "remove", "--force", worktree.path])
    if (!preexistingBranch) await git(gitRoot, ["branch", "-D", worktree.branch]).catch(() => {})
    return { changed: false }
  } catch {
    // Removal failed — leave it in place rather than risk losing anything.
    return { changed: true, preservedBranch: worktree.branch, preservedPath: worktree.path }
  }
}
