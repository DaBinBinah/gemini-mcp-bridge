import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { GeminiBrowserDriver } from "../lib/browser-driver.mjs"

async function freePort() {
  const s = http.createServer()
  await new Promise((r) => s.listen(0, "127.0.0.1", r))
  const { port } = s.address()
  await new Promise((r) => s.close(r))
  return port
}

function setup(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmb-launch 测试-"))
  const saved = { bin: process.env.GEMINI_WEB_CHROME_BIN, cdp: process.env.GEMINI_WEB_CDP_URL }
  process.env.GEMINI_WEB_CDP_URL = `http://127.0.0.1:${port}`
  const driver = new GeminiBrowserDriver({ store: { dataDir: null, chromeProfileDir: path.join(dir, "profile"), get: () => ({}) } })
  return {
    dir,
    driver,
    restore() {
      for (const [k, v] of [["GEMINI_WEB_CHROME_BIN", saved.bin], ["GEMINI_WEB_CDP_URL", saved.cdp]]) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("a browser that cannot be started is reported instead of crashing the plugin host", async () => {
  const { dir, driver, restore } = setup(await freePort())
  try {
    process.env.GEMINI_WEB_CHROME_BIN = path.join(dir, "chrome.exe")
    fs.writeFileSync(process.env.GEMINI_WEB_CHROME_BIN, "not a program", { mode: 0o600 })
    await assert.rejects(driver.ensureBrowserRunning(), (err) => err.httpStatus === 503 && /Could not start the browser/.test(err.message))
  } finally {
    restore()
  }
})

test("a slow browser start is waited for once, however many requests arrive", async () => {
  const port = await freePort()
  const { driver, restore } = setup(port)
  let launches = 0
  const cdp = http.createServer((req, res) => res.end("{}"))
  driver._launchBrowser = async () => {
    launches += 1
    await new Promise((r) => setTimeout(r, 300))
    await new Promise((r) => cdp.listen(port, "127.0.0.1", r))
    return true
  }
  try {
    assert.ok(driver.launchTimeoutMs >= 20_000, "a cold Chrome start on Windows takes over 10s")
    assert.deepEqual(await Promise.all([driver.ensureBrowserRunning(), driver.ensureBrowserRunning()]), [true, true])
    assert.equal(await driver.ensureBrowserRunning(), true)
    assert.equal(launches, 1)
  } finally {
    cdp.closeAllConnections?.()
    cdp.close()
    restore()
  }
})
