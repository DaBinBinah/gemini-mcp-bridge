import { spawn, spawnSync } from "node:child_process"
import { DEFAULT_LOCAL_HOST } from "./constants.mjs"

const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const PROXY_ENV_KEYS = new Set(["http_proxy", "https_proxy", "all_proxy"])

export function buildTunnelEnv(baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (!PROXY_ENV_KEYS.has(key.toLowerCase())) env[key] = value
  }
  return env
}

export function buildTunnelArgs(target) {
  return ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", target]
}

export function findCloudflared(probe = spawnSync) {
  const candidates = [
    process.env.CLOUDFLARED_BIN,
    "cloudflared",
    "/usr/bin/cloudflared",
    "/usr/local/bin/cloudflared",
    "/opt/homebrew/bin/cloudflared",
    // Windows: winget/MSI install locations, in case PATH was not refreshed.
    ...(process.platform === "win32" ? [
      "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe",
      "C:\\Program Files\\cloudflared\\cloudflared.exe",
      ...(process.env.LOCALAPPDATA ? [`${process.env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links\\cloudflared.exe`] : []),
    ] : []),
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      const r = probe(bin, ["--version"], { encoding: "utf8", timeout: 3000 })
      if (r.status === 0) return bin
    } catch {}
  }
  return null
}

export class TunnelManager {
  constructor({ store, mcpPort } = {}) {
    this.store = store
    this.mcpPort = mcpPort
    this.child = null
    this.publicBaseUrl = ""
    this.error = ""
    this.startedAt = null
    this._startPromise = null
    this._installed = null
  }

  // Looking for cloudflared runs it and blocks the gateway (about 0.1s on Windows), and the status
  // is read on every health check and request, so remember the answer for a minute.
  _cloudflaredInstalled() {
    if (!this._installed || Date.now() - this._installed.at > 60_000) {
      this._installed = { at: Date.now(), value: Boolean(findCloudflared()) }
    }
    return this._installed.value
  }

  buildMcpUrl(baseUrl) {
    const clean = String(baseUrl || "").trim().replace(/\/+$/, "")
    if (!clean) return ""
    const key = this.store.get().mcpKey
    if (clean.includes("/mcp/") || clean.includes("token=")) return clean
    return `${clean}/mcp/${key}`
  }

  getStatus() {
    const custom = String(this.store.get().customMcpBaseUrl || "").trim()
    if (custom) {
      return {
        mode: "custom",
        running: true,
        publicBaseUrl: custom,
        mcpUrl: this.buildMcpUrl(custom),
        error: "",
        cloudflaredInstalled: this._cloudflaredInstalled(),
      }
    }
    const running = Boolean(this.publicBaseUrl && this.child && !this.child.killed && this.child.exitCode === null)
    return {
      mode: running ? "quick" : "stopped",
      running,
      publicBaseUrl: running ? this.publicBaseUrl : "",
      mcpUrl: running ? this.buildMcpUrl(this.publicBaseUrl) : "",
      error: this.error,
      startedAt: this.startedAt,
      cloudflaredInstalled: this._cloudflaredInstalled(),
    }
  }

  async start(mcpPort = this.mcpPort) {
    if (mcpPort) this.mcpPort = mcpPort
    const custom = String(this.store.get().customMcpBaseUrl || "").trim()
    if (custom) return this.getStatus()
    if (this.child && this.child.exitCode === null && this.publicBaseUrl) {
      return this.getStatus()
    }
    if (this._startPromise) return this._startPromise

    this._startPromise = this._spawnQuickTunnel().finally(() => {
      this._startPromise = null
    })
    return this._startPromise
  }

  async _spawnQuickTunnel(timeoutMs = 20_000) {
    this.stop()
    const bin = findCloudflared()
    if (!bin) {
      this.error = "未找到可运行的 cloudflared，请检查安装路径或设置自定义 MCP 地址。"
      return this.getStatus()
    }

    this.error = ""
    this.publicBaseUrl = ""
    const target = `http://${DEFAULT_LOCAL_HOST}:${this.mcpPort}`

    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(this.getStatus())
      }

      const child = spawn(bin, buildTunnelArgs(target), {
        stdio: ["ignore", "pipe", "pipe"],
        env: buildTunnelEnv(),
      })
      this.child = child
      this.startedAt = Date.now()
      let lastLog = ""

      const onData = (buf) => {
        if (this.child !== child || settled) return
        const output = lastLog + buf.toString("utf8")
        const m = TRY_CF_RE.exec(output)
        lastLog = output.slice(-600)
        if (m) {
          this.publicBaseUrl = m[0]
          this.error = ""
          done()
        }
      }

      child.stdout.on("data", onData)
      child.stderr.on("data", onData)
      child.on("error", (err) => {
        if (this.child === child) {
          this.stop()
          this.error = err?.message || String(err)
        }
        done()
      })
      child.on("exit", (code) => {
        if (this.child === child) {
          this.child = null
          this.startedAt = null
          this.error = this.publicBaseUrl
            ? "Cloudflare 隧道已断开，请重新启动。"
            : `cloudflared exited with code ${code}: ${lastLog.trim().slice(-200)}`
          this.publicBaseUrl = ""
        }
        done()
      })

      const timer = setTimeout(() => {
        if (this.child === child) {
          this.stop()
          this.error = "等待 Cloudflare 隧道地址超时，请检查网络后重试。"
        }
        done()
      }, timeoutMs)
    })
  }

  stop() {
    if (this.child) {
      try {
        this.child.kill("SIGTERM")
      } catch {}
      this.child = null
    }
    this.publicBaseUrl = ""
    this.startedAt = null
  }
}
