// End-to-end flow on Windows: the plugin itself starts Chrome/Edge, opens "gemini.google.com"
// (a local stand-in, see fake-gemini.mjs) and answers real HTTP requests.
// Usage: bun|node test/windows/flow.mjs <basic|tough>
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { startFakeGemini } from "./fake-gemini.mjs"

const group = process.argv[2] || "basic"
const HERE = path.dirname(fileURLToPath(import.meta.url))
const local = process.env.FLOW_LOCAL === "1" // dry run on a developer machine: own ports, own headless Chrome
const PORT = local ? 24328 : 14328
const MCP_PORT = local ? 24329 : 14329
const CDP = `http://127.0.0.1:${local ? 29339 : 29229}`
const BASE = `http://127.0.0.1:${PORT}`
const work = process.env.FLOW_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "gmb-flow-"))
const shots = process.env.FLOW_SHOTS || work
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const fake = await startFakeGemini({ port: local ? 24443 : 443, dir: work })
let chrome = null
if (local) {
  process.env.GEMINI_WEB_BRIDGE_DIR = path.join(work, "data 测试")
  process.env.GEMINI_WEB_CDP_URL = CDP
  const { findChromeBinary } = await import("../../lib/browser-driver.mjs")
  chrome = spawn(findChromeBinary(), [
    "--headless=new", "--remote-debugging-port=29339", `--user-data-dir=${path.join(work, "profile")}`, "--no-first-run",
    "--host-resolver-rules=MAP gemini.google.com 127.0.0.1:24443", "--ignore-certificate-errors", "about:blank",
  ], { stdio: "ignore" })
  await sleep(2500)
}

const { GeminiWebBridgePlugin } = await import("../../index.mjs")
const { StateStore, defaultDataDir } = await import("../../lib/store.mjs")
const { findChromeBinary } = await import("../../lib/browser-driver.mjs")
const usage = []
const magpie = { option: () => undefined, usage: (id, u) => usage.push(u) }
const options = { port: PORT, mcp_port: MCP_PORT }

const results = []
async function step(name, fn) {
  const t0 = Date.now()
  try {
    const note = await fn()
    results.push(true)
    console.log(`✔ ${name} (${Date.now() - t0}ms)${note ? ` — ${note}` : ""}`)
  } catch (err) {
    results.push(false)
    console.log(`✖ ${name} (${Date.now() - t0}ms)\n${String(err?.stack || err).split("\n").slice(0, 14).map((l) => `    ${l}`).join("\n")}`)
  }
}
async function until(fn, ms = 15_000, what = "condition") {
  const end = Date.now() + ms
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null)
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await sleep(200)
  }
}

let apiKey = ""
let uiToken = ""
const ui = async (p, body) => {
  const res = await fetch(`${BASE}/api/ui/${p}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-ui-token": uiToken },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return res.json()
}
const post = (p, body, init = {}) => fetch(`${BASE}${p}`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, "x-api-key": apiKey, "x-goog-api-key": apiKey },
  body: JSON.stringify(body),
  ...init,
})
const chat = async (messages, extra = {}) => {
  const res = await post("/v1/chat/completions", { model: "gemini-web-auto", messages, ...extra })
  const data = await res.json()
  assert.equal(res.status, 200, JSON.stringify(data))
  return data.choices[0].message
}
const user = (content) => ({ role: "user", content })
const flat = (s) => s.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim()
const lastTurn = () => fake.turns.at(-1)

// Minimal CDP client for checks and screenshots.
async function page(match, fn) {
  const list = await (await fetch(`${CDP}/json/list`)).json()
  const t = list.find((x) => x.type === "page" && x.url.includes(match))
  assert.ok(t, `no tab matches ${match}: ${list.map((x) => x.url)}`)
  const ws = new WebSocket(t.webSocketDebuggerUrl)
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad })
  let id = 0
  const send = (method, params = {}) => new Promise((ok, bad) => {
    const mine = ++id
    const on = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id !== mine) return
      ws.removeEventListener("message", on)
      m.error ? bad(new Error(m.error.message)) : ok(m.result)
    }
    ws.addEventListener("message", on)
    ws.send(JSON.stringify({ id: mine, method, params }))
  })
  const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value
  try {
    return await fn({ send, evaluate, id: t.id })
  } finally {
    ws.close()
  }
}
const shot = (match, name) => page(match, async ({ send }) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" })
  fs.writeFileSync(path.join(shots, name), Buffer.from(data, "base64"))
})

const TOOLS = [
  { type: "function", function: { name: "write_to_file", description: "Write a file", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
]
const HTML = '<!doctype html>\r\n<html><style>a:hover{color:red}</style><title>"引号" \\ 反斜杠</title></html>\r\n'
const WIN_PATH = "C:\\Users\\张三\\新建 文件夹\\index.html"

const plugin = await GeminiWebBridgePlugin({ magpie }, options)

await step("插件启动本地网关，数据目录可读写", async () => {
  const health = await until(async () => (await fetch(`${BASE}/health`)).json(), 15_000, "gateway")
  assert.equal(health.ok, true)
  assert.equal(health.mcpListening, true)
  const dir = defaultDataDir()
  apiKey = new StateStore().get().apiKey
  assert.match(apiKey, /^gwb_/)
  const html = await (await fetch(`${BASE}/`)).text()
  uiToken = JSON.parse(/UI_TOKEN = ("[^"]+")/.exec(html)[1])
  return dir
})

if (!local) {
  await step("未打开浏览器时，环境诊断能找到浏览器程序", async () => {
    const d = await ui("doctor")
    assert.equal(d.checks[0].ok, true, d.checks[0].detail)
    assert.equal(d.checks[1].ok, false)
    return d.checks[0].detail
  })
}

fake.signedIn = false
await step("点「打开 Gemini」：插件自己启动专用浏览器", async () => {
  const r = await ui("browser/open", { url: "https://gemini.google.com/app" })
  assert.equal(r.ok, true, r.error)
  const s = await until(async () => { const { browser } = await ui("status"); return browser.geminiTabOpen && browser }, 15_000, "Gemini tab")
  assert.match(s.tabUrl, /gemini\.google\.com/)
  return `${s.browser} · ${s.tabUrl}`
})

await step("未登录时给出明确提示，不会卡住", async () => {
  assert.equal((await ui("status")).browser.loggedIn, false)
  const t0 = Date.now()
  const res = await post("/v1/chat/completions", { model: "gemini-web-auto", messages: [user("hi")] })
  const data = await res.json()
  assert.equal(res.status, 401, JSON.stringify(data))
  assert.ok(Date.now() - t0 < 12_000)
  return data.error.message.slice(0, 90)
})

fake.signedIn = true
await step("登录后状态变为就绪", async () => {
  await page("gemini.google.com", ({ send }) => send("Page.reload"))
  await until(async () => (await ui("status")).browser.loggedIn, 15_000, "signed-in state")
  const d = await ui("doctor")
  assert.equal(d.ok, true, JSON.stringify(d.checks))
})

if (group === "basic") {
  await step("控制台一键测试", async () => {
    fake.reply = () => "测试通过"
    for (const protocol of ["genai", "openai"]) {
      const r = await ui("test", { protocol, model: "gemini-web-auto", prompt: "你好" })
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.match(JSON.stringify(r.data), /测试通过/)
    }
  })

  const history = [user('第一行：中文、emoji 🎋、"引号"\r\n  第二行：C:\\Users\\张三\\a.txt\r\n\r\n第四行 <b>标签</b> `代码` ${x}')]
  let chatUrl
  await step("中文 + 换行 + Windows 路径原样送进网页", async () => {
    const n = fake.turns.length
    fake.reply = () => "第一轮回复：好的。"
    const m = await chat(history)
    assert.equal(m.content, "第一轮回复：好的。")
    assert.equal(fake.turns.length, n + 1, "prompt must be sent exactly once")
    assert.equal(flat(lastTurn().text), flat(history[0].content))
    chatUrl = await page("gemini.google.com", ({ evaluate }) => evaluate("location.pathname"))
    assert.match(chatUrl, /^\/app\/\w+/)
    history.push(m)
  })

  await step("第二轮留在同一个对话，只发新内容", async () => {
    history.push(user("第二轮问题"))
    fake.reply = () => "第二轮回复"
    await chat(history)
    assert.equal(`/app/${lastTurn().chat}`, chatUrl)
    assert.match(lastTurn().text, /第二轮问题/)
    assert.doesNotMatch(lastTurn().text, /第一行/)
  })

  await step("流式工具调用：反斜杠路径和 HTML 内容不损坏", async () => {
    fake.reply = () => [
      { text: '我来写文件。\n<client_tool_call id="call_9" name="write_to_file">' },
      { lang: "json", code: JSON.stringify({ path: WIN_PATH, content: HTML }, null, 2) },
      { text: "</client_tool_call>" },
    ]
    const res = await post("/v1/chat/completions", { model: "gemini-web-auto", stream: true, tools: TOOLS, messages: [user("写一个网页")] })
    const chunks = (await res.text()).split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)))
    const call = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])[0]
    assert.ok(call, JSON.stringify(chunks).slice(0, 600))
    assert.deepEqual(JSON.parse(call.function.arguments), { path: WIN_PATH, content: HTML })
  })

  await step("Anthropic / Responses / Gemini 原生三种接口", async () => {
    fake.reply = () => "三种接口都通"
    const a = await (await post("/v1/messages", { model: "gemini-web-auto", max_tokens: 99, messages: [user("A 接口")] })).json()
    assert.equal(a.content?.[0]?.text, "三种接口都通", JSON.stringify(a))
    const r = await (await post("/v1/responses", { model: "gemini-web-auto", input: "R 接口" })).json()
    assert.match(JSON.stringify(r.output), /三种接口都通/)
    const g = await (await post("/v1beta/models/gemini-web-auto:generateContent", { contents: [{ role: "user", parts: [{ text: "G 接口" }] }] })).json()
    assert.equal(g.candidates?.[0]?.content?.parts?.[0]?.text, "三种接口都通", JSON.stringify(g))
  })

  await step("切换模型和思考等级", async () => {
    fake.reply = (t) => `${t.mode}/${t.level}`
    assert.equal((await chat([user("切到 Neon")], { model: "gemini-4-neon", reasoning_effort: "high" })).content, "4 Neon/高")
    assert.equal((await chat([user("切到 Helium")], { model: "gemini-4-helium", reasoning_effort: "low" })).content, "4 Helium/低")
  })

  await step("上传图片", async () => {
    const png = fs.readFileSync(path.join(HERE, "..", "..", "page", "icon.png"))
    fake.reply = (t) => `收到 ${t.files.length} 个附件`
    const m = await chat([user([{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }])])
    assert.equal(m.content, "收到 1 个附件")
    assert.equal(lastTurn().files[0].sha, crypto.createHash("sha256").update(png).digest("hex"))
  })

  await step("经 Magpie 插件接口调用，并读取额度", async () => {
    const auth = async () => ({ type: "api", key: "local" })
    const { baseURL, fetch: call } = await plugin.auth.loader(auth)
    fake.reply = () => "插件接口通"
    const res = await call(`${baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "gemini-web-auto", messages: [user("来自 Magpie")] }) })
    assert.equal((await res.json()).choices[0].message.content, "插件接口通")
    assert.equal(usage.length, 1)
    const q = await plugin.auth.usage(auth)
    assert.deepEqual(q.windows.map((w) => w.used), [12, 34], JSON.stringify(q))
  })
}

if (group === "tough") {
  await step("10 万字长提示完整送达，只发一次", async () => {
    const n = fake.turns.length
    const long = Array.from({ length: 2500 }, (_, i) => `第 ${i} 行：function demo${i}() { return "值 ${i}" }`).join("\r\n")
    fake.reply = () => "长文收到"
    const t0 = Date.now()
    assert.equal((await chat([user(long)])).content, "长文收到")
    assert.equal(fake.turns.length, n + 1)
    assert.equal(flat(lastTurn().text), flat(long))
    return `${long.length} 字，${Date.now() - t0}ms`
  })

  await step("两个任务同时来：排队处理，各用各的对话", async () => {
    const n = fake.turns.length
    fake.reply = (t) => `答${/任务([甲乙])/.exec(t.text)[1]}`
    const [a, b] = await Promise.all([chat([user("任务甲")]), chat([user("任务乙")])])
    assert.deepEqual([a.content, b.content], ["答甲", "答乙"])
    assert.equal(fake.turns.length, n + 2)
  })

  await step("客户端中途取消后，下一次请求正常", async () => {
    fake.slow = true
    fake.reply = () => "慢慢说".repeat(60)
    const ac = new AbortController()
    const n = fake.turns.length
    const pending = post("/v1/chat/completions", { model: "gemini-web-auto", stream: true, messages: [user("会被取消")] }, { signal: ac.signal }).then((r) => r.text())
    await until(() => fake.turns.length > n, 15_000, "submitted prompt")
    await sleep(1200)
    ac.abort()
    await pending.catch(() => {})
    fake.slow = false
    fake.reply = () => "恢复正常"
    assert.equal((await chat([user("取消之后")])).content, "恢复正常")
  })

  await step("Gemini 网页打不开时说清楚是网络问题，恢复后继续原来的对话", async () => {
    fake.reply = () => "第一轮"
    const talk = [user("断网前的问题")]
    talk.push(await chat(talk), user("断网时的问题"))
    const id = await page("gemini.google.com", ({ evaluate }) => evaluate("location.pathname.split('/').pop()"))
    assert.match(id, /^\w{6,}$/)
    await chat([user("另一个对话")])
    // Without its links the tab has to load the first chat from the network again.
    await page("gemini.google.com", ({ evaluate }) => evaluate("document.querySelectorAll('a[href]').forEach((a) => a.remove())"))
    await fake.close()
    let message
    for (let i = 0; i < 2; i++) { // the second one starts from the browser's error page
      const res = await post("/v1/chat/completions", { model: "gemini-web-auto", messages: talk })
      const data = await res.json()
      assert.equal(res.status, 503, JSON.stringify(data))
      message = data.error.message
      assert.match(message, /打不开 Gemini 网页（ERR_\w+）/)
    }
    const { browser } = await ui("status")
    assert.match(browser.netError, /^ERR_/)
    assert.equal(browser.loggedIn, false)
    assert.match((await ui("doctor")).checks[2].detail, /网络或代理/)
    await fake.listen()
    fake.reply = () => "网络恢复"
    assert.equal((await chat(talk)).content, "网络恢复")
    assert.equal(lastTurn().chat, id, "continues the same Gemini chat")
    assert.doesNotMatch(lastTurn().text, /断网前/)
    return message.slice(0, 40)
  })

  await step("状态接口响应速度（不拖慢网关）", async () => {
    const t0 = Date.now()
    for (let i = 0; i < 5; i++) await (await fetch(`${BASE}/health`)).json()
    const ms = Math.round((Date.now() - t0) / 5)
    assert.ok(ms < 150, `/health took ${ms}ms on average`)
    return `平均 ${ms}ms`
  })

  await step("插件进程重复启动时复用已有网关", async () => {
    const code = `
      const { GeminiWebBridgePlugin } = await import(${JSON.stringify(new URL("../../index.mjs", import.meta.url).href)})
      const p = await GeminiWebBridgePlugin({ magpie: { option: () => undefined } }, ${JSON.stringify(options)})
      const { baseURL, fetch } = await p.auth.loader(async () => ({ key: "local" }))
      const r = await fetch(baseURL + "/chat/completions", { method: "POST", body: JSON.stringify({ model: "gemini-web-auto", messages: [{ role: "user", content: "第二个进程" }] }) })
      console.log((await r.json()).choices[0].message.content)
      process.exit(0)`
    fake.reply = () => "复用成功"
    const file = path.join(work, "second.mjs")
    fs.writeFileSync(file, code)
    const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "inherit"] })
    let out = ""
    child.stdout.on("data", (d) => (out += d))
    await new Promise((resolve) => child.on("exit", resolve))
    assert.match(out, /复用成功/)
  })

  await step("控制台页面显示正常", async () => {
    await fetch(`${CDP}/json/new?${encodeURIComponent(`${BASE}/`)}`, { method: "PUT" })
    const text = await until(() => page(`127.0.0.1:${PORT}`, async ({ evaluate }) => {
      const t = await evaluate("document.body.innerText")
      return /已登录 Gemini Web/.test(t) && t
    }), 15_000, "console status")
    const quit = await page(`127.0.0.1:${PORT}`, ({ evaluate }) => evaluate("document.getElementById('quitKey').textContent"))
    if (process.platform === "win32") assert.equal(quit, "Ctrl+Q")
    assert.ok(text.length > 100)
    await shot(`127.0.0.1:${PORT}`, `console-${process.env.FLOW_NAME || "local"}.png`)
    await page(`127.0.0.1:${PORT}`, ({ id }) => fetch(`${CDP}/json/close/${id}`))
  })

  if (!local) {
    await step("用户关掉浏览器后，下一次请求自动重新打开", async () => {
      const { webSocketDebuggerUrl } = await (await fetch(`${CDP}/json/version`)).json()
      const ws = new WebSocket(webSocketDebuggerUrl)
      await new Promise((r) => { ws.onopen = r })
      ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
      await until(async () => !(await fetch(`${CDP}/json/version`).then(() => true, () => false)), 15_000, "browser exit")
      fake.reply = () => "重新打开成功"
      assert.equal((await chat([user("浏览器关了")])).content, "重新打开成功")
      const tabs = (await (await fetch(`${CDP}/json/list`)).json()).filter((t) => t.type === "page" && t.url.includes("gemini.google.com"))
      return `Gemini 标签页 ${tabs.length} 个`
    })
  }
}

await shot("gemini.google.com", `gemini-${process.env.FLOW_NAME || "local"}-${group}.png`).catch((e) => console.log("screenshot failed:", e.message))
const trace = path.join(defaultDataDir(), "request-trace.jsonl")
if (fs.existsSync(trace)) console.log(`\n每个请求的步骤耗时：\n${fs.readFileSync(trace, "utf8")}`)
const failed = results.filter((ok) => !ok).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
chrome?.kill()
process.exit(failed ? 1 : 0)
