import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MODELS,
  PACKAGE_VERSION,
  PROVIDER_ID,
  PROVIDER_NAME,
} from "./lib/constants.mjs"
import { StateStore, maskSecret } from "./lib/store.mjs"
import { SandboxedMcpServer } from "./lib/mcp-server.mjs"
import { TunnelManager, findCloudflared } from "./lib/tunnel.mjs"
import { GeminiBrowserDriver, findChromeBinary } from "./lib/browser-driver.mjs"
import { GENAI_PATH, genaiError, genaiModels, parseGenaiRequest } from "./lib/genai.mjs"
import {
  buildModelsListResponse,
  buildProtocolErrorResponse,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./lib/translator.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_HTML_PATH = path.join(HERE, "ui", "index.html")
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || "").toLowerCase())
}

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8")
  const bb = Buffer.from(String(b || ""), "utf8")
  if (ba.length === 0 || ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function readReqBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error(`Request body exceeded ${maxBytes} bytes`))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function ownOrigins(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`])
}

function ownHosts(port) {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
}

function corsHeaders(req, { port, allowNullOrigin = false } = {}) {
  const origin = req?.headers?.origin
  const headers = { Vary: "Origin" }
  if (!origin) return headers
  const lower = String(origin).toLowerCase()
  if (ownOrigins(port).has(lower) || (origin === "null" && allowNullOrigin)) {
    headers["Access-Control-Allow-Origin"] = origin
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Api-Key, X-Goog-Api-Key, X-UI-Token, Anthropic-Version"
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
  }
  return headers
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  })
  res.end(JSON.stringify(obj))
}

async function pipeWebResponse(res, webRes, extraHeaders = {}) {
  const headers = { ...extraHeaders }
  webRes.headers.forEach((v, k) => {
    headers[k] = v
  })
  res.writeHead(webRes.status, headers)
  if (!webRes.body) {
    res.end()
    return
  }
  const reader = webRes.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) res.write(Buffer.from(value))
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
    res.end()
  }
}

export async function startServer({
  host = DEFAULT_LOCAL_HOST,
  port = null,
  mcpPort = null,
  dataDir = null,
  autoStartTunnel = false,
  driver = null,
  silentOnBusy = false,
  releaseOnStdinEnd = false,
} = {}) {
  const store = new StateStore(dataDir || undefined)
  const cfg = store.get()
  const listenPort = Number(port ?? cfg.port ?? DEFAULT_LOCAL_PORT)
  const listenMcpPort = Number(mcpPort ?? cfg.mcpPort ?? 14329)

  if (!isLoopbackHost(host) && (!cfg.requireApiKey || !cfg.apiKey)) {
    throw new Error("Refusing to bind on a non-loopback address without API key authentication enabled")
  }

  const mcpServer = new SandboxedMcpServer({ store, port: listenMcpPort })
  await mcpServer.start()

  const tunnel = new TunnelManager({ store, mcpPort: mcpServer.port })
  const activeDriver = driver || new GeminiBrowserDriver({ store, mcpServer, tunnel })
  const recentLogs = []

  const pushLog = (entry) => {
    recentLogs.unshift({ at: new Date().toISOString(), ...entry })
    if (recentLogs.length > 50) recentLogs.length = 50
  }

  if (autoStartTunnel) {
    tunnel.start(mcpServer.port).catch(() => {})
  }

  let actualPort = listenPort

  const checkApiAuth = (req) => {
    const state = store.get()
    if (!state.requireApiKey) return true
    const auth = String(req.headers.authorization || "")
    const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : ""
    const xApiKey = String(req.headers["x-api-key"] || "").trim()
    const token = bearer || xApiKey || String(req.headers["x-goog-api-key"] || "").trim()
    return timingSafeEquals(token, state.apiKey)
  }

  const checkUiAuth = (req) => {
    const token = String(req.headers["x-ui-token"] || "").trim()
    return timingSafeEquals(token, store.uiToken)
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${DEFAULT_LOCAL_HOST}:${actualPort}`)
    const pathname = urlObj.pathname

    // Host header DNS-rebinding protection on loopback
    if (isLoopbackHost(host)) {
      const reqHost = String(req.headers.host || "").toLowerCase()
      if (reqHost && !ownHosts(actualPort).has(reqHost)) {
        return sendJson(res, 403, { error: { message: "Forbidden Host header", type: "forbidden_host" } })
      }
    }

    const isHealth = pathname === "/health" || pathname === "/health.svg"
    const isUiApi = pathname.startsWith("/api/ui/")
    const origin = req.headers.origin

    // Origin protection: block untrusted web origins (allow own origins, Magpie reverse-proxy with valid UI token, or null origin on health/UI API)
    if (origin) {
      const lower = String(origin).toLowerCase()
      const hasValidUiToken = isUiApi && checkUiAuth(req)
      const isLocalOrigin = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(lower)
      const allowed =
        ownOrigins(actualPort).has(lower) ||
        hasValidUiToken ||
        (isHealth && (isLocalOrigin || origin === "null")) ||
        (origin === "null" && isUiApi)
      if (!allowed) {
        return sendJson(res, 403, { error: { message: "Forbidden Origin", type: "forbidden_origin" } })
      }
    }

    const cors = corsHeaders(req, { port: actualPort, allowNullOrigin: isHealth || isUiApi })

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors)
      res.end()
      return
    }

    // Require JSON Content-Type on POST endpoints
    if (req.method === "POST") {
      const ct = String(req.headers["content-type"] || "").toLowerCase()
      if (!ct.includes("application/json")) {
        return sendJson(
          res,
          415,
          { error: { message: "Content-Type must be application/json", type: "invalid_request_error" } },
          cors,
        )
      }
    }

    // Health check SVG probe (for Magpie boot.js CSP-safe readiness probe)
    if (req.method === "GET" && pathname === "/health.svg") {
      res.writeHead(200, {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "no-store",
        ...cors,
      })
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
      return
    }

    // A newer plugin version asks this (older) gateway to step down so it can bind the port.
    // Only callers that can read the shared state file (same user, same machine) know the key.
    if (req.method === "POST" && pathname === "/api/internal/retire") {
      const auth = String(req.headers.authorization || "")
      const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : ""
      if (origin || !timingSafeEquals(token, store.get().apiKey)) {
        return sendJson(res, 403, { error: { message: "Forbidden", type: "forbidden" } })
      }
      sendJson(res, 200, { ok: true, version: PACKAGE_VERSION })
      setTimeout(() => {
        stop().catch(() => {})
        server.closeIdleConnections?.()
      }, 50)
      return
    }

    // Health check (public to loopback & Magpie sandboxed panel)
    if (req.method === "GET" && pathname === "/health") {
      return sendJson(
        res,
        200,
        {
          ok: true,
          service: PROVIDER_ID,
          name: PROVIDER_NAME,
          version: PACKAGE_VERSION,
          port: actualPort,
          mcpPort: mcpServer.port,
          mcpListening: mcpServer.listening,
          tunnel: {
            running: Boolean(tunnel.getStatus()?.running),
            mode: tunnel.getStatus()?.mode || "none",
          },
        },
        cors,
      )
    }

    // Console UI HTML (no X-Frame-Options so Magpie sidebar page iframe renders)
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      if (origin === "null") {
        return sendJson(res, 403, { error: { message: "Forbidden Origin", type: "forbidden_origin" } })
      }
      let html = fs.existsSync(UI_HTML_PATH)
        ? fs.readFileSync(UI_HTML_PATH, "utf8")
        : "<!doctype html><h1>Gemini MCP Bridge</h1>"
      html = html.replace("__GWB_UI_TOKEN__", JSON.stringify(store.uiToken))
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      })
      res.end(html)
      return
    }

    // Console UI API (requires X-UI-Token)
    if (isUiApi) {
      if (!checkUiAuth(req)) {
        return sendJson(res, 401, { error: "unauthorized_ui" }, cors)
      }

      if (req.method === "GET" && pathname === "/api/ui/status") {
        const browser = await activeDriver.getStatus()
        const state = store.get()
        return sendJson(
          res,
          200,
          {
            ok: true,
            providerId: PROVIDER_ID,
            version: PACKAGE_VERSION,
            gateway: {
              port: actualPort,
              genaiBaseUrl: `http://${DEFAULT_LOCAL_HOST}:${actualPort}`,
              openaiBaseUrl: `http://${DEFAULT_LOCAL_HOST}:${actualPort}/v1`,
              anthropicBaseUrl: `http://${DEFAULT_LOCAL_HOST}:${actualPort}`,
              apiKey: state.apiKey,
              apiKeyMasked: maskSecret(state.apiKey),
            },
            mcp: {
              port: mcpServer.port,
              listening: mcpServer.listening,
              localUrl: `http://${DEFAULT_LOCAL_HOST}:${mcpServer.port}/mcp/${state.mcpKey}`,
              pendingTasks: mcpServer.pendingTasks.size,
              stats: { ...mcpServer.stats },
            },
            tunnel: tunnel.getStatus(),
            browser,
            settings: {
              cdpUrl: state.cdpUrl,
              geminiUrl: state.geminiUrl,
              customMcpBaseUrl: state.customMcpBaseUrl,
              bridgeMode: state.bridgeMode,
              autoApproveTools: state.autoApproveTools,
              toolBridge: state.toolBridge,
              requireApiKey: state.requireApiKey,
              timeoutMs: state.timeoutMs,
            },
            models: DEFAULT_MODELS,
            recentLogs,
          },
          cors,
        )
      }

      if (req.method === "POST" && pathname === "/api/ui/tunnel/start") {
        const status = await tunnel.start(mcpServer.port)
        pushLog({ type: "tunnel", message: status.running ? `Tunnel online: ${status.publicBaseUrl}` : status.error || "Tunnel failed" })
        return sendJson(res, 200, { ok: status.running, tunnel: status }, cors)
      }

      if (req.method === "POST" && pathname === "/api/ui/tunnel/stop") {
        tunnel.stop()
        pushLog({ type: "tunnel", message: "Tunnel stopped" })
        return sendJson(res, 200, { ok: true, tunnel: tunnel.getStatus() }, cors)
      }

      if (req.method === "POST" && pathname === "/api/ui/browser/open") {
        try {
          const raw = await readReqBody(req)
          const body = raw ? JSON.parse(raw) : {}
          const browser = await activeDriver.openGeminiTab(body.url || null)
          pushLog({ type: "browser", message: `Opened Gemini tab (${browser.tabUrl || "devmode"})` })
          return sendJson(res, 200, { ok: true, browser }, cors)
        } catch (err) {
          return sendJson(res, 503, { ok: false, error: err?.message || String(err) }, cors)
        }
      }

      if (req.method === "POST" && pathname === "/api/ui/settings") {
        try {
          const body = JSON.parse((await readReqBody(req)) || "{}")
          const allowed = {}
          if (typeof body.cdpUrl === "string") allowed.cdpUrl = body.cdpUrl.trim()
          if (typeof body.geminiUrl === "string") allowed.geminiUrl = body.geminiUrl.trim()
          if (typeof body.customMcpBaseUrl === "string" && body.customMcpBaseUrl.trim() !== store.get().customMcpBaseUrl) {
            const address = body.customMcpBaseUrl.trim()
            if (address && (!/^https:\/\/[^/\s\\]/i.test(address) || !URL.canParse(address) || address.includes("#"))) {
              return sendJson(res, 400, { ok: false, error: "请填写完整的 HTTPS 地址，例如 https://mcp.example.com" }, cors)
            }
            allowed.customMcpBaseUrl = address
          }
          if (["auto", "mcp", "dom"].includes(body.bridgeMode)) allowed.bridgeMode = body.bridgeMode
          if (typeof body.autoApproveTools === "boolean") allowed.autoApproveTools = body.autoApproveTools
          if (typeof body.toolBridge === "boolean") allowed.toolBridge = body.toolBridge
          if (typeof body.requireApiKey === "boolean") allowed.requireApiKey = body.requireApiKey
          if (Number.isFinite(Number(body.timeoutMs)) && Number(body.timeoutMs) >= 10_000) {
            allowed.timeoutMs = Number(body.timeoutMs)
          }
          const updated = store.update(allowed)
          if (allowed.customMcpBaseUrl) tunnel.stop()
          pushLog({ type: "settings", message: "Updated settings" })
          return sendJson(res, 200, { ok: true, settings: updated, tunnel: tunnel.getStatus() }, cors)
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message || "Invalid JSON" }, cors)
        }
      }

      if (req.method === "POST" && pathname === "/api/ui/rotate-key") {
        const raw = await readReqBody(req)
        const body = raw ? JSON.parse(raw) : {}
        const updated = body.target === "mcp" ? store.rotateMcpKey() : store.rotateApiKey()
        pushLog({ type: "security", message: `Rotated ${body.target === "mcp" ? "MCP" : "API"} key` })
        return sendJson(
          res,
          200,
          {
            ok: true,
            apiKey: updated.apiKey,
            tunnel: tunnel.getStatus(),
          },
          cors,
        )
      }

      if (req.method === "GET" && pathname === "/api/ui/doctor") {
        const state = store.get()
        const browser = await activeDriver.getStatus().catch(() => ({ cdpConnected: false, loggedIn: false }))
        const cdpOk = Boolean(browser.cdpConnected ?? browser.connected)
        const cdpUrl = browser.cdpUrl || state.cdpUrl
        const chromeBin = findChromeBinary()
        const cloudflaredBin = findCloudflared()
        const tunnelStatus = tunnel.getStatus()
        const requireTunnel = state.bridgeMode === "mcp"
        const tunnelOk = requireTunnel ? Boolean(tunnelStatus.running) : true
        const tunnelDetail = tunnelStatus.running
          ? `运行中（${tunnelStatus.publicBaseUrl || tunnelStatus.mode}）`
          : requireTunnel
            ? cloudflaredBin
              ? "当前为 MCP 沙箱模式，但隧道尚未启动，请在高级设置中点「启动 MCP 隧道」或填写自定义 HTTPS 地址"
              : "当前为 MCP 沙箱模式，未找到 cloudflared 且未配置自定义 HTTPS 地址"
            : cloudflaredBin
              ? `已就绪（${cloudflaredBin}，启动时自动剥离代理变量并使用 HTTP/2）`
              : "未安装（默认 Direct DOM 模式不需要）"
        const checks = [
          {
            name: "浏览器程序",
            ok: Boolean(chromeBin || cdpOk),
            detail:
              chromeBin ||
              (cdpOk
                ? `已连接运行中的浏览器（${browser.browser || "Chrome"}）`
                : "未检测到 Chrome / Edge / Brave，请先安装浏览器"),
          },
          {
            name: "专用 Chrome CDP 连接",
            ok: cdpOk,
            detail: cdpOk
              ? `已连接（${cdpUrl}）`
              : `未连接（${cdpUrl}）— 请点「打开 Gemini」启动独立调试窗口（Chrome 136+ 禁止在默认日常配置目录开启远程调试）`,
          },
          {
            name: "Gemini 网页登录",
            ok: Boolean(browser.loggedIn),
            detail: browser.loggedIn
              ? `已登录（${browser.tabUrl || "gemini.google.com/app"}）`
              : browser.netError
                ? `打不开 Gemini 网页（${browser.netError}），请检查网络或代理`
                : browser.loading
                  ? "Gemini 网页还没打开，可能仍在加载；如果一直这样，请检查网络或代理"
                  : "尚未检测到聊天输入框，请在专用 Chrome 中登录 Google 账号并停留在 gemini.google.com/app",
          },
          {
            name: requireTunnel ? "Cloudflare 隧道（MCP 模式必需）" : "Cloudflare 隧道（可选）",
            ok: tunnelOk,
            detail: tunnelDetail,
          },
        ]
        return sendJson(
          res,
          200,
          {
            ok: checks.every((c) => c.ok),
            bridgeMode: state.bridgeMode,
            checks,
          },
          cors,
        )
      }

      if (req.method === "GET" && pathname === "/api/ui/usage") {
        const usage =
          typeof activeDriver.getUsage === "function"
            ? await activeDriver.getUsage().catch((err) => ({ error: err?.message || String(err), windows: [] }))
            : { error: "Usage query is not supported by active driver", windows: [] }
        return sendJson(res, 200, usage, cors)
      }

      if (req.method === "POST" && pathname === "/api/ui/test") {
        try {
          const body = JSON.parse((await readReqBody(req)) || "{}")
          const prompt = String(body.prompt || "Reply with exactly: OK").trim()
          const model = String(body.model || DEFAULT_MODELS[0].id)
          const parsed = body.protocol === "genai"
            ? parseGenaiRequest({ contents: [{ role: "user", parts: [{ text: prompt }] }] }, model)
            : parseChatRequest({ model, messages: [{ role: "user", content: prompt }] })
          const started = Date.now()
          const state = store.get()
          const ac = new AbortController()
          res.on("close", () => {
            if (!res.writableEnded) ac.abort()
          })
          const webRes = await executeProtocolRequest(parsed, activeDriver, {
            mode: state.bridgeMode,
            toolBridge: state.toolBridge,
            timeoutMs: Math.min(state.timeoutMs || 45_000, 45_000),
            signal: ac.signal,
          })
          const data = await webRes.json()
          const elapsedMs = Date.now() - started
          pushLog({
            type: "test",
            protocol: parsed.protocol,
            model,
            ok: webRes.ok,
            elapsedMs,
            message: webRes.ok ? `Test OK (${elapsedMs}ms)` : data?.error?.message || "Test failed",
          })
          return sendJson(res, webRes.status, { ok: webRes.ok, elapsedMs, data }, cors)
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message || String(err) }, cors)
        }
      }

      return sendJson(res, 404, { error: "not_found" }, cors)
    }

    const genai = GENAI_PATH.exec(pathname)
    const catalog = pathname === "/v1beta/models" && req.method === "GET"
    const metric = /^\/v1beta:[a-zA-Z]+$/.test(pathname) && req.method === "POST"
    if (genai || catalog || metric) {
      if (!checkApiAuth(req)) return sendJson(res, 401, genaiError(401, "Invalid API key"), cors)
      if (catalog) return sendJson(res, 200, genaiModels(), cors)
      if (metric) return sendJson(res, 200, {}, cors)
    }

    if ((pathname === "/v1/models" || pathname === "/models") && req.method === "GET") {
      if (!checkApiAuth(req)) {
        return sendJson(res, 401, { error: { message: "Invalid API key", type: "authentication_error" } }, cors)
      }
      return sendJson(res, 200, buildModelsListResponse(), cors)
    }

    const isChatPath = pathname === "/v1/chat/completions" || pathname === "/chat/completions"
    const isResponsesPath = pathname === "/v1/responses" || pathname === "/responses"
    const isMessagesPath = pathname === "/v1/messages" || pathname === "/messages"

    if (req.method === "POST" && (genai || isChatPath || isResponsesPath || isMessagesPath)) {
      if (!genai && !checkApiAuth(req)) {
        return sendJson(res, 401, { error: { message: "Invalid API key", type: "authentication_error" } }, cors)
      }
      let parsed
      try {
        const body = JSON.parse((await readReqBody(req)) || "{}")
        if (genai) parsed = parseGenaiRequest(body, decodeURIComponent(genai[1]), genai[2] === "streamGenerateContent")
        else if (isMessagesPath) parsed = parseAnthropicRequest(body)
        else if (isResponsesPath) parsed = parseResponsesRequest(body)
        else parsed = parseChatRequest(body)
      } catch {
        if (genai) return sendJson(res, 400, genaiError(400, "Expected Gemini contents with text or function parts"), cors)
        return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request_error" } }, cors)
      }

      const ac = new AbortController()
      res.on("close", () => {
        if (!res.writableEnded) ac.abort()
      })

      const state = store.get()
      const started = Date.now()
      try {
        const webRes = await executeProtocolRequest(parsed, activeDriver, {
          mode: state.bridgeMode,
          toolBridge: state.toolBridge,
          timeoutMs: state.timeoutMs,
          signal: ac.signal,
          onComplete({ model, transport, usage }) {
            pushLog({
              type: "request",
              protocol: parsed.protocol,
              model,
              transport,
              elapsedMs: Date.now() - started,
              tokens: (usage?.inputTokens || 0) + (usage?.outputTokens || 0),
            })
          },
        })
        await pipeWebResponse(res, webRes, cors)
      } catch (err) {
        const errRes = buildProtocolErrorResponse(parsed.protocol, err)
        await pipeWebResponse(res, errRes, cors)
      }
      return
    }

    return sendJson(res, 404, { error: { message: `Not found: ${pathname}`, type: "not_found" } }, cors)
  })

  let listening = false
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(listenPort, host, () => {
        server.removeListener("error", reject)
        const addr = server.address()
        if (addr && typeof addr === "object") actualPort = addr.port
        listening = true
        resolve()
      })
    })
  } catch (err) {
    if (silentOnBusy && err?.code === "EADDRINUSE") {
      await mcpServer.stop()
      return {
        listening: false,
        port: listenPort,
        store,
        mcpServer,
        tunnel,
        driver: activeDriver,
        stop: async () => {},
      }
    }
    await mcpServer.stop()
    throw err
  }

  const stop = async () => {
    tunnel.stop()
    await mcpServer.stop()
    if (listening) {
      listening = false
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }

  if (releaseOnStdinEnd && process.stdin) {
    process.stdin.once("end", () => {
      stop().catch(() => {})
    })
  }

  return {
    listening,
    port: actualPort,
    mcpPort: mcpServer.port,
    store,
    mcpServer,
    tunnel,
    driver: activeDriver,
    stop,
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const port = process.env.PORT ? Number(process.env.PORT) : undefined
  const mcpPort = process.env.MCP_PORT ? Number(process.env.MCP_PORT) : undefined
  const autoStartTunnel = process.env.NO_TUNNEL !== "1"
  startServer({ port, mcpPort, autoStartTunnel })
    .then((svc) => {
      console.log(`[${PROVIDER_ID}] Gateway listening on http://${DEFAULT_LOCAL_HOST}:${svc.port}`)
      console.log(`[${PROVIDER_ID}] Sandboxed MCP on http://${DEFAULT_LOCAL_HOST}:${svc.mcpPort}/health`)
      console.log(`[${PROVIDER_ID}] API Key: ${svc.store.get().apiKey}`)
    })
    .catch((err) => {
      console.error(`[${PROVIDER_ID}] Failed to start:`, err?.message || err)
      process.exit(1)
    })
}
