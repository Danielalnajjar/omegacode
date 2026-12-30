import assert from "node:assert/strict"
import { test } from "node:test"
import { HELPER_MIB, MemoryLedger } from "../src/runtime/memory-ledger.ts"
import { AgentInterrupted } from "../src/worker/index.ts"

const yes = { admitted: true, reason: null, retryAfterMs: null }
const short = { admitted: false, reason: "1.0 GiB available", retryAfterMs: 5 }

/** A ledger whose answers come from `answers` by command, the last one repeating. */
function build(answers: Record<string, unknown[]>) {
  const calls: string[][] = []
  const warnings: string[] = []
  const ledger = new MemoryLedger("host_x", (message) => warnings.push(message), async (args) => {
    calls.push(args)
    const queue = answers[args[0]!] ?? [{ ok: true }]
    const answer = queue.length > 1 ? queue.shift() : queue[0]
    if (answer instanceof Error) throw answer
    return answer
  })
  const waits: string[] = []
  const ac = new AbortController()
  const book = () => ledger.book({ id: "op1", stage: "s", provider: "codex", signal: ac.signal, onWait: (reason) => waits.push(reason) })
  return { ledger, calls, warnings, waits, ac, book, commands: () => calls.map((args) => args[0]) }
}
/** Lets the heartbeat of a `bind` go out before the helper ends. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 10))
const option = (args: string[], name: string) => args[args.indexOf(name) + 1]

test("a helper waits only while memory is short, is bound to its process and released once", async () => {
  const b = build({ claim: [short, short, yes] })
  const booking = await b.book()
  assert.deepEqual(b.waits, ["1.0 GiB available"])
  assert.equal(b.calls.length, 3)
  assert.equal(option(b.calls[0]!, "--gib"), (HELPER_MIB.codex / 1024).toFixed(3))
  assert.equal(b.calls[0]!.includes("--pid"), false)
  booking!.bind(4242)
  await settled()
  await booking!.release()
  await b.ledger.close()
  assert.deepEqual(b.commands(), ["claim", "claim", "claim", "heartbeat", "release"])
  assert.equal(option(b.calls[3]!, "--pid"), "4242")
})

test("a booking dropped between two processes of a helper is made again with the new process", async () => {
  const b = build({ claim: [yes], heartbeat: [{ ok: false }] })
  const booking = await b.book()
  booking!.bind(7)
  await settled()
  await b.ledger.close()
  assert.deepEqual(b.commands(), ["claim", "heartbeat", "claim", "release"])
  assert.equal(option(b.calls[2]!, "--pid"), "7")
  booking!.bind(8)
  await settled()
  assert.equal(b.calls.length, 4)
})

test("a ledger that does not answer leaves the helper unbooked and says so once", async () => {
  const b = build({ claim: [new Error("unknown command\nusage")] })
  assert.equal(await b.book(), undefined)
  assert.equal(await b.book(), undefined)
  assert.equal(b.warnings.length, 1)
  assert.match(b.warnings[0]!, /unknown command$/)
  await b.ledger.close()
})

test("a machine that takes no work refuses the helper, and an ended run stops its wait", async () => {
  const refused = build({ claim: [{ admitted: false, reason: "host_disabled: x takes no work", retryAfterMs: null }] })
  await assert.rejects(refused.book(), { code: "host_refused" })
  await refused.ledger.close()
  const b = build({ claim: [{ ...short, retryAfterMs: 60_000 }] })
  const waiting = b.book()
  setTimeout(() => b.ac.abort(), 10)
  await assert.rejects(waiting, AgentInterrupted)
  await b.ledger.close()
})

test("waiting helpers do not hold back the renewal of running ones, and all stop with the run", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const b = build({ claim: [yes, { ...short, retryAfterMs: 60_000 }] })
  await b.book()
  const waiting = Array.from({ length: 12 }, () => assert.rejects(b.book(), AgentInterrupted))
  await settled()
  t.mock.timers.tick(2 * 60_000)
  await settled()
  assert.equal(b.commands().filter((command) => command === "heartbeat").length, 1)
  b.ac.abort()
  await Promise.all(waiting)
  await b.ledger.close()
})
