import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { GeminiBrowserDriver } from "../lib/browser-driver.mjs"
import { executeProtocolRequest, parseChatRequest } from "../lib/translator.mjs"

const hint = "Preparing your answer"
const answer = "Finished lookup"

function setup(t, duringPoll = () => {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
  let deliver
  const outbox = new Promise(resolve => { deliver = resolve })
  const cleanup = t.mock.fn()
  const driver = new GeminiBrowserDriver({
    mcpServer: { listening: true, createTask: () => ({ taskId: "t_12345678", waitForOutbox: () => outbox, cleanup }) },
    tunnel: { getStatus: () => ({ running: true }) },
  })
  driver.ensureBrowserRunning = async () => {}
  driver._findOrOpenGeminiTarget = async () => ({ webSocketDebuggerUrl: "mock" })
  driver._selectModelIfNeeded = async () => ({ alreadySelected: true })
  const original = globalThis.WebSocket
  t.after(() => { globalThis.WebSocket = original })
  let polls = 0
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event("open")))
    }
    close() {}
    send(message) {
      const { id, method, params } = JSON.parse(message)
      let result = {}
      if (method === "Runtime.evaluate") {
        const script = params.expression
        let value = { ok: true }
        if (script.includes("isGemini")) value = { isGemini: true, hasInput: true, isDevMode: true }
        else if (script === "location.href") value = "https://gemini.google.com/app/abcdef"
        else if (script.includes("rateLimited")) {
          if (polls++ === 0) value = { responseCount: 0 }
          else {
            duringPoll(polls - 1, deliver)
            value = { responseCount: 1, latestText: hint, generating: false }
          }
        }
        result = { result: { value } }
      }
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }))
    }
  }
  async function advance(ticks) {
    await setImmediate()
    for (let i = 0; i < ticks; i++) {
      t.mock.timers.tick(600)
      await setImmediate()
    }
  }
  return { driver, deliver, advance, cleanup }
}

test("auto MCP with client tools waits past six stable seconds for the outbox", async t => {
  const { driver, deliver, advance, cleanup } = setup(t)
  const request = parseChatRequest({
    model: "gemini-web-auto", messages: [{ role: "user", content: "lookup" }],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  })
  const pending = executeProtocolRequest(request, driver, { mode: "auto" })
  await advance(12)
  assert.equal(cleanup.mock.callCount(), 0)
  deliver(answer)
  await advance(1)
  const response = await pending
  assert.equal((await response.json()).choices[0].message.content, answer)
  assert.equal(cleanup.mock.callCount(), 1)
})

test("outbox arriving during the fallback poll wins before any DOM delta", async t => {
  const { driver, advance } = setup(t, (tick, deliver) => {
    if (tick === 11) deliver(answer)
  })
  const deltas = []
  const pending = driver.runPrompt("lookup", { mode: "mcp", onDelta: text => deltas.push(text) })
  await advance(11)
  assert.equal((await pending).transport, "mcp")
  assert.deepEqual(deltas, [answer])
})

test("MCP with client tools times out without emitting the stable hint", async t => {
  const { driver, advance, cleanup } = setup(t)
  const deltas = []
  const pending = driver.runPrompt("lookup", {
    mode: "mcp", hasClientTools: true, timeoutMs: 7800, onDelta: text => deltas.push(text),
  })
  const timedOut = assert.rejects(pending, { code: "timeout" })
  await advance(13)
  await timedOut
  assert.deepEqual(deltas, [])
  assert.equal(cleanup.mock.callCount(), 1)
})

for (const [mode, hasClientTools, ticks, transport] of [
  ["mcp", false, 11, "mcp-dom-fallback"],
  ["dom", false, 6, "dom"],
  ["dom", true, 6, "dom"],
]) {
  test(`${transport} keeps its delivery timing (client tools: ${hasClientTools})`, async t => {
    const { driver, advance } = setup(t)
    const deltas = []
    const pending = driver.runPrompt("lookup", { mode, hasClientTools, onDelta: text => deltas.push(text) })
    await advance(1)
    assert.deepEqual(deltas, mode === "dom" ? [hint] : [])
    await advance(ticks - 1)
    assert.equal((await pending).transport, transport)
    assert.deepEqual(deltas, [hint])
  })
}
