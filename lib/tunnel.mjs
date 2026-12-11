import { spawn, spawnSync } from "node:child_process"
import { DEFAULT_LOCAL_HOST } from "./constants.mjs"

const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i

export function findCloudflared() {
  const candidates = [process.env.CLOUDFLARED_BIN, "cloudflared", "/usr/bin/cloudflared", "/usr/local/bin/cloudflared"].filter(
    Boolean,
  )
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 })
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
        cloudflaredInstalled: Boolean(findCloudflared()),
      }
    }
    const running = Boolean(this.child && !this.child.killed && this.child.exitCode === null)
    return {
      mode: running ? "quick" : "stopped",
      running,
      publicBaseUrl: this.publicBaseUrl,
      mcpUrl: this.buildMcpUrl(this.publicBaseUrl),
      error: this.error,
      startedAt: this.startedAt,
      cloudflaredInstalled: Boolean(findCloudflared()),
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

  async _spawnQuickTunnel() {
    this.stop()
    const bin = findCloudflared()
    if (!bin) {
      this.error = "cloudflared not installed. Install cloudflared or set a custom MCP URL."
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

      const child = spawn(bin, ["tunnel", "--no-autoupdate", "--url", target], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      this.child = child
      this.startedAt = Date.now()
      let lastLog = ""

      const onData = (buf) => {
        const text = buf.toString("utf8")
        lastLog = (lastLog + text).slice(-600)
        const m = TRY_CF_RE.exec(text)
        if (m) {
          this.publicBaseUrl = m[0]
          this.error = ""
          done()
        }
      }

      child.stdout.on("data", onData)
      child.stderr.on("data", onData)
      child.on("error", (err) => {
        this.error = err?.message || String(err)
        done()
      })
      child.on("exit", (code) => {
        if (this.child === child) this.child = null
        if (!this.publicBaseUrl) {
          this.error = `cloudflared exited with code ${code}: ${lastLog.trim().slice(-200)}`
          done()
        }
      })

      const timer = setTimeout(() => {
        if (!this.publicBaseUrl) {
          this.error = "Timed out waiting for Cloudflare Quick Tunnel URL"
        }
        done()
      }, 20_000)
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
