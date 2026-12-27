// Temporary: finds out why the plugin-launched browser has no CDP endpoint on Windows.
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const [bin, label] = process.argv.slice(2)
const root = process.env.RUNNER_TEMP
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let port = 29300 + Math.floor(Math.random() * 300)
const variants = [
  { name: "ascii", dir: path.join(root, `p-${label}-ascii`), detached: true },
  { name: "chinese+space", dir: path.join(root, `张 三`, `p-${label}`), detached: true },
  { name: "chinese, not detached", dir: path.join(root, `张三`, `p-${label}`), detached: false },
  { name: "ascii, long USERPROFILE missing dirs", dir: path.join(root, `p-${label}-up`), detached: true, env: { ...process.env, USERPROFILE: path.join(root, "张 三") } },
]
await Promise.all(variants.map(async (v) => {
  const p = port++
  fs.mkdirSync(v.dir, { recursive: true })
  const t0 = Date.now()
  const child = spawn(bin, [`--remote-debugging-port=${p}`, `--user-data-dir=${v.dir}`, "--no-first-run", "--no-default-browser-check", "--enable-logging", "about:blank"],
    { detached: v.detached, stdio: "ignore", ...(v.env ? { env: v.env } : {}) })
  let exit = "running"
  child.on("exit", (c, s) => (exit = `exit ${c} ${s} after ${Date.now() - t0}ms`))
  child.on("error", (e) => (exit = `error ${e.message}`))
  let ready = null
  while (Date.now() - t0 < 40_000 && !ready) {
    ready = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(1500) }).then((r) => r.json()).catch(() => null)
    if (!ready) await sleep(250)
  }
  const files = fs.readdirSync(v.dir)
  const log = path.join(v.dir, "chrome_debug.log")
  console.log(`[${label}] ${v.name}: ${ready ? `READY ${Date.now() - t0}ms ${ready.Browser}` : "NOT READY"}; child ${exit}; files ${files.join(",").slice(0, 200)}` +
    (ready || !fs.existsSync(log) ? "" : `\n${fs.readFileSync(log, "utf8").slice(-1500)}`))
}))
const r = spawnSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|msedge' -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.CommandLine }"], { encoding: "utf8" })
console.log(r.stdout.slice(0, 3000))
process.exit(0)
