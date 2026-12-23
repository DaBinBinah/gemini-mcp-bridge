import assert from "node:assert/strict"
import test from "node:test"
import { GeminiBrowserDriver } from "../lib/browser-driver.mjs"

for (const scenario of ["normal", "disconnect", "disconnect after close", "false success", "delayed", "borrowed"]) {
  test(`temporary tab cleanup: ${scenario}`, async t => {
    const driver = new GeminiBrowserDriver()
    const base = "http://original.invalid/cdp"
    const url = "https://gemini.google.com/app"
    const tabs = new Set(["other"])
    const closes = []
    const requests = []
    const warn = t.mock.method(console, "warn", () => {})
    driver.ensureBrowserRunning = async () => {}
    driver._cdpBaseUrl = () => base
    driver._findOrOpenGeminiTarget = async () => ({ id: "other", url })
    driver._listTargets = async () => {
      driver._cdpBaseUrl = () => "http://changed.invalid"
      return [...tabs].map(id => ({ id, url }))
    }
    t.mock.method(globalThis, "fetch", async input => {
      if (input === `${base}/json/version`) return Response.json({ webSocketDebuggerUrl: "mock" })
      requests.push(input)
      if (input === `${base}/json/close/fresh`) {
        if (scenario !== "delayed") tabs.delete("fresh")
        return new Response("Target is closing")
      }
      const snapshot = [...tabs].map(id => ({ id, url }))
      if (scenario === "delayed" && requests.length === 3) tabs.delete("fresh")
      return Response.json(snapshot)
    })
    const original = globalThis.WebSocket
    t.after(() => { globalThis.WebSocket = original })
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
        if (method === "Target.createTarget") tabs.add("fresh")
        else {
          closes.push([method, params.targetId])
          if (scenario === "normal" || scenario === "disconnect after close") tabs.delete(params.targetId)
          if (scenario.startsWith("disconnect")) return this.dispatchEvent(new Event("close"))
        }
        const result = method === "Target.createTarget" ? { targetId: "fresh" } : { success: true }
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }))
      }
    }
    // No page socket: exercise finally while preserving the original prompt error.
    const freshChat = scenario !== "borrowed"
    await assert.rejects(driver.runPrompt("test", { freshChat }), /No Gemini Web tab/)
    assert.deepEqual(closes, freshChat ? [["Target.closeTarget", "fresh"]] : [])
    const list = `${base}/json/list`
    const expected = freshChat ? [list] : []
    if (["disconnect", "false success", "delayed"].includes(scenario)) expected.push(`${base}/json/close/fresh`, list)
    if (scenario === "delayed") expected.push(list)
    assert.deepEqual(requests, expected)
    assert.deepEqual([...tabs], ["other"])
    assert.equal(warn.mock.callCount(), 0)
    assert.equal(driver.activeRequests, 0)
  })
}
