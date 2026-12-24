// Which OmegaCode a process runs, and the copies of it a run works from (ADR 0003, Builds). A run
// keeps the build it started with in <OMEGACODE_HOME>/builds/<build id>, here and on every machine
// it uses, so installing another build changes nothing for it.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { dataRoot } from "../runtime/journal.js"

const exec = promisify(execFile)
/** A copy no run or remote call has used for this long is deleted when the next one is made. */
const KEEP_DAYS = 14
const INSTALL = ["install", "--production", "--no-save"]

interface Package {
  root: string
  version: string
}

let cachedPackage: Package | null | undefined
let cachedBuild: string | undefined

function findPackage(): Package | null {
  if (cachedPackage !== undefined) return cachedPackage
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++, dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string }
      if (pkg.name === "omegacode") return (cachedPackage = { root: dir, version: pkg.version ?? "unknown" })
    } catch {
      // keep walking up
    }
  }
  return (cachedPackage = null)
}

export function packageVersion(): string {
  return findPackage()?.version ?? "unknown"
}

function files(dir: string, skip: (name: string) => boolean): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...files(path, skip))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

/** A hash of the code in a directory; the viewer and source maps do not change what a run does. */
export function hashCode(code: string): string {
  const hash = createHash("sha256")
  for (const file of files(code, (name) => name === "web" || name.endsWith(".map")).sort()) {
    hash.update(relative(code, file)).update("\0").update(readFileSync(file)).update("\0")
  }
  return hash.digest("hex").slice(0, 16)
}

/** The package this process runs from when it runs the bundled `dist/`; undefined from source. */
function bundledPackage(): string | undefined {
  const pkg = findPackage()
  return pkg && !relative(join(pkg.root, "dist"), fileURLToPath(import.meta.url)).startsWith("..") ? pkg.root : undefined
}

/** The hash of the code this process runs. Two machines with the same build report the same id. */
export function buildId(): string {
  const pkg = findPackage()
  return (cachedBuild ??= pkg ? hashCode(join(pkg.root, bundledPackage() ? "dist" : "src")) : "unknown")
}

function buildsDir(): string {
  return join(dataRoot(), "builds")
}

function realBuildsDir(): string | undefined {
  return existsSync(buildsDir()) ? realpathSync(buildsDir()) : undefined
}

/** Copy a package into the builds directory with its own dependencies; returns the copy. */
export async function keepBuild(root: string, id: string): Promise<string> {
  const builds = buildsDir()
  const kept = join(builds, id)
  if (!existsSync(kept)) {
    mkdirSync(builds, { recursive: true })
    for (const name of readdirSync(builds)) {
      if ((statSync(join(builds, name), { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - KEEP_DAYS * 86_400_000) rmSync(join(builds, name), { recursive: true, force: true })
    }
    const copy = mkdtempSync(join(builds, ".new."))
    try {
      for (const name of ["package.json", "dist", "builtins"]) cpSync(join(root, name), join(copy, name), { recursive: true })
      if (hashCode(join(copy, "dist")) !== id) throw new Error("OmegaCode was being installed while this run started; start it again")
      await exec("bun", INSTALL, { cwd: copy, timeout: 5 * 60_000 })
      renameSync(copy, kept)
    } catch (err) {
      rmSync(copy, { recursive: true, force: true })
      // Another run made the same copy meanwhile.
      if (!existsSync(kept)) throw err
    }
  }
  utimesSync(kept, new Date(), new Date())
  return kept
}

/**
 * The CLI of this build's kept copy, for a run to go on from; undefined when this process already
 * runs from it, runs from source, or cannot keep one.
 */
export async function keptCli(): Promise<string | undefined> {
  const root = bundledPackage()
  if (!root || process.platform === "win32" || dirname(root) === realBuildsDir()) return undefined
  try {
    return join(await keepBuild(root, buildId()), "dist", "cli.js")
  } catch (err) {
    process.stderr.write(`omegacode: this run has no copy of its build, so an install while it runs can break it: ${(err as Error).message.split("\n")[0]}\n`)
    return undefined
  }
}

let archive: Promise<Buffer> | undefined
/** This build as a tarball for a machine that lacks it, without the viewer. */
export function buildArchive(): Promise<Buffer> {
  return (archive ??= (async () => {
    const root = bundledPackage()
    if (!root) throw new Error("this OmegaCode runs from source and has no build to send; run `pnpm build` and start the run with dist/cli.js")
    return packBuild(root)
  })())
}

export async function packBuild(root: string): Promise<Buffer> {
  // macOS tar otherwise adds a `._` file beside each file with extended attributes.
  const { stdout } = await exec("tar", ["--exclude=*.map", "--exclude=dist/web", "-czf", "-", "-C", root, "package.json", "dist", "builtins"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, COPYFILE_DISABLE: "1" } })
  return stdout
}

/** The error code a machine without the run's build answers with. */
export const NO_BUILD = "no_build"
const REMOTE_BUILDS = '"${OMEGACODE_HOME:-$HOME/.omegacode}/builds"'

const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`
/** A reply line in the helper's own format, for a machine that has no helper yet. */
const reply = (body: string): string => `echo '{"ocr":1,${body}}'`

/** Shell command: run this build's `omegacode remote <command>`, or answer `no_build`. */
export function remoteBuildLine(id: string, command: string): string {
  return `sh -c ${shellQuote(`b=${REMOTE_BUILDS}/${id}; [ -d "$b" ] || { ${reply(`"t":"error","code":"${NO_BUILD}","message":"this machine does not have the build"`)}; exit; }; touch "$b"; exec node "$b/dist/cli.js" remote ${command}`)}`
}

/** Shell command: unpack the tarball that follows the request line as build `id`, with its dependencies. Without a reply line, its stderr says why. */
export function installBuildLine(id: string): string {
  return `sh -c ${shellQuote([
    "set -e",
    `trap 'rm -rf "$t"' EXIT`,
    "read -r _",
    `b=${REMOTE_BUILDS}`,
    'mkdir -p "$b"',
    `find "$b" -mindepth 1 -maxdepth 1 -mtime +${KEEP_DAYS} -exec rm -rf {} +`,
    't=$(mktemp -d "$b/.new.XXXXXX")',
    'tar -xzf - -C "$t"',
    `(cd "$t" && bun ${INSTALL.join(" ")} >&2)`,
    // Another run may have put the same build there meanwhile.
    `[ -d "$b/${id}" ] || mv "$t" "$b/${id}"`,
    reply('"t":"done","value":{}'),
  ].join("\n"))}`
}
