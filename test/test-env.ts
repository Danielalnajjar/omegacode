import type { TestContext } from "node:test"

/** Replace (never merge) the environment with explicitly named test values. */
export function setTestEnv(t: TestContext, env: NodeJS.ProcessEnv): void {
  const previous = { ...process.env }
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      delete process.env[key]
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value !== undefined) process.env[key] = value
    }
  })
  for (const key of Object.keys(process.env)) {
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value
  }
}
