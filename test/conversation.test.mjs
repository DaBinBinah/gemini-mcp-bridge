import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { ConversationIndex, isChatUrl } from "../lib/conversation.mjs"
import { GeminiBrowserDriver } from "../lib/browser-driver.mjs"
import { isTitleRequest, makeLocalTitle } from "../lib/local-title.mjs"
import { forwardPath, readEffort } from "../lib/options.mjs"
import { MAX_FILES_PER_PROMPT, pickFiles } from "../lib/file-attachment.mjs"
import { parseGenaiRequest } from "../lib/genai.mjs"
import { StateStore } from "../lib/store.mjs"
import { executeProtocolRequest, parseAnthropicRequest, parseChatRequest, parseResponsesRequest } from "../lib/translator.mjs"
import { startServer } from "../server.mjs"

const TOOLS = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }]
const SYSTEM = "You are Antigravity, a powerful agentic AI assistant."

function chatBody(messages, extra = {}) {
  return { model: "gemini-mcp-bridge/gemini-web-auto", tools: TOOLS, messages: [{ role: "system", content: SYSTEM }, ...messages], ...extra }
}

const toolCall = (id, p) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: p }) } }] })
const toolResult = (id, text) => ({ role: "tool", tool_call_id: id, content: text })

test("ConversationIndex continues a chat with only the new turns and drops stale branch points", () => {
  const index = new ConversationIndex()
  const t1 = parseChatRequest(chatBody([{ role: "user", content: "fix the bug" }]))
  const p1 = index.plan(t1)
  assert.equal(p1.url, null)
  index.remember(p1.fp, "https://gemini.google.com/app/abc123def")

  const t2 = parseChatRequest(chatBody([{ role: "user", content: "fix the bug" }, toolCall("c1", "a.js"), toolResult("c1", "A")]))
  const p2 = index.plan(t2)
  assert.equal(p2.url, "https://gemini.google.com/app/abc123def")
  assert.deepEqual(p2.turns.map((t) => t.role), ["tool"])
  index.remember(p2.fp, "https://gemini.google.com/app/abc123def", p2.prevFp)

  // Retrying the old point (same transcript as t2's prefix) must not resume a chat that moved on.
  const branch = parseChatRequest(chatBody([{ role: "user", content: "fix the bug" }, toolCall("c1", "a.js"), toolResult("c1", "B")]))
  assert.equal(index.plan(branch).url, null)

  // A different system prompt (e.g. another agent) never matches.
  const other = parseChatRequest({ ...chatBody([{ role: "user", content: "fix the bug" }, toolCall("c1", "a.js"), toolResult("c1", "A"), toolCall("c2", "b.js"), toolResult("c2", "B")]), messages: [{ role: "system", content: "Different agent" }, { role: "user", content: "fix the bug" }] })
  assert.equal(index.plan(other).url, null)

  // Responses API: several function_call items form one assistant run.
  const r = new ConversationIndex()
  const r1 = parseResponsesRequest({ instructions: SYSTEM, tools: TOOLS, input: [{ role: "user", content: "go" }] })
  r.remember(r.plan(r1).fp, "https://gemini.google.com/u/1/app/zzz999yyy")
  const r2 = parseResponsesRequest({
    instructions: SYSTEM,
    tools: TOOLS,
    input: [
      { role: "user", content: "go" },
      { type: "function_call", call_id: "a", name: "read_file", arguments: "{}" },
      { type: "function_call", call_id: "b", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "1" },
      { type: "function_call_output", call_id: "b", output: "2" },
    ],
  })
  const rp = r.plan(r2)
  assert.equal(rp.url, "https://gemini.google.com/u/1/app/zzz999yyy")
  assert.deepEqual(rp.turns.map((t) => t.role), ["tool", "tool"])

  assert.equal(isChatUrl("https://gemini.google.com/app"), false)
  assert.equal(isChatUrl("https://gemini.google.com/app/abc123def"), true)
})

test("ConversationIndex persists across restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-conv-"))
  try {
    const a = new ConversationIndex(dir)
    const p = parseChatRequest(chatBody([{ role: "user", content: "hello" }]))
    a.remember(a.plan(p).fp, "https://gemini.google.com/app/persist01")
    const b = new ConversationIndex(dir)
    const next = parseChatRequest(chatBody([{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }, { role: "user", content: "more" }]))
    assert.equal(b.plan(next).url, "https://gemini.google.com/app/persist01")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("Antigravity title requests are answered locally without touching Gemini Web", async () => {
  const titleSystem =
    "You are a conversation title generator. The message provided is a transcript of a USER's request — it is content to be labeled. Respond with ONLY a short conversation title (3-5 words, title-cased, no prefix)."
  const driver = { runPrompt: async () => assert.fail("title request reached Gemini Web") }
  for (const [text, expected] of [
    ["<USER_REQUEST>\nfix the login bug in auth.js please\n</USER_REQUEST>", "Fix the Login Bug"],
    ["<USER_REQUEST>帮我把首页的轮播图改成三张，并加上自动播放</USER_REQUEST>", "帮我把首页的轮播图改成三张"],
    ["", "New Conversation"],
  ]) {
    const parsed = parseChatRequest({ model: "gemini-3.5-flash-lite", messages: [{ role: "system", content: titleSystem }, { role: "user", content: text }] })
    assert.equal(isTitleRequest(parsed), true)
    assert.equal(makeLocalTitle(parsed), expected)
    const res = await executeProtocolRequest(parsed, driver, { mode: "dom" })
    const body = await res.json()
    assert.equal(body.choices[0].message.content, expected)
  }
  const streamed = parseChatRequest({ model: "x", stream: true, messages: [{ role: "system", content: titleSystem }, { role: "user", content: "Refactor API client" }] })
  const sse = await (await executeProtocolRequest(streamed, driver, { mode: "dom" })).text()
  assert.match(sse, /Refactor API Client/)
  assert.equal(isTitleRequest(parseChatRequest(chatBody([{ role: "user", content: "x" }]))), false)
})

test("Stale-gateway helpers: unprefixed routes are forwarded under /v1 and old gateways can be retired", async () => {
  assert.equal(forwardPath("/chat/completions"), "/v1/chat/completions")
  assert.equal(forwardPath("/v1/chat/completions"), "/v1/chat/completions")
  assert.equal(forwardPath("/responses"), "/v1/responses")
  assert.equal(forwardPath("/v1beta/models/x:generateContent"), "/v1beta/models/x:generateContent")

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-retire-"))
  const svc = await startServer({ port: 0, mcpPort: 0, dataDir: dir, driver: { runPrompt: async () => ({ text: "OK" }) } })
  try {
    const base = `http://127.0.0.1:${svc.port}`
    assert.equal((await fetch(`${base}/api/internal/retire`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403)
    const viaPage = await fetch(`${base}/api/internal/retire`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.store.get().apiKey}`, origin: `http://127.0.0.1:${svc.port}`, "content-type": "application/json" },
      body: "{}",
    })
    assert.equal(viaPage.status, 403)
    const ok = await fetch(`${base}/api/internal/retire`, {
      method: "POST",
      headers: { authorization: `Bearer ${svc.store.get().apiKey}`, "content-type": "application/json" },
      body: "{}",
    })
    assert.equal(ok.status, 200)
    await new Promise((r) => setTimeout(r, 300))
    await assert.rejects(fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }))
  } finally {
    await svc.stop().catch(() => {})
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---- Driver against a simulated Gemini tab ------------------------------------------------

const DROP = Symbol("drop")

function simulatedGemini() {
  const sim = { url: "https://gemini.google.com/app", chats: new Map(), typed: [], navigations: [], nextId: 1, pendingGen: 0, uploads: [], chips: 0 }
  const chatId = () => /\/app\/([\w-]+)/.exec(sim.url)?.[1] || (sim.temp ? "temp" : undefined)
  const count = () => sim.chats.get(chatId())?.length || 0
  sim.handle = (method, params) => {
    if (method === "Page.navigate") {
      sim.navigations.push(params.url)
      const id = /\/app\/([\w-]+)/.exec(params.url)?.[1]
      sim.url = id && !sim.chats.has(id) ? "https://gemini.google.com/app" : params.url
      sim.temp = false
      sim.chats.delete("temp")
      return {}
    }
    if (method !== "Runtime.evaluate") return {}
    const script = params.expression
    // The new Gemini app drops the DevTools socket when a blank chat gets its id.
    if (sim.dropNext && !script.includes("findSend")) {
      sim.dropNext = false
      return DROP
    }
    if (script.includes("uploader-file-preview")) {
      const [, action, arg] = /\)\((".*?"), (.*)\)$/s.exec(script)
      if (JSON.parse(action) === "select") {
        const files = JSON.parse(arg)
        sim.uploads.push(files.map((f) => f.name))
        sim.chips = files.length
        return { result: { value: { selected: files.length, unsupported: [], before: 0 } } }
      }
      return { result: { value: { chips: sim.chips, state: "ready" } } }
    }
    if (script === "location.href") return { result: { value: sim.url } }
    if (script.includes("开启临时对话")) {
      const want = /const want = true;/.test(script)
      ;(sim.toggles ||= []).push(want)
      const state = sim.temp === want ? "already" : "switched"
      sim.temp = want
      return { result: { value: { state } } }
    }
    if (script.includes("isGemini")) {
      return { result: { value: { isGemini: true, isLogin: false, hasInput: true, url: sim.url, responseCount: count() } } }
    }
    if (script.includes("rateLimited")) {
      const replies = sim.chats.get(chatId()) || []
      const generating = sim.pendingGen > 0
      if (sim.pendingGen > 0) sim.pendingGen -= 1
      return { result: { value: { responseCount: replies.length, latestText: replies.at(-1) || "", generating } } }
    }
    if (script.includes("findSend")) {
      const text = JSON.parse(/const text = ("(?:[^"\\]|\\.)*");/.exec(script)[1])
      if (sim.temp && !sim.chats.has("temp")) sim.chats.set("temp", [])
      if (!chatId()) {
        const id = `chat${String(sim.nextId++).padStart(4, "0")}`
        sim.chats.set(id, [])
        sim.url = `https://gemini.google.com/app/${id}`
      }
      if (sim.dropOnNewChat && sim.chats.get(chatId()).length === 0) sim.dropNext = true
      sim.typed.push({ chat: chatId(), text })
      sim.chats.get(chatId()).push(sim.reply ? sim.reply(text) : `reply ${sim.typed.length}`)
      sim.pendingGen = 1
      return { result: { value: { ok: true } } }
    }
    return { result: { value: null } }
  }
  return sim
}

function driverFor(sim, t, dataDir = null) {
  class MockSocket extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event("open")))
    }
    // Like a real socket: once closed it never answers again and in-flight calls fail.
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      queueMicrotask(() => this.dispatchEvent(new Event("close")))
    }
    send(message) {
      if (this.readyState !== 1) return
      const { id, method, params } = JSON.parse(message)
      const result = sim.handle(method, params)
      if (result === DROP) {
        this.readyState = 3
        queueMicrotask(() => this.dispatchEvent(new Event("close")))
        return
      }
      queueMicrotask(() => {
        if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }))
      })
    }
  }
  const original = globalThis.WebSocket
  t.after(() => {
    globalThis.WebSocket = original
  })
  globalThis.WebSocket = MockSocket
  const driver = new GeminiBrowserDriver({ store: dataDir ? new StateStore(dataDir) : null })
  driver.ensureBrowserRunning = async () => {}
  driver._findOrOpenGeminiTarget = async () => ({ id: "main", url: sim.url, webSocketDebuggerUrl: "mock" })
  return driver
}

test("Driver pins each client conversation to its own Gemini chat and types only new turns", { timeout: 60_000 }, async (t) => {
  const sim = simulatedGemini()
  sim.reply = (text) => (text.includes("[Tool Result]") ? "Done." : '<client_tool_call id="c1" name="read_file">{"path":"a.js"}</client_tool_call>')
  const driver = driverFor(sim, t)
  const run = async (messages) => (await executeProtocolRequest(parseChatRequest(chatBody(messages)), driver, { mode: "dom", timeoutMs: 20_000 })).json()

  // Conversation A, turn 1: blank composer, full prompt with system + tools.
  const a1 = await run([{ role: "user", content: "task A" }])
  assert.equal(a1.choices[0].message.tool_calls[0].function.name, "read_file")
  assert.match(sim.typed[0].text, /You are Antigravity/)
  assert.match(sim.typed[0].text, /<client_tools>/)
  const chatA = sim.typed[0].chat

  // Conversation B starts while the tab still shows A: it must get a fresh chat.
  await run([{ role: "user", content: "task B" }])
  assert.notEqual(sim.typed[1].chat, chatA)
  assert.ok(sim.navigations.includes("https://gemini.google.com/app"))

  // Conversation A, turn 2: back to A's chat, typing only the tool result.
  const a2 = await run([{ role: "user", content: "task A" }, toolCall("c1", "a.js"), toolResult("c1", "contents of a.js")])
  assert.equal(a2.choices[0].message.content, "Done.")
  assert.equal(sim.typed[2].chat, chatA)
  assert.doesNotMatch(sim.typed[2].text, /You are Antigravity|task A/)
  assert.match(sim.typed[2].text, /^\[Tool Result\]\n<client_tool_result id="c1">contents of a\.js<\/client_tool_result>/)
  assert.match(sim.typed[2].text, /\[Bridge Note\]/)

  // The chat was deleted in Gemini: fall back to a new chat with the full transcript.
  sim.chats.delete(chatA)
  await run([
    { role: "user", content: "task A" },
    toolCall("c1", "a.js"),
    toolResult("c1", "contents of a.js"),
    { role: "assistant", content: "Done." },
    { role: "user", content: "now b.js" },
  ])
  const last = sim.typed.at(-1)
  assert.notEqual(last.chat, chatA)
  assert.match(last.text, /You are Antigravity/)
  assert.match(last.text, /now b\.js/)
})

test("Driver survives Chrome dropping the DevTools socket when a new chat gets its id", { timeout: 30_000 }, async (t) => {
  const sim = simulatedGemini()
  sim.dropOnNewChat = true
  sim.reply = (text) => (text.includes("[Tool Result]") ? "Done." : '<client_tool_call id="c1" name="read_file">{"path":"a.js"}</client_tool_call>')
  const driver = driverFor(sim, t)
  const run = async (messages) => (await executeProtocolRequest(parseChatRequest(chatBody(messages)), driver, { mode: "dom", timeoutMs: 15_000 })).json()

  const a1 = await run([{ role: "user", content: "task A" }])
  assert.equal(a1.choices[0].message.tool_calls[0].function.name, "read_file")
  const a2 = await run([{ role: "user", content: "task A" }, toolCall("c1", "a.js"), toolResult("c1", "contents of a.js")])
  assert.equal(a2.choices[0].message.content, "Done.")
  assert.equal(sim.typed[1].chat, sim.typed[0].chat)
  assert.match(sim.typed[1].text, /^\[Tool Result\]/)
})

const PNG_A = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const PNG_B = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const imagePart = (b64) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } })

test("Reasoning effort maps to the Gemini Web thinking level", () => {
  assert.equal(readEffort({ reasoning_effort: "high" }), "high")
  assert.equal(readEffort({ reasoning_effort: "xhigh" }), "high")
  assert.equal(readEffort({ reasoning_effort: "minimal" }), "low")
  assert.equal(readEffort({ reasoning: { effort: "medium" } }), "medium")
  assert.equal(readEffort({ output_config: { effort: "max" } }), "high")
  assert.equal(readEffort({ thinking: { type: "enabled", budget_tokens: 2048 } }), "low")
  assert.equal(readEffort({ generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } } }), "high")
  assert.equal(readEffort({ generationConfig: { thinkingConfig: { thinkingBudget: 8192 } } }), "medium")
  assert.equal(readEffort({}), null)
  assert.equal(readEffort({ reasoning_effort: "none" }), null)
  assert.equal(parseChatRequest({ ...chatBody([{ role: "user", content: "x" }]), reasoning_effort: "high" }).effort, "high")
})

test("Images and files from every protocol become uploads with stable markers", () => {
  const chat = parseChatRequest(chatBody([{ role: "user", content: [{ type: "text", text: "看这张图" }, imagePart(PNG_A)] }]))
  const [file] = chat.turns[0].files
  assert.equal(file.mime, "image/png")
  assert.match(file.name, /^image-[0-9a-f]{10}\.png$/)
  assert.equal(chat.turns[0].text, `看这张图\n[Attachment: ${file.name}]`)
  // Same bytes, same name: the conversation fingerprint survives a resend.
  assert.equal(parseChatRequest(chatBody([{ role: "user", content: [{ type: "text", text: "看这张图" }, imagePart(PNG_A)] }])).turns[0].files[0].name, file.name)

  const pdf = parseChatRequest(chatBody([{ role: "user", content: [{ type: "file", file: { filename: "spec.pdf", file_data: "data:application/pdf;base64,JVBERi0x" } }] }]))
  assert.deepEqual(pdf.turns[0].files.map((f) => [f.name, f.mime]), [["spec.pdf", "application/pdf"]])

  const anth = parseAnthropicRequest({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B } }, { type: "text", text: "what is this" }] }] })
  assert.equal(anth.turns[0].files.length, 1)
  const resp = parseResponsesRequest({ input: [{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${PNG_A}` }] }] })
  assert.equal(resp.turns[0].files[0].name, file.name)
  const genai = parseGenaiRequest({ contents: [{ role: "user", parts: [{ text: "describe" }, { inlineData: { mimeType: "image/png", data: PNG_B } }] }] }, "gemini-4-neon")
  assert.equal(genai.turns[0].files.length, 1)
  assert.match(genai.turns[0].text, /\[Attachment: image-[0-9a-f]{10}\.png\]/)

  const remote = parseChatRequest(chatBody([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }]))
  assert.equal(remote.turns[0].files, undefined)
  assert.match(remote.turns[0].text, /\[Attachment URL: https:\/\/example\.com\/a\.png\]/)

  const many = Array.from({ length: MAX_FILES_PER_PROMPT + 3 }, (_, i) => ({ files: [{ name: `f${i}.png`, bytes: 10 }] }))
  const picked = pickFiles(many)
  assert.equal(picked.files.length, MAX_FILES_PER_PROMPT)
  assert.equal(picked.files.at(-1).name, `f${MAX_FILES_PER_PROMPT + 2}.png`)
  assert.equal(picked.skipped, 3)
})

test("Driver uploads only the attachments of the turns it types and passes the thinking level", { timeout: 30_000 }, async (t) => {
  const sim = simulatedGemini()
  sim.reply = (text) => (text.includes("[Tool Result]") ? "Done." : '<client_tool_call id="c1" name="read_file">{"path":"a.js"}</client_tool_call>')
  const driver = driverFor(sim, t)
  const levels = []
  driver._selectThinkingLevel = async (_s, effort) => levels.push(effort)
  driver._selectModelIfNeeded = async () => ({})
  const run = async (messages) =>
    (await executeProtocolRequest(parseChatRequest({ ...chatBody(messages), model: "gemini-4-neon", reasoning_effort: "high" }), driver, { mode: "dom", timeoutMs: 15_000 })).json()

  const u1 = { role: "user", content: [{ type: "text", text: "修这个界面" }, imagePart(PNG_A)] }
  await run([u1])
  assert.equal(sim.uploads.length, 1)
  assert.match(sim.typed[0].text, /\[Attachment: image-[0-9a-f]{10}\.png\]/)

  // Tool result turn: the chat already holds the first image, nothing is uploaded again.
  await run([u1, toolCall("c1", "a.js"), toolResult("c1", "A")])
  assert.equal(sim.uploads.length, 1)

  // A new user turn with another screenshot uploads just that one, into the same chat.
  await run([u1, toolCall("c1", "a.js"), toolResult("c1", "A"), { role: "assistant", content: "Done." }, { role: "user", content: [{ type: "text", text: "还有这里" }, imagePart(PNG_B)] }])
  assert.equal(sim.uploads.length, 2)
  assert.equal(sim.uploads[1].length, 1)
  assert.notEqual(sim.uploads[1][0], sim.uploads[0][0])
  assert.equal(sim.typed[2].chat, sim.typed[0].chat)
  assert.deepEqual(levels, ["high", "high", "high"])
})

test("Antigravity's search request goes to a temporary chat at low thinking and leaves the conversation alone", { timeout: 60_000 }, async (t) => {
  const sim = simulatedGemini()
  sim.reply = (text) => (text.includes("search engine bot") ? "Beijing: sunny, -4°C" : text.includes("[Tool Result]") ? "Done." : '<client_tool_call id="c1" name="read_file">{"path":"a.js"}</client_tool_call>')
  const driver = driverFor(sim, t)
  const efforts = []
  const runPrompt = driver.runPrompt.bind(driver)
  driver.runPrompt = (text, opts) => (efforts.push([opts.effort, opts.temporaryChat === true, opts.conversation]), runPrompt(text, opts))
  const run = async (body) => (await executeProtocolRequest(parseChatRequest(body), driver, { mode: "dom", timeoutMs: 20_000 })).json()

  await run({ ...chatBody([{ role: "user", content: "task A" }]), reasoning_effort: "high" })
  const chatA = sim.typed[0].chat
  const started = Date.now()
  const search = await run({
    model: "gemini-mcp-bridge/gemini-web-auto",
    reasoning_effort: "medium",
    messages: [
      { role: "system", content: "You are a search engine bot. You will be given a query from a user. Your task is to search the web." },
      { role: "user", content: "北京 天气预报" },
    ],
  })
  assert.equal(search.choices[0].message.content, "Beijing: sunny, -4°C")
  assert.ok(Date.now() - started < 4000, "a temporary chat has no URL to wait for")
  assert.equal(sim.typed[1].chat, "temp")
  assert.deepEqual(efforts[1].slice(0, 2), ["low", true])
  assert.equal(efforts[1][2], undefined)

  // Back to A in its own chat; a new conversation after that gets a normal chat.
  await run(chatBody([{ role: "user", content: "task A" }, toolCall("c1", "a.js"), toolResult("c1", "x")]))
  assert.equal(sim.typed[2].chat, chatA)
  await run(chatBody([{ role: "user", content: "task B" }]))
  assert.notEqual(sim.typed[3].chat, "temp")
  assert.notEqual(sim.typed[3].chat, chatA)
  assert.deepEqual(sim.toggles, [false, true, false])
})
