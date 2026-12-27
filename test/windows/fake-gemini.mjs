// Serves gemini-page.html as https://gemini.google.com on this machine, so the unmodified plugin
// can be tested end to end without a Google account and without sending anything to Google.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import https from "node:https"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "gemini-page.html")

export async function startFakeGemini({ port = 443, dir }) {
  const key = path.join(dir, "key.pem")
  const cert = path.join(dir, "cert.pem")
  if (!fs.existsSync(cert)) {
    const r = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2",
      "-subj", "/CN=gemini.google.com", "-addext", "subjectAltName=DNS:gemini.google.com",
    ], { encoding: "utf8" })
    if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr || r.error}`)
  }
  const fake = {
    signedIn: true,
    turns: [],
    // Decides the reply to one submitted prompt.
    reply: () => [{ text: "OK" }],
    slow: false,
    cert,
    listen: () => new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve)),
    close: () => new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections?.()
    }),
  }
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, async (req, res) => {
    const { pathname } = new URL(req.url, "https://gemini.google.com")
    if (pathname === "/__turn") {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const turn = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      fake.turns.push(turn)
      const out = await fake.reply(turn, fake.turns.length)
      res.writeHead(200, { "Content-Type": "application/json" })
      return res.end(JSON.stringify({ parts: typeof out === "string" ? [{ text: out }] : out, slow: fake.slow }))
    }
    if (pathname.includes("/executeQuery")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      return res.end(JSON.stringify({ data: { usagePools: [
        { poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.12, gxu: { windowRefreshesAt: "2030-01-01T00:00:00Z" } },
        { poolType: "GXU_WEEKLY", percentageUsed: 0.34 },
      ] } }))
    }
    if (pathname === "/favicon.ico") return res.writeHead(204).end()
    let html = fs.readFileSync(PAGE, "utf8")
    if (!fake.signedIn) {
      html = html
        .replace("<!--SIGNED_OUT-->", '<a href="https://accounts.google.com/ServiceLogin">登录</a>')
        .replace('<html lang="zh-CN">', '<html lang="zh-CN" data-no-composer="1">')
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
    res.end(html)
  })
  await fake.listen()
  return fake
}
