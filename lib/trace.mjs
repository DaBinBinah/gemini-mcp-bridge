import fs from "node:fs"
import path from "node:path"

// One JSON line per driver request with the time (ms since queued) at which each step finished.
// Step names and sizes only, never prompt or reply text. File: <dataDir>/request-trace.jsonl.
const KEEP_LINES = 300

export class RequestTrace {
  constructor(dataDir, info = {}) {
    this.file = dataDir ? path.join(dataDir, "request-trace.jsonl") : null
    this.t0 = Date.now()
    this.entry = { at: new Date(this.t0).toISOString(), ...info, steps: {} }
  }

  step(name, extra = undefined) {
    this.entry.steps[name] = Date.now() - this.t0
    if (extra !== undefined) (this.entry.detail ||= {})[name] = extra
  }

  end(result = {}) {
    this.entry.ms = Date.now() - this.t0
    Object.assign(this.entry, result)
    if (!this.file) return
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(this.entry)}\n`, { mode: 0o600 })
      const stat = fs.statSync(this.file)
      if (stat.size > 512 * 1024) {
        const lines = fs.readFileSync(this.file, "utf8").trim().split("\n")
        fs.writeFileSync(this.file, `${lines.slice(-KEEP_LINES).join("\n")}\n`, { mode: 0o600 })
      }
    } catch {}
  }
}
