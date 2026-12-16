import type { ProviderId } from "../dsl/types.js"
import { AgentError, type Worker, type WorkerFactory } from "./index.js"
import { FakeWorker } from "./fake.js"
import { CodexWorker } from "./codex.js"
import { ClaudeWorker } from "./claude.js"
import { pickClaudeProfile } from "./claude-profile.js"
import { OpencodeWorker } from "./opencode.js"
import { PiWorker } from "./pi.js"
import { MuseWorker } from "./muse.js"
import { GrokWorker } from "./grok.js"
import { CursorAcpWorker } from "./cursor-acp.js"
import { AntigravityAcpWorker } from "./antigravity-acp.js"
import type { CodexExecutionProfileName } from "./codex-profile.js"

export interface FactoryOpts {
  /** Use the in-process FakeWorker for every provider (smoke tests, --fake). */
  fake?: boolean
  codexBin?: string
  codexThreadStartConcurrency?: number
  claudeModel?: string
  /** Path to the claude-code executable (forwarded to the SDK). */
  pathToClaudeCodeExecutable?: string
  opencodeBin?: string
  piBin?: string
  museBin?: string
  grokBin?: string
  cursorAcpBin?: string
  antigravityBin?: string
}

export class DefaultWorkerFactory implements WorkerFactory {
  private readonly cache = new Map<string, Worker>()
  constructor(private readonly opts: FactoryOpts = {}) {}

  get(id: ProviderId, serviceTier?: string, codexExecutionProfile?: CodexExecutionProfileName): Worker {
    const cacheKey = `${id}::${serviceTier ?? ""}::${codexExecutionProfile ?? ""}`
    let w = this.cache.get(cacheKey)
    if (!w) {
      w = this.create(id, serviceTier, codexExecutionProfile)
      this.cache.set(cacheKey, w)
    }
    return w
  }

  private create(id: ProviderId, serviceTier?: string, codexExecutionProfile?: CodexExecutionProfileName): Worker {
    if (this.opts.fake) return new FakeWorker()
    switch (id) {
      case "codex":
        return new CodexWorker({
          bin: this.opts.codexBin,
          threadStartConcurrency: this.opts.codexThreadStartConcurrency,
          serviceTier,
          executionProfile: codexExecutionProfile,
        })
      case "claude-code":
        return new ClaudeWorker({
          model: this.opts.claudeModel,
          pathToClaudeCodeExecutable: this.opts.pathToClaudeCodeExecutable,
          profilePicker: pickClaudeProfile,
        })
      case "opencode":
        return new OpencodeWorker({ bin: this.opts.opencodeBin })
      case "pi":
        return new PiWorker({ bin: this.opts.piBin })
      case "muse":
        return new MuseWorker({ bin: this.opts.museBin })
      case "grok":
        return new GrokWorker({ bin: this.opts.grokBin })
      case "acp-cursor":
        return new CursorAcpWorker({ bin: this.opts.cursorAcpBin })
      case "acp-antigravity":
        return new AntigravityAcpWorker({ bin: this.opts.antigravityBin })
      default: {
        // Exhaustive: a new ProviderId must be handled here, and an unknown runtime value
        // must fail loudly instead of silently routing to a billed provider.
        const unknown: never = id
        throw new AgentError({
          provider: id,
          code: "unknown_provider",
          message: `unknown provider: ${String(unknown)}`,
        })
      }
    }
  }

  async shutdownAll(): Promise<void> {
    for (const w of this.cache.values()) {
      try {
        await w.shutdown()
      } catch {
        // best-effort
      }
    }
    this.cache.clear()
  }
}
