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

test("a page that is still loading is waited for instead of being reported as signed out", async () => {
  const { driver, restore } = setup(await freePort())
  const session = (states) => ({
    sent: [],
    async evaluate() {
      return states.length > 1 ? states.shift() : states[0]
    },
    async send(method, params) {
      this.sent.push(params.url)
    },
  })
  const blank = { url: "about:blank", isGemini: false, isLogin: false, hasInput: false }
  const page = (url, extra = {}) => ({ url, isGemini: true, isLogin: false, hasInput: false, ...extra })
  const app = "https://gemini.google.com/app"
  try {
    const cold = session([blank, blank, page(app), page(app, { hasInput: true })])
    assert.equal((await driver._waitForComposer(cold)).hasInput, true)
    assert.deepEqual(cold.sent, [])

    const devmode = session([page("https://gemini.google.com/devmode"), page("https://gemini.google.com/devmode", { hasInput: true })])
    assert.match((await driver._waitForComposer(devmode)).url, /devmode/)
    assert.deepEqual(devmode.sent, [])

    const settings = session([page("https://gemini.google.com/customize/x"), page(app, { hasInput: true })])
    assert.equal((await driver._waitForComposer(settings)).hasInput, true)
    assert.deepEqual(settings.sent, [app])

    const t0 = Date.now()
    assert.equal((await driver._waitForComposer(session([page(app, { isLogin: true })]))).isLogin, true)
    assert.equal((await driver._waitForComposer(session([{ ...blank, url: "https://www.google.com/sorry" }]))).hasInput, false)
    assert.ok(Date.now() - t0 < 400, "a sign-in page or another site is reported right away")
    assert.equal((await driver._waitForComposer(session([blank]), null, { blankMs: 600 })).netError, "ERR_TIMED_OUT")
  } finally {
    restore()
  }
})

test("a Gemini page that cannot be reached is a network problem, and is loaded again once the network is back", async () => {
  const { driver, restore } = setup(await freePort())
  const app = "https://gemini.google.com/app"
  const failed = { url: "chrome-error://chromewebdata/", netError: "ERR_CONNECTION_TIMED_OUT", isGemini: false, isLogin: false, hasInput: false }
  const ready = { url: app, netError: "", isGemini: true, isLogin: false, hasInput: true }
  // One entry per Page.navigate: "" loads Gemini, anything else keeps the error page.
  const session = (info, ...navs) => ({
    sent: [],
    async evaluate() {
      return info
    },
    async send(method, params) {
      this.sent.push(params.url)
      const nav = navs.shift()
      if (nav instanceof Error) throw nav
      if (!nav) info = ready
      return nav ? { errorText: nav } : {}
    },
  })
  try {
    const back = session(failed, "")
    assert.equal((await driver._waitForComposer(back)).hasInput, true)
    assert.deepEqual(back.sent, [app])

    const down = session(failed, "net::ERR_PROXY_CONNECTION_FAILED")
    assert.equal((await driver._waitForComposer(down)).netError, "ERR_PROXY_CONNECTION_FAILED")
    assert.deepEqual(down.sent, [app], "tried once, not in a loop")

    const pending = session(failed)
    let asked = 0
    pending.evaluate = async () => {
      if (!asked++) throw new Error("CDP call timed out: Runtime.evaluate")
      return failed
    }
    assert.equal((await driver._waitForComposer(pending)).netError, "ERR_CONNECTION_TIMED_OUT")
    assert.deepEqual(pending.sent, [], "it only just failed, so it is not tried again")

    assert.equal(await driver._navigate(session(ready, new Error("CDP call timed out: Page.navigate")), app), "ERR_TIMED_OUT")
    assert.equal(await driver._navigate(session(ready, "net::ERR_ABORTED"), app), "")
  } finally {
    restore()
  }
})
