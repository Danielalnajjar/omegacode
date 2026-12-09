// src/dsl/models.ts owns the current model id of each family; shipped workflows and the skill read
// it through the injected `models` global. A model move edits that file and the one literal guard
// per family below, nothing else (see environment-configuration docs/model-pins.md).

import { strict as assert } from "node:assert"
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { MODELS } from "../src/dsl/models.ts"
import { parseWorkflow, runInSandbox } from "../src/runtime/sandbox.ts"
import type { WorkflowGlobals } from "../src/dsl/types.ts"

const root = fileURLToPath(new URL("..", import.meta.url))

test("MODELS pins every routing family id across all providers", () => {
  assert.deepEqual(
    { ...MODELS },
    {
      sol: "gpt-6.2-sol",
      astra: "gpt-6.2-astra",
      terra: "gpt-6.1-terra",
      luna: "gpt-6-luna",
      opus: "claude-opus-5-5",
      fable: "claude-fable-5-2",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-5-5",
      grok: "grok-4.7",
      grokBuildFast: "grok-4.7-build-fast",
      museEmber: "muse-ember-1.1",
      museWonderFull: "muse-wonder-full-1.0",
      museWonderFullContributor: "muse-wonder-full-1.0-contributor",
      geminiNeon: "gemini-4-neon",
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
    "README.md",
  ]
  const pinPattern = /\b(gpt-\d[\w.-]*|(?<!\/)claude-(?:opus|fable|sonnet|haiku)-\d[\w-]*|grok-\d[\w.-]*|muse-(?:ember|wonder-full)-\d[\w.-]*|gemini-(?:4-|pro-orchestrator-)[\w.-]*)/g
  const literals = files.flatMap((file) =>
    [...readFileSync(root + file, "utf8").matchAll(pinPattern)].map((m) => `${file}: ${m[1]}`))
  assert.deepEqual(literals, [])
  const readers = files.filter((file) => /\bmodels\.(sol|astra|terra|luna|opus|fable|sonnet|haiku|grok|grokBuildFast|museEmber|museWonderFull|museWonderFullContributor|geminiNeon|geminiHydrogen|geminiCarbon|geminiOrchestratorNeon)\b/.test(readFileSync(root + file, "utf8"))).sort()
  assert.deepEqual(readers, [
    "README.md",
    "builtins/bake-off.workflow.js",
    "builtins/multi-provider-review.workflow.js",
    "builtins/provider-debate.workflow.js",
    "builtins/second-opinion.workflow.js",
    "examples/explore-codebase.workflow.js",
    "examples/parity-audit.workflow.js",
    "skill/SKILL.md",
  ], "every file that pins a model must read it from `models`")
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
      `let threw = false\ntry { models.sol = "other" } catch { threw = true }\nreturn { sol: models.sol, threw }\n`,
  ).body
  const globals = { models: MODELS } as WorkflowGlobals
  const out = (await runInSandbox({ body, filename: "wf.js", globals })) as { sol: string; threw: boolean }
  assert.equal(out.sol, MODELS.sol)
  assert.equal(out.threw, true)
})
