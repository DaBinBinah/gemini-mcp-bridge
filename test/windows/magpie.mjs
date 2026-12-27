// The real thing: the released Magpie command line on Windows installs the plugin, signs in with
// "local" and answers a chat through Magpie's gateway (3425) -> plugin -> browser -> stand-in page.
// Usage: node test/windows/magpie.mjs <magpie.exe> <plugin spec>
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { startFakeGemini } from "./fake-gemini.mjs"

const [exe, spec] = process.argv.slice(2)
const env = { ...process.env, DO_NOT_TRACK: "1", MAGPIE_NO_ACCOUNTS: "1", MAGPIE_NO_KEYCHAIN: "1" }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (args) => {
  const r = spawnSync(exe, args, { env, encoding: "utf8", timeout: 90_000 })
  console.log(`$ magpie ${args.join(" ")}  → ${r.status}\n${(r.stdout + r.stderr).trim().slice(0, 2500)}\n`)
  return r
}
async function until(fn, ms, what) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn().catch(() => null)
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await sleep(400)
  }
}

run(["version"])
assert.equal(run(["plugin", "add", spec]).status, 0, "plugin add")
run(["plugin", "list"])
// Magpie asks the plugin's question and then for the key itself, each from a fresh read of stdin.
const login = spawn(exe, ["plugin", "login", "gemini-mcp-bridge", "--no-open"], { env, stdio: ["pipe", "pipe", "pipe"] })
let said = ""
for (const s of [login.stdout, login.stderr]) s.on("data", (d) => (said += d))
const typing = setInterval(() => login.stdin.write("local\n"), 2500)
login.stdin.on("error", () => {})
const loginCode = await new Promise((r) => login.on("exit", r))
clearInterval(typing)
console.log(`$ magpie plugin login  → ${loginCode}\n${said.trim().slice(0, 2500)}\n`)
assert.equal(loginCode, 0, "plugin login")
assert.match(run(["models"]).stdout, /gemini-mcp-bridge\/gemini-web-auto/)

const fake = await startFakeGemini({ dir: process.env.FLOW_DIR })
fake.reply = () => "从 Magpie 一路通到网页"
const magpie = spawn(exe, ["serve"], { env, stdio: ["ignore", "pipe", "pipe"] })
let log = ""
magpie.stdout.on("data", (d) => (log += d))
magpie.stderr.on("data", (d) => (log += d))
let code = 1
try {
  const t0 = Date.now()
  const health = await until(async () => (await fetch("http://127.0.0.1:14328/health")).json(), 40_000, "plugin gateway 14328")
  console.log(`plugin gateway up after ${Date.now() - t0}ms`, JSON.stringify(health))
  const t1 = Date.now()
  const res = await fetch("http://127.0.0.1:3425/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gemini-mcp-bridge/gemini-web-auto", messages: [{ role: "user", content: "你好，Magpie" }] }),
  })
  const text = await res.text()
  console.log(`chat → ${res.status} in ${Date.now() - t1}ms\n${text.slice(0, 1200)}`)
  assert.equal(res.status, 200)
  assert.match(text, /从 Magpie 一路通到网页/)
  assert.match(fake.turns[0].text, /你好，Magpie/)
  console.log("Magpie 全链路通过")
  code = 0
} catch (err) {
  console.log(String(err?.stack || err))
} finally {
  magpie.kill()
  await sleep(1500)
  console.log(`--- magpie log ---\n${log.slice(-3500)}`)
  const left = await fetch("http://127.0.0.1:14328/health").then(() => "still running", () => "stopped")
  console.log(`plugin gateway after Magpie quit: ${left}`)
  const trace = path.join(process.env.USERPROFILE || "", ".config", "gemini-mcp-bridge", "request-trace.jsonl")
  if (fs.existsSync(trace)) console.log(fs.readFileSync(trace, "utf8"))
}
process.exit(code)
