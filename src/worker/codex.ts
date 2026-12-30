// CodexWorker — drives the local `codex app-server` over newline-delimited
// JSON-RPC 2.0 (stdio). The transport (child process, framing, pending-request
// map, stderr drain, timeouts) lives in JsonRpcStdioClient; this file owns only
// the session semantics: thread/start → turn/start → stream notifications →
// settle on turn/completed (or on an `error` notification, or on process death).

import { execFile } from "node:child_process"
import { copyFile, readFile, stat, writeFile } from "node:fs/promises"
import { basename, isAbsolute, join, parse, resolve as resolvePath } from "node:path"
import { promisify } from "node:util"

import type { AgentResult, AgentSpec, AgentUsage } from "../dsl/types.js"
import { emptyUsage } from "../dsl/types.js"
import { Semaphore } from "../runtime/semaphore.js"
import type { Worker, WorkerContext } from "./index.js"
import { AgentError, AgentInterrupted } from "./index.js"
import { conversionPrompt, withWorkingUsage } from "./conversion.js"
import { isCodexStreamConnectionError } from "./errors.js"
import { codexProfileToolSelectionError, resolveCodexExecutionProfile, type CodexExecutionProfileName } from "./codex-profile.js"
import { toCodexOutputSchema, parseJsonLoose, parseValidJson } from "./schema.js"
import { JsonRpcStdioClient, StdioTransportError, JsonRpcResponseError, type SpawnChild } from "./jsonrpc-stdio.js"
import {
  encodeNotification,
  encodeRequest,
  encodeResult,
  toCodexSandboxMode,
  toCodexSandboxPolicy,
  toCodexApprovalPolicy,
  toCodexEffort,
  readThreadId,
  codexErrorCode,
  isRetryableCodexError,
  readInitializeUserAgent,
  isThreadDelta,
  isThreadItem,
  isTokenUsage,
  isTurnCompleted,
  readSpawnedChildIds,
  matchesReadChildRole,
  readErrorNotificationThreadId,
  readErrorNotificationMessage,
  readErrorNotificationCode,
  readErrorNotificationWillRetry,
  type JsonRpcId,
  type InitializeParams,
  type ThreadStartParams,
  type TurnStartParams,
} from "./codex-protocol.js"

export interface CodexWorkerOpts {
  bin?: string
  /** Full argv after the codex binary; defaults to ["app-server"]. */
  appServerArgs?: string[]
  /** Override Codex MCP inventory loading (tests inject a hermetic result). */
  readMcpInventory?: (bin: string, cwd: string) => Promise<string>
  /** Override Codex feature inventory loading (tests inject a hermetic result). */
  readFeatureInventory?: (bin: string) => Promise<string>
  /** Override installed plugin inventory loading: one `plugin list` output per listing (tests inject a hermetic result). */
  readPluginInventory?: (bin: string) => Promise<string[]>
  /** Override non-fatal profile compatibility warnings. */
  logProfileWarning?: (message: string) => void
  /** Maximum concurrent thread/start requests. Model turns remain governed by
   *  workflow concurrency; this only prevents app-server boot stampedes. */
  threadStartConcurrency?: number
  /** Codex service tier for every turn served by this worker's app-server. */
  serviceTier?: string
  /** Role-scoped app-server capability profile. */
  executionProfile?: CodexExecutionProfileName
  /** Override the underlying spawn (tests inject a scripted fake child). */
  spawnChild?: SpawnChild
  /** Per-request timeout (ms). 0 disables. Guards against a wedged app-server. */
  requestTimeoutMs?: number
  /** Per-turn no-progress watchdog (ms). 0 disables. Fails a live turn whose
   *  thread has received NO inbound frame (notification or approval request)
   *  for this long, instead of hanging forever. */
  turnStallTimeoutMs?: number
  /** Debug override for ordinary provider threads. Role-proof threads are always ephemeral. */
  threadEphemeral?: boolean
}

const PROVIDER = "codex" as const

/** Default per-request timeout — ON in production (the factory passes no opts).
 *  Safe for arbitrarily long turns: every request we issue (initialize,
 *  thread/start, turn/start, turn/interrupt) is acked immediately by a healthy
 *  app-server — turn/start returns its turn object within milliseconds while
 *  the turn itself streams via notifications (verified live against codex-cli
 *  0.137.0; thread/start is the slowest at a few seconds while MCP servers
 *  boot). Only a wedged server fails to ack. (M30) */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

/** Default per-turn no-progress watchdog — ON in production. Sized to exceed
 *  the longest expected silent stretch INSIDE a healthy turn: a quiet command
 *  emits no notifications for its entire runtime (verified live: `sleep 8` →
 *  8s of total silence between item/started and the next frame), so this must
 *  comfortably cover long quiet builds/tests — not chat latency. A real hang
 *  is permanent; detecting it in 30 minutes still beats a run that never
 *  settles. (M30) */
export const DEFAULT_TURN_STALL_TIMEOUT_MS = 30 * 60_000

/** How long the silent EXTRACTION turn may go without any of its answer arriving.
 *  The stall watchdog alone cannot bound it: a turn that keeps trickling
 *  notifications (reasoning deltas) resets that one forever. */
export const EXTRACTION_STALL_TIMEOUT_MS = 30 * 60_000

/** How long a thread's response stream may be silent before Codex drops it and
 *  sends the request again. An answer arrives in one piece once all of it is
 *  written (measured on codex-cli 0.177.1: 80,000 characters after 390 s of
 *  silence), so at Codex's own 300 s a longer one was dropped and written anew,
 *  again and again. Below the turn watchdog, so a dead stream is replaced
 *  before the turn is given up. */
export const STREAM_IDLE_TIMEOUT_MS = 20 * 60_000

/** OmegaCode owns run artifacts; provider-side threads need not be persisted. */
export const DEFAULT_THREAD_EPHEMERAL = true

/** Keep thread initialization below the measured local app-server saturation
 *  point while still allowing the workflow's full model-turn concurrency. */
export const DEFAULT_THREAD_START_CONCURRENCY = 16

const exec = promisify(execFile)

const MCP_INVENTORY_TIMEOUT_MS = 30_000
const FEATURE_INVENTORY_TIMEOUT_MS = 30_000
const PLUGIN_INVENTORY_TIMEOUT_MS = 30_000
const THREAD_RELEASE_TIMEOUT_MS = 15_000
const LEAN_DISABLED_FEATURES = [
  "features.plugins", "features.plugin_sharing", "features.remote_plugin",
  "features.apps", "features.enable_mcp_apps", "features.computer_use",
  "features.browser_use", "features.browser_use_external", "features.in_app_browser",
] as const
/** What a plugin needs beyond features.plugins on a lean thread that its manifest cannot express.
 *  (MCP servers its hooks call come from the manifest.) computer-use ships only a skill; its
 *  actions run through the host node_repl server. A remote plugin is accepted only when listed here
 *  with the ChatGPT apps it serves: its thread enables exactly those apps, not the plugin itself. */
const PLUGIN_REQUIREMENTS: Readonly<Record<string, { features?: readonly string[]; mcpServers?: readonly string[]; apps?: readonly string[] }>> = {
  "computer-use@openai-bundled": { features: ["features.computer_use"], mcpServers: ["node_repl"] },
  // Video Understanding's tools (get_metadata, video_view) are all read-only and closed-world.
  "video-tool@openai-curated-remote": { apps: ["connector_openai_video_tool"] },
}

export const CODEX_SERVICE_TIERS = ["default", "flex", "priority", "fast"] as const

export interface CodexAppServerArgsOptions {
  leanMcpServerNamesToDisable?: readonly string[]
  profileMcpServersToDisable?: readonly CodexMcpServerToDisable[]
  profileMcpServerNamesToEnable?: readonly string[]
  /** Codex service tier for every turn served by this app-server ("fast" canonicalizes to
   *  "priority" on the wire, codex-side). Falls back to OMEGACODE_CODEX_SERVICE_TIER. */
  serviceTier?: string
  featureOverrides?: readonly { key: string; value: boolean }[]
}

export function buildCodexAppServerArgs(options: CodexAppServerArgsOptions = {}): string[] {
  // Unsubscribed, idle threads unload immediately instead of holding their MCP connections
  // for Codex's default 60-second grace period. Sibling subscribed threads are unaffected.
  const args: string[] = ["-c", "thread_unload_delay_secs=0"]
  const tier = (options.serviceTier ?? process.env.OMEGACODE_CODEX_SERVICE_TIER ?? "").trim()
  if (tier) {
    if (!(CODEX_SERVICE_TIERS as readonly string[]).includes(tier)) {
      throw new Error(`invalid codex service tier "${tier}" — must be one of ${CODEX_SERVICE_TIERS.join(", ")}`)
    }
    args.push("-c", `service_tier=${tier}`)
  }
  if (options.leanMcpServerNamesToDisable?.length) {
    // One table with quoted keys can name any server; it deep-merges onto the host definitions,
    // so each transport survives and a thread's `mcp_servers.<name>.enabled` leaf re-enables it.
    const entries = options.leanMcpServerNamesToDisable.map((name) => `${renderTomlDynamicKeySegment(name)}={enabled=false}`)
    args.push("-c", `mcp_servers={${entries.join(",")}}`)
  }
  if (options.profileMcpServersToDisable?.length || options.profileMcpServerNamesToEnable?.length) {
    args.push("-c", renderProfileMcpOverride(
      options.profileMcpServersToDisable ?? [],
      options.profileMcpServerNamesToEnable ?? [],
    ))
  }
  for (const override of options.featureOverrides ?? []) {
    args.push("-c", `${override.key}=${override.value}`)
  }
  args.push("app-server")
  return args
}

interface CodexMcpInventoryEntry {
  readonly name: string
  readonly enabled: boolean
  readonly transport: string
}

export interface CodexMcpServerToDisable {
  readonly name: string
  readonly transport: "stdio" | "streamable_http"
}

function parseCodexMcpInventory(stdout: string): CodexMcpInventoryEntry[] {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new Error("codex mcp list --json returned invalid JSON")
  }
  if (!Array.isArray(value)) throw new Error("codex mcp list --json returned a non-array inventory")

  const seen = new Set<string>()
  const inventory: CodexMcpInventoryEntry[] = []
  for (const [index, entry] of value.entries()) {
    if (!isObject(entry)) throw new Error(`codex MCP inventory entry ${index} is not an object`)
    if (typeof entry.name !== "string" || entry.name.length === 0) {
      throw new Error(`codex MCP inventory entry ${index} has no valid name`)
    }
    if (seen.has(entry.name)) throw new Error(`codex MCP inventory contains duplicate name "${entry.name}"`)
    seen.add(entry.name)
    if (typeof entry.enabled !== "boolean") {
      throw new Error(`codex MCP inventory entry "${entry.name}" has no boolean enabled field`)
    }
    if (!isObject(entry.transport) || typeof entry.transport.type !== "string") {
      throw new Error(`codex MCP inventory entry "${entry.name}" has no transport type`)
    }
    inventory.push({ name: entry.name, enabled: entry.enabled, transport: entry.transport.type })
  }
  return inventory
}

export function selectCodexProfileMcpServersToDisable(
  stdout: string,
  allowedServerNames: readonly string[],
): CodexMcpServerToDisable[] {
  const allowed = new Set(allowedServerNames)
  return parseCodexMcpInventory(stdout)
    .filter((entry) => !allowed.has(entry.name))
    .map((entry) => {
      if (entry.transport !== "stdio" && entry.transport !== "streamable_http") {
        throw new Error(`cannot disable Codex MCP server "${entry.name}": unsupported transport "${entry.transport}"`)
      }
      return { name: entry.name, transport: entry.transport }
    })
}

/** Every inventoried server, whatever its transport: the lean `enabled=false` leaf merges onto the
 *  host definition, so only a profile's inert replacement transport needs a known transport. */
export function selectCodexLeanMcpServerNames(stdout: string): string[] {
  return parseCodexMcpInventory(stdout).map((entry) => entry.name)
}

export function parseCodexPluginMarketplaceNames(stdout: string): string[] {
  let value: unknown
  try { value = JSON.parse(stdout) } catch { throw new Error("codex plugin marketplace list --json returned invalid JSON") }
  if (!isObject(value) || !Array.isArray(value.marketplaces)) {
    throw new Error("codex plugin marketplace list --json returned no marketplace inventory")
  }
  return value.marketplaces.map((marketplace, index) => {
    if (!isObject(marketplace) || typeof marketplace.name !== "string" || !marketplace.name) {
      throw new Error(`Codex marketplace inventory entry ${index} has no valid name`)
    }
    return marketplace.name
  })
}

export interface CodexInstalledPlugin {
  readonly id: string
  /** Local plugin root (`source.path`); remote plugins have none. */
  readonly root?: string
  readonly remote: boolean
}

/** Union of installed plugins across `codex plugin list --json` outputs. The default listing
 *  omits whole configured marketplaces, so callers pass it plus one listing per marketplace. */
export function parseCodexPluginInventory(listings: readonly string[]): CodexInstalledPlugin[] {
  const plugins = new Map<string, CodexInstalledPlugin>()
  for (const stdout of listings) {
    let value: unknown
    try { value = JSON.parse(stdout) } catch { throw new Error("codex plugin list --json returned invalid JSON") }
    if (!isObject(value) || !Array.isArray(value.installed)) {
      throw new Error("codex plugin list --json returned no installed plugin inventory")
    }
    const listed = new Set<string>()
    for (const [index, plugin] of value.installed.entries()) {
      if (!isObject(plugin) || typeof plugin.pluginId !== "string" || !plugin.pluginId) {
        throw new Error(`Codex plugin inventory entry ${index} has no valid pluginId`)
      }
      if (listed.has(plugin.pluginId)) throw new Error(`Codex plugin inventory contains duplicate id "${plugin.pluginId}"`)
      listed.add(plugin.pluginId)
      if (plugins.has(plugin.pluginId)) continue
      const source = isObject(plugin.source) ? plugin.source : {}
      plugins.set(plugin.pluginId, {
        id: plugin.pluginId,
        ...(typeof source.path === "string" && source.path ? { root: source.path } : {}),
        remote: source.source === "remote",
      })
    }
  }
  return [...plugins.values()]
}

interface CodexPluginManifestFacts {
  readonly declaresApps: boolean
  readonly hookMcpServers: readonly string[]
}

function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isFile(),
    (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error },
  )
}

async function readJsonObject(path: string): Promise<Record<string, unknown>> {
  const contents = await readFile(path, "utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(parsed)) throw new Error(`${path} is not a JSON object`)
  return parsed
}

/** What a local plugin's manifest commits a lean thread to. It ships Codex apps when the manifest
 *  names an `apps` file or the root has the `.app.json` Codex reads when it names none. Its hooks
 *  come from the manifest `hooks` (one path, several paths, one inline hooks file, or several),
 *  else from `hooks/hooks.json`; every `mcp_tool` handler names a server the thread must have. */
async function inspectCodexPluginManifest(root: string): Promise<CodexPluginManifestFacts> {
  const manifest = await readJsonObject(join(root, ".codex-plugin", "plugin.json"))
  const declaresApps = typeof manifest.apps === "string" && manifest.apps !== "" || await isFile(join(root, ".app.json"))
  const hookFiles: Record<string, unknown>[] = []
  if (manifest.hooks === undefined) {
    const defaultPath = join(root, "hooks", "hooks.json")
    if (await isFile(defaultPath)) hookFiles.push(await readJsonObject(defaultPath))
  } else {
    for (const entry of Array.isArray(manifest.hooks) ? manifest.hooks : [manifest.hooks]) {
      if (typeof entry === "string") hookFiles.push(await readJsonObject(resolvePath(root, entry)))
      else if (isObject(entry)) hookFiles.push(entry)
      else throw new Error(`the manifest "hooks" entry must be a path or a hooks object, got ${JSON.stringify(entry)}`)
    }
  }
  const hookMcpServers = new Set<string>()
  for (const file of hookFiles) {
    for (const groups of Object.values(isObject(file.hooks) ? file.hooks : {})) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const handler of isObject(group) && Array.isArray(group.hooks) ? group.hooks : []) {
          if (isObject(handler) && handler.type === "mcp_tool" && typeof handler.server === "string") hookMcpServers.add(handler.server)
        }
      }
    }
  }
  return { declaresApps, hookMcpServers: [...hookMcpServers] }
}

export function selectMissingAllowedMcpServerNames(stdout: string, allowedServerNames: readonly string[]): string[] {
  const inventoried = new Set(parseCodexMcpInventory(stdout).map((entry) => entry.name))
  return allowedServerNames.filter((name) => !inventoried.has(name))
}

export function renderTomlDynamicKeySegment(value: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(value)) return value
  let rendered = "\""
  for (const char of value) {
    const codePoint = char.codePointAt(0)!
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) throw new Error("cannot render malformed TOML key segment")
    switch (char) {
      case "\"": rendered += "\\\""; break
      case "\\": rendered += "\\\\"; break
      case "\b": rendered += "\\b"; break
      case "\t": rendered += "\\t"; break
      case "\n": rendered += "\\n"; break
      case "\f": rendered += "\\f"; break
      case "\r": rendered += "\\r"; break
      default:
        if (codePoint < 0x20 || codePoint === 0x7f) rendered += `\\u${codePoint.toString(16).padStart(4, "0")}`
        else rendered += char
    }
  }
  return `${rendered}\"`
}

function threadOverrideSegment(kind: string, name: string): string {
  if (name.includes(".")) {
    throw new AgentError({ provider: PROVIDER, code: "unsupported_option", message: `Codex ${kind} "${name}" contains "." and cannot be addressed by a per-thread override`, retryable: false })
  }
  return name
}

function renderProfileMcpOverride(
  serversToDisable: readonly CodexMcpServerToDisable[],
  serverNamesToEnable: readonly string[],
): string {
  // Profile launch policy is stronger than the lean default: inert transports make disallowed
  // servers unreachable even if a thread later enables one. Never restate credential-bearing
  // command, URL, or environment data from inventory.
  const entries = serversToDisable.map((server) => {
    const key = renderTomlDynamicKeySegment(server.name)
    const inertTransport = server.transport === "stdio"
      ? 'command=""'
      : 'url="http://127.0.0.1:9/omegacode-managed-disabled"'
    return `${key}={${inertTransport},enabled=false}`
  })
  entries.push(...serverNamesToEnable.map((name) => `${renderTomlDynamicKeySegment(name)}={enabled=true}`))
  return `mcp_servers={${entries.join(",")}}`
}

export function selectCodexFeatureOverrides(
  stdout: string,
  overrides: readonly { key: string; value: boolean }[],
  optionalOverrides: readonly { key: string; value: boolean }[] = [],
): { selected: readonly { key: string; value: boolean }[]; skippedKeys: readonly string[] } {
  const knownNames = new Set(stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/, 1)[0]).filter(Boolean))
  if (knownNames.size === 0) throw new Error("Codex feature inventory contained zero feature names")
  const isKnown = ({ key }: { key: string }) => knownNames.has(key.replace(/^features\./, ""))
  const selected: Array<{ key: string; value: boolean }> = []
  const skippedKeys: string[] = []
  for (const override of overrides) {
    if (isKnown(override)) selected.push(override)
    else skippedKeys.push(override.key)
  }
  if (overrides.length > 0 && selected.length === 0) {
    throw new Error(`Codex feature inventory recognized none of ${overrides.length} profile feature override keys`)
  }
  return { selected: [...optionalOverrides.filter(isKnown), ...selected], skippedKeys }
}

/** An inventory read whose codex binary is missing or not executable. Node rejects execFile with a
 *  string errno on a "spawn <bin>" syscall; a codex that ran and failed carries a numeric exit code
 *  and its stderr in the message, so the message alone cannot tell the two apart. */
function isMissingBinaryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { code, syscall } = error as NodeJS.ErrnoException
  return (code === "ENOENT" || code === "EACCES") && typeof syscall === "string" && syscall.startsWith("spawn")
}

/** Research workers read untrusted web content, so they never inherit the full-access Executor key. */
function codexAppServerEnv(profile: CodexExecutionProfileName | undefined): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (profile === "workflow-research-v1") delete env.EXECUTOR_API_KEY
  return env
}

async function readCodexMcpInventory(bin: string, cwd: string): Promise<string> {
  // With plugins on, the list also names plugin-provided servers. Those have no host transport,
  // so a launch override naming one fails config load; plugins are selected with codexPlugins.
  const { stdout } = await exec(bin, ["-c", "features.plugins=false", "mcp", "list", "--json"], {
    cwd,
    encoding: "utf8",
    timeout: MCP_INVENTORY_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout
}

async function readCodexFeatureInventory(bin: string): Promise<string> {
  const { stdout } = await exec(bin, ["features", "list"], {
    encoding: "utf8",
    timeout: FEATURE_INVENTORY_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout
}

async function readCodexPluginInventory(bin: string): Promise<string[]> {
  const list = async (args: string[]) => (await exec(bin, ["plugin", ...args, "--json"], {
    encoding: "utf8", timeout: PLUGIN_INVENTORY_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  })).stdout
  const marketplaces = parseCodexPluginMarketplaceNames(await list(["marketplace", "list"]))
  return Promise.all([list(["list"]), ...marketplaces.map((name) => list(["list", "--marketplace", name]))])
}

/** The silent second-turn prompt that extracts the final structured answer. */
const EXTRACTION_PROMPT =
  "Now return your final answer as a single JSON value that conforms to the required output schema. Output only the JSON — no prose, no explanation, no code fences."

function textInput(text: string): TurnStartParams["input"] {
  return [{ type: "text", text, text_elements: [] }]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Per-thread turn state accumulated while a turn streams. */
interface TurnState {
  threadId: string
  turnId?: string
  deltaText: string
  finalMessage?: string
  usage: AgentUsage
  resolve: (result: AgentResult) => void
  reject: (err: Error) => void
  settled: boolean
  ctx: WorkerContext
  sandbox: AgentSpec["sandbox"]
  cwd: string
  /** Pending best-effort host-side writes (e.g. image artifacts) to await before settling. */
  pendingWrites: Array<Promise<void>>
  /** No-progress watchdog: re-armed on every inbound frame that touches this
   *  turn's thread, cleared on settle. Fires → the turn fails as stalled. (M30) */
  watchdog?: ReturnType<typeof setTimeout>
  /** Provider-native child role this root turn must prove it spawned. */
  requiredChildRole?: string
  /** Prevent duplicate turn/completed frames from issuing duplicate proof lookups. */
  childRoleVerificationStarted: boolean
}

interface ChildRoleProof {
  role: string
  roleReads: Map<string, Promise<boolean | AgentError>>
  cancel: AbortController
  rootTurnRequested: boolean
  check?: () => void
}

interface RoleThreadTurn {
  id: string
  status: string
}

export class CodexWorker implements Worker {
  private readonly neutralCwd = parse(process.cwd()).root
  readonly id = PROVIDER
  private readonly bin: string

  executable(): string {
    return this.bin
  }

  private appServerArgs: string[] | null
  private readonly hasExplicitAppServerArgs: boolean
  private readonly serviceTier?: string
  private readonly executionProfile?: CodexExecutionProfileName
  private readonly readMcpInventory: (bin: string, cwd: string) => Promise<string>
  private readonly readFeatureInventory: (bin: string) => Promise<string>
  private readonly readPluginInventory: (bin: string) => Promise<string[]>
  private readonly mcpInventoryByCwd = new Map<string, Promise<string>>()
  private pluginInventory: Promise<readonly CodexInstalledPlugin[]> | null = null
  private readonly logProfileWarning: (message: string) => void
  private readonly spawnChild?: SpawnChild
  private readonly requestTimeoutMs: number
  private readonly turnStallTimeoutMs: number
  private readonly threadEphemeral: boolean
  private readonly threadStartSemaphore: Semaphore
  private client: JsonRpcStdioClient | null = null
  private initPromise: Promise<void> | null = null
  /** The handshaked server's userAgent ("…/0.137.0 (…)") — quoted in drift and
   *  stall errors so a protocol mismatch names the exact server build. (M30) */
  private serverUserAgent: string | null = null
  /** Active turns keyed by providerThreadId. */
  private readonly turns = new Map<string, TurnState>()
  private readonly childRoleProofs = new Map<string, ChildRoleProof>()
  // Codex forwards each thread independently: the child can start or finish
  // before its parent's spawn item arrives. Buffer both sides during proofs.
  private readonly childSpawns = new Map<string, Set<string>>()
  /** A null entry means the thread closed or its turn never started. */
  private readonly roleThreadTurns = new Map<string, RoleThreadTurn | null>()
  private readonly roleTurnWaiters = new Map<string, () => void>()
  private readonly threadCloseWaiters = new Map<string, () => void>()
  private shuttingDown = false

  constructor(opts: CodexWorkerOpts = {}) {
    const bin = opts.bin ?? "codex"
    this.bin = (bin.includes("/") || bin.includes("\\")) && !isAbsolute(bin) ? resolvePath(bin) : bin
    this.appServerArgs = opts.appServerArgs === undefined ? null : [...opts.appServerArgs]
    if (this.appServerArgs) {
      const commandIndex = this.appServerArgs.indexOf("app-server")
      if (commandIndex >= 0) this.appServerArgs.splice(commandIndex, 0, "-c", "thread_unload_delay_secs=0")
    }
    this.hasExplicitAppServerArgs = opts.appServerArgs !== undefined
    this.serviceTier = opts.serviceTier ?? process.env.OMEGACODE_CODEX_SERVICE_TIER
    this.executionProfile = opts.executionProfile
    this.readMcpInventory = opts.readMcpInventory ?? readCodexMcpInventory
    this.readFeatureInventory = opts.readFeatureInventory ?? readCodexFeatureInventory
    this.readPluginInventory = opts.readPluginInventory ?? readCodexPluginInventory
    this.logProfileWarning = opts.logProfileWarning ?? ((message) => console.warn(message))
    this.spawnChild = opts.spawnChild
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.turnStallTimeoutMs = opts.turnStallTimeoutMs ?? DEFAULT_TURN_STALL_TIMEOUT_MS
    this.threadEphemeral = opts.threadEphemeral ?? DEFAULT_THREAD_EPHEMERAL
    this.threadStartSemaphore = new Semaphore(opts.threadStartConcurrency ?? DEFAULT_THREAD_START_CONCURRENCY)
  }

  async runAgent(spec: AgentSpec, ctx: WorkerContext): Promise<AgentResult> {
    if (ctx.signal.aborted) throw new AgentInterrupted()
    // A per-agent relative cwd is relative to OmegaCode, not the neutral app-server cwd. Absolute
    // paths pass through unchanged (on Windows, resolving "/x" would prepend the current drive).
    if (!isAbsolute(spec.cwd)) spec = { ...spec, cwd: resolvePath(spec.cwd) }
    // codex maps reasoning effort, sandbox, approval and schema; it has no
    // turn-cap concept. Reject maxTurns explicitly rather than silently ignore it.
    if (spec.maxTurns !== undefined) {
      throw new AgentError({
        provider: PROVIDER,
        code: "unsupported_option",
        message: "codex does not support maxTurns; omit it or use the claude-code provider",
      })
    }
    const profileToolError = this.executionProfile === undefined ? undefined : codexProfileToolSelectionError(this.executionProfile, spec)
    if (profileToolError !== undefined) {
      throw new AgentError({ provider: PROVIDER, code: "unsupported_option", message: profileToolError, retryable: false })
    }
    // The role was proven in the turn that wrote the answer.
    if (spec.conversion) spec = { ...spec, codexChildRole: undefined }
    await this.waitForStarted(ctx.signal)
    if (this.client?.pid !== undefined) ctx.onSpawn?.(this.client.pid)
    const { config: threadToolConfig, appPlugins, appDisabledTools } = await this.resolveThreadToolConfig(spec, ctx.signal)
    const instructions = [spec.instructions]
    if (spec.codexChildRole !== undefined) {
      // V2 defaults to forking persisted history, which an ephemeral thread lacks.
      instructions.push('When calling the v2 spawn_agent tool, explicitly set fork_turns to "none". Put all needed context in the child message.')
    }
    const developerInstructions = instructions.filter(Boolean).join("\n\n")

    // 1. thread/start → obtain providerThreadId.
    const startParams: ThreadStartParams = {
      cwd: spec.cwd,
      ...(spec.model ? { model: spec.model } : {}),
      approvalPolicy: toCodexApprovalPolicy(spec.sandbox, spec.approval),
      ...(spec.codexPermissions !== undefined
        ? { permissions: spec.codexPermissions }
        : { sandbox: toCodexSandboxMode(spec.sandbox) }),
      ...(developerInstructions ? { developerInstructions } : {}),
      experimentalRawEvents: false,
      ephemeral: spec.codexChildRole !== undefined || this.threadEphemeral,
      // Omega units are short packet-in / JSON-out jobs: keep every thread on
      // classic compaction even when ~/.codex/config.toml (or a model-catalog
      // default) enables Astra's experimental context management. Per-thread
      // config wins over both.
      config: {
        "features.context_management": false,
        ...(spec.codexWebSearch !== undefined ? { web_search: spec.codexWebSearch } : {}),
        ...threadToolConfig,
        ...(await this.streamConfig(spec, ctx.signal)),
      },
    }
    let startResult: unknown
    try {
      startResult = await this.threadStartSemaphore.run(async () => {
        if (ctx.signal.aborted) throw new AgentInterrupted()
        for (const [key, value] of Object.entries(ctx.gate?.environment() ?? {})) {
          startParams.config[`shell_environment_policy.set.${key}`] = value
        }
        return await this.request("thread/start", startParams)
      })
    } catch (err) {
      // thread/start has no idempotency key. After a timeout, the app-server may
      // still finish the original request, so retrying can create duplicate or
      // orphaned threads and amplify the overload that caused the timeout.
      if (err instanceof AgentError && err.code === "request_timeout") {
        throw new AgentError({
          provider: PROVIDER,
          code: "thread_start_unknown",
          message: `${err.message}; outcome is unknown, so OmegaCode will not retry this non-idempotent thread/start`,
          retryable: false,
        })
      }
      throw err
    }
    const threadId = readThreadId(startResult)
    if (!threadId) {
      throw new AgentError({
        provider: PROVIDER,
        code: "no_thread_id",
        message: "codex thread/start did not return a thread id",
      })
    }

    const childProof: ChildRoleProof | undefined = spec.codexChildRole === undefined ? undefined : {
      role: spec.codexChildRole,
      roleReads: new Map(),
      cancel: new AbortController(),
      rootTurnRequested: false,
    }
    if (childProof) this.childRoleProofs.set(threadId, childProof)
    try {
    await this.requireAppTools(threadId, appPlugins, appDisabledTools, ctx.signal)
    // 2. Two-phase structured output — match the native Claude SDK behavior.
    //    A free-form WORKING turn (no schema → prose + tools, streamed to the
    //    transcript), then — only when a schema is set — a silent EXTRACTION turn
    //    constrained by outputSchema that emits just the final JSON. Codex's
    //    outputSchema otherwise constrains EVERY assistant message in the turn.
    const baseTurn = {
      threadId,
      approvalPolicy: toCodexApprovalPolicy(spec.sandbox, spec.approval),
      ...(spec.codexPermissions !== undefined
        ? { permissions: spec.codexPermissions }
        : { sandboxPolicy: toCodexSandboxPolicy(spec.sandbox, spec.cwd, spec.codexNetworkAccess) }),
      ...(spec.model ? { model: spec.model } : {}),
      ...(toCodexEffort(spec.effort) ? { effort: toCodexEffort(spec.effort) } : {}),
    }

    // Phase markers land in the task transcript so an observer can tell a
    // long working turn from a silent extraction turn (extraction forwards no
    // text, which otherwise looks identical to a stall from the outside).
    let working: AgentResult | undefined
    if (!spec.conversion) {
      ctx.onProgress({ kind: "phase", phase: "working" })
      working = await this.runTurn(
        ctx,
        spec.sandbox,
        spec.cwd,
        { ...baseTurn, input: textInput(spec.prompt) },
        undefined,
        spec.codexChildRole,
      )
      if (!spec.schema) return working
      const workingStructured = parseValidJson(working.text, spec.schema)
      if (workingStructured !== undefined) return { ...working, structured: workingStructured }
      ctx.onProgress({ kind: "answer", text: working.text })
    }

    ctx.onProgress({ kind: "phase", phase: "extraction" })
    const extractionController = new AbortController()
    let extractionStalled = false
    const onParentAbort = () => extractionController.abort(ctx.signal.reason)
    if (ctx.signal.aborted) extractionController.abort(ctx.signal.reason)
    else ctx.signal.addEventListener("abort", onParentAbort)
    let extractionTimer: ReturnType<typeof setTimeout> | undefined
    const awaitOutput = () => {
      clearTimeout(extractionTimer)
      extractionTimer = setTimeout(() => {
        extractionStalled = true
        extractionController.abort(new Error("extraction turn stalled"))
      }, EXTRACTION_STALL_TIMEOUT_MS)
    }
    awaitOutput()
    let extraction: AgentResult
    try {
      extraction = await this.runTurn(
        {
          ...ctx,
          signal: extractionController.signal,
          // Nothing of this turn reaches the transcript. Blank text is not output:
          // a schema-constrained model can emit whitespace without end.
          onProgress: (e) => { if (e.kind === "text" && e.text.trim()) awaitOutput() },
        },
        spec.sandbox,
        spec.cwd,
        {
          ...baseTurn,
          input: textInput(spec.conversion ? conversionPrompt(spec.conversion.answer, spec.conversion.rejected, spec.schema!) : EXTRACTION_PROMPT),
          outputSchema: toCodexOutputSchema(spec.schema!),
        },
        // Seed with the working turn's usage so it is not lost if the extraction
        // turn emits no tokenUsage update of its own (see H5 note below).
        working?.usage,
      )
    } catch (error) {
      if (extractionStalled && error instanceof AgentInterrupted) {
        throw new AgentError({
          provider: PROVIDER,
          code: "extraction_stall",
          message: `codex extraction turn wrote no output for ${EXTRACTION_STALL_TIMEOUT_MS}ms — failing instead of hanging forever`,
          retryable: true,
          usage: working?.usage,
        })
      }
      throw working && error instanceof AgentError && !error.usage ? withWorkingUsage(error, working.usage) : error
    } finally {
      clearTimeout(extractionTimer)
      ctx.signal.removeEventListener("abort", onParentAbort)
    }
    let structured: unknown
    try {
      structured = parseJsonLoose(extraction.text)
    } catch {
      structured = undefined
    }
    // Token usage (H5) — semantics verified against codex-rs protocol.rs
    // TokenUsageInfo: `tokenUsage.last` is the LAST MODEL REQUEST's usage (a
    // turn with tool calls makes many requests, one update each) and
    // `tokenUsage.total` is THREAD-cumulative (append_last_usage: total += last;
    // last = clone). Each turn's `usage` here carries the thread-cumulative
    // `total` as of that turn's end, so the extraction turn's usage already
    // includes the working turn — report it alone. Summing the two turns would
    // double-count `total`; summing `last` would undercount multi-request turns.
    return {
      text: extraction.text,
      structured,
      status: "completed",
      usage: extraction.usage,
    }
    } finally {
      if (childProof) await this.releaseRoleProofTree(threadId, childProof, ctx)
      else await this.releaseThread(threadId, ctx)
    }
  }

  private async releaseRoleProofTree(threadId: string, proof: ChildRoleProof, ctx: WorkerContext): Promise<void> {
    proof.cancel.abort()
    const released = new Set<string>()
    const releaseSubtree = async (parentId: string, waitForTurn: boolean): Promise<void> => {
      if (released.has(parentId)) return
      released.add(parentId)
      // A parent can still announce a spawn during cancellation. Keep its
      // subscription until its turn stops, then drain the observed edges.
      await this.releaseThread(parentId, ctx, waitForTurn)
      const children = [...(this.childSpawns.get(parentId) ?? [])]
      await Promise.all(children.map((childId) => releaseSubtree(childId, true)))
    }

    try {
      await releaseSubtree(threadId, proof.rootTurnRequested)
    } finally {
      this.childRoleProofs.delete(threadId)
      for (const id of released) {
        this.childSpawns.delete(id)
        this.roleThreadTurns.delete(id)
      }
      if (this.childRoleProofs.size === 0) {
        this.childSpawns.clear()
        this.roleThreadTurns.clear()
      }
    }
  }

  private async releaseThread(threadId: string, ctx: WorkerContext, waitForTurn = false): Promise<void> {
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve })
    let timeout!: ReturnType<typeof setTimeout>
    let waitingFor = waitForTurn ? "a role-proof turn to stop" : "thread/closed after unsubscribe"
    const releaseController = new AbortController()
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`timed out waiting for ${waitingFor}`)), THREAD_RELEASE_TIMEOUT_MS)
    })
    this.threadCloseWaiters.set(threadId, resolveClosed)
    try {
      const release = async () => {
        if (waitForTurn && !this.roleThreadTurns.has(threadId)) {
          // A spawn item can arrive before the server attaches its child listener.
          // Do not unsubscribe before it can deliver the exact active turn ID.
          const metadata = await this.readLiveChildThread(threadId)
          if (metadata === undefined || releaseController.signal.aborted) return
          await this.waitForRoleTurn(threadId, (turn) => turn !== undefined, releaseController.signal)
        }
        const turn = waitForTurn ? this.roleThreadTurns.get(threadId) : undefined
        if (turn?.status === "inProgress") {
          this.interruptTurn(threadId, turn.id)
          await this.waitForRoleTurn(threadId, (observed) => observed !== undefined && observed?.status !== "inProgress",
            releaseController.signal)
        }
        waitingFor = "thread/closed after unsubscribe"
        const response = await this.request("thread/unsubscribe", { threadId })
        if (isObject(response) && response.status === "notLoaded") return
        if (isObject(response) && response.status === "notSubscribed") {
          // There is no subscription whose removal can trigger thread/closed.
          // For a native child this means the server did not release its runtime.
          if (waitForTurn) throw new Error("role-proof thread is loaded but not subscribed")
          return
        }
        await closed
      }
      await Promise.race([release(), deadline])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.onProgress({
        kind: "tool-result",
        name: "codex-thread-cleanup",
        output: `could not release provider thread ${threadId}: ${message}`,
        isError: true,
      })
    } finally {
      clearTimeout(timeout)
      releaseController.abort()
      this.threadCloseWaiters.delete(threadId)
    }
  }

  private async waitForRoleTurn(
    threadId: string,
    ready: (turn: RoleThreadTurn | null | undefined) => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (ready(this.roleThreadTurns.get(threadId))) return
    const observed = new Promise<void>((resolve) => {
      this.roleTurnWaiters.set(threadId, () => {
        if (ready(this.roleThreadTurns.get(threadId))) resolve()
      })
    })
    try {
      await untilAborted(observed, signal)
    } finally {
      this.roleTurnWaiters.delete(threadId)
    }
  }

  /** Leaf-valued thread/start overrides that turn on this agent's opted-in tools. Codex splits
   *  request override paths on "." without TOML quoting, so names containing "." cannot be addressed.
   *  A parent `mcp_servers` or `plugins` table would replace the launch table instead of merging. */
  private async resolveThreadToolConfig(spec: AgentSpec, signal: AbortSignal): Promise<{ config: Record<string, boolean | number>; appPlugins: ReadonlyMap<string, string>; appDisabledTools: ReadonlyMap<string, readonly string[]> }> {
    const config: Record<string, boolean | number> = {}
    // Each ChatGPT app a selected remote plugin serves, keyed to that plugin.
    const appPlugins = new Map<string, string>()
    // Tools of a selected app the host config switches off, by name or title.
    const appDisabledTools = new Map<string, readonly string[]>()
    const profileMcp = this.executionProfile === undefined ? "none" : resolveCodexExecutionProfile(this.executionProfile).mcp
    let cwdInventory: CodexMcpInventoryEntry[] | undefined
    // Explicit app-server args own the startup surface, so only opt-ins are checked against the cwd.
    if (!this.hasExplicitAppServerArgs) {
      // A trusted project's .codex/config.toml adds servers the neutral launch table cannot name.
      const baseNames = new Set((await untilAborted(this.readMcpInventoryEntries(this.neutralCwd), signal)).map((entry) => entry.name))
      cwdInventory = await untilAborted(this.readMcpInventoryEntries(spec.cwd), signal)
      const allowedByProfile = profileMcp === "none" ? [] : profileMcp.allowedServerNames
      for (const { name } of cwdInventory) {
        if (!baseNames.has(name)) {
          config[`mcp_servers.${threadOverrideSegment("project MCP server", name)}.enabled`] = allowedByProfile.includes(name)
        }
      }
    }
    const plugins = spec.codexPlugins ?? []
    // Each MCP server a selected plugin needs, keyed to the first plugin that needs it.
    const pluginMcpServers = new Map<string, string>()
    const localPlugins: string[] = []
    if (plugins.length) {
      const installed = await (this.pluginInventory ??= this.readPluginInventory(this.bin).then(parseCodexPluginInventory).catch((error: unknown) => {
        throw new AgentError({ provider: PROVIDER, code: "plugin_inventory_failed", message: `cannot inspect installed Codex plugins: ${error instanceof Error ? error.message : String(error)}`, retryable: false })
      }))
      for (const id of plugins) {
        const plugin = installed.find((entry) => entry.id === id)
        if (!plugin) {
          throw new AgentError({ provider: PROVIDER, code: "unknown_plugin", message: `codexPlugins names "${id}", which is not an installed Codex plugin`, retryable: false })
        }
        // features.remote_plugin swaps the host's local openai-curated plugins for their remote
        // twins, so a remote plugin never loads; a listed one contributes only its apps.
        if (plugin.remote) {
          const apps = PLUGIN_REQUIREMENTS[id]?.apps
          if (!apps?.length) {
            throw new AgentError({ provider: PROVIDER, code: "unsupported_plugin", message: `codexPlugins names "${id}", a remote plugin with no app allowlist in OmegaCode; a lean thread cannot enable features.remote_plugin, which replaces this host's local openai-curated plugins`, retryable: false })
          }
          for (const app of apps) appPlugins.set(app, id)
          continue
        }
        localPlugins.push(id)
        if (!plugin.root) {
          throw new AgentError({ provider: PROVIDER, code: "plugin_inventory_failed", message: `the Codex plugin inventory gives no local source path for "${id}"`, retryable: false })
        }
        const { declaresApps, hookMcpServers } = await inspectCodexPluginManifest(plugin.root).catch((error: unknown) => {
          throw new AgentError({ provider: PROVIDER, code: "plugin_inventory_failed", message: `cannot read the manifest or hooks of Codex plugin "${id}": ${error instanceof Error ? error.message : String(error)}`, retryable: false })
        })
        if (declaresApps) {
          throw new AgentError({ provider: PROVIDER, code: "unsupported_plugin", message: `codexPlugins names "${id}", whose manifest declares apps; OmegaCode enables apps only for the remote plugins it lists with their app ids`, retryable: false })
        }
        for (const name of [...PLUGIN_REQUIREMENTS[id]?.mcpServers ?? [], ...hookMcpServers]) {
          if (!pluginMcpServers.has(name)) pluginMcpServers.set(name, id)
        }
      }
      if (localPlugins.length) {
        config["features.plugins"] = true
        // features.plugins loads every host-enabled plugin, so every other installed plugin is switched off.
        for (const { id } of installed) config[`plugins.${threadOverrideSegment("plugin", id)}.enabled`] = localPlugins.includes(id)
        for (const id of localPlugins) {
          for (const feature of PLUGIN_REQUIREMENTS[id]?.features ?? []) config[feature] = true
        }
      }
      if (appPlugins.size) {
        // features.apps exposes every app connected to the ChatGPT account; the default switches
        // them all off and each selected app back on. Tool suggestions would offer to install more.
        config["features.apps"] = true
        config["features.tool_suggest"] = false
        config["apps._default.enabled"] = false
        // An app the host config names keeps its own enabled value over the default, so each is switched off by name.
        for (const [app, settings] of Object.entries(await this.readConfiguredApps(spec.cwd, signal))) {
          if (app === "_default") continue
          const plugin = appPlugins.get(app)
          if (plugin === undefined) {
            config[`apps.${threadOverrideSegment("app", app)}.enabled`] = false
          } else if (isObject(settings) && (settings.enabled === false || settings.default_tools_enabled === false)) {
            throw new AgentError({ provider: PROVIDER, code: "plugin_unavailable", message: `codexPlugins entry "${plugin}" needs ChatGPT app ${app}, whose tools this host's Codex config switches off`, retryable: false })
          } else if (isObject(settings) && isObject(settings.tools)) {
            const disabled = Object.entries(settings.tools).filter(([, tool]) => isObject(tool) && tool.enabled === false).map(([name]) => name)
            if (disabled.length) appDisabledTools.set(app, disabled)
          }
        }
        for (const app of appPlugins.keys()) config[`apps.${threadOverrideSegment("app", app)}.enabled`] = true
      }
    }
    const mcpServers = [...new Set([...spec.codexMcpServers ?? [], ...pluginMcpServers.keys()])]
    if (mcpServers.length) {
      const known = new Set((cwdInventory ?? await untilAborted(this.readMcpInventoryEntries(spec.cwd), signal)).map((entry) => entry.name))
      for (const name of mcpServers) {
        if (!known.has(name)) {
          const requiredBy = spec.codexMcpServers?.includes(name) ? "codexMcpServers names" : `codexPlugins entry "${pluginMcpServers.get(name)}" requires`
          throw new AgentError({ provider: PROVIDER, code: "unknown_mcp_server", message: `${requiredBy} MCP server "${name}", which is not in the Codex MCP inventory for ${spec.cwd}`, retryable: false })
        }
        config[`mcp_servers.${threadOverrideSegment("MCP server", name)}.enabled`] = true
      }
    }
    // Wait for opted-in tools and profile MCPs before Codex snapshots the first turn's tool catalog.
    if (plugins.length || mcpServers.length || (profileMcp !== "none" && profileMcp.allowedServerNames.length)) {
      config.mcp_optional_startup_grace_ms = 0
    }
    return { config, appPlugins, appDisabledTools }
  }

  /** Gives the thread's model provider STREAM_IDLE_TIMEOUT_MS. */
  private async streamConfig(spec: AgentSpec, signal: AbortSignal): Promise<Record<string, unknown>> {
    // Codex lets ChatGPT app tools take encrypted arguments only on its built-in provider.
    if (spec.codexPlugins?.length) return {}
    const result = await untilAborted(this.request("config/read", { cwd: spec.cwd }), signal)
    const config = isObject(result) && isObject(result.config) ? result.config : {}
    const selected = typeof config.model_provider === "string" ? config.model_provider : "openai"
    const provider = isObject(config.model_providers) ? config.model_providers[selected] : undefined
    if (selected !== "openai") {
      return isObject(provider) && !selected.includes(".")
        ? { [`model_providers.${selected}.stream_idle_timeout_ms`]: STREAM_IDLE_TIMEOUT_MS }
        : {}
    }
    // Codex ignores this setting on its built-in provider, so the thread gets the same one by another name.
    return {
      model_provider: "omegacode",
      "model_providers.omegacode.name": "OpenAI",
      "model_providers.omegacode.requires_openai_auth": true,
      "model_providers.omegacode.supports_websockets": true,
      "model_providers.omegacode.supports_standalone_web_search": true,
      ...(typeof config.openai_base_url === "string" ? { "model_providers.omegacode.base_url": config.openai_base_url } : {}),
      "model_providers.omegacode.stream_idle_timeout_ms": STREAM_IDLE_TIMEOUT_MS,
    }
  }

  /** The `apps` table of the effective Codex config for this cwd, plugin-supplied app entries included. */
  private async readConfiguredApps(cwd: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const result = await untilAborted(this.request("config/read", { cwd }), signal)
    if (!isObject(result) || !isObject(result.config)) {
      throw new AgentError({ provider: PROVIDER, code: "plugin_inventory_failed", message: "Codex config/read returned no config, so the apps a video-only thread must switch off are unknown", retryable: false })
    }
    const apps = result.config.apps
    return isObject(apps) ? apps : {}
  }

  /** A selected app is usable only when the ChatGPT apps server lists its tools for this thread. A
   *  host whose Codex is not signed in with ChatGPT, or an account without the app, fails here
   *  instead of running the turn without the tools. */
  private async requireAppTools(threadId: string, appPlugins: ReadonlyMap<string, string>, appDisabledTools: ReadonlyMap<string, readonly string[]>, signal: AbortSignal): Promise<void> {
    for (const [connectorId, plugin] of appPlugins) {
      const result = await untilAborted(this.request("mcpServerStatus/list", { threadId, serverName: "codex_apps", connectorId, detail: "toolsAndAuthOnly" }), signal)
      const server = (isObject(result) && Array.isArray(result.data) ? result.data : []).find(isObject)
      const disabled = appDisabledTools.get(connectorId) ?? []
      const tools = Object.entries(server && isObject(server.tools) ? server.tools : {})
      // Codex matches a per-tool setting by the tool's name, then its title.
      const off = tools.filter(([name, tool]) => disabled.includes(name) || (isObject(tool) && typeof tool.title === "string" && disabled.includes(tool.title)))
      if (off.length) {
        throw new AgentError({ provider: PROVIDER, code: "plugin_unavailable", message: `codexPlugins entry "${plugin}" needs ChatGPT app ${connectorId}, whose tools ${off.map(([name]) => name).join(", ")} this host's Codex config switches off`, retryable: false })
      }
      const status = server?.runtimeStatus
      if (tools.length === 0 || status === "failed" || status === "authenticationRequired") {
        const detail = typeof server?.toolsError === "string" ? ` (${server.toolsError})` : typeof status === "string" ? ` (apps server ${status})` : ""
        throw new AgentError({ provider: PROVIDER, code: "plugin_unavailable", message: `codexPlugins entry "${plugin}" needs ChatGPT app ${connectorId}, but Codex lists no usable tools for it on this host${detail}; Codex must be signed in with a ChatGPT account that has the app`, retryable: false })
      }
    }
  }

  private loadMcpInventory(cwd: string): Promise<string> {
    let inventory = this.mcpInventoryByCwd.get(cwd)
    if (!inventory) {
      inventory = this.readMcpInventory(this.bin, cwd)
      this.mcpInventoryByCwd.set(cwd, inventory)
    }
    return inventory
  }

  private interruptTurn(threadId: string, turnId: string | undefined): void {
    if (turnId === undefined) return
    try {
      this.send(encodeRequest(this.client?.allocId() ?? 0, "turn/interrupt", { threadId, turnId }))
    } catch {
      // Best effort; abort or teardown still settles locally if the server is gone.
    }
  }

  private async readMcpInventoryEntries(cwd: string): Promise<CodexMcpInventoryEntry[]> {
    try {
      return parseCodexMcpInventory(await this.loadMcpInventory(cwd))
    } catch (error) {
      throw new AgentError({ provider: PROVIDER, code: "mcp_inventory_failed", message: `cannot inspect Codex MCP configuration for ${cwd}: ${error instanceof Error ? error.message : String(error)}`, retryable: false })
    }
  }

  /** Run one codex turn on an existing thread; resolves on turn completion. */
  private async runTurn(
    ctx: WorkerContext,
    sandbox: AgentSpec["sandbox"],
    cwd: string,
    turnParams: TurnStartParams,
    seedUsage?: AgentUsage,
    requiredChildRole?: string,
  ): Promise<AgentResult> {
    const { threadId } = turnParams
    const proof = this.childRoleProofs.get(threadId)
    let onAbort: (() => void) | undefined
    const p = new Promise<AgentResult>((resolve, reject) => {
      const state: TurnState = {
        threadId,
        deltaText: "",
        usage: seedUsage ?? emptyUsage(),
        resolve,
        reject,
        settled: false,
        ctx,
        sandbox,
        cwd,
        pendingWrites: [],
        requiredChildRole,
        childRoleVerificationStarted: false,
      }
      this.turns.set(threadId, state)
      // Arm the no-progress watchdog for the whole turn lifetime — the
      // request timeout only guards the turn/start ack, not the (arbitrarily
      // long) ack→turn/completed gap that notifications must keep alive. (M30)
      this.touchTurn(state)
      onAbort = () => {
        if (!proof) this.interruptTurn(threadId, state.turnId)
        this.settleReject(threadId, new AgentInterrupted())
      }
      if (ctx.signal.aborted) {
        onAbort()
        return
      }
      ctx.signal.addEventListener("abort", onAbort)
      if (proof) {
        proof.rootTurnRequested = true
        this.roleThreadTurns.delete(threadId)
      }
      this.request("turn/start", turnParams).then((result) => {
        if (state.turnId !== undefined || !isObject(result) || !isObject(result.turn)
          || typeof result.turn.id !== "string") return
        state.turnId = result.turn.id
        // A role proof's teardown owns interruption, including a start
        // acknowledged after cancellation. Ordinary turns interrupt here.
        if (proof && this.childRoleProofs.get(threadId) === proof) {
          this.recordRoleTurn(threadId, { id: state.turnId, status: "inProgress" })
        } else if (!proof && ctx.signal.aborted) {
          this.interruptTurn(threadId, state.turnId)
        }
      }).catch((err: unknown) => {
        const error = this.toAgentError(err)
        // An RPC rejection is not a lost acknowledgement. Record that no
        // turn began so teardown can unsubscribe without waiting for one.
        if (proof && this.childRoleProofs.get(threadId) === proof && !this.roleThreadTurns.has(threadId)
          && (error.code === "rpc_error" || error.code === "server_overloaded")) {
          this.recordRoleTurn(threadId, null)
        }
        this.settleReject(threadId, error)
      })
    })
    return p.finally(() => {
      this.turns.delete(threadId)
      if (onAbort) ctx.signal.removeEventListener("abort", onAbort)
    })
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const client = this.client
    this.client = null
    this.initPromise = null
    const closeErr = new AgentError({
      provider: PROVIDER,
      code: "shutdown",
      message: "codex worker shut down",
      retryable: true,
    })
    // Settle in-flight turns first, then tear down the transport (which rejects
    // any remaining pending requests).
    for (const threadId of [...this.turns.keys()]) {
      this.settleReject(threadId, closeErr)
    }
    if (client) client.shutdown()
  }

  // -------------------------------------------------------------------------
  // Process lifecycle + handshake
  // -------------------------------------------------------------------------

  private ensureStarted(): Promise<void> {
    if (this.initPromise) return this.initPromise
    this.initPromise = this.startAndHandshake().catch((err: unknown) => {
      this.initPromise = null
      throw err
    })
    return this.initPromise
  }

  private async waitForStarted(signal: AbortSignal): Promise<void> {
    // Bail before ensureStarted(): a pre-aborted caller must not kick off
    // shared init, and throwing after would leave initPromise unobserved.
    if (signal.aborted) throw new AgentInterrupted()
    await untilAborted(this.ensureStarted(), signal)
  }

  private async startAndHandshake(): Promise<void> {
    const appServerArgs = await this.resolveAppServerArgs()
    const client = new JsonRpcStdioClient({
      bin: this.bin,
      args: appServerArgs,
      // Generated launch overrides describe the neutral inventory, not OmegaCode's project.
      // Explicit args own their startup surface and keep the caller's inherited cwd.
      cwd: this.hasExplicitAppServerArgs ? undefined : this.neutralCwd,
      env: codexAppServerEnv(this.executionProfile),
      spawnChild: this.spawnChild,
      requestTimeoutMs: this.requestTimeoutMs,
      onServerRequest: (id, method, params) => this.handleServerRequest(id, method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      onProcessGone: (err) => this.onProcessGone(err),
    })
    this.client = client
    this.shuttingDown = false
    this.serverUserAgent = null

    try {
      client.start()
    } catch (err) {
      this.client = null
      throw this.spawnError(err)
    }

    const initParams: InitializeParams = {
      clientInfo: { name: "omegacode", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    }
    const initResult = await this.request("initialize", initParams)
    // Version check (M30): the InitializeResponse's one stable surface is
    // `userAgent` ("…/<server version> (…)"); the protocol has no version
    // field or capability echo to negotiate on (verified live against
    // codex-cli 0.137.0). Require it — a peer that answers initialize without
    // a userAgent is not a codex app-server — and keep it so later drift and
    // stall failures name the exact server build. A server too old for the v2
    // thread API still passes this check, but then fails loudly at
    // thread/start with a method-not-found rpc_error rather than hanging.
    const userAgent = readInitializeUserAgent(initResult)
    if (!userAgent) {
      throw new AgentError({
        provider: PROVIDER,
        code: "initialize_failed",
        message: "codex app-server returned an initialize result without a userAgent (protocol mismatch?) — upgrade the codex CLI or pin one compatible with omegacode",
        retryable: false,
      })
    }
    this.serverUserAgent = userAgent
    try {
      this.send(encodeNotification("initialized"))
    } catch (err) {
      throw this.toAgentError(err)
    }
  }

  private async resolveAppServerArgs(): Promise<string[]> {
    if (this.executionProfile !== undefined && this.hasExplicitAppServerArgs) {
      throw new AgentError({
        provider: PROVIDER,
        code: "profile_explicit_args_unsupported",
        message: "Codex execution profiles cannot be combined with explicit app-server args; omit appServerArgs so the profile can configure its dedicated app-server",
        retryable: false,
      })
    }
    if (this.appServerArgs) return this.appServerArgs

    let leanMcpServerNamesToDisable: string[] = []
    let profileMcpServersToDisable: CodexMcpServerToDisable[] = []
    let profileMcpServerNamesToEnable: readonly string[] = []
    let featureOverrides: readonly { key: string; value: boolean }[] = []
    const profile = this.executionProfile === undefined ? undefined : resolveCodexExecutionProfile(this.executionProfile)
    try {
      const inventory = await this.loadMcpInventory(this.neutralCwd)
      if (profile) {
        const allowedServerNames = profile.mcp === "none" ? [] : profile.mcp.allowedServerNames
        const missingAllowed = selectMissingAllowedMcpServerNames(inventory, allowedServerNames)
        if (missingAllowed.length > 0) {
          throw new Error(`required MCP servers are absent from this host's inventory: ${missingAllowed.join(", ")}`)
        }
        profileMcpServersToDisable = selectCodexProfileMcpServersToDisable(inventory, allowedServerNames)
        profileMcpServerNamesToEnable = allowedServerNames
      } else {
        leanMcpServerNamesToDisable = selectCodexLeanMcpServerNames(inventory)
      }
    } catch (error) {
      if (isMissingBinaryError(error)) throw this.spawnError(error, "mcp list")
      const message = error instanceof Error ? error.message : String(error)
      throw new AgentError({
        provider: PROVIDER,
        code: "mcp_inventory_failed",
        message: profile
          ? `cannot inspect Codex MCP configuration before launching execution profile ${profile.name}: ${message}`
          : `cannot inspect Codex MCP configuration before launching a lean app-server: ${message}`,
        retryable: false,
      })
    }
    try {
      // Headless callers need a terminal error to apply Omega's bounded retry policy.
      // Codex's interactive reconnect loop otherwise sends willRetry frames indefinitely.
      const requested = profile?.featureOverrides ?? LEAN_DISABLED_FEATURES.map((key) => ({ key, value: false }))
      const selected = selectCodexFeatureOverrides(await this.readFeatureInventory(this.bin), requested, [
        { key: "features.unbounded_connection_retries", value: false },
      ])
      featureOverrides = selected.selected
      if (selected.skippedKeys.length > 0) {
        this.logProfileWarning(`[omegacode] Codex ${profile ? `execution profile ${profile.name}` : "lean worker"} skipped unknown features: ${selected.skippedKeys.join(", ")}`)
      }
    } catch (error) {
      if (isMissingBinaryError(error)) throw this.spawnError(error, "features list")
      const message = error instanceof Error ? error.message : String(error)
      throw new AgentError({
        provider: PROVIDER,
        code: "feature_inventory_failed",
        message: `cannot inspect Codex features before launching ${profile ? `execution profile ${profile.name}` : "a lean app-server"}: ${message}`,
        retryable: false,
      })
    }

    this.appServerArgs = buildCodexAppServerArgs({
      leanMcpServerNamesToDisable,
      profileMcpServersToDisable,
      profileMcpServerNamesToEnable,
      serviceTier: this.serviceTier,
      featureOverrides,
    })
    return this.appServerArgs
  }

  /** Classify any spawn/process error. A missing or non-executable binary
   *  (ENOENT, Windows .cmd shim, "not recognized") is a CONFIG error, not a
   *  transient one — retrying never helps, so it is non-retryable. (L2) */
  private spawnError(err: unknown, command = "app-server"): AgentError {
    const message = err instanceof Error ? err.message : String(err)
    const code = err instanceof StdioTransportError ? err.code : "spawn_failed"
    const notFound = /ENOENT|not found|not recognized|EACCES/i.test(message)
    return new AgentError({
      provider: PROVIDER,
      code: notFound ? "binary_not_found" : code,
      message: notFound
        ? `cannot execute "${this.bin} ${command}" — is the codex CLI installed and on PATH? (${message})`
        : `failed to spawn ${this.bin} ${command}: ${message}`,
      retryable: !notFound,
    })
  }

  private onProcessGone(err: StdioTransportError): void {
    if (this.shuttingDown) return
    // Route through spawnError so an ENOENT arriving as an async 'error' event
    // is classified as a non-retryable binary_not_found, same as a sync spawn
    // throw. (L2)
    const wrapped = this.spawnError(err)
    this.client = null
    this.initPromise = null
    // The transport already rejected its pending requests; settle live turns.
    for (const threadId of [...this.turns.keys()]) {
      this.settleReject(threadId, wrapped)
    }
  }

  // -------------------------------------------------------------------------
  // Server-initiated requests (approvals) — FAIL CLOSED.
  // -------------------------------------------------------------------------

  private handleServerRequest(id: JsonRpcId, method: string, params: unknown): void {
    // Replies are best-effort: if the transport died between the server asking
    // and us answering, there is nobody left to answer — never throw from here
    // (we are inside the transport's dispatch path).
    const reply = (result: unknown) => {
      try {
        this.send(encodeResult(id, result))
      } catch {
        // transport gone
      }
    }
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "item/permissions/requestApproval": {
        const p = isObject(params) ? params : {}
        const state = typeof p.threadId === "string" ? this.turns.get(p.threadId) : undefined
        // A server-initiated approval is turn progress — re-arm the stall watchdog.
        if (state) this.touchTurn(state)
        // Fail closed: a missing TurnState means we cannot reason about the
        // sandbox this approval belongs to, so decline. (H3)
        if (!state) {
          if (method === "item/permissions/requestApproval") reply({ permissions: {}, scope: "turn" })
          else reply({ decision: "decline" })
          return
        }
        const readOnly = state.sandbox === "read-only"
        // Under codex's on-request policy, a commandExecution approval is the
        // server asking to escalate OUTSIDE the sandbox — declining it for a
        // read-only agent keeps the read-only guarantee real. fileChange and
        // permission grants are write actions, also declined when read-only. (H3)
        const decline = readOnly
        if (method === "item/permissions/requestApproval") {
          // Permission grants take a grant-shaped response; grant nothing extra.
          reply({ permissions: {}, scope: "turn" })
        } else {
          reply({ decision: decline ? "decline" : "accept" })
        }
        return
      }
      default:
        // Unknown server request: answer with an empty result so the server
        // does not block waiting on us.
        reply({})
        return
    }
  }

  // -------------------------------------------------------------------------
  // Notifications
  // -------------------------------------------------------------------------

  private handleNotification(method: string, params: unknown): void {
    // Any notification addressed to a live turn's thread is proof the server is
    // making progress — re-arm that turn's stall watchdog BEFORE shape-checking,
    // so payload drift in a streaming method can never masquerade as a stall.
    // (Thread-less traffic like account/rateLimits/updated is not progress.) (M30)
    if (isObject(params) && typeof params.threadId === "string") {
      const live = this.turns.get(params.threadId)
      if (live) this.touchTurn(live)
    }
    switch (method) {
      case "thread/closed": {
        if (!isObject(params) || typeof params.threadId !== "string") return
        this.threadCloseWaiters.get(params.threadId)?.()
        const turn = this.roleThreadTurns.get(params.threadId)
        if (this.childRoleProofs.size > 0 && (turn === undefined || turn?.status === "inProgress")) {
          this.recordRoleTurn(params.threadId, null)
        }
        return
      }
      case "item/agentMessage/delta": {
        if (!isThreadDelta(params)) return
        const state = this.turns.get(params.threadId)
        if (!state) return
        state.deltaText += params.delta
        state.ctx.onProgress({ kind: "text", text: params.delta })
        return
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (!isThreadDelta(params)) return
        const state = this.turns.get(params.threadId)
        state?.ctx.onProgress({ kind: "reasoning", text: params.delta })
        return
      }
      case "item/started": {
        if (!isThreadItem(params)) return
        const state = this.turns.get(params.threadId)
        if (!state) return
        const item = params.item
        const name = toolName(item)
        if (name)
          state.ctx.onProgress({ kind: "tool", id: typeof item.id === "string" ? item.id : undefined, name, input: codexToolInput(item) })
        return
      }
      case "item/completed": {
        if (!isThreadItem(params)) return
        if (this.childRoleProofs.size > 0) {
          const ids = readSpawnedChildIds(params.item, params.threadId)
          if (ids.length > 0) {
            const proof = this.childRoleProofs.get(params.threadId)
            const children = this.childSpawns.get(params.threadId) ?? new Set<string>()
            for (const id of ids) {
              children.add(id)
              // A v1 parent can close its completed child before finishing.
              // Capture live identity on spawn while the child is still loaded.
              if (proof && !proof.cancel.signal.aborted && !proof.roleReads.has(id)) {
                const read = this.readChildRole(id, params.threadId, proof.role)
                proof.roleReads.set(id, read.catch((error) => this.toAgentError(error)))
              }
            }
            this.childSpawns.set(params.threadId, children)
          }
        }
        const state = this.turns.get(params.threadId)
        if (!state) return
        const item = params.item
        if (item.type === "agentMessage" && typeof item.text === "string") {
          state.finalMessage = item.text
          return
        }
        // Built-in hosted image_generation tool: the host saved a PNG (savedPath) under
        // CODEX_HOME; copy it into the agent's cwd and surface it. (result is raw base64 PNG.)
        if (item.type === "imageGeneration") {
          this.handleImageGeneration(state, item)
          return
        }
        const name = toolName(item)
        if (name) {
          const output =
            typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : typeof item.result === "string" ? item.result : undefined
          state.ctx.onProgress({
            kind: "tool-result",
            id: typeof item.id === "string" ? item.id : undefined,
            name,
            output,
            isError: item.status === "failed" || typeof item.error === "string",
          })
        }
        return
      }
      case "thread/tokenUsage/updated": {
        if (!isTokenUsage(params)) return
        const state = this.turns.get(params.threadId)
        if (!state) return
        // Track the THREAD-cumulative `total` with replace semantics (H5; see
        // the runAgent note). `total` is monotonic per thread, so replacing is
        // idempotent against repeated updates and exact across the many
        // per-request updates a tool-using turn emits — unlike `last`, which
        // only covers the most recent model request.
        const total = params.tokenUsage.total
        if (isObject(total)) {
          const cacheReadInputTokens = optionalNumber(total.cachedInputTokens) ?? state.usage.cacheReadInputTokens
          state.usage = {
            inputTokens: numberOr(total.inputTokens, state.usage.inputTokens),
            outputTokens: numberOr(total.outputTokens, state.usage.outputTokens),
            costUsd: state.usage.costUsd,
            ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
          }
          state.ctx.onProgress({
            kind: "usage",
            usage: {
              inputTokens: state.usage.inputTokens,
              outputTokens: state.usage.outputTokens,
              ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
            },
          })
        }
        return
      }
      case "turn/started": {
        if (!isTurnCompleted(params)) return
        const state = this.turns.get(params.threadId)
        if (state && typeof params.turn.id === "string") state.turnId = params.turn.id
        this.observeRoleTurn(params)
        return
      }
      case "turn/completed": {
        if (!isTurnCompleted(params)) {
          // Drift on the ONE notification that settles a turn: silently
          // dropping it would strand the turn as a permanent hang. (M30)
          this.onTurnCompletedDrift(params)
          return
        }
        this.observeRoleTurn(params)
        this.onTurnCompleted(params)
        return
      }
      case "error": {
        // Codex owns transient response-stream reconnection. A `willRetry`
        // notification is progress, not a terminal result; settling here would
        // race Codex's retry and amplify one reconnect into many new threads.
        const threadId = readErrorNotificationThreadId(params)
        if (threadId !== undefined && readErrorNotificationWillRetry(params)) return
        // A terminal `error` notification with no following turn/completed
        // would leave the turn forever unsettled. Settle the matching turn (or
        // all live turns if no threadId is carried). (H2)
        const message = readErrorNotificationMessage(params)
        const notificationCode = readErrorNotificationCode(params)
        // A usage limit or a cyber-policy block refuses the same prompt again, so a retry only repeats it.
        const terminal = notificationCode === "usageLimitExceeded" || notificationCode === "cyberPolicy"
        const transportError = notificationCode === "httpConnectionFailed" || isCodexStreamConnectionError(notificationCode)
        const err = new AgentError({
          provider: PROVIDER,
          code: terminal || transportError ? notificationCode : "codex_error",
          message,
          retryable: !terminal,
        })
        if (threadId !== undefined) {
          this.settleReject(threadId, err)
        } else {
          for (const tid of [...this.turns.keys()]) this.settleReject(tid, err)
        }
        return
      }
      default:
        return
    }
  }

  private observeRoleTurn({ threadId, turn }: { threadId: string; turn: Record<string, unknown> }): void {
    if (this.childRoleProofs.size === 0 || (this.turns.has(threadId) && !this.childRoleProofs.has(threadId))) return
    if (typeof turn.id !== "string" || typeof turn.status !== "string") return
    const state = this.turns.get(threadId)
    if (state) state.turnId = turn.id
    this.recordRoleTurn(threadId, { id: turn.id, status: turn.status })
  }

  private recordRoleTurn(threadId: string, turn: RoleThreadTurn | null): void {
    this.roleThreadTurns.set(threadId, turn)
    this.roleTurnWaiters.get(threadId)?.()
    for (const proof of this.childRoleProofs.values()) proof.check?.()
  }

  /** Host-side image artifact copy. Awaited before the turn settles so the file
   *  exists by the time the result is journaled; skipped for read-only sandboxes;
   *  the server-supplied id is basename'd so it cannot escape cwd. (M3) */
  private handleImageGeneration(state: TurnState, item: Record<string, unknown>): void {
    if (state.sandbox === "read-only") return
    const rawId = typeof item.id === "string" && item.id.length > 0 ? item.id : "image"
    const id = basename(rawId) || "image"
    const savedPath = typeof item.savedPath === "string" ? item.savedPath : undefined
    const b64 = typeof item.result === "string" ? item.result : undefined
    const dest = join(state.cwd, `${id}.png`)
    const write = (async () => {
      try {
        if (savedPath) await copyFile(savedPath, dest)
        else if (b64) await writeFile(dest, Buffer.from(b64, "base64"))
        else return
        state.ctx.onProgress({ kind: "tool-result", id, name: "image_generation", output: `saved image → ${dest}` })
      } catch {
        // best-effort; the agent may also place the file itself
      }
    })()
    state.pendingWrites.push(write)
  }

  private onTurnCompleted(p: { threadId: string; turn: Record<string, unknown> }): void {
    const state = this.turns.get(p.threadId)
    if (!state) return
    const status = typeof p.turn.status === "string" ? p.turn.status : undefined
    if (status === "completed") {
      if (state.requiredChildRole !== undefined) {
        if (state.childRoleVerificationStarted) return
        state.childRoleVerificationStarted = true
        void this.verifyRequestedChildRole(state).then((verified) => {
          if (verified) this.settleCompletedTurn(p.threadId, state)
          else this.settleReject(p.threadId, this.childRoleUnprovenError(state.requiredChildRole!))
        }).catch((error: unknown) => {
          this.settleReject(p.threadId, error instanceof AgentError ? error : this.toAgentError(error))
        })
        return
      }
      this.settleCompletedTurn(p.threadId, state)
      return
    }
    if (status === "interrupted") {
      this.settleReject(p.threadId, new AgentInterrupted())
      return
    }
    // failed (or unexpected) → AgentError.
    const turnError = p.turn.error
    const info = isObject(turnError) ? turnError.codexErrorInfo : undefined
    const code = codexErrorCode(info) ?? "turn_failed"
    const message = (isObject(turnError) && typeof turnError.message === "string" && turnError.message) || `codex turn ${status ?? "failed"}`
    this.settleReject(
      p.threadId,
      new AgentError({
        provider: PROVIDER,
        code,
        message,
        retryable: isRetryableCodexError(codexErrorCode(info)),
      }),
    )
  }

  private async readLiveChildThread(threadId: string): Promise<unknown> {
    try {
      return await this.request("thread/read", { threadId, includeTurns: false })
    } catch (error) {
      if (error instanceof AgentError && error.code === "rpc_error"
        && error.message === `thread not loaded: ${threadId}`) return undefined
      throw error
    }
  }

  private async readChildRole(childId: string, parentId: string, role: string): Promise<boolean> {
    const metadata = await this.readLiveChildThread(childId)
    if (metadata === undefined) return false
    const matches = matchesReadChildRole(metadata, childId, parentId, role)
    if (matches === undefined) {
      throw new AgentError({
        provider: PROVIDER,
        code: "protocol_drift",
        message: `codex thread/read returned unrecognized child metadata while verifying role "${role}" (server: ${this.serverUserAgent ?? "unknown"})`,
        retryable: false,
      })
    }
    return matches
  }

  private async verifyRequestedChildRole(state: TurnState): Promise<boolean> {
    const proof = this.childRoleProofs.get(state.threadId)
    if (!proof) return false

    const children = [...proof.roleReads]
    const roleMatches = await Promise.all(children.map(([, read]) => read))
    const matchingChildren = children.filter((_, index) => roleMatches[index] === true).map(([id]) => id)
    if (matchingChildren.length === 0) {
      const readError = roleMatches.find((match) => match instanceof AgentError)
      if (readError) throw readError
      return false
    }

    // The root's completion is not a barrier for child notifications. Wait
    // only for exact matches and bound missing evidence like a provider reply.
    let timeout!: ReturnType<typeof setTimeout>
    const childCompleted = new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(false), this.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS)
      proof.check = () => {
        const statuses = matchingChildren.map((id) => this.roleThreadTurns.get(id))
        if (statuses.some((turn) => turn?.status === "completed")) resolve(true)
        else if (statuses.every((turn) => turn !== undefined && turn?.status !== "inProgress")) resolve(false)
      }
      proof.check()
    })
    try {
      return await untilAborted(childCompleted, proof.cancel.signal)
    } finally {
      clearTimeout(timeout)
      proof.check = undefined
    }
  }

  private childRoleUnprovenError(role: string): AgentError {
    return new AgentError({
      provider: PROVIDER,
      code: "child_role_unproven",
      message: `codex turn completed without provider evidence of child role "${role}"`,
      retryable: false,
    })
  }

  private settleCompletedTurn(threadId: string, state: TurnState): void {
    const result: AgentResult = {
      text: state.finalMessage ?? state.deltaText,
      status: "completed",
      usage: state.usage,
    }
    // Await any in-flight host-side writes (e.g. image artifacts) before resolving so the
    // artifact exists when the result is journaled.
    const writes = state.pendingWrites
    if (writes.length === 0) this.settleResolve(threadId, result)
    else void Promise.allSettled(writes).then(() => this.settleResolve(threadId, result))
  }

  /** A turn/completed we cannot read is protocol drift on the exact frame that
   *  settles a turn. Settle the matching turn — or every live turn when even
   *  the threadId is unreadable — instead of dropping the frame and hanging
   *  forever. Non-retryable: the same binary drifts the same way again. (M30) */
  private onTurnCompletedDrift(params: unknown): void {
    const err = new AgentError({
      provider: PROVIDER,
      code: "protocol_drift",
      message: `codex sent turn/completed in an unrecognized shape (server: ${this.serverUserAgent ?? "unknown"}) — upgrade omegacode or pin a compatible codex CLI`,
      retryable: false,
    })
    const threadId = isObject(params) && typeof params.threadId === "string" ? params.threadId : undefined
    if (threadId !== undefined) {
      this.settleReject(threadId, err)
      return
    }
    for (const tid of [...this.turns.keys()]) this.settleReject(tid, err)
  }

  /** (Re)arm a turn's no-progress watchdog: called at turn start and on every
   *  inbound frame touching the turn's thread; cleared when the turn settles.
   *  Fires only after turnStallTimeoutMs of TOTAL inbound silence — sized to
   *  exceed a long quiet command run, which emits nothing until output/exit. */
  private touchTurn(state: TurnState): void {
    if (this.turnStallTimeoutMs <= 0 || state.settled) return
    if (state.watchdog) clearTimeout(state.watchdog)
    state.watchdog = setTimeout(() => this.onTurnStalled(state.threadId), this.turnStallTimeoutMs)
    // Do not keep the event loop alive purely for a pending watchdog.
    state.watchdog.unref?.()
  }

  private onTurnStalled(threadId: string): void {
    const state = this.turns.get(threadId)
    if (!state || state.settled) return
    // Best-effort interrupt so a half-alive server stops burning tokens.
    if (!this.childRoleProofs.has(threadId)) this.interruptTurn(threadId, state.turnId)
    this.settleReject(
      threadId,
      new AgentError({
        provider: PROVIDER,
        code: "turn_stalled",
        message: `codex turn received no notifications for ${this.turnStallTimeoutMs}ms (server: ${this.serverUserAgent ?? "unknown"}) — failing instead of hanging forever`,
        retryable: true,
      }),
    )
  }

  private settleResolve(threadId: string, result: AgentResult): void {
    const state = this.turns.get(threadId)
    if (!state || state.settled) return
    state.settled = true
    if (state.watchdog) clearTimeout(state.watchdog)
    state.resolve(result)
  }

  private settleReject(threadId: string, err: Error): void {
    const state = this.turns.get(threadId)
    if (!state || state.settled) return
    state.settled = true
    if (state.watchdog) clearTimeout(state.watchdog)
    state.reject(err)
  }

  // -------------------------------------------------------------------------
  // Low-level send / request (delegate to the transport)
  // -------------------------------------------------------------------------

  private send(line: string): void {
    const client = this.client
    if (!client) throw new StdioTransportError("not_writable", "codex transport is gone")
    client.send(line)
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    const client = this.client
    if (!client) {
      return Promise.reject(
        new AgentError({ provider: PROVIDER, code: "process_exited", message: "codex transport is gone", retryable: true }),
      )
    }
    return client.request(method, params).catch((err: unknown) => {
      throw this.toAgentError(err)
    })
  }

  private toAgentError(err: unknown): AgentError {
    if (err instanceof AgentError) return err
    if (err instanceof JsonRpcResponseError) {
      const overloaded = err.rpc.code === -32001
      return new AgentError({
        provider: PROVIDER,
        code: overloaded ? "server_overloaded" : "rpc_error",
        message: err.message,
        retryable: overloaded,
      })
    }
    if (err instanceof StdioTransportError) {
      // A missing/non-executable binary surfacing through any transport path is a
      // non-retryable config error (handshake request rejected by the async
      // ENOENT 'error' event). (L2) An exit is never one: the binary ran, and its
      // message carries the app-server's stderr, which may itself say "not found".
      if (err.code !== "process_exited" && /ENOENT|not found|not recognized|EACCES/i.test(err.message)) return this.spawnError(err)
      // Timeouts and dropped writes are retryable transport faults.
      return new AgentError({ provider: PROVIDER, code: err.code, message: err.message, retryable: true })
    }
    return new AgentError({
      provider: PROVIDER,
      code: "transport",
      message: err instanceof Error ? err.message : String(err),
      retryable: true,
    })
  }
}

/** Settle this caller on abort while shared work (startup, a cached inventory read) continues for others. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    // The work's synchronous prologue can re-entrantly abort the signal
    // (injected probes); an already-aborted signal never fires the "abort"
    // event, so recheck before relying on the listener.
    if (signal.aborted) {
      reject(new AgentInterrupted())
      return
    }
    onAbort = () => reject(new AgentInterrupted())
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([work, interrupted])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function toolName(item: Record<string, unknown>): string | undefined {
  switch (item.type) {
    case "commandExecution":
      return "command"
    case "mcpToolCall":
      return typeof item.tool === "string" ? item.tool : "mcpToolCall"
    case "dynamicToolCall":
      return typeof item.tool === "string" ? item.tool : "dynamicToolCall"
    case "webSearch":
      return "webSearch"
    case "fileChange":
      return "fileChange"
    default:
      return undefined
  }
}

/** Best-effort extraction of a tool/command item's "input" for the chat feed. */
function codexToolInput(item: Record<string, unknown>): unknown {
  if (typeof item.command === "string" || Array.isArray(item.command)) return item.command
  if (item.arguments !== undefined) return item.arguments
  if (Array.isArray(item.changes)) return item.changes
  if (Array.isArray(item.queries)) return item.queries
  return undefined
}
