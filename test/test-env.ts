import type { TestContext } from "node:test"

const TEST_ENV_BASELINES = new WeakMap<TestContext, Record<string, string | undefined>>()

/** Replace (never merge) the environment with explicitly named test values. */
export function setTestEnv(t: TestContext, env: NodeJS.ProcessEnv): void {
  if (!TEST_ENV_BASELINES.has(t)) {
    const previous = { ...process.env }
    TEST_ENV_BASELINES.set(t, previous)
    t.after(() => {
      for (const key of Object.keys(process.env)) {
        delete process.env[key]
      }
      for (const [key, value] of Object.entries(previous)) {
        if (value !== undefined) process.env[key] = value
      }
    })
  }
  for (const key of Object.keys(process.env)) {
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value
  }
}
