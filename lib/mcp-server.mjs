import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { DEFAULT_LOCAL_HOST, DEFAULT_MCP_PORT, PACKAGE_VERSION } from "./constants.mjs"

const FILE_ID_RE = /^gwb_[a-f0-9]{8,16}$/
const TASK_ID_RE = /^t_[a-f0-9]{8,16}$/
const MAX_READ_LINES = 400
const MAX_READ_CHARS = 32_000
const MAX_OUTBOX_KEEP = 5
const AUTH_WINDOW_MS = 60_000
const AUTH_MAX_FAILS = 10
const AUTH_BAN_MS = 5 * 60_000

const MCP_TOOLS = [
  {
    name: "read_inbox",
    description:
      "Read a paginated slice of the sandboxed inbox prompt file by file_id. Call repeatedly with NEXT_START_LINE if HAS_MORE is true.",
    inputSchema: {
      type: "object",
      properties: {
        file_id: {
          type: "string",
          description: "The inbox file_id provided in the user instruction (e.g. gwb_1a2b3c4d).",
        },
        start_line: {
          type: "integer",
          description: "1-based inclusive starting line number (default 1).",
          minimum: 1,
        },
        end_line: {
          type: "integer",
          description: "1-based inclusive ending line number (optional).",
          minimum: 1,
        },
      },
      required: ["file_id"],
    },
  },
  {
    name: "write_outbox",
    description:
      "Write your complete final response for task_id to the sandboxed outbox so the waiting local client receives it immediately.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "The task_id provided in the user instruction (e.g. t_1a2b3c4d).",
        },
        content: {
          type: "string",
          description: "The complete final response text to deliver to the client.",
        },
      },
      required: ["task_id", "content"],
    },
  },
]

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8")
  const bb = Buffer.from(String(b || ""), "utf8")
  if (ba.length === 0 || ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function readJsonBody(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on("data", (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error("Request body too large"))
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8")
        resolve(raw ? JSON.parse(raw) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on("error", reject)
  })
}

export class SandboxedMcpServer {
  constructor({ store, port } = {}) {
    if (!store) throw new Error("SandboxedMcpServer requires store")
    this.store = store
    this.port = Number(port ?? store.get().mcpPort ?? DEFAULT_MCP_PORT)
    this.server = null
    this.listening = false
    this.pendingTasks = new Map()
    this.authFailures = new Map()
    this.lastActivityAt = null
    this.stats = { reads: 0, writes: 0, calls: 0 }
  }

  _clientIp(req) {
    const fwd = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim()
    return fwd || req.socket?.remoteAddress || "unknown"
  }

  _isBanned(ip) {
    const rec = this.authFailures.get(ip)
    if (!rec) return false
    if (rec.banUntil && Date.now() < rec.banUntil) return true
    if (rec.banUntil && Date.now() >= rec.banUntil) {
      this.authFailures.delete(ip)
    }
    return false
  }

  _recordAuthFailure(ip) {
    const now = Date.now()
    const rec = this.authFailures.get(ip) || { times: [], banUntil: 0 }
    rec.times = rec.times.filter((t) => now - t < AUTH_WINDOW_MS)
    rec.times.push(now)
    if (rec.times.length >= AUTH_MAX_FAILS) {
      rec.banUntil = now + AUTH_BAN_MS
    }
    this.authFailures.set(ip, rec)
  }

  _checkAuth(req, urlObj) {
    const expected = this.store.get().mcpKey
    // 1. Path token: /mcp/<key>
    const m = /^\/mcp\/([^/?#]+)\/?$/.exec(urlObj.pathname)
    if (m && timingSafeEquals(decodeURIComponent(m[1]), expected)) return true
    // 2. Query token: /mcp?token=<key>
    const q = urlObj.searchParams.get("token")
    if (q && timingSafeEquals(q, expected)) return true
    // 3. Bearer header
    const auth = String(req.headers.authorization || "")
    if (auth.toLowerCase().startsWith("bearer ")) {
      if (timingSafeEquals(auth.slice(7).trim(), expected)) return true
    }
    return false
  }

  _sendJson(res, status, obj, extraHeaders = {}) {
    const body = obj === null ? "" : JSON.stringify(obj)
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    })
    res.end(body)
  }

  createTask(fullPromptText) {
    const fileId = `gwb_${crypto.randomBytes(4).toString("hex")}`
    const taskId = `t_${crypto.randomBytes(4).toString("hex")}`
    const text = String(fullPromptText ?? "")
    const filePath = path.join(this.store.inboxDir, `${fileId}.txt`)
    fs.mkdirSync(this.store.inboxDir, { recursive: true })
    fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 })
    const totalLines = text ? text.split(/\r?\n/).length : 0

    let resolveWaiter
    let rejectWaiter
    const promise = new Promise((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
    })

    const record = {
      taskId,
      fileId,
      filePath,
      createdAt: Date.now(),
      resolved: false,
      resolve: (content) => {
        if (record.resolved) return
        record.resolved = true
        this.pendingTasks.delete(taskId)
        resolveWaiter(content)
      },
      reject: (err) => {
        if (record.resolved) return
        record.resolved = true
        this.pendingTasks.delete(taskId)
        rejectWaiter(err)
      },
    }
    this.pendingTasks.set(taskId, record)

    const cleanup = () => {
      this.pendingTasks.delete(taskId)
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
      } catch {}
    }

    const waitForOutbox = (timeoutMs = 600_000, signal = null) => {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          cleanup()
          reject(new Error("Request aborted"))
          return
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`Timed out waiting for Gemini Web outbox (${Math.round(timeoutMs / 1000)}s)`))
        }, timeoutMs)
        const onAbort = () => {
          clearTimeout(timer)
          cleanup()
          reject(new Error("Request aborted"))
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        promise.then(
          (val) => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
            cleanup()
            resolve(val)
          },
          (err) => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
            cleanup()
            reject(err)
          },
        )
      })
    }

    return {
      fileId,
      taskId,
      totalLines,
      charCount: text.length,
      waitForOutbox,
      cleanup,
      resolveExternal: (content) => record.resolve(content),
      rejectExternal: (err) => record.reject(err),
    }
  }

  _handleReadInbox(args = {}) {
    const fileId = String(args.file_id || "").trim()
    if (!FILE_ID_RE.test(fileId)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid file_id format. Expected gwb_<hex>." }],
      }
    }
    const target = path.resolve(this.store.inboxDir, `${fileId}.txt`)
    const root = path.resolve(this.store.inboxDir)
    if (!target.startsWith(`${root}${path.sep}`)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Access denied: path outside sandbox." }],
      }
    }
    if (!fs.existsSync(target)) {
      return {
        isError: true,
        content: [{ type: "text", text: `Inbox file ${fileId} not found or already cleaned up.` }],
      }
    }
    const raw = fs.readFileSync(target, "utf8")
    const lines = raw.split(/\r?\n/)
    const totalLines = lines.length
    const startLine = Math.max(1, Math.floor(Number(args.start_line) || 1))
    const requestedEnd = args.end_line ? Math.floor(Number(args.end_line)) : startLine + MAX_READ_LINES - 1
    const maxEnd = Math.min(totalLines, startLine + MAX_READ_LINES - 1, Math.max(startLine, requestedEnd))

    const outLines = []
    let chars = 0
    let lastIncluded = startLine - 1
    for (let i = startLine; i <= maxEnd; i++) {
      const line = `${i}: ${lines[i - 1]}`
      if (outLines.length > 0 && chars + line.length + 1 > MAX_READ_CHARS) break
      outLines.push(line)
      chars += line.length + 1
      lastIncluded = i
    }

    const hasMore = lastIncluded < totalLines
    this.stats.reads += 1
    this.lastActivityAt = Date.now()

    const header = [
      `FILE_ID: ${fileId}`,
      `TOTAL_LINES: ${totalLines}`,
      `SHOWN_LINES: ${startLine}-${Math.max(startLine, lastIncluded)}`,
      `HAS_MORE: ${hasMore ? "true" : "false"}`,
      ...(hasMore ? [`NEXT_START_LINE: ${lastIncluded + 1}`] : []),
      "---",
    ].join("\n")

    return {
      content: [{ type: "text", text: `${header}\n${outLines.join("\n")}` }],
    }
  }

  _pruneOutbox() {
    try {
      const entries = fs
        .readdirSync(this.store.outboxDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const full = path.join(this.store.outboxDir, f)
          return { full, mtime: fs.statSync(full).mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
      for (const extra of entries.slice(MAX_OUTBOX_KEEP)) {
        try {
          fs.unlinkSync(extra.full)
        } catch {}
      }
    } catch {}
  }

  _handleWriteOutbox(args = {}) {
    const taskId = String(args.task_id || "").trim()
    if (!TASK_ID_RE.test(taskId)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid task_id format. Expected t_<hex>." }],
      }
    }
    const content = typeof args.content === "string" ? args.content : String(args.content ?? "")
    const target = path.resolve(this.store.outboxDir, `${taskId}.json`)
    const root = path.resolve(this.store.outboxDir)
    if (!target.startsWith(`${root}${path.sep}`)) {
      return {
        isError: true,
        content: [{ type: "text", text: "Access denied: path outside sandbox." }],
      }
    }
    fs.mkdirSync(this.store.outboxDir, { recursive: true })
    fs.writeFileSync(
      target,
      JSON.stringify({ taskId, writtenAt: new Date().toISOString(), content }, null, 2),
      { encoding: "utf8", mode: 0o600 },
    )
    this._pruneOutbox()

    this.stats.writes += 1
    this.lastActivityAt = Date.now()

    const pending = this.pendingTasks.get(taskId)
    if (pending) {
      pending.resolve(content)
    }

    return {
      content: [
        {
          type: "text",
          text: `OK: delivered ${content.length} chars for task ${taskId}. You may now stop.`,
        },
      ],
    }
  }

  async _handleRpc(req, res) {
    let body
    try {
      body = await readJsonBody(req)
    } catch {
      return this._sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      })
    }

    const { id = null, method, params = {} } = body || {}
    this.stats.calls += 1
    this.lastActivityAt = Date.now()

    if (method === "initialize") {
      const sessionId = crypto.randomBytes(12).toString("hex")
      return this._sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2025-03-26",
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: "gemini-web-bridge-mcp",
              version: PACKAGE_VERSION,
            },
          },
        },
        { "Mcp-Session-Id": sessionId },
      )
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      res.writeHead(202, { "Cache-Control": "no-store" })
      res.end()
      return
    }

    if (method === "ping") {
      return this._sendJson(res, 200, { jsonrpc: "2.0", id, result: {} })
    }

    if (method === "tools/list") {
      return this._sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      })
    }

    if (method === "tools/call") {
      const name = String(params?.name || "")
      const args = params?.arguments || {}
      let result
      if (name === "read_inbox") {
        result = this._handleReadInbox(args)
      } else if (name === "write_outbox") {
        result = this._handleWriteOutbox(args)
      } else {
        return this._sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` },
        })
      }
      return this._sendJson(res, 200, { jsonrpc: "2.0", id, result })
    }

    return this._sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }

  async start() {
    if (this.listening && this.server) return this
    this.server = http.createServer(async (req, res) => {
      const urlObj = new URL(req.url || "/", `http://${DEFAULT_LOCAL_HOST}:${this.port}`)
      if (req.method === "GET" && urlObj.pathname === "/health") {
        return this._sendJson(res, 200, {
          ok: true,
          service: "gemini-web-bridge-mcp",
          sandboxed: true,
          tools: MCP_TOOLS.map((t) => t.name),
          pendingTasks: this.pendingTasks.size,
          port: this.port,
          stats: { ...this.stats },
          lastActivityAt: this.lastActivityAt,
        })
      }

      if (urlObj.pathname.startsWith("/.well-known/")) {
        return this._sendJson(res, 404, { error: "not_found" })
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Accept",
        })
        res.end()
        return
      }

      const ip = this._clientIp(req)
      if (this._isBanned(ip)) {
        return this._sendJson(res, 429, { error: "too_many_auth_failures" })
      }

      if (!this._checkAuth(req, urlObj)) {
        this._recordAuthFailure(ip)
        return this._sendJson(res, 401, { error: "unauthorized" })
      }

      if (req.method === "POST") {
        return this._handleRpc(req, res)
      }

      if (req.method === "DELETE") {
        res.writeHead(200)
        res.end()
        return
      }

      res.writeHead(405, { Allow: "POST, DELETE, OPTIONS" })
      res.end()
    })

    await new Promise((resolve, reject) => {
      this.server.once("error", reject)
      this.server.listen(this.port, DEFAULT_LOCAL_HOST, () => {
        this.server.removeListener("error", reject)
        const addr = this.server.address()
        if (addr && typeof addr === "object") this.port = addr.port
        this.listening = true
        resolve()
      })
    })
    return this
  }

  async stop() {
    for (const rec of this.pendingTasks.values()) {
      rec.reject(new Error("MCP server stopped"))
    }
    this.pendingTasks.clear()
    if (this.server) {
      const s = this.server
      this.server = null
      this.listening = false
      await new Promise((resolve) => s.close(() => resolve()))
    }
  }
}
