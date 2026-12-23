import assert from "node:assert/strict"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { GeminiBrowserDriver } from "../lib/browser-driver.mjs"
import { submitTextAttachment } from "../lib/text-attachment.mjs"
import { executeProtocolRequest, parseChatRequest } from "../lib/translator.mjs"

const prompt = "  begin\r\n" + "文本🙂".repeat(7000) + "\nend  "
const url = "https://gemini.google.com/app?hl=en"

function mockPage() {
  const state = { changes: 0, clicks: 0, payloads: 0, location: { href: url } }
  const editor = {
    textContent: "", classList: { remove() {} },
    replaceChildren(line) { this.textContent = line.textContent },
    dispatchEvent() { state.onType?.() },
  }
  const input = {
    accept: ".pdf, .txt", files: [], matches: () => false,
    dispatchEvent(event) {
      assert.equal(event.type, "change")
      state.changes++
      state.filename = this.files[0].name
      state.onSelect?.()
    },
  }
  const preview = { querySelector: () => ({ getAttribute: () => "label" }) }
  const button = { getClientRects: () => [{}], matches: () => false, click() { state.clicks++ } }
  const area = {
    querySelector: selector => selector.includes("upload-error") && state.error,
    querySelectorAll(selector) {
      if (selector.startsWith(".ql-editor")) return [editor]
      if (selector.startsWith("images-files-uploader")) return [input]
      if (selector.startsWith(".send-button")) return [button]
      if (selector === "uploader-file-preview") return state.filename ? [preview] : []
      throw new Error("Unknown selector")
    },
  }
  const document = {
    querySelector: () => null,
    querySelectorAll: selector => selector === "input-area-v2" ? [area] : [],
    getElementById: () => ({ textContent: state.filename }),
    createElement: () => ({}),
  }
  class DataTransfer {
    files = []
    items = { add: file => this.files.push(file) }
  }
  return Object.assign(state, {
    input, editor,
    evaluate(script) {
      if (script.includes(JSON.stringify(prompt))) state.payloads++
      return runInNewContext(script, { document, location: state.location, File, DataTransfer, TextEncoder, Event, InputEvent: Event })
    },
  })
}

test("Direct DOM uploads the full UTF-8 bytes once, polls and closes only its own background tab", async t => {
  const page = mockPage()
  const targets = []
  class MockSocket extends EventTarget {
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
      if (method.startsWith("Target.")) {
        targets.push([method, params])
        result = { targetId: "fresh" }
      } else if (method === "Runtime.evaluate") {
        const script = params.expression
        let value
        if (script.includes("function attachmentStep")) value = page.evaluate(script)
        else if (script.includes("isGemini")) value = { isGemini: true, hasInput: true, url }
        else if (script.includes("rateLimited")) value = { responseCount: page.clicks, latestText: "ok" }
        else throw new Error("Unexpected submission")
        result = { result: { value } }
      }
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }))
    }
  }
  const original = globalThis.WebSocket
  const flag = process.env.GEMINI_DOM_TXT_UPLOAD
  t.after(() => {
    globalThis.WebSocket = original
    if (flag === undefined) delete process.env.GEMINI_DOM_TXT_UPLOAD
    else process.env.GEMINI_DOM_TXT_UPLOAD = flag
  })
  globalThis.WebSocket = MockSocket
  const driver = new GeminiBrowserDriver()
  driver.ensureBrowserRunning = async () => {}
  const warn = t.mock.method(console, "warn", () => {})
  const close = t.mock.method(globalThis, "fetch", async () => new Response("Target is closing"))
  driver._cdpBaseUrl = () => "http://mock.invalid"
  // Both close transports acknowledge the request but the temporary tab persists.
  driver._fetchJson = async path => path.endsWith("/json/list") ? driver._listTargets() : { webSocketDebuggerUrl: "mock" }
  driver._listTargets = async () => [{ id: "fresh", url, webSocketDebuggerUrl: "mock" }]
  driver._findOrOpenGeminiTarget = async () => { throw new Error("original path") }
  delete process.env.GEMINI_DOM_TXT_UPLOAD
  await assert.rejects(driver.runPrompt(prompt), /original path/)
  process.env.GEMINI_DOM_TXT_UPLOAD = "1"
  await assert.rejects(driver.runPrompt("x".repeat(24_000)), /original path/)
  for (const mode of ["mcp", "auto"]) await assert.rejects(driver.runPrompt(prompt, { mode }), /original path/)
  const result = await driver.runPrompt(prompt, { mode: "dom", domPromptText: "short", timeoutMs: 6000 })
  assert.deepEqual({ text: result.text, transport: result.transport }, { text: "ok", transport: "dom" })
  assert.equal(close.mock.callCount(), 1)
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments.join(" "), /fresh/)
  assert.deepEqual(targets, [["Target.createTarget", { url, background: true }], ["Target.closeTarget", { targetId: "fresh" }]])
  assert.deepEqual([page.payloads, page.changes, page.clicks], [1, 1, 1])
  const [file] = page.input.files
  assert.equal(file.type, "text/plain")
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(prompt, "utf8"))
  assert.ok(page.editor.textContent.includes(file.name) && page.editor.textContent.length < 300)

  page.location.href += "#changed"
  await assert.rejects(driver.runPrompt(prompt), /could not be confirmed/)
  assert.equal(targets.length, 4)
  assert.equal(targets.at(-1)[0], "Target.closeTarget")
  assert.deepEqual([page.payloads, page.changes, page.clicks], [1, 1, 1])
})

test("rejects invalid Unicode, dirty drafts and unsupported inputs before selection", async () => {
  const page = mockPage()
  await assert.rejects(submitTextAttachment(page, "\ud800"))
  page.editor.textContent = "draft"
  await assert.rejects(submitTextAttachment(page, prompt))
  page.editor.textContent = ""
  page.input.accept = ".pdf"
  await assert.rejects(submitTextAttachment(page, prompt))
  assert.deepEqual([page.payloads, page.changes, page.clicks], [0, 0, 0])
})

test("stops on upload error, cancellation or a replaced preview before click", async () => {
  for (const failure of ["error", "abort", "replace"]) {
    const page = mockPage()
    const controller = new AbortController()
    page.onSelect = () => {
      if (failure === "error") page.error = true
      if (failure === "abort") controller.abort()
    }
    page.onType = () => { page.filename = "other.txt" }
    await assert.rejects(submitTextAttachment(page, prompt, controller.signal), { httpStatus: failure === "abort" ? 499 : 502 })
    assert.deepEqual([page.changes, page.clicks], [1, 0])
  }
})

test("a missing preview times out without sending or uploading again", async t => {
  const page = mockPage()
  let now = 0
  t.mock.method(Date, "now", () => now)
  const evaluate = page.evaluate
  page.evaluate = script => {
    const result = evaluate(script)
    if (result === "wait") now += 91_000
    return result
  }
  page.onSelect = () => { page.filename = null }
  await assert.rejects(submitTextAttachment(page, prompt), { httpStatus: 502 })
  assert.deepEqual([page.payloads, page.changes, page.clicks], [1, 1, 0])
})

test("a lost click acknowledgment is redacted and never retried", async () => {
  const page = mockPage()
  const evaluate = page.evaluate
  page.evaluate = script => {
    const result = evaluate(script)
    if (page.clicks) throw new Error(prompt)
    return result
  }
  await assert.rejects(submitTextAttachment(page, prompt), err => err.httpStatus === 502 && !err.message.includes("begin"))
  assert.deepEqual([page.payloads, page.changes, page.clicks], [1, 1, 1])
})

for (const stream of [false, true]) {
  test(`malformed tool output never causes an attachment follow-up (stream=${stream})`, async t => {
    const flag = process.env.GEMINI_DOM_TXT_UPLOAD
    t.after(() => {
      if (flag === undefined) delete process.env.GEMINI_DOM_TXT_UPLOAD
      else process.env.GEMINI_DOM_TXT_UPLOAD = flag
    })
    process.env.GEMINI_DOM_TXT_UPLOAD = "1"
    const parsed = parseChatRequest({ stream, messages: [{ role: "user", content: prompt }],
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
    })
    let calls = 0
    const response = await executeProtocolRequest(parsed, { async runPrompt(_text, options) {
      calls++
      assert.equal(options.freshChat, true)
      return { text: '<client_tool_call id="bad" name="ping">{broken</client_tool_call>' }
    } }, { mode: "dom" })
    assert.match(await response.text(), /malformed/i)
    assert.equal(calls, 1)
  })
}
