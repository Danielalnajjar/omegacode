// src/dsl/models.ts owns the current model id of each family; shipped workflows, the skill,
// README.md, and CLI `--model models.<family>` resolve it through MODELS. A model move edits
// that file and the single MODELS literal guard map below (see environment-configuration docs/model-pins.md).

import { strict as assert } from "node:assert"
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { MODELS } from "../src/dsl/models.ts"
import { parseWorkflow, runInSandbox } from "../src/runtime/sandbox.ts"
import type { WorkflowGlobals } from "../src/dsl/types.ts"

const root = fileURLToPath(new URL("..", import.meta.url))

const PIN_LITERAL_PATTERN =
  /\b(gpt-\d[\w.-]*|(?<!\/)claude-(?:opus|fable|sonnet|haiku)-\d[\w-]*|grok-\d[\w.-]*|muse-[a-z][a-z-]*-\d[\w.-]*|gemini-(?:\d[\w.-]*|helium[\w.-]*|(?:pro|ultra|flash)-[\w.-]*))/g
const BARE_CLAUDE_ALIAS_PATTERN = /(?:model\s*:\s*['"]|--model(?:=|\s+)['"]?)(opus|fable|sonnet|haiku)(?:['"]|\b)/g
const MODEL_READER_PATTERN = new RegExp(`model:\\s*models\\.(?:${Object.keys(MODELS).join("|")})\\b`)

function findDisallowedModelLiterals(text: string): string[] {
  return [
    ...[...text.matchAll(PIN_LITERAL_PATTERN)].map((m) => m[1]!),
    ...[...text.matchAll(BARE_CLAUDE_ALIAS_PATTERN)].map((m) => m[1]!),
  ]
}

test("MODELS pins every supported OmegaCode routing family id", () => {
  assert.deepEqual(
    { ...MODELS },
    {
      astra: "gpt-6.3-astra",
      terra: "gpt-6.1-terra",
      luna: "gpt-6-luna",
      opus: "claude-opus-5-6",
      fable: "claude-fable-5-2",
      sonnet: "claude-sonnet-5-6",
      grok: "grok-4.7",
      grokBuildFast: "grok-4.7-build-fast",
      museEmber: "muse-ember-1.1",
      museWonderFull: "muse-wonder-full-1.0",
      museWonderFullContributor: "muse-wonder-full-1.0-contributor",
      museSpark: "muse-spark-1.3-contributor",
      geminiNeon: "gemini-4-neon",
      geminiHelium: "gemini-helium",
      geminiHydrogen: "gemini-4-hydrogen",
      geminiCarbon: "gemini-4-carbon",
      geminiOrchestratorNeon: "gemini-pro-orchestrator-neon",
    },
  )
})

test("shipped workflows, the skill, and the README read model ids from `models` instead of retyping them", () => {
  const files = [
    ...["builtins", "examples"].flatMap((dir) =>
      readdirSync(root + dir).filter((f) => f.endsWith(".workflow.js")).map((f) => `${dir}/${f}`)),
    "skill/SKILL.md",
    "skill/references/machines.md",
    "skill/references/patterns.md",
    "skill/references/providers.md",
    "skill/references/running.md",
    "skill/references/workflows.md",
    "README.md",
  ]
  const literals = files.flatMap((file) =>
    findDisallowedModelLiterals(readFileSync(root + file, "utf8")).map((lit) => `${file}: ${lit}`))
  assert.deepEqual(literals, [])
  const readers = files.filter((file) => MODEL_READER_PATTERN.test(readFileSync(root + file, "utf8"))).sort()
  assert.deepEqual(readers, [
    "README.md",
    "builtins/bake-off.workflow.js",
    "builtins/cross-family-review.workflow.js",
    "builtins/fanout-audit.workflow.js",
    "builtins/finder-verifier.workflow.js",
    "builtins/multi-provider-review.workflow.js",
    "builtins/premise-check.workflow.js",
    "builtins/provider-debate.workflow.js",
    "builtins/second-opinion.workflow.js",
    "examples/explore-codebase.workflow.js",
    "examples/parity-audit.workflow.js",
    "skill/references/providers.md",
  ], "every file that pins a model must read it from `models`")
})

test("literal pin guards catch future generations, muse-spark, and bare Claude aliases while allowing exemptions", () => {
  assert.deepEqual(
    findDisallowedModelLiterals([
      `model: "gemini-5-neon"`,
      `model: "muse-spark-1.4"`,
      `model: "opus"`,
      `model: 'sonnet'`,
      `--model haiku`,
      `--model=fable`,
    ].join("\n")),
    ["gemini-5-neon", "muse-spark-1.4", "opus", "sonnet", "haiku", "fable"],
  )
  assert.deepEqual(
    findDisallowedModelLiterals([
      `model: "openrouter/anthropic/claude-sonnet-4.5"`,
      `~/.gemini-profiles/secondary --gemini-dir /tmp/gemini-dirs-v1/default`,
      `muse-hub pnpm verify:muse-smoke`,
      `--model models.opus`,
    ].join("\n")),
    [],
  )
})

test("the ambient `models` declaration names exactly the families in src/dsl/models.ts", () => {
  const ambient = readFileSync(root + "src/dsl/ambient.d.ts", "utf8")
  const decl = /const models: \{([^}]*)\}/.exec(ambient)
  assert.ok(decl, "ambient.d.ts must declare the injected models global")
  const declared = [...decl[1]!.matchAll(/readonly (\w+): string/g)].map((m) => m[1]).sort()
  assert.deepEqual(declared, Object.keys(MODELS).sort())
})

test("runInSandbox supplies the canonical models when an embedder's globals omit them", async () => {
  const body = parseWorkflow(
    `export const meta = { name: "n", description: "d" }\nreturn JSON.stringify({ opus: models.opus, ember: models.museEmber, neon: models.geminiNeon })\n`,
  ).body
  const globals = {} as WorkflowGlobals // a pre-`models` embedder's globals object
  assert.deepEqual(JSON.parse((await runInSandbox({ body, filename: "wf.js", globals })) as string), {
    opus: MODELS.opus,
    ember: MODELS.museEmber,
    neon: MODELS.geminiNeon,
  })
  assert.equal(Object.getPrototypeOf(MODELS), null, "the shared map must not carry a mutable host prototype")
})

test("a workflow body reads the injected models and cannot change them", async () => {
  const body = parseWorkflow(
    `export const meta = { name: "n", description: "d" }\n` +
      `let threw = false\ntry { models.astra = "other" } catch { threw = true }\nreturn { astra: models.astra, threw }\n`,
  ).body
  const globals = { models: MODELS } as WorkflowGlobals
  const out = (await runInSandbox({ body, filename: "wf.js", globals })) as { astra: string; threw: boolean }
  assert.equal(out.astra, MODELS.astra)
  assert.equal(out.threw, true)
})
