// Turning a finished answer into the call's schema, for the workers that do it in a turn of its own.

import { addUsage, type AgentSpec, type AgentUsage, type JSONSchema } from "../dsl/types.js"
import { AgentError } from "./index.js"

/** The prompt for a session that does not hold the answer. */
export function conversionPrompt(answer: string, rejected: NonNullable<AgentSpec["conversion"]>["rejected"], schema: JSONSchema): string {
  return (
    `Earlier you produced this answer:\n\n${answer}\n\n` +
    (rejected ? `It was converted to JSON before, and that JSON was refused (${rejected.problem}):\n\n${rejected.text}\n\n` : "") +
    "Return that answer as a single JSON value that conforms to the following JSON Schema. " +
    "Take every value from it and invent nothing. " +
    "Output ONLY the JSON — no prose, no explanation, no code fences. Do not call tools.\n\nSchema:\n" +
    JSON.stringify(schema)
  )
}

/** A failed conversion still bills the working turn before it. */
export function withWorkingUsage(err: unknown, working: AgentUsage): unknown {
  if (!(err instanceof AgentError)) return err
  return new AgentError({
    provider: err.provider,
    code: err.code,
    message: err.message,
    retryable: err.retryable,
    accountLimit: err.accountLimit,
    usage: err.usage ? addUsage(working, err.usage) : working,
    cause: err.cause,
  })
}
