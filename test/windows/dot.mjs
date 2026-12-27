// gemini-dot with the real Codex CLI. Magpie's gateway is replaced by a small local server:
// the Gemini side runs this plugin's own Responses code with scripted replies, Dot is simulated.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { executeProtocolRequest, parseResponsesRequest } from "../../lib/translator.mjs"

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "lib", "gemini-dot.mjs")
const ANSWER = "Dot 检查完毕：没有问题"
const seen = []

// Plays Gemini: does what the coordinator prompt asks for at each stage.
const gemini = {
  async runPrompt(prompt) {
    const names = [...new Set(prompt.match(/task_\d+_[a-f0-9]{8}/g))]
    if (/All tasks have finished/.test(prompt)) return { text: names.map((n) => `${n}\n完成`).join("\n") }
    const wait = /Reply ONLY with (<client_tool_call[\s\S]*?<\/client_tool_call>)/.exec(prompt)
    if (wait) return { text: wait[1] }
    return { text: names.map((n) => `<client_tool_call id="s_${n}" name="collaboration__spawn_agent">\n\`\`\`json\n${JSON.stringify({ task_name: n, message: "inspect", agent_type: "dot-review", fork_turns: "none" })}\n\`\`\`\n</client_tool_call>`).join("\n") }
  },
}
const dot = { runPrompt: async () => ({ text: ANSWER }) }

const server = http.createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  if (!req.url.endsWith("/responses")) return res.writeHead(404).end()
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  seen.push(body.model)
  const parsed = parseResponsesRequest(body)
  const out = await executeProtocolRequest(parsed, body.model.startsWith("codex-aeon/") ? dot : gemini, { mode: "dom" })
  res.writeHead(out.status, Object.fromEntries(out.headers))
  res.end(Buffer.from(await out.arrayBuffer()))
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dot 测试-"))
fs.mkdirSync(path.join(dir, "src"))
fs.writeFileSync(path.join(dir, "src", "calc.js"), "export const double = (n) => n + n\r\n")
const child = spawn(process.execPath, [CLI, "--port", String(server.address().port), "--file", "src/calc.js", "检查边界条件", "设计两个单元测试"], { cwd: dir })
let out = ""
child.stdout.on("data", (d) => (out += d))
child.stderr.on("data", (d) => (out += d))
const code = await new Promise((r) => child.on("exit", r))
console.log(out.trim(), "\nmodels:", seen.join(", "))
server.close()
fs.rmSync(dir, { recursive: true, force: true })
assert.equal(code, 0)
assert.equal(out.split(ANSWER).length - 1, 2, "both Dot answers must be shown")
assert.match(out, /Gemini 汇总/)
const left = fs.readdirSync(os.homedir()).filter((f) => f.startsWith(".gemini-dot-"))
assert.deepEqual(left, [], "temporary folders must be removed")
console.log("gemini-dot 通过")
process.exit(0)
