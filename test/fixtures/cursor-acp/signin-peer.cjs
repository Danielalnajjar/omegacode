// The Cursor ACP fixture's answer to OmegaCode's sign-in check, which runs in a scratch directory
// with no scenario file: accept the session and reply OK with the completion marker. Records nothing.
const readline = require("node:readline")

const sessionId = `signin-${process.pid}`
let mode = "agent"
let model = "other-model"
let effort = "high"
const choices = (...values) => values.map(value => ({ value, name: value }))
const select = (id, category, currentValue, options) => ({ id, name: id, category, type: "select", currentValue, options })
const configOptions = () => [
  select("mode", "mode", mode, choices("agent", "ask", "plan")),
  select("model", "model", model, choices("other-model", "grok-4.7")),
  select("reasoning", "thought_level", effort, choices("medium", "high")),
]
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  const reply = value => send({ id, result: value })
  switch (method) {
    case "initialize":
      return reply({ protocolVersion: 1 })
    case "session/new":
      return reply({ sessionId, configOptions: configOptions() })
    case "session/set_config_option":
      if (params.configId === "mode") mode = params.value
      else if (params.configId === "model") model = params.value
      else if (params.configId === "reasoning") effort = params.value
      return reply({ configOptions: configOptions() })
    case "session/prompt": {
      const marker = params.prompt[0].text.split("\n").at(-1)
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `OK\n${marker}` } } } })
      return reply({ stopReason: "end_turn" })
    }
    default:
      if (id !== undefined && method) return reply({})
  }
})
