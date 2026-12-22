import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"

import * as pluginEntry from "../index.mjs"
import * as opencodeEntry from "../opencode.mjs"
import { PROVIDER_ID } from "../lib/constants.mjs"
import { StateStore } from "../lib/store.mjs"
import { buildTunnelArgs, buildTunnelEnv, findCloudflared, TunnelManager } from "../lib/tunnel.mjs"
import { SandboxedMcpServer } from "../lib/mcp-server.mjs"
import { CitationStreamFilter, ToolCallStreamSplitter, extractToolCallsFromText, stripGeminiCitations } from "../lib/tool-bridge.mjs"
import {
  buildPromptText,
  claimsToolLimit,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "../lib/translator.mjs"
import { startServer } from "../server.mjs"
import { parseGenaiRequest } from "../lib/genai.mjs"
import { createDomOutput, submitTimeoutMs, buildPollScript, buildSubmitScript, isMcpPermissionPrompt, matchGeminiWebMode, parseGeminiUsagePayload } from "../lib/browser-driver.mjs"
import { verifiedResults } from "../lib/dot-session.mjs"
import { readProjectFile, reviewEdit } from "../lib/dot-files.mjs"
import { numberOption, servicePorts } from "../lib/options.mjs"

test("DOM errors fail only on a stable full match and never stream the placeholder", () => {
  const reply = "I seem to be encountering an error. Can I try something else for you?"
  const chunks = []
  const emit = createDomOutput((delta) => chunks.push(delta))
  for (let i = 1; i <= reply.length; i++) emit(reply.slice(0, i))
  const expected = { httpStatus: 502, code: "gemini_web_error" }
  assert.throws(() => emit(reply, true), expected)
  assert.throws(() => createDomOutput()(reply.replace(" Can", "\n  Can"), true), expected)
  assert.deepEqual(chunks, [])

  const answer = createDomOutput((delta) => chunks.push(delta))
  answer(reply)
  answer(reply + " — example")
  answer(reply + " — example only", true)
  assert.deepEqual(chunks, [reply + " — example", " only"])
  createDomOutput((delta) => chunks.push(delta))("I seem", true)
  assert.equal(chunks.at(-1), "I seem")
})

test("Other canned Gemini failure replies fail too, and long prompts get a longer submit window", () => {
  for (const reply of ["Something went wrong.", "I’m having a hard time fulfilling your request. Can I help you with something else instead?", "我只是一个语言模型，理解不了这个问题，因此没法帮上忙。"]) {
    const chunks = []
    const emit = createDomOutput((delta) => chunks.push(delta))
    for (let i = 1; i <= reply.length; i += 3) emit(reply.slice(0, i))
    assert.throws(() => emit(reply, true), { code: "gemini_web_error" })
    assert.deepEqual(chunks, [])
  }
  const chunks = []
  const emit = createDomOutput((delta) => chunks.push(delta))
  emit("Something went wrong.")
  emit("Something went wrong. Here is why: the file is empty.", true)
  assert.deepEqual(chunks, ["Something went wrong. Here is why: the file is empty."])
  assert.equal(submitTimeoutMs(14), 11_500)
  assert.ok(submitTimeoutMs(100_000) >= 40_000)
  assert.equal(submitTimeoutMs(5_000_000), 120_000)
})

test("Tool calls get a missing toolSummary filled in, and a 'tools used up' reply is corrected once", async () => {
  const tools = [
    { type: "function", function: { name: "run_command", parameters: { type: "object", properties: { CommandLine: { type: "string" }, toolSummary: { type: "string" } }, required: ["CommandLine", "toolSummary"] } } },
    { type: "function", function: { name: "view_file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  ]
  const parsed = () => parseChatRequest({ model: "gemini-4-helium", messages: [{ role: "user", content: "list files" }], tools })
  const res = await executeProtocolRequest(parsed(), {
    async runPrompt() {
      return { text: '<client_tool_call id="a" name="run_command">{"CommandLine":"ls"}</client_tool_call><client_tool_call id="b" name="view_file">{"path":"x"}</client_tool_call>' }
    },
  })
  const calls = (await res.json()).choices[0].message.tool_calls
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { CommandLine: "ls", toolSummary: "Run command" })
  assert.deepEqual(JSON.parse(calls[1].function.arguments), { path: "x" })

  assert.ok(claimsToolLimit("抱歉，本轮工具调用次数已用完，请回复继续。"))
  assert.ok(claimsToolLimit("I have reached the tool call limit for this turn."))
  assert.ok(!claimsToolLimit("这个工具可以列出文件。"))

  const prompts = []
  const limited = await executeProtocolRequest(parsed(), {
    async runPrompt(prompt, opts) {
      prompts.push({ prompt, opts })
      if (prompts.length === 1) return { text: "工具调用额度已用完，请回复「继续」。", chatUrl: "https://gemini.google.com/app/abc" }
      return { text: '<client_tool_call id="c" name="run_command">{"CommandLine":"ls","toolSummary":"List"}</client_tool_call>' }
    },
  })
  const fixed = (await limited.json()).choices[0]
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].prompt, /no limit/)
  assert.equal(prompts[1].opts.isNewConversation, false)
  assert.equal(prompts[1].opts.conversation.url, "https://gemini.google.com/app/abc")
  assert.equal(fixed.finish_reason, "tool_calls")
  assert.equal(fixed.message.tool_calls[0].function.name, "run_command")
})

test("Only explicit project files can be proposed and previewed; decline, stale and ambiguous edits fail closed", async () => {
  const dir = makeTempDir()
  const root = path.join(dir, "root")
  try {
    fs.mkdirSync(root)
    const target = path.join(root, "sample")
    fs.writeFileSync(target, "x + x")
    fs.writeFileSync(path.join(dir, "other"), "unselected")
    fs.symlinkSync(dir, path.join(root, "outside"), "dir")
    fs.symlinkSync(target, path.join(root, "link"))
    for (const name of ["../other", "outside/other", "link", target, "C:\\sample", "dir/../sample", ".env"]) {
      assert.throws(() => readProjectFile(root, name))
    }
    const file = readProjectFile(root, "sample")
    const proposal = JSON.stringify({ before: "+", after: "*" })
    assert.equal(await reviewEdit(root, file, proposal, () => false), false)
    assert.equal(fs.readFileSync(target, "utf8"), file.text)
    await assert.rejects(reviewEdit(root, file, '{"before":"x","after":"y"}', () => true), /unique/)
    assert.equal(await reviewEdit(root, file, proposal, (...args) => {
      assert.deepEqual(args, ["sample", file.text, "x * x"])
      return true
    }), true)
    assert.equal(fs.readFileSync(target, "utf8"), "x * x")
    await assert.rejects(reviewEdit(root, file, proposal, () => true), /changed/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function reply(text) {
  return {
    async runPrompt(_prompt, { onDelta }) {
      for (let i = 0; i < text.length; i += 7) onDelta?.(text.slice(i, i + 7))
      return { text }
    },
  }
}

async function events(response) {
  return (await response.text()).split("\n").filter((s) => s.startsWith("data: {")).map((s) => JSON.parse(s.slice(6)))
}

const spawnTool = { type: "function", name: "spawn_agent", parameters: { type: "object" } }
const group = { type: "namespace", name: "collaboration", tools: [spawnTool, { ...spawnTool, name: "wait_agent" }] }
const pair = ["alpha", "beta"].map((task_name) =>
  `<client_tool_call id="${task_name}" name="collaboration__spawn_agent">${JSON.stringify({ task_name })}</client_tool_call>`,
).join("\n")

test("Magpie Chat conversion: fresh coordinator turns only spawn, wait or summarize at the right stage", async () => {
  const name = "task_1_1234abcd"
  const data = { tasks: [{ task_name: name, task: "inspect" }], files: [{ name: "demo", text: 'x = "hello"' }] }
  const messages = [
    { role: "system", content: `[Gemini Dot Coordinator v1]\nTasks: ${name}\nDispatch.` },
    { role: "user", content: `<context/>\nDOT_REQUEST: ${JSON.stringify(data)}` },
  ]
  const run = async (text, wantTool) => {
    const parsed = parseChatRequest({ model: "gemini-web-auto", messages, tools: [
      { name: "collaboration__spawn_agent" }, { name: "collaboration__wait_agent" }, { name: "exec_command" },
    ] })
    const response = await executeProtocolRequest(parsed, {
      async runPrompt(prompt, opts) {
        assert.equal(opts.freshChat, true)
        assert.equal(opts.mode, "dom")
        assert.doesNotMatch(prompt, /exec_command/)
        assert.ok(!prompt.includes("hello"))
        assert.equal(prompt.includes("<client_tools>"), Boolean(wantTool))
        if (wantTool) assert.ok(prompt.includes(`"name":"collaboration__${wantTool}"`))
        return { text }
      },
    })
    const body = await response.json()
    assert.equal(response.status, 200, body.error?.message)
    return body.choices[0].message
  }
  const first = await run(`<client_tool_call id="spawn" name="collaboration__spawn_agent">{"task_name":"${name}","message":"inspect","agent_type":"other"}</client_tool_call>`, "spawn_agent")
  const args = JSON.parse(first.tool_calls[0].function.arguments)
  assert.equal(args.agent_type, "dot-review")
  assert.ok(args.message.includes(JSON.stringify(data.files)))
  messages.push({ role: "tool", tool_call_id: "spawn", content: JSON.stringify({ task_name: `/root/${name}` }) })
  await run('<client_tool_call id="wait" name="collaboration__wait_agent">{"timeout_ms":120000}</client_tool_call>', "wait_agent")
  messages.push({ role: "user", content: `Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/${name}\nPayload:\nok` })
  assert.equal((await run("finished", null)).content, "finished")
})

test("Responses restores parallel namespaced calls and associates array outputs and agent replies", async () => {
  const parsed = parseResponsesRequest({ input: "delegate", tools: [group] })
  const { output } = await (await executeProtocolRequest(parsed, reply(pair))).json()
  assert.deepEqual(output.map((o) => [o.namespace, o.name, o.call_id, JSON.parse(o.arguments).task_name]),
    ["alpha", "beta"].map((name) => ["collaboration", "spawn_agent", name, name]))
  const input = [...output,
    { type: "function_call_output", call_id: "beta", output: [{ type: "input_text", text: "scheduled" }] },
    { type: "agent_message", author: "/root/beta", content: [{ type: "input_text", text: "result" }] },
  ]
  const prompt = buildPromptText(parseResponsesRequest({ input }))
  assert.match(prompt, /id="alpha" name="collaboration__spawn_agent"/)
  assert.match(prompt, /id="beta">scheduled<\/client_tool_result>/)
  assert.match(prompt, /\[Tool Result\]\n\[Agent \/root\/beta\]\nresult/)
  const sse = await events(await executeProtocolRequest({ ...parsed, stream: true }, reply(pair)))
  const done = sse.filter((e) => e.type === "response.output_item.done")
  assert.deepEqual(done.map((e) => e.output_index), [0, 1])
  assert.deepEqual(done.map((e) => e.item.call_id), ["alpha", "beta"])
  assert.deepEqual(sse.at(-1).response.output, done.map((e) => e.item))
  assert.deepEqual(sse.filter((e) => e.type === "response.function_call_arguments.done").map((e) => e.arguments),
    output.map((o) => o.arguments))
})

test("Chat and Anthropic preserve two IDs in JSON, SSE and follow-up results; disabled bridge returns text", async () => {
  const tools = [{ ...spawnTool, name: "collaboration__spawn_agent" }]
  const ids = ["alpha", "beta"]
  for (const parse of [parseChatRequest, parseAnthropicRequest]) {
    const chat = parse === parseChatRequest
    const parsed = parse({ tools })
    const data = await (await executeProtocolRequest(parsed, reply(pair))).json()
    const message = chat ? data.choices[0].message : data
    const calls = chat ? message.tool_calls : message.content
    assert.deepEqual(calls.map((c) => c.id), ids)
    const messages = [message, ...ids.map((id) => chat
      ? { role: "tool", tool_call_id: id, content: `OK_${id}` }
      : { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `OK_${id}` }] })]
    assert.ok(buildPromptText(parse({ messages })).includes('id="beta">OK_beta</client_tool_result>'))
    const sse = await events(await executeProtocolRequest({ ...parsed, stream: true }, reply(pair)))
    assert.deepEqual(sse.flatMap((e) => chat ? e.choices[0].delta.tool_calls || [] :
      e.content_block?.type === "tool_use" ? [e.content_block] : []).map((c) => c.id), ids)
    const disabled = await (await executeProtocolRequest(parsed, reply(pair), { toolBridge: false })).json()
    assert.equal(chat ? disabled.choices[0].message.content : disabled.content[0].text, pair)
  }
})

test("Dot verification requires actual child roles, model and both current final messages", () => {
  const names = ["alpha", "beta"]
  const parent = { meta: { source: "exec", id: "parent" }, messages: names.map((name) => ({
    author: `/root/${name}`, recipient: "/root", content: [{ text: `Message Type: FINAL_ANSWER\nPayload:\n${name}` }],
  })) }
  const logs = [parent, ...names.map((name) => ({
    answer: name,
    model: "codex-aeon/gpt-6.3-astra",
    meta: { source: { subagent: { thread_spawn: {
      agent_path: `/root/${name}`, agent_role: "dot-review", parent_thread_id: "parent",
    } } } },
  }))]
  assert.deepEqual(verifiedResults(logs, names).map((r) => r.text), names)
  logs[2].model = "wrong"
  assert.throws(() => verifiedResults(logs, names), /beta/)
  logs[2].model = logs[1].model
  logs[2].answer = "old answer"
  assert.throws(() => verifiedResults(logs, names), /beta/)
  logs[2].answer = "beta"
  parent.messages.pop()
  assert.throws(() => verifiedResults(logs, names), /beta/)
})

test("MCP approval only clicks once for the current task, never for normal chat", () => {
  const task = { fileId: "gwb_12345678", taskId: "t_12345678" }
  const check = (current, innerText, card) => {
    let clicks = 0
    const button = {
      innerText, offsetParent: {}, getAttribute: () => null,
      closest: () => ({ innerText: card }), click: () => clicks++,
    }
    const document = {
      querySelector: () => null,
      querySelectorAll: (s) => s.startsWith("button,") ? [button, button] : [],
    }
    new Function("document", buildPollScript(current))(document)
    return clicks
  }
  const card = `Write outbox ${task.taskId}`
  assert.equal(check(null, "Allow once", card), 0)
  assert.equal(check(task, "Always allow", card), 0)
  assert.equal(check(task, "Allow once", "Write outbox t_87654321"), 0)
  assert.equal(check(task, "Allow once", card), 1)
  assert.equal(check(task, "允许一次", `read_inbox ${task.fileId}`), 1)
})

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gwb-test-"))
}

test("cloudflared discovery falls back to Apple Silicon Homebrew without a shell PATH", () => {
  const brew = "/opt/homebrew/bin/cloudflared"
  assert.equal(findCloudflared((bin) => ({ status: bin === brew ? 0 : 1 })), brew)
})

test("Quick Tunnel needs an address, clears stale URLs and stops a timed-out process", { skip: process.platform === "win32" }, async () => {
  const dir = makeTempDir()
  const previous = process.env.CLOUDFLARED_BIN
  const bin = path.join(dir, "cloudflared")
  const tunnel = new TunnelManager({ store: new StateStore(dir), mcpPort: 14329 })
  const fake = (script) => fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = "--version" ] && exit 0\n${script}\n`, { mode: 0o700 })
  try {
    process.env.CLOUDFLARED_BIN = bin
    fake("exec sleep 10")
    const pending = tunnel._spawnQuickTunnel(100)
    assert.equal(tunnel.getStatus().running, false)
    const failed = await pending
    assert.equal(failed.running, false)
    assert.match(failed.error, /timed out|超时/i)
    assert.equal(tunnel.child, null)
    fake(`printf 'https://test-only.trycloudflare.com\\n${"x".repeat(800)}\\n' >&2; exec sleep 10`)
    const ready = await tunnel.start()
    assert.equal(ready.running, true)
    assert.ok(ready.mcpUrl.startsWith("https://test-only.trycloudflare.com/mcp/"))
    const exited = new Promise((resolve) => tunnel.child.once("exit", resolve))
    tunnel.child.kill()
    await exited
    assert.equal(tunnel.getStatus().mcpUrl, "")
    assert.equal(tunnel.getStatus().running, false)
  } finally {
    tunnel.stop()
    if (previous === undefined) delete process.env.CLOUDFLARED_BIN
    else process.env.CLOUDFLARED_BIN = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("saving a custom MCP address stops the managed Quick Tunnel", async () => {
  const dir = makeTempDir()
  const svc = await startServer({ port: 0, mcpPort: 0, dataDir: dir })
  try {
    let signal
    svc.tunnel.child = { exitCode: null, kill: (s) => { signal = s } }
    svc.tunnel.publicBaseUrl = "https://test-only.trycloudflare.com"
    const save = async (customMcpBaseUrl, expectedStatus = 200) => {
      const res = await fetch(`http://127.0.0.1:${svc.port}/api/ui/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-UI-Token": svc.store.uiToken },
        body: JSON.stringify({ customMcpBaseUrl }),
      })
      assert.equal(res.status, expectedStatus)
      const result = await res.json()
      return result.ok ? result.tunnel.mode : result.error
    }
    assert.equal(await save("  "), "quick")
    for (const invalid of ["mcp.example.test", "http://mcp.example.test", "https://", "https://mcp.example.test:bad"]) {
      assert.match(await save(invalid, 400), /HTTPS/)
      assert.equal(svc.store.get().customMcpBaseUrl, "")
      assert.equal(svc.tunnel.getStatus().mode, "quick")
    }
    assert.equal(signal, undefined)
    assert.equal(await save("https://mcp.example.test"), "custom")
    assert.equal(signal, "SIGTERM")
    assert.equal(svc.tunnel.child, null)
    assert.equal(await save(""), "stopped")

    svc.store.update({ customMcpBaseUrl: "mcp.example.test" })
    const res = await fetch(`http://127.0.0.1:${svc.port}/api/ui/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-UI-Token": svc.store.uiToken },
      body: JSON.stringify({ customMcpBaseUrl: "mcp.example.test", cdpUrl: "http://localhost:29230" }),
    })
    assert.equal(res.status, 200)
    assert.equal(svc.store.get().cdpUrl, "http://localhost:29230")
    assert.equal(await save(""), "stopped")
  } finally {
    await svc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("console only reports tunnel success after the API and status confirm it", async () => {
  const html = fs.readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
  const handler = html.slice(html.indexOf('document.getElementById("btnTunnelToggle").onclick'), html.indexOf('document.getElementById("btnLinkMcp").onclick'))
  const ready = { mode: "quick", running: true, mcpUrl: "https://example.test/mcp/test" }
  const failed = { running: false, error: "未找到 cloudflared" }
  const stopped = { running: false }
  for (const [ok, tunnel, refreshed, expected, initial = stopped] of [
    [false, failed, failed, /未找到 cloudflared/],
    [true, ready, failed, /未找到 cloudflared/],
    [true, ready, ready, /隧道已启动/],
    [true, { mode: "quick", running: true }, { mode: "quick", running: true }, /失败/],
    [true, ready, { ...ready, mode: "custom" }, /自定义 MCP/],
    [null, null, null, /无法连接/],
    [true, stopped, stopped, /隧道已停止/, ready],
    [true, stopped, ready, /停止隧道失败/, ready],
  ]) {
    const button = {}
    const currentState = { tunnel: initial }
    const messages = []
    vm.runInNewContext(handler, {
      document: { getElementById: () => button },
      currentState,
      toast: (message) => messages.push(message),
      api: async () => {
        if (ok === null) throw new Error("offline")
        return { ok, tunnel }
      },
      loadStatus: async () => (currentState.tunnel = refreshed),
    })
    await button.onclick()
    assert.match(messages.at(-1), expected)
    assert.equal(button.disabled, false)
  }
})

test("1. Export contract: index.mjs and opencode.mjs export ONLY plugin functions", () => {
  const keys = Object.keys(pluginEntry)
  assert.deepEqual(keys, ["GeminiWebBridgePlugin"])
  for (const k of keys) assert.equal(typeof pluginEntry[k], "function")

  const ocKeys = Object.keys(opencodeEntry)
  assert.deepEqual(ocKeys, ["GeminiWebBridgePlugin"])
  for (const k of ocKeys) assert.equal(typeof opencodeEntry[k], "function")
})

test("2. Option keys match Magpie regex and provider IDs are consistent", async () => {
  const OPTION_KEY_RE = /^[a-z0-9_-]{1,40}$/
  const plugin = await pluginEntry.GeminiWebBridgePlugin({
    magpie: { option: () => false },
  })
  assert.equal(plugin.auth.provider, PROVIDER_ID)
  assert.equal(plugin.provider.id, PROVIDER_ID)

  for (const opt of plugin.auth.options) {
    assert.match(opt.key, OPTION_KEY_RE, `Invalid option key: ${opt.key}`)
  }

  const cfg = {}
  await plugin.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider), [PROVIDER_ID])
  assert.ok(Object.keys(cfg.provider[PROVIDER_ID].models).length >= 4)

  // Both Magpie signature (provider, { auth }) and OpenCode signature (getAuth) work
  const m1 = await plugin.provider.models(cfg.provider[PROVIDER_ID], { auth: { type: "api", key: "local" } })
  const m2 = await plugin.provider.models(() => ({ type: "api", key: "local" }))
  assert.ok(Object.keys(m1).length >= 4)
  assert.ok(Object.keys(m2).length >= 4)
})

test("3. Sandboxed MCP server: auth, pagination, outbox wakeup, path-traversal blocking", async () => {
  const dir = makeTempDir()
  const store = new StateStore(dir)
  const mcp = new SandboxedMcpServer({ store, port: 0 })
  await mcp.start()

  try {
    const base = `http://127.0.0.1:${mcp.port}`
    const key = store.get().mcpKey

    // Health check works without auth
    const hRes = await fetch(`${base}/health`)
    assert.equal(hRes.status, 200)
    const hJson = await hRes.json()
    assert.equal(hJson.sandboxed, true)
    assert.deepEqual(hJson.tools, ["read_inbox", "write_outbox"])

    // Wrong token rejected
    const badRes = await fetch(`${base}/mcp/wrong_key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    assert.equal(badRes.status, 401)

    const rpc = async (method, params = {}, id = 1) => {
      const r = await fetch(`${base}/mcp/${key}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      })
      assert.equal(r.status, 200)
      return r.json()
    }

    const init = await rpc("initialize", { protocolVersion: "2025-03-26" }, 1)
    assert.equal(init.result.serverInfo.name, "gemini-mcp-bridge-mcp")

    const list = await rpc("tools/list", {}, 2)
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      ["read_inbox", "write_outbox"],
    )

    // Path traversal blocked
    const trav = await rpc("tools/call", { name: "read_inbox", arguments: { file_id: "../../etc/passwd" } }, 3)
    assert.equal(trav.result.isError, true)

    // Create task, read paginated inbox, write outbox and verify immediate wakeup
    const task = mcp.createTask("line1\nline2\nline3")
    const waiter = task.waitForOutbox(5000)

    const read1 = await rpc("tools/call", { name: "read_inbox", arguments: { file_id: task.fileId, start_line: 1, end_line: 2 } }, 4)
    const read1Text = read1.result.content[0].text
    assert.match(read1Text, /HAS_MORE: true/)
    assert.match(read1Text, /NEXT_START_LINE: 3/)
    assert.match(read1Text, /1: line1/)

    const writeRes = await rpc("tools/call", { name: "write_outbox", arguments: { task_id: task.taskId, content: "Hello from Gemini MCP!" } }, 5)
    assert.match(writeRes.result.content[0].text, /OK: delivered/)

    const delivered = await waiter
    assert.equal(delivered, "Hello from Gemini MCP!")
    // Inbox file cleaned up after completion
    assert.equal(fs.existsSync(path.join(store.inboxDir, `${task.fileId}.txt`)), false)
  } finally {
    await mcp.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("4. ToolCallStreamSplitter handles split opening tags and plain '<' cleanly", () => {
  const splitter = new ToolCallStreamSplitter()
  const chunks = [
    "Math: a < b and then ",
    "<client",
    "_tool_ca",
    'll id="c1" name="get_weather">',
    '{"city":"Tokyo"}',
    "</client_tool_call>",
    " done.",
  ]
  const events = []
  for (const c of chunks) events.push(...splitter.push(c))
  events.push(...splitter.flush())

  const text = events.filter((e) => e.type === "text").map((e) => e.text).join("")
  const calls = events.filter((e) => e.type === "tool_call").map((e) => e.toolCall)
  assert.equal(text, "Math: a < b and then  done.")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, "c1")
  assert.equal(calls[0].name, "get_weather")
  assert.deepEqual(JSON.parse(calls[0].arguments), { city: "Tokyo" })

  const extracted = extractToolCallsFromText('Hi <client_tool_call id="c2" name="ping">{"x":1}</client_tool_call>')
  assert.equal(extracted.text, "Hi")
  assert.equal(extracted.toolCalls[0].name, "ping")

  const windowsPath = "c:\\Users\\Administrator\\gemini-win-test\\sample.js"
  const invalidWindowsJson = '{"Path":"' + windowsPath + '"}'
  const windowsSplitter = new ToolCallStreamSplitter()
  const windowsEvents = [
    ...windowsSplitter.push(`<client_tool_call id="win" name="read_file">${invalidWindowsJson}</client_tool_call>`),
    ...windowsSplitter.flush(),
  ]
  const windowsCall = windowsEvents.find((e) => e.type === "tool_call")?.toolCall
  assert.deepEqual(JSON.parse(windowsCall.arguments), { Path: windowsPath })

  const validEscape = extractToolCallsFromText('<client_tool_call id="esc" name="ping">{"text":"line\\nbreak"}</client_tool_call>')
  assert.equal(JSON.parse(validEscape.toolCalls[0].arguments).text, "line\nbreak")
})

test("5. Protocol translator: OpenAI Chat, Responses, Anthropic (stream + non-stream + tool calls)", async () => {
  const mockDriver = {
    async runPrompt(_prompt, { onDelta }) {
      const reply = 'Checking weather <client_tool_call id="call_w1" name="get_weather">{"city":"SG"}</client_tool_call>'
      if (onDelta) {
        onDelta("Checking weather <client_tool")
        onDelta('_call id="call_w1" name="get_weather">{"city":"SG"}</client_tool_call>')
      }
      return { text: reply, transport: "mock" }
    },
  }

  const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }]

  // Chat non-stream
  const chatRes = await executeProtocolRequest(
    parseChatRequest({ model: "gemini-4-hydrogen", stream: false, messages: [{ role: "user", content: "weather?" }], tools }),
    mockDriver,
  )
  assert.equal(chatRes.status, 200)
  const chatJson = await chatRes.json()
  assert.equal(chatJson.choices[0].finish_reason, "tool_calls")
  assert.equal(chatJson.choices[0].message.tool_calls[0].function.name, "get_weather")

  // Chat stream
  const chatStreamRes = await executeProtocolRequest(
    parseChatRequest({ model: "gemini-4-hydrogen", stream: true, messages: [{ role: "user", content: "weather?" }], tools }),
    mockDriver,
  )
  const sseText = await chatStreamRes.text()
  assert.match(sseText, /"tool_calls"/)
  assert.match(sseText, /"finish_reason":"tool_calls"/)
  assert.match(sseText, /data: \[DONE\]/)

  // Anthropic non-stream
  const anthRes = await executeProtocolRequest(
    parseAnthropicRequest({ model: "gemini-4-carbon", stream: false, messages: [{ role: "user", content: "weather?" }], tools }),
    mockDriver,
  )
  const anthJson = await anthRes.json()
  assert.equal(anthJson.stop_reason, "tool_use")
  assert.equal(anthJson.content.find((c) => c.type === "tool_use").name, "get_weather")

  // Responses non-stream
  const respRes = await executeProtocolRequest(
    parseResponsesRequest({ model: "gemini-4-hydrogen", stream: false, input: "weather?", tools }),
    mockDriver,
  )
  const respJson = await respRes.json()
  assert.equal(respJson.output.find((o) => o.type === "function_call").name, "get_weather")
})

test("Console defaults to Gemini first and uses the correct gateway address for every protocol", async () => {
  const html = fs.readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
  assert.match(html, /id="segProto"[^>]*>\s*<button data-proto="genai" class="active">Gemini 原生/)
  const fields = { endpointUrl: {}, endpointHint: {}, addrCopy: {}, btnCopyEndpoint: {} }
  let copied
  const context = vm.createContext({
    currentState: { gateway: { port: 54320 } },
    document: { getElementById: id => fields[id] },
    navigator: { clipboard: { writeText: value => { copied = value } } },
    toast() {},
  })
  const init = html.match(/let activeProto = [^;]+;/)[0]
  const render = html.match(/function updateEndpointDisplay\(\) \{[\s\S]*?\n  \}/)[0]
  vm.runInContext(`${init}\n${render}\nupdateEndpointDisplay()`, context)
  vm.runInContext(html.slice(html.indexOf("async function copyEndpoint"), html.indexOf('document.getElementById("btnCopyKey").onclick')), context)
  assert.equal(fields.addrCopy.onclick, fields.btnCopyEndpoint.onclick)
  assert.equal(fields.endpointUrl.textContent, "http://127.0.0.1:54320")
  assert.match(fields.endpointHint.textContent, /genai/)
  for (const [protocol, suffix] of Object.entries({ openai: "/v1", responses: "/v1/responses", anthropic: "", genai: "" })) {
    vm.runInContext(`activeProto = "${protocol}"; updateEndpointDisplay()`, context)
    assert.equal(fields.endpointUrl.textContent, `http://127.0.0.1:54320${suffix}`)
    await fields.addrCopy.onclick()
    assert.equal(copied, fields.endpointUrl.textContent)
  }
})

test("Gemini matches parallel same-name responses by explicit ID or call order", () => {
  const call = (file, id) => ({ functionCall: { name: "read", id, args: { file } } })
  const result = (value, id) => ({ functionResponse: { name: "read", id, response: { value } } })
  const { turns } = parseGenaiRequest({ contents: [
    { role: "model", parts: [call("a"), call("b", "known"), call("c")] },
    { role: "user", parts: [result("B", "known"), result("A"), result("C")] },
  ] }, "gemini-web-auto")
  const ids = extractToolCallsFromText(turns[0].text).toolCalls.map(t => t.id)
  assert.equal(new Set(ids).size, 3)
  assert.equal(ids[1], "known")
  assert.deepEqual(turns.slice(1).map(t => t.text.match(/id="([^"]+)"/)[1]), [ids[1], ids[0], ids[2]])

  const mixed = parseGenaiRequest({ contents: [
    { role: "model", parts: [call("a", "first"), call("b", "second")] },
    { role: "user", parts: [result("B"), result("A", "first")] },
    { role: "model", parts: [call("c", "first"), call("d")] },
    { role: "user", parts: [result("D")] },
    { role: "user", parts: [result("C", "first")] },
  ] }, "gemini-web-auto").turns
  const generated = extractToolCallsFromText(mixed[3].text).toolCalls[1].id
  assert.deepEqual(mixed.filter(t => t.role === "tool").map(t => t.text.match(/id="([^"]+)"/)[1]),
    ["second", "first", generated, "first"])
})

test("Gemini gateway: discovery, authenticated unary and SSE inference, tools and errors", async () => {
  const dir = makeTempDir()
  const prompts = []
  let reply = "Hello"
  const driver = {
    async runPrompt(prompt, { onDelta }) {
      prompts.push(prompt)
      if (reply === null) throw new Error("offline")
      onDelta?.(reply.slice(0, 4))
      onDelta?.(reply.slice(4))
      return { text: reply }
    },
  }
  const svc = await startServer({ port: 0, mcpPort: 0, dataDir: dir, driver })
  try {
    const base = `http://127.0.0.1:${svc.port}`
    const key = svc.store.get().apiKey
    const auth = { Authorization: `Bearer ${key}` }
    const models = "/v1beta/models"
    const model = "gemini-web-auto"
    const path = `${models}/${model}:generateContent`
    const streamPath = `/v1beta1/projects/p/locations/global/publishers/google/models/${model}:streamGenerateContent?alt=sse`
    const body = { contents: [{ role: "user", parts: [{ text: "Hi" }] }] }
    const post = (route, input, headers = auth) => fetch(base + route, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(input),
    })
    assert.equal((await fetch(base + models)).status, 401)
    assert.equal((await post(path, body, {})).status, 401)
    assert.equal((await post(streamPath, body, { Authorization: "Bearer wrong" })).status, 401)
    const catalog = await (await fetch(base + models, { headers: auth })).json()
    assert.equal(catalog.models[0].name, `models/${model}`)
    assert.equal((await post(path, {})).status, 400)
    assert.equal((await post(path, null)).status, 400)
    assert.equal((await post(path, { contents: [{ parts: [{ inlineData: {} }] }] })).status, 400)
    assert.equal((await post("/v1beta:recordCodeAssistMetrics", {})).status, 200)
    assert.deepEqual(prompts, [])

    const result = await (await post(path, body, { "x-goog-api-key": key })).json()
    assert.equal(prompts[0], "Hi")
    assert.equal(result.candidates[0].content.parts[0].text, reply)
    assert.equal(result.candidates[0].finishReason, "STOP")
    assert.equal(result.modelVersion, model)
    assert.ok(result.usageMetadata.totalTokenCount > 0)
    const probe = await post("/api/ui/test", { protocol: "genai", prompt: "probe" }, { "X-UI-Token": svc.store.uiToken })
    assert.equal((await probe.json()).data.candidates[0].content.parts[0].text, reply)
    assert.equal(prompts.at(-1), "probe")
    const stream = async (route, input) => {
      const res = await post(route, input)
      assert.match(res.headers.get("content-type"), /event-stream/)
      return (await res.text()).split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)))
    }
    const sse = await stream(streamPath, body)
    assert.equal(sse.flatMap(chunk => chunk.candidates[0].content.parts).map(part => part.text).join(""), reply)
    assert.equal(sse.at(-1).candidates[0].finishReason, "STOP")
    const functionCall = { id: "c1", name: "read", args: { file: "a" } }
    const withTools = {
      ...body, systemInstruction: { parts: [{ text: "system rule" }] },
      tools: [{ functionDeclarations: [{ name: "read", parametersJsonSchema: { type: "object", properties: { file: { type: "string" } } } }, { name: "write" }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read"] } },
    }
    assert.equal((await post(path, { ...withTools, tools: [] })).status, 400)
    assert.equal((await post(path, withTools)).status, 502)
    const missing = await stream(streamPath, withTools)
    assert.equal(missing.length, 1)
    assert.equal(missing[0].error.code, 502)
    reply = '<client_tool_call id="c1" name="read">{"file":"a"}</client_tool_call>'
    const call = await (await post(path, withTools)).json()
    assert.deepEqual(call.candidates[0].content.parts[0].functionCall, functionCall)
    assert.match(prompts.at(-1), /system rule/)
    assert.match(prompts.at(-1), /"file":/)
    assert.doesNotMatch(prompts.at(-1), /"write"/)
    const chunks = await stream(path.replace(":generateContent", ":streamGenerateContent?alt=sse"), withTools)
    assert.deepEqual(chunks[0].candidates[0].content.parts[0].functionCall, functionCall)
    reply = "done"
    await post(path, { ...body, contents: [...body.contents, call.candidates[0].content,
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "read", response: { result: "abc" } } }] }] })
    assert.match(prompts.at(-1), /Assistant[\s\S]*client_tool_call id="c1"[\s\S]*Tool Result[\s\S]*abc/)
    reply = null
    assert.equal((await (await post(path, body)).json()).error.code, 502)
    assert.equal((await stream(streamPath, body))[0].error.message, "offline")
  } finally {
    await svc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("6. Local gateway security (Host, Origin, Content-Type, API key, non-loopback refusal)", async () => {
  const dir = makeTempDir()
  const mockDriver = {
    async getStatus() {
      return { cdpConnected: true, loggedIn: true, ready: true, browser: "MockChrome" }
    },
    async runPrompt() {
      return { text: "OK", transport: "mock" }
    },
  }

  // Non-loopback bind without API key must be refused
  const storeNoKey = new StateStore(dir)
  storeNoKey.update({ requireApiKey: false })
  await assert.rejects(() => startServer({ host: "0.0.0.0", port: 0, mcpPort: 0, dataDir: dir, driver: mockDriver }), /non-loopback/i)
  storeNoKey.update({ requireApiKey: true })

  const svc = await startServer({ port: 0, mcpPort: 0, dataDir: dir, driver: mockDriver })
  try {
    const base = `http://127.0.0.1:${svc.port}`
    const apiKey = svc.store.get().apiKey

    // /health allows Origin: null (for Magpie sandboxed panel)
    const hNull = await fetch(`${base}/health`, { headers: { Origin: "null" } })
    assert.equal(hNull.status, 200)
    assert.equal(hNull.headers.get("access-control-allow-origin"), "null")

    // / rejects Origin: null and does NOT set X-Frame-Options
    const rootNull = await fetch(`${base}/`, { headers: { Origin: "null" } })
    assert.equal(rootNull.status, 403)
    const rootOk = await fetch(`${base}/`)
    assert.equal(rootOk.status, 200)
    assert.equal(rootOk.headers.get("x-frame-options"), null)

    // Evil origin rejected
    const evil = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } })
    assert.equal(evil.status, 403)

    // POST without application/json rejected with 415
    const badCt = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "text/plain" },
      body: "{}",
    })
    assert.equal(badCt.status, 415)

    // /health must NEVER leak mcpUrl or mcpKey even when customMcpBaseUrl is set
    svc.store.update({ customMcpBaseUrl: "https://mcp.example.test" })
    const hCustom = await fetch(`${base}/health`, { headers: { Origin: "null" } })
    assert.equal(hCustom.status, 200)
    const hBodyText = await hCustom.text()
    assert.equal(hBodyText.includes(svc.store.get().mcpKey), false)
    assert.equal(hBodyText.includes("mcpUrl"), false)
    assert.equal(hBodyText.includes("mcp.example.test"), false)

    // /v1/models requires API key
    const noAuth = await fetch(`${base}/v1/models`)
    assert.equal(noAuth.status, 401)

    const okChat = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(okChat.status, 200)

    // Unprefixed routes (/chat/completions, /responses, /messages, /models) must also work
    const okModelsNoV1 = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${apiKey}` } })
    assert.equal(okModelsNoV1.status, 200)
    const okChatNoV1 = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(okChatNoV1.status, 200)
    const okRespNoV1 = await fetch(`${base}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen", input: "hi" }),
    })
    assert.equal(okRespNoV1.status, 200)
    const okMsgNoV1 = await fetch(`${base}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(okMsgNoV1.status, 200)
    const okJson = await okChat.json()
    assert.equal(okJson.choices[0].message.content, "OK")
  } finally {
    await svc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("7. local_proxy: false keeps local gateway and MCP ports closed", async () => {
  const indexMod = await import("../index.mjs")
  const unusedPort = 19847
  const plugin = await indexMod.GeminiWebBridgePlugin(
    {
      magpie: {
        option(_provider, key) {
          if (key === "local_proxy") return false
          if (key === "port") return unusedPort
          return undefined
        },
      },
    },
    { local_proxy: false, port: unusedPort },
  )
  const loaded = await plugin.auth.loader(async () => ({ key: "local" }))
  const res = await loaded.fetch("https://gemini-mcp-bridge.local/v1/models", { method: "GET" })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.ok(Array.isArray(body.data) && body.data.length > 0)

  // Gateway port must NOT be listening
  let reachable = false
  try {
    await fetch(`http://127.0.0.1:${unusedPort}/health`, { signal: AbortSignal.timeout(400) })
    reachable = true
  } catch {}
  assert.equal(reachable, false)
})

test("8. local_proxy: false serializes concurrent requests via shared module-level driver", async () => {
  const http = await import("node:http")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gwb-test-"))
  const prevDir = process.env.GEMINI_WEB_BRIDGE_DIR
  process.env.GEMINI_WEB_BRIDGE_DIR = dir

  let inflight = 0
  let maxInflight = 0
  const events = []
  let reqSeq = 0

  // Fake CDP server that delays /json/list and tracks overlapping calls
  const fakeCdp = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      const id = ++reqSeq
      inflight += 1
      if (inflight > maxInflight) maxInflight = inflight
      events.push({ id, type: "start", ts: Date.now() })
      setTimeout(() => {
        events.push({ id, type: "end", ts: Date.now() })
        inflight -= 1
        // Return a Gemini target with an unreachable WS URL so runPrompt fails fast after /json/list
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify([{ type: "page", url: "https://gemini.google.com/app", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/fake" }]))
      }, 120)
      return
    }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ Browser: "FakeChrome/1.0" }))
  })

  await new Promise((resolve) => fakeCdp.listen(0, "127.0.0.1", resolve))
  const cdpPort = fakeCdp.address().port

  try {
    const store = new StateStore(dir)
    store.update({ cdpUrl: `http://127.0.0.1:${cdpPort}` })

    const indexMod = await import("../index.mjs")
    const unusedPort = 19848
    const plugin = await indexMod.GeminiWebBridgePlugin(
      {
        magpie: {
          option(_provider, key) {
            if (key === "local_proxy") return false
            if (key === "port") return unusedPort
            return undefined
          },
        },
      },
      { local_proxy: false, port: unusedPort },
    )
    const loaded = await plugin.auth.loader(async () => ({ key: "local" }))

    const payload = JSON.stringify({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hello" }],
    })
    const [r1, r2] = await Promise.all([
      loaded.fetch("https://gemini-mcp-bridge.local/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      }),
      loaded.fetch("https://gemini-mcp-bridge.local/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      }),
    ])
    assert.ok(r1.status >= 400)
    assert.ok(r2.status >= 400)

    // Both requests must have hit /json/list strictly sequentially (maxInflight === 1)
    assert.equal(reqSeq, 2)
    assert.equal(maxInflight, 1)
    const firstEnd = events.find((e) => e.id === 1 && e.type === "end")
    const secondStart = events.find((e) => e.id === 2 && e.type === "start")
    assert.ok(firstEnd && secondStart && secondStart.ts >= firstEnd.ts)
  } finally {
    await new Promise((resolve) => fakeCdp.close(resolve))
    if (prevDir === undefined) delete process.env.GEMINI_WEB_BRIDGE_DIR
    else process.env.GEMINI_WEB_BRIDGE_DIR = prevDir
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("9. Numeric options ignore Magpie's boolean switches and read mcp_port from plugin options", () => {
  assert.equal(numberOption(true, 14328), 14328)
  assert.equal(numberOption(false, 14329), 14329)
  assert.equal(numberOption("14330", 14328), 14330)
  assert.equal(numberOption(0, 14328), 14328)
  const defaults = { port: 14328, mcpPort: 14329 }
  const switches = (key) => key === "port"
  assert.deepEqual(servicePorts(switches, { port: 14330, mcp_port: 14331 }, defaults), {
    port: 14330,
    mcpPort: 14331,
  })
  assert.deepEqual(servicePorts(() => false, {}, defaults), defaults)
})

test("Simple onboarding defaults to Direct DOM, hides MCP in advanced, caps UI test timeout, and detects MCP permission cards", async () => {
  const dir = makeTempDir()
  let seenTimeout
  const driver = {
    async runPrompt(_prompt, opts) {
      seenTimeout = opts.timeoutMs
      return { text: "OK" }
    },
  }
  const svc = await startServer({ port: 0, mcpPort: 0, dataDir: dir, driver })
  try {
    assert.equal(svc.store.get().bridgeMode, "dom")
    const plugin = await pluginEntry.GeminiWebBridgePlugin({ magpie: { option: (_id, key) => (key === "local_proxy" ? false : undefined) } })
    const bridgeOpt = plugin.auth.options.find((o) => o.key === "bridge_mode")
    assert.equal(bridgeOpt?.default, "dom")

    const res = await fetch(`http://127.0.0.1:${svc.port}/api/ui/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-UI-Token": svc.store.uiToken },
      body: JSON.stringify({ protocol: "genai", prompt: "Reply with exactly: OK" }),
    })
    assert.equal(res.status, 200)
    assert.ok(seenTimeout <= 45_000)

    const html = fs.readFileSync(new URL("../ui/index.html", import.meta.url), "utf8")
    const advIdx = html.indexOf('id="advBody"')
    assert.ok(advIdx > 0)
    assert.ok(html.indexOf('id="btnOpenGemini"') < advIdx)
    assert.ok(html.indexOf('id="btnRunTest"') < advIdx)
    assert.ok(html.indexOf('id="btnTunnelToggle"') > advIdx)

    assert.equal(isMcpPermissionPrompt("Gemini Web Bridge Mcp\nLet Gemini use read inbox?\nDon't allow Allow once Always allow"), true)
    assert.equal(isMcpPermissionPrompt("允许 Gemini 使用工具？ 允许一次 始终允许"), true)
    assert.equal(isMcpPermissionPrompt("Use Allow once for a single run and Always allow to skip future prompts."), false)
    assert.equal(isMcpPermissionPrompt("OK"), false)

    // Verify abandoning /api/ui/test aborts the driver signal via res.on("close")
    let aborted = false
    const abortSvc = await startServer({
      port: 0,
      mcpPort: 0,
      dataDir: makeTempDir(),
      driver: {
        runPrompt(_p, { signal }) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true
              reject(Object.assign(new Error("aborted"), { httpStatus: 499 }))
            })
          })
        },
      },
    })
    try {
      const clientAc = new AbortController()
      const p = fetch(`http://127.0.0.1:${abortSvc.port}/api/ui/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-UI-Token": abortSvc.store.uiToken },
        body: JSON.stringify({ protocol: "genai", prompt: "hi" }),
        signal: clientAc.signal,
      }).catch(() => {})
      await new Promise((r) => setTimeout(r, 80))
      clientAc.abort()
      await p
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(aborted, true)
    } finally {
      await abortSvc.stop()
    }
  } finally {
    await svc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("Direct DOM compacts huge Antigravity system/tool prompts while preserving user message and marks single-turn chats as new", async () => {
  const bigTools = Array.from({ length: 20 }, (_, i) => ({
    type: "function",
    function: {
      name: `tool_${i}`,
      description: `Verbose tool description ${i} `.repeat(30),
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Very long parameter description ".repeat(20) },
          mode: { type: "string", enum: ["read", "write"], description: "Another long description ".repeat(20) },
          edits: {
            type: "array",
            description: "Nested edits ".repeat(15),
            items: { type: "object", properties: { line: { type: "integer", description: "Line number ".repeat(10) } }, required: ["line"] },
          },
          target: { anyOf: [{ type: "string" }, { $ref: "#/$defs/Target" }] },
        },
        required: ["path"],
      },
    },
  }))
  const parsed = parseChatRequest({
    model: "gemini-web-auto",
    messages: [
      { role: "system", content: "Long Antigravity system instruction. ".repeat(400) },
      { role: "user", content: "你好" },
    ],
    tools: bigTools,
  })
  const full = buildPromptText(parsed, { toolBridge: true })
  const compact = buildPromptText(parsed, { toolBridge: true, maxChars: 12_500 })
  assert.ok(full.length > 30_000)
  assert.ok(compact.length <= 12_500)
  assert.ok(compact.includes("[User]\n你好"))
  assert.ok(compact.includes('"name":"tool_0"'))

  let seenOpts
  await executeProtocolRequest(parsed, {
    async runPrompt(_prompt, opts) {
      seenOpts = opts
      return { text: "你好！有什么可以帮你？" }
    },
  })
  assert.equal(seenOpts.isNewConversation, true)
  // Nothing to trim at this size: Gemini Web gets the whole prompt, tool specs included.
  assert.equal(seenOpts.domPromptText, full)
  assert.ok(seenOpts.domPromptText.includes("[User]\n你好"))
  assert.ok(seenOpts.domPromptText.includes('"items":{"type":"object"'))
  assert.ok(seenOpts.domPromptText.includes('"$ref":"#/$defs/Target"'))

  // A lone tool-result turn (e.g. Responses continuation) must NOT reset the conversation
  let toolTurnOpts
  const toolOnly = parseResponsesRequest({
    model: "gemini-web-auto",
    input: [{ type: "function_call_output", call_id: "call_1", output: "done" }],
  })
  await executeProtocolRequest(toolOnly, {
    async runPrompt(_prompt, opts) {
      toolTurnOpts = opts
      return { text: "OK" }
    },
  })
  assert.equal(toolTurnOpts.isNewConversation, false)

  // System-only Chat Completions request IS a new conversation
  let sysOnlyOpts
  const sysOnly = parseChatRequest({
    model: "gemini-web-auto",
    messages: [{ role: "system", content: "Reply with OK" }],
  })
  await executeProtocolRequest(sysOnly, {
    async runPrompt(_prompt, opts) {
      sysOnlyOpts = opts
      return { text: "OK" }
    },
  })
  assert.equal(sysOnlyOpts.isNewConversation, true)
})

test("Model IDs map to Gemini Web mode tiers and are forwarded to driver.runPrompt", async () => {
  assert.equal(matchGeminiWebMode("gemini-web-auto"), null)
  assert.equal(matchGeminiWebMode("gemini-4-helium")?.key, "fast")
  assert.ok(matchGeminiWebMode("gemini-4-helium")?.labelPatterns.includes("氦"))
  assert.equal(matchGeminiWebMode("gemini-helium")?.key, "fast")
  assert.equal(matchGeminiWebMode("gemini-4-hydrogen")?.key, "fast")
  assert.equal(matchGeminiWebMode("gemini-3.6-flash")?.key, "fast")
  assert.equal(matchGeminiWebMode("gemini-4-neon")?.key, "pro")
  assert.equal(matchGeminiWebMode("gemini-4-carbon")?.key, "ultra")

  let seenModel
  const parsed = parseChatRequest({
    model: "gemini-mcp-bridge/gemini-4-carbon",
    messages: [{ role: "user", content: "hi" }],
  })
  await executeProtocolRequest(parsed, {
    async runPrompt(_prompt, opts) {
      seenModel = opts.model
      return { text: "OK" }
    },
  })
  assert.equal(seenModel, "gemini-4-carbon")
})

test("Tunnel strips proxy env vars & uses HTTP/2; submit script ignores feedback buttons; /api/ui/doctor reports checks", async () => {
  const cleanEnv = buildTunnelEnv({
    PATH: "/usr/bin",
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    ALL_PROXY: "socks5://127.0.0.1:7890",
    http_proxy: "http://127.0.0.1:7890",
    https_proxy: "http://127.0.0.1:7890",
    all_proxy: "socks5://127.0.0.1:7890",
    Https_Proxy: "http://127.0.0.1:7890",
    CUSTOM_FLAG: "keep",
  })
  assert.equal(cleanEnv.PATH, "/usr/bin")
  assert.equal(cleanEnv.CUSTOM_FLAG, "keep")
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "Https_Proxy"]) {
    assert.equal(k in cleanEnv, false)
  }

  const args = buildTunnelArgs("http://127.0.0.1:14329")
  assert.deepEqual(args, ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", "http://127.0.0.1:14329"])

  const submitScript = buildSubmitScript("hello")
  assert.match(submitScript, /feedback\|反馈/i)
  assert.match(submitScript, /getEditorText\(input\)\.length > 0/)

  const dir = makeTempDir()
  const svc = await startServer({
    port: 0,
    mcpPort: 0,
    dataDir: dir,
    driver: {
      async getStatus() {
        return { cdpConnected: false, cdpUrl: "http://127.0.0.1:29999", loggedIn: false }
      },
      async runPrompt() {
        return { text: "OK" }
      },
    },
  })
  try {
    const res = await fetch(`http://127.0.0.1:${svc.port}/api/ui/doctor`, {
      headers: { "X-UI-Token": svc.store.uiToken },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.equal(body.bridgeMode, "dom")
    assert.equal(Array.isArray(body.checks), true)
    assert.equal(body.checks.length, 4)
    assert.match(body.checks[1].detail, /Chrome 136\+/)
    assert.match(body.checks[1].detail, /29999/)
    assert.equal(body.checks[3].ok, true)

    svc.store.update({ bridgeMode: "mcp" })
    const mcpRes = await fetch(`http://127.0.0.1:${svc.port}/api/ui/doctor`, {
      headers: { "X-UI-Token": svc.store.uiToken },
    })
    const mcpBody = await mcpRes.json()
    assert.equal(mcpBody.checks[3].ok, false)
  } finally {
    await svc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("Skills blocks are preserved in long prompts, large MCP toolsets use ultra-compact signatures, and fenced tool calls parse cleanly", () => {
  const filler = "General coding guidelines and verbose boilerplate. ".repeat(450)
  const skillsBlock = [
    "<available_skills>",
    "- deploy-helper: Deploy project to staging. Read /workspace/.agents/skills/deploy-helper/SKILL.md before deploying.",
    "- db-migrator: Run schema migrations safely. Read /workspace/.agents/skills/db-migrator/SKILL.md.",
    "</available_skills>",
  ].join("\n")
  const mcpSection = [
    "## MCP Servers",
    "- github: use mcp__github__list_issues and mcp__github__create_issue",
    "- postgres: use mcp__postgres__query for read-only SQL",
  ].join("\n")
  const system = `${filler}\n\n${skillsBlock}\n\n${mcpSection}\n\n${filler}`

  const mcpTools = Array.from({ length: 85 }, (_, i) => ({
    type: "function",
    function: {
      name: `mcp__server${i}__run_action`,
      description: `Execute MCP tool #${i} against external service with detailed documentation. `.repeat(6),
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", description: "Target resource identifier. ".repeat(10) },
          payload: { type: "object", description: "Arbitrary JSON payload. ".repeat(10) },
          mode: { type: "string", enum: ["fast", "safe"] },
        },
        required: ["target"],
      },
    },
  }))

  const parsed = parseChatRequest({
    model: "gemini-4-hydrogen",
    messages: [
      { role: "system", content: system },
      { role: "user", content: "先读 deploy-helper skill，再调 mcp__server84__run_action" },
    ],
    tools: mcpTools,
  })

  const domPrompt = buildPromptText(parsed, { toolBridge: true, maxChars: 24_000 })
  assert.ok(domPrompt.length <= 24_000, `expected <= 24000, got ${domPrompt.length}`)
  assert.ok(domPrompt.includes("deploy-helper/SKILL.md"), "XML skills block must survive compaction")
  assert.ok(domPrompt.includes("mcp__postgres__query"), "Markdown MCP section must survive compaction")
  assert.ok(domPrompt.includes("mcp__server0__run_action(target*:string"), "ultra-compact signature must list first MCP tool")
  assert.ok(domPrompt.includes("mcp__server84__run_action(target*:string"), "ultra-compact signature must list last MCP tool")
  assert.ok(domPrompt.includes("先读 deploy-helper skill"), "user request must remain intact")

  const fencedOutput = [
    "```xml",
    '<client_tool_call id="call_mcp_1" name="mcp__server29__run_action">',
    "```json",
    '{"target": "prod-db"}',
    "```",
    "</client_tool_call>",
    "```",
  ].join("\n")
  const extracted = extractToolCallsFromText(fencedOutput)
  assert.equal(extracted.toolCalls.length, 1)
  assert.equal(extracted.toolCalls[0].name, "mcp__server29__run_action")
  assert.deepEqual(JSON.parse(extracted.toolCalls[0].arguments), { target: "prod-db" })
  assert.equal(extracted.text, "")

  // Adjacent code blocks outside the tool call must NOT be merged or corrupted
  const withAdjacentFences = [
    "```js\nfoo()\n```",
    "```js\nbar()\n```",
    '<client_tool_call id="call_adj" name="read_file">{"path": "a.js"}</client_tool_call>',
  ].join("\n")
  const adj = extractToolCallsFromText(withAdjacentFences)
  assert.equal(adj.toolCalls.length, 1)
  assert.equal(adj.text, "```js\nfoo()\n```\n```js\nbar()\n```")

  // Multiple tool calls wrapped in one CRLF markdown fence must leave no empty fence text
  const multiFenced = "```xml\r\n\r\n<client_tool_call id=\"c1\" name=\"read_file\">{\"path\":\"a\"}</client_tool_call>\r\n<client_tool_call id=\"c2\" name=\"read_file\">{\"path\":\"b\"}</client_tool_call>\r\n\r\n```"
  const multi = extractToolCallsFromText(multiFenced)
  assert.equal(multi.toolCalls.length, 2)
  assert.equal(multi.text, "")

  // Unfenced tool call between two separate code blocks must not merge their fences
  const betweenBlocks = [
    "```json\n{\"a\":1}\n```",
    '<client_tool_call id="c3" name="read_file">{"path":"x"}</client_tool_call>',
    "```\necho hi\n```",
  ].join("\n")
  const between = extractToolCallsFromText(betweenBlocks)
  assert.equal(between.toolCalls.length, 1)
  assert.equal(between.text, "```json\n{\"a\":1}\n```\n\n```\necho hi\n```")
})

test("Gemini citation markers are stripped in stream/non-stream, malformed tool calls auto-retry once, and usage pools parse cleanly", async () => {
  // 1. Citation marker stripping (plain, inside tool call JSON, and split across SSE chunks)
  assert.equal(stripGeminiCitations("[cite_start]Hello [cite: 1, 2]world[cite_end]!"), "Hello world!")
  const citedCall = extractToolCallsFromText(
    '[cite_start]<client_tool_call id="c1" name="read_file">{"path":"a.js"[cite: 1]}</client_tool_call>[cite_end]',
  )
  assert.equal(citedCall.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(citedCall.toolCalls[0].arguments), { path: "a.js" })
  assert.equal(citedCall.text, "")

  // Literal citation text inside valid JSON tool arguments must NOT be stripped
  const literalCiteArg = extractToolCallsFromText(
    '<client_tool_call id="c2" name="write_file">{"content":"keep [cite_start] and [cite: 1]"}</client_tool_call>',
  )
  assert.equal(literalCiteArg.toolCalls.length, 1)
  assert.deepEqual(JSON.parse(literalCiteArg.toolCalls[0].arguments), { content: "keep [cite_start] and [cite: 1]" })

  const cf = new CitationStreamFilter()
  const streamed = cf.push("Hi [ci") + cf.push("te: 1, 2]there [cite_st") + cf.push("art]ok[cite_end]") + cf.flush()
  assert.equal(streamed, "Hi there ok")

  // 2. Malformed <client_tool_call> auto-retries once in the same conversation (non-stream + stream)
  let nonStreamCalls = 0
  const retryDriver = {
    async runPrompt(_prompt, opts) {
      nonStreamCalls += 1
      if (nonStreamCalls === 1) {
        return { text: '<client_tool_call id="bad" name="read_file">{not valid json</client_tool_call>' }
      }
      assert.equal(opts.isNewConversation, false)
      return { text: '<client_tool_call id="good" name="read_file">{"path":"SKILL.md"}</client_tool_call>' }
    },
  }
  const parsedNonStream = parseChatRequest({
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: "read skill" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  const nonStreamRes = await executeProtocolRequest(parsedNonStream, retryDriver)
  const nonStreamJson = await nonStreamRes.json()
  assert.equal(nonStreamCalls, 2)
  assert.equal(nonStreamJson.choices[0].finish_reason, "tool_calls")
  assert.equal(nonStreamJson.choices[0].message.tool_calls[0].function.name, "read_file")
  assert.deepEqual(JSON.parse(nonStreamJson.choices[0].message.tool_calls[0].function.arguments), { path: "SKILL.md" })

  let streamCalls = 0
  const streamRetryDriver = {
    async runPrompt(_prompt, opts) {
      streamCalls += 1
      if (streamCalls === 1) {
        opts.onDelta?.('<client_tool_call id="bad" name="read_file">{broken</client_tool_call>')
        return { text: '<client_tool_call id="bad" name="read_file">{broken</client_tool_call>' }
      }
      assert.equal(opts.isNewConversation, false)
      return { text: '<client_tool_call id="good2" name="read_file">{"path":"SKILL.md"}</client_tool_call>' }
    },
  }
  const parsedStream = parseChatRequest({
    model: "gemini-4-hydrogen",
    stream: true,
    messages: [{ role: "user", content: "read skill" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
  })
  const streamRes = await executeProtocolRequest(parsedStream, streamRetryDriver)
  const sseText = await streamRes.text()
  assert.equal(streamCalls, 2)
  assert.match(sseText, /"name":"read_file"/)
  assert.match(sseText, /"finish_reason":"tool_calls"/)

  // Unrecovered malformed tool call returns HTTP 502 instead of silently dropping it
  const alwaysBrokenDriver = {
    async runPrompt() {
      return {
        text: '<client_tool_call id="ok1" name="read_file">{"path":"a"}</client_tool_call><client_tool_call id="bad2" name="read_file">{broken</client_tool_call>',
      }
    },
  }
  const brokenRes = await executeProtocolRequest(parsedNonStream, alwaysBrokenDriver)
  assert.equal(brokenRes.status, 502)

  // 3. Gemini usage payload parsing + /api/ui/usage endpoint
  const usageSample = JSON.stringify([
    {
      data: {
        viewer: {
          usagePools: [
            { poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.04, gxu: { windowRefreshesAt: "2026-12-17T17:01:56Z" } },
            { poolType: "BOUNDED_CAP_DAILY", percentageUsed: 0, gxu: null },
            { poolType: "GXU_WEEKLY", percentageUsed: 0.256, gxu: { windowRefreshesAt: "2026-12-22T20:01:56Z" } },
          ],
        },
      },
    },
  ])
  const parsedUsage = parseGeminiUsagePayload(usageSample)
  assert.equal(parsedUsage.windows.length, 2)
  assert.deepEqual(parsedUsage.windows[0], {
    name: "5 hours",
    used: 4,
    span: 18000,
    resetsAt: "2026-12-17T17:01:56.000Z",
  })
  assert.deepEqual(parsedUsage.windows[1], {
    name: "7 days",
    used: 26,
    span: 604800,
    resetsAt: "2026-12-22T20:01:56.000Z",
  })

  const dir = makeTempDir()
  const svc = await startServer({
    port: 0,
    mcpPort: 0,
    dataDir: dir,
    driver: {
      async getStatus() { return { cdpConnected: true, loggedIn: true } },
      async getUsage() { return { user: "alice@gmail.com", windows: parsedUsage.windows } },
      async runPrompt() { return { text: "OK" } },
    },
  })
  try {
    const uRes = await fetch(`http://127.0.0.1:${svc.port}/api/ui/usage`, {
      headers: { "X-UI-Token": svc.store.uiToken },
    })
    assert.equal(uRes.status, 200)
    const uBody = await uRes.json()
    assert.equal(uBody.user, "alice@gmail.com")
    assert.equal(uBody.windows.length, 2)
  } finally {
    await svc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("Poll script reads replies from the redesigned Gemini Web UI and ignores the thinking card", () => {
  const poll = (nodes) => {
    const document = {
      head: { appendChild() {} },
      createElement: () => ({ remove() {} }),
      querySelector: () => null,
      querySelectorAll: (sel) => nodes[sel] || [],
    }
    return new Function("document", `return ${buildPollScript()}`)(document)
  }
  const turn = (status, text) => ({
    getAttribute: (name) => (name === "data-turn-status" ? status : null),
    querySelector: (sel) => (sel === "[data-model-response-turn-id]" && text != null ? { innerText: text } : null),
  })
  const redesigned = '[data-test-id="model-response"]'

  const thinking = poll({ [redesigned]: [turn("settled", "old reply"), turn("streaming", null)] })
  assert.equal(thinking.responseCount, 2)
  assert.equal(thinking.generating, true)
  assert.equal(thinking.latestText, "")

  const settled = poll({ [redesigned]: [turn("settled", "old reply"), turn("settled", " OK\n")] })
  assert.equal(settled.responseCount, 2)
  assert.equal(settled.generating, false)
  assert.equal(settled.latestText, "OK")

  const legacy = poll({
    "model-response .markdown, model-response message-content, .model-response-text, message-content": [{ innerText: "legacy" }],
  })
  assert.equal(legacy.responseCount, 1)
  assert.equal(legacy.latestText, "legacy")
})

test("Gemini Web progress lines stream as reasoning, never as answer text", async () => {
  const poll = (line) => {
    const turn = {
      getAttribute: () => "streaming",
      querySelector: (sel) => (sel === '[data-testid="chat-thought-card"]' ? { innerText: line } : null),
    }
    const document = {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === '[data-test-id="model-response"]' ? [turn] : []),
    }
    return new Function("document", `return ${buildPollScript()}`)(document)
  }
  for (const placeholder of ["正在思考…", "Thinking...", "Thinking…", ""]) assert.equal(poll(placeholder).thinkingText, "")
  assert.equal(poll("Calculating bill split").thinkingText, "Calculating bill split")
  assert.equal(poll("Calculating bill split").latestText, "")

  const driver = {
    async runPrompt(_prompt, { onThinking, onDelta }) {
      onThinking("Calculating bill split")
      onDelta("OK")
      return { text: "OK", transport: "dom" }
    },
  }
  const events = async (parsed) =>
    (await (await executeProtocolRequest(parsed, driver, { mode: "dom" })).text())
      .split("\n\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)))

  const chat = await events(parseChatRequest({ model: "gemini-web-auto", stream: true, messages: [{ role: "user", content: "hi" }] }))
  const deltas = chat.map((e) => e.choices[0].delta)
  assert.equal(deltas.map((d) => d.reasoning_content || "").join(""), "Calculating bill split\n")
  assert.equal(deltas.map((d) => d.content || "").join(""), "OK")

  const genai = await events(parseGenaiRequest({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }, "gemini-web-auto", true))
  const parts = genai.flatMap((e) => e.candidates[0].content.parts)
  assert.deepEqual(parts, [{ text: "Calculating bill split\n", thought: true }, { text: "OK" }])
})

test("Reply text keeps code blocks verbatim as fenced markdown and holds back an open fence", async () => {
  const { readReplyText } = await import("../lib/browser-driver.mjs")
  const fence = "```"
  const json = '{"content":"<html lang=\\"zh-CN\\"><style>*{margin:0}</style>"}\n'
  const read = (streaming, after) => {
    const markers = new Map()
    const code = { textContent: json, getAttribute: (n) => (n === "data-code-language" ? "json" : null) }
    const block = {
      querySelector: (sel) => (sel === "pre code" ? code : null),
      setAttribute() {},
      removeAttribute() {},
      parentNode: { insertBefore: (m) => markers.set("block", m) },
    }
    const el = {
      querySelectorAll: (sel) => (sel.split(", ").includes("code-block") ? [block] : []),
      // The rendered header ("JSON") and the code are hidden; only the marker line shows.
      get innerText() {
        return ['<client_tool_call id="call_1" name="write_file">', markers.get("block")?.textContent ?? "JSON\nbroken", after].join("\n")
      },
    }
    globalThis.document = {
      head: { appendChild() {} },
      createElement: () => {
        const m = { textContent: "", remove: () => markers.delete("block") }
        return m
      },
    }
    try {
      return readReplyText(el, streaming)
    } finally {
      delete globalThis.document
    }
  }
  const done = read(false, "</client_tool_call>")
  assert.equal(done, `<client_tool_call id="call_1" name="write_file">\n${fence}json\n${json.trimEnd()}\n${fence}\n</client_tool_call>`)
  const { toolCalls, malformedCount } = extractToolCallsFromText(done)
  assert.equal(malformedCount, 0)
  assert.equal(JSON.parse(toolCalls[0].arguments).content, '<html lang="zh-CN"><style>*{margin:0}</style>')
  // Still streaming with the block last: no closing fence yet, so later snapshots only append.
  const open = read(true, "")
  assert.ok(done.startsWith(open))
  assert.ok(!open.endsWith(fence))
})

test("SVG picture blocks are read through their copy button without touching the clipboard", async () => {
  const { readReplyText } = await import("../lib/browser-driver.mjs")
  const svg = '<svg viewBox="0 0 10 10"><circle r="4"/></svg>'
  const realWrites = []
  const clipboard = { writeText: async (t) => realWrites.push(t) }
  const markers = new Map()
  let clicks = 0
  const block = {
    tagName: "SVG-CODE-BLOCK",
    querySelector: (sel) => (sel.includes(".copy-button button") ? { click: () => { clicks++; clipboard.writeText(svg) } } : null),
    setAttribute() {},
    removeAttribute() {},
    parentNode: { insertBefore: (m) => markers.set("block", m) },
  }
  const el = {
    querySelectorAll: (sel) => (sel.split(", ").includes("svg-code-block") ? [block] : []),
    get innerText() {
      return ["Here is the SVG:", markers.get("block")?.textContent ?? "SVG", "Save it as pelican.svg."].join("\n")
    },
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true })
  globalThis.window = {}
  globalThis.document = {
    head: { appendChild() {} },
    createElement: () => ({ textContent: "", remove: () => markers.delete("block") }),
  }
  try {
    const first = {}
    assert.equal(readReplyText(el, false, first), "Here is the SVG:")
    assert.equal(first.pending, true)
    const second = {}
    assert.equal(readReplyText(el, false, second), "Here is the SVG:\n```svg\n" + svg + "\n```\nSave it as pelican.svg.")
    assert.equal(second.pending, undefined)
    assert.equal(clicks, 1)
    assert.deepEqual(realWrites, [])
  } finally {
    delete globalThis.window
    delete globalThis.document
    if (saved) Object.defineProperty(globalThis, "navigator", saved)
    else delete globalThis.navigator
  }
})
