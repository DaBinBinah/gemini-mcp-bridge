// The optional MCP tunnel with a real cloudflared: found where the Windows installer puts it
// (PATH is not refreshed yet), reachable from the internet, and gone after stopping.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startServer } from "../../server.mjs"
import { findCloudflared } from "../../lib/tunnel.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const count = () => (spawnSync("tasklist", ["/FI", "IMAGENAME eq cloudflared.exe", "/NH"], { encoding: "utf8" }).stdout.match(/cloudflared\.exe/g) || []).length
const svc = await startServer({ port: 14328, mcpPort: 14329, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "tunnel-")) })
const bin = findCloudflared()
console.log("cloudflared:", bin)
assert.ok(bin)
const t0 = Date.now()
const status = await svc.tunnel.start(svc.mcpPort)
console.log(`tunnel: running=${status.running} after ${Date.now() - t0}ms ${status.error}`)
assert.equal(status.running, true, status.error)
let tools = null
for (let i = 0; i < 25 && !tools; i++) {
  await sleep(1000)
  tools = await fetch(status.mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    signal: AbortSignal.timeout(5000),
  }).then(async (r) => (r.ok ? r.text() : null)).catch(() => null)
}
console.log(`tools through the public address after ${Date.now() - t0}ms: ${/read_inbox/.test(tools || "")}`)
const t1 = Date.now()
for (let i = 0; i < 10; i++) svc.tunnel.getStatus()
console.log(`status check: ${Math.round((Date.now() - t1) / 10)}ms each`)
assert.ok(Date.now() - t1 < 500, "reading the status must not run cloudflared every time")
assert.equal(count(), 1)
await svc.stop()
await sleep(1500)
assert.equal(count(), 0, "cloudflared must stop with the tunnel")
assert.match(tools || "", /read_inbox/)
console.log("隧道通过")
process.exit(0)
