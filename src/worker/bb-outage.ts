// A BB server restart cuts every machine off for a short time. In that window `bb` fails although
// nothing is wrong with the account, the machine or the request, so a run asks again for a while.

import { setTimeout as delay } from "node:timers/promises"
import { AgentInterrupted } from "./index.js"

/** The restart of 2026-12-23 00:27Z cut machines off for 19 to 29 s. Kept under the sign-in check's 3-minute limit. */
export const BB_OUTAGE_WAIT_MS = 120_000
const POLL_MS = 2_000

/**
 * BB's --json error codes for it. `unknown_command` is one: while BB's machine proxy has no server
 * behind it, `bb` cannot read the list of plugin commands and calls each of them unknown.
 */
const OUTAGE_CODES = new Set(["server_unreachable", "host_unavailable", "host_disconnected", "http_502", "http_503", "http_504", "unknown_command"])
/** For answers without a code: a plugin command's failure is only text, and a refused connection has the code "error". */
const OUTAGE_TEXT = /\bmachine is disconnected\b|\bis disconnected in BB\b|\bCannot connect to BB server\b|\bbb server at \S+ did not answer\b|\bHTTP 50[234]\b/i

/** Whether a failed `bb` call says that BB, or its connection to the machine, is down. */
export function isBbOutage(stdout: string | undefined, stderr: string | undefined): boolean {
  try {
    const code = (JSON.parse(stdout ?? "") as { error?: { code?: unknown } } | null)?.error?.code
    if (typeof code === "string" && OUTAGE_CODES.has(code)) return true
  } catch {
    // no JSON: the text decides
  }
  return OUTAGE_TEXT.test(stderr ?? "")
}

/** One `bb` call that failed on an outage; the message is BB's answer. */
export class BbOutage extends Error {}

/** Run `call` again while it throws BbOutage, for up to `waitMs` from the first one; then the BbOutage says how long it lasted. */
export async function throughBbOutage<T>(call: () => Promise<T>, signal: AbortSignal, waitMs = BB_OUTAGE_WAIT_MS): Promise<T> {
  let since: number | undefined
  for (;;) {
    try {
      return await call()
    } catch (err) {
      if (!(err instanceof BbOutage)) throw err
      since ??= Date.now()
      if (Date.now() + POLL_MS > since + waitMs) throw new BbOutage(`BB or its connection to the machine was down for ${Math.round(waitMs / 1000)} s; its last answer: ${err.message}`)
    }
    await delay(POLL_MS, undefined, { signal }).catch(() => { throw new AgentInterrupted() })
  }
}
