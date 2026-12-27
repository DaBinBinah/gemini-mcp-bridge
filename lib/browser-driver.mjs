import { spawn } from "node:child_process"
import fs from "node:fs"
import { DEFAULT_CDP_PORT, DEFAULT_TIMEOUT_MS, GEMINI_APP_URL, GEMINI_DEVMODE_URL } from "./constants.mjs"
import { ATTACHMENT_URL, shouldAttach, submitTextAttachment } from "./text-attachment.mjs"
import { attachFiles } from "./file-attachment.mjs"
import { RequestTrace } from "./trace.mjs"
import { ConversationIndex, isChatUrl, sameChat } from "./conversation.mjs"

const BROWSER_CANDIDATES = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  win32: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ...(process.env.LOCALAPPDATA ? [
      `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
      `${process.env.LOCALAPPDATA}\\Microsoft\\Edge\\Application\\msedge.exe`,
      `${process.env.LOCALAPPDATA}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    ] : []),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
  ],
}

export function findChromeBinary() {
  const explicit = String(process.env.GEMINI_WEB_CHROME_BIN || process.env.CHROME_BIN || "").trim()
  if (explicit && fs.existsSync(explicit)) return explicit
  for (const p of BROWSER_CANDIDATES[process.platform] || []) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function sleep(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request aborted"))
      return
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new Error("Request aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

class CdpSession {
  // reconnect: re-open the same target after Chrome drops the socket. The new Gemini web app
  // does that when a blank chat gets its id (/app → /app/<id>); the tab itself survives.
  constructor(wsUrl, { reconnect = false, onReconnect = null } = {}) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.reconnect = reconnect
    this.onReconnect = onReconnect
    this.closed = false
    this._reconnecting = null
  }

  async _reopen() {
    if (!this._reconnecting) {
      this._reconnecting = (async () => {
        let lastErr
        for (let i = 0; i < 3 && !this.closed; i++) {
          try {
            await this.connect(5000)
            if (typeof this.onReconnect === "function") await this.onReconnect(this)
            return
          } catch (err) {
            lastErr = err
            await new Promise((r) => setTimeout(r, 300 * (i + 1)))
          }
        }
        throw lastErr || new Error("CDP session not open")
      })().finally(() => {
        this._reconnecting = null
      })
    }
    return this._reconnecting
  }

  async connect(timeoutMs = 10_000) {
    if (typeof WebSocket !== "function") {
      throw new Error("Global WebSocket is unavailable in this runtime (requires Node >= 22 or Bun)")
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        reject(new Error("Timed out connecting to Chrome CDP WebSocket"))
      }, timeoutMs)

      ws.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer)
        reject(new Error(ev?.message || "Chrome CDP WebSocket error"))
      })
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id)
            this.pending.delete(msg.id)
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
            else res(msg.result)
          }
        } catch {}
      })
      ws.addEventListener("close", () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error("CDP WebSocket closed"))
        }
        this.pending.clear()
      })
    })
    return this
  }

  async send(method, params = {}, timeoutMs = 15_000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (!this.reconnect || this.closed) throw new Error("CDP session not open")
      await this._reopen()
    }
    return this._send(method, params, timeoutMs)
  }

  _send(method, params, timeoutMs) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP call timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 15_000 } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise,
      },
      timeoutMs,
    )
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation error"
      throw new Error(desc)
    }
    return res?.result?.value
  }

  close() {
    this.closed = true
    if (this.ws) {
      try {
        this.ws.close()
      } catch {}
      this.ws = null
    }
  }
}

function makeBridgeError(message, httpStatus = 502, code = "upstream_error") {
  const err = new Error(message)
  err.httpStatus = httpStatus
  err.code = code
  return err
}

// The browser runs but cannot reach Gemini. Saying "sign in" here would send the user the wrong way.
const unreachableError = (netError) => makeBridgeError(
  `打不开 Gemini 网页（${netError}）。请检查网络或代理，确认插件的专用浏览器窗口能打开 ${GEMINI_APP_URL} 后重试。`,
  503,
  "service_unavailable",
)

// Gemini Web's canned failure replies (the whole reply, nothing else). List after the
// community gemini-web plugin; matched exactly after whitespace is collapsed.
export const WEB_ERROR_REPLIES = [
  "I seem to be encountering an error. Can I try something else for you?",
  "Sorry, something went wrong. Please try your request again.",
  "Something went wrong. Please try again.",
  "Something went wrong.",
  "I encountered an error doing what you asked. Could you try again?",
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  "Normally I can help with things like this, but I don't seem to have access to that content. You can try again or ask me for something else.",
  "请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。",
  "身为一个语言模型，我没办法提供这方面的帮助。",
  "我只会生成文本，你提出的问题超出了我的程序逻辑范畴。",
  "我只是一个语言模型，理解不了这个问题，因此没法帮上忙。",
].map((t) => t.replace(/[’‘]/g, "'"))
const asErrorText = (text) => text.trim().replace(/\s+/g, " ").replace(/[’‘]/g, "'")

// A DOM snapshot can be a partial sentence. Hold only possible error prefixes
// until the text diverges or the page settles. MCP outbox data bypasses this.
export function createDomOutput(onDelta) {
  let sent = ""
  return (text, final = false) => {
    const normalized = asErrorText(text)
    if (final && WEB_ERROR_REPLIES.includes(normalized)) {
      throw makeBridgeError(`Gemini Web returned a canned error reply: ${normalized}`, 502, "gemini_web_error")
    }
    if (!final && WEB_ERROR_REPLIES.some((t) => t.startsWith(normalized))) return
    if (text.length > sent.length && text.startsWith(sent)) {
      if (typeof onDelta === "function") onDelta(text.slice(sent.length))
      sent = text
    }
  }
}

export function buildMcpTriggerPrompt({ fileId, taskId, totalLines, charCount }) {
  return [
    `[Task ${taskId}]`,
    `Please use the connected MCP app "Gemini MCP Bridge Mcp" tool \`read_inbox\` with \`file_id="${fileId}"\` to read the complete prompt (${totalLines} lines, ${charCount} chars).`,
    `If \`HAS_MORE\` is true, call \`read_inbox\` again with \`start_line=NEXT_START_LINE\` until all lines are read.`,
    `Then follow the instructions inside completely and deliver your final response by calling \`write_outbox\` with \`task_id="${taskId}"\` and \`content\` set to your full answer.`,
    `Do not summarize or omit anything when calling \`write_outbox\`.`,
  ].join("\n")
}

// Page-side scripts evaluated inside the Gemini Web tab via CDP Runtime.evaluate
const PAGE_INSPECT_SCRIPT = `(() => {
  const url = location.href || "";
  const isLogin = url.includes("accounts.google.com") || Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]'));
  const inputSelectors = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'textarea[aria-label]',
    'textarea'
  ];
  let hasInput = false;
  for (const sel of inputSelectors) {
    if (document.querySelector(sel)) { hasInput = true; break; }
  }
  const responses = document.querySelectorAll('model-response, message-content, .model-response-text, .response-content, [data-test-id="model-response"]');
  // The browser's own error page, e.g. ERR_CONNECTION_TIMED_OUT.
  const netError = url.startsWith("chrome-error:")
    ? (/\\b(?:ERR|DNS)_[A-Z0-9_]+/.exec(document.body?.innerText || "")?.[0] || "ERR_FAILED")
    : "";
  return {
    url,
    netError,
    title: document.title || "",
    isGemini: url.includes("gemini.google.com"),
    isDevMode: url.includes("/devmode"),
    isLogin,
    hasInput,
    responseCount: responses.length,
  };
})()`

// Inserting a long prompt into the editor is slow (100k chars took over 10s), and a CDP
// timeout after the page already sent it would make the client retry a sent prompt.
export const submitTimeoutMs = (chars) => Math.min(120_000, 10_000 + Math.ceil(Math.max(0, chars) / 5_000) * 1_500)

export function buildSubmitScript(promptText) {
  const encoded = JSON.stringify(String(promptText ?? ""))
  return `(async () => {
    const text = ${encoded};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      if (el.offsetParent !== null) return true;
      const cs = getComputedStyle(el);
      return cs && cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
    };
    const findInput = () => {
      const sels = [
        'rich-textarea .ql-editor[contenteditable="true"]',
        'div.ql-editor[contenteditable="true"]',
        '[role="textbox"][contenteditable="true"]',
        'textarea[aria-label]',
        'textarea'
      ];
      for (const s of sels) {
        const el = document.querySelector(s);
        if (el && isVisible(el)) return el;
      }
      return null;
    };
    const findSend = () => {
      const sels = [
        'button.send-button:not([disabled])',
        'button[data-test-id="send-button"]:not([disabled])',
        '.send-button-container button:not([disabled])',
        'button[aria-label="发送"]:not([disabled])',
        'button[aria-label="Send message"]:not([disabled])',
        'button[aria-label*="Send"]:not([disabled])',
        'button[aria-label*="发送"]:not([disabled])',
        'button[aria-label*="提交"]:not([disabled])',
        'button[aria-label*="Submit"]:not([disabled])',
        'button:has(mat-icon[fonticon="send"]):not([disabled])'
      ];
      for (const s of sels) {
        try {
          for (const b of document.querySelectorAll(s)) {
            if (!isVisible(b) || b.getAttribute("aria-disabled") === "true") continue;
            const aria = ((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")).trim();
            if (/feedback|反馈/i.test(aria)) continue;
            return b;
          }
        } catch {}
      }
      return null;
    };
    const writeQuill = (input, val) => {
      const lines = val.replace(/\\r\\n/g, "\\n").split("\\n");
      const frag = document.createDocumentFragment();
      for (const line of lines) {
        const p = document.createElement("p");
        if (line.length > 0) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        frag.appendChild(p);
      }
      input.replaceChildren(frag);
      input.classList?.remove("ql-blank");
      try {
        input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: val }));
      } catch {
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };

    const input = findInput();
    if (!input) return { ok: false, error: "Gemini input box not found. Please open gemini.google.com/devmode and sign in." };
    try { input.focus({ preventScroll: true }); } catch {}

    if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
      const proto = input.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(input, text);
      else input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      let inserted = false;
      try {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(input);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        inserted = Boolean(document.execCommand("insertText", false, text));
      } catch {}
      const cur = (input.textContent || input.innerText || "").trim();
      const expectedMin = Math.floor(text.trim().length * 0.9);
      if (!inserted || !cur || cur.length < expectedMin) writeQuill(input, text);
    }

    const getEditorText = (el) =>
      ((el.tagName === "TEXTAREA" || el.tagName === "INPUT" ? el.value : (el.innerText || el.textContent)) || "").trim();
    const pressEnter = () => {
      const ev = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent("keydown", ev));
      input.dispatchEvent(new KeyboardEvent("keypress", ev));
      input.dispatchEvent(new KeyboardEvent("keyup", ev));
    };

    await sleep(120);
    let btn = null;
    for (let i = 0; i < 15; i++) {
      btn = findSend();
      if (btn) break;
      await sleep(120);
    }
    if (btn) {
      btn.click();
      // A long prompt can take a moment to leave the editor. Press Enter only while the send
      // button is still there, so a slow send is never submitted twice.
      for (let i = 0; i < 10 && getEditorText(input).length > 0; i++) await sleep(150);
      if (getEditorText(input).length > 0 && findSend()) pressEnter();
    } else {
      pressEnter();
    }
    return { ok: true };
  })()`
}

// Turns Gemini's temporary-chat toggle on or off on an empty new chat. Waits for the button only
// when turning it on; a normal chat never pays for a missing button.
export function buildTemporaryChatScript(on) {
  return `(async () => {
    const want = ${on ? "true" : "false"};
    const OFF = /关闭临时对话|(turn off|exit|end|close|leave)[^]{0,12}temporary chat/i;
    const ON = /开启临时对话|(turn on|start|open|new)[^]{0,12}temporary chat|^temporary chat$/i;
    const visible = (el) => el && el.isConnected && el.offsetParent !== null;
    const find = (re) => [...document.querySelectorAll("button")].find((b) => visible(b) && re.test((b.getAttribute("aria-label") || "").trim()));
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let clicked = false;
    for (let i = 0; i < (want ? 20 : 1); i++) {
      const off = find(OFF);
      const on = off ? null : find(ON);
      if (want && off) return { state: clicked ? "switched" : "already" };
      if (!want && on) return { state: "already" };
      if (want && on && !clicked) { clicked = true; on.click(); }
      if (!want && off) { off.click(); await sleep(250); return { state: "switched" }; }
      await sleep(200);
    }
    return { state: want ? "no-button" : "none" };
  })()`
}

export function matchGeminiWebMode(modelId = "") {
  const lower = String(modelId || "").trim().toLowerCase()
  if (!lower || lower === "gemini-web-auto" || lower.endsWith("/gemini-web-auto")) return null
  if (lower.includes("carbon") || lower.includes("ultra")) {
    return {
      key: "ultra",
      labelPatterns: ["carbon", "ultra", "代码和复杂工作"],
      testIdHints: ["mode_category_ultra"],
    }
  }
  if (lower.includes("neon") || lower.includes("thinking") || lower.includes("pro")) {
    return {
      key: "pro",
      labelPatterns: ["neon", "thinking", "pro", "更深入的分析", "思考"],
      testIdHints: ["mode_category_pro"],
    }
  }
  if (lower.includes("helium") || lower.includes("hydrogen") || lower.includes("flash") || lower.includes("fast")) {
    return {
      key: "fast",
      labelPatterns: ["helium", "氦", "hydrogen", "flash", "fast", "日常帮助", "快速"],
      testIdHints: ["mode_category_fast"],
    }
  }
  return null
}

export function isMcpPermissionPrompt(text = "") {
  const lower = String(text || "").toLowerCase()
  if (!lower) return false
  const mentionsTool = /let gemini use (read[ _]inbox|write[ _]outbox)|gemini web bridge mcp|允许\s*gemini\s*使用/.test(lower)
  const hasButtons =
    (lower.includes("allow once") && lower.includes("always allow")) ||
    lower.includes("don't allow") ||
    (lower.includes("允许一次") && (lower.includes("始终允许") || lower.includes("总是允许")))
  return mentionsTool && hasButtons
}

// Runs in the page. Rendered markdown drops backslash escapes and HTML tags, but code blocks keep
// the model's text verbatim: read them back as fenced markdown instead of their rendered header.
// While the reply is still streaming, the last block's closing fence is held back so the text only grows.
// An SVG block renders as a picture with no source text; its copy button is the only way to the
// source. Until that arrives the text stops before the block and state.pending is set.
export function readReplyText(el, streaming, state = {}) {
  const fence = String.fromCharCode(96).repeat(3)
  function svgSource(b) {
    const cap = window.__gmbSvgCopy || (window.__gmbSvgCopy = { done: new WeakMap(), tries: new WeakMap(), busy: false })
    if (cap.done.has(b)) {
      const t = cap.done.get(b)
      return t == null ? null : { lang: "svg", body: t }
    }
    const btn = b.querySelector(".copy-button button, button[aria-label*='复制'], button[aria-label*='Copy']")
    const clip = navigator.clipboard
    const tries = cap.tries.get(b) || 0
    if (!btn || !clip || tries >= 3) {
      cap.done.set(b, null)
      return null
    }
    if (!cap.busy) {
      // Catch the copy instead of writing the user's clipboard.
      cap.busy = true
      cap.tries.set(b, tries + 1)
      const own = Object.prototype.hasOwnProperty.call(clip, "writeText")
      const orig = clip.writeText
      const restore = () => {
        if (!cap.busy) return
        if (own) clip.writeText = orig
        else delete clip.writeText
        cap.busy = false
      }
      clip.writeText = async (t) => {
        restore()
        cap.done.set(b, String(t))
      }
      setTimeout(restore, 1500)
      btn.click()
    }
    return "pending"
  }
  const blocks = el && el.querySelectorAll ? Array.from(el.querySelectorAll("code-block, svg-code-block")) : []
  const sources = blocks.map((b) => {
    if (String(b.tagName || "").toLowerCase() === "svg-code-block") return svgSource(b)
    const code = b.querySelector ? b.querySelector("pre code") : null
    return code ? { lang: code.getAttribute("data-code-language") || "", body: code.textContent || "" } : null
  })
  if (!sources.some(Boolean)) return (el.innerText || el.textContent || "").trim()
  const tag = "gmb" + Math.random().toString(36).slice(2, 10)
  const marker = (i) => "\u2063" + tag + "_" + i + "\u2063"
  const style = document.createElement("style")
  style.textContent = "[data-" + tag + "] { display: none !important; }"
  const markers = []
  blocks.forEach((b, i) => {
    if (!sources[i]) return
    b.setAttribute("data-" + tag, "")
    const m = document.createElement("div")
    m.textContent = marker(i)
    b.parentNode.insertBefore(m, b)
    markers.push(m)
  })
  document.head.appendChild(style)
  let text = ""
  try {
    text = el.innerText || ""
  } finally {
    style.remove()
    markers.forEach((m) => m.remove())
    blocks.forEach((b) => b.removeAttribute("data-" + tag))
  }
  text = text.trim()
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i]
    if (!src) continue
    const at = text.indexOf(marker(i))
    if (at < 0) continue
    if (src === "pending") {
      state.pending = true
      text = text.slice(0, at)
      break
    }
    const after = text.slice(at + marker(i).length)
    const open = streaming && !after.trim()
    const block = fence + src.lang + "\n" + src.body.replace(/\n$/, "") + (open ? "" : "\n" + fence)
    text = text.slice(0, at) + block + after
  }
  return text.trim()
}

export function buildPollScript(task = null) {
  return `(() => {
    const readReplyText = ${readReplyText.toString()};
    const task = ${JSON.stringify(task ? { fileId: task.fileId, taskId: task.taskId } : null)};
    let approved = 0;

    if (task) {
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
      for (const btn of buttons) {
        if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
        if (btn.offsetParent === null) continue;
        const label = ((btn.innerText || btn.textContent || btn.getAttribute("aria-label") || "")).trim().toLowerCase();
        if (!["allow once", "允许一次", "仅允许一次", "仅此一次"].includes(label)) continue;
        const container = btn.closest('[role="dialog"], mat-dialog-container, .mdc-dialog, .tool-confirmation, [class*="confirm"], [class*="permission"], [class*="approval"]');
        const text = (container?.innerText || "").toLowerCase();
        if ((task.fileId && /read[ _]inbox/.test(text) && text.includes(task.fileId)) ||
            (task.taskId && /write[ _]outbox/.test(text) && text.includes(task.taskId))) {
          btn.click();
          approved += 1;
          break;
        }
      }
    }

    // Check rate-limit banners
    const limitPhrases = [
      "reached your limit", "usage limit", "rate limit exceeded", "too many requests",
      "quota exceeded", "daily limit", "已达到上限", "已达上限", "超出额度", "额度已用尽", "请求过于频繁"
    ];
    let rateLimited = "";
    const banners = Array.from(document.querySelectorAll('[role="alert"], .error-message, .snackbar, [class*="toast"], [class*="limit"]'));
    for (const el of banners) {
      const t = (el.innerText || el.textContent || "").trim();
      if (t && t.length <= 260) {
        const lower = t.toLowerCase();
        if (limitPhrases.some((p) => lower.includes(p))) {
          rateLimited = t;
          break;
        }
      }
    }

    // Detect if Gemini is still generating (stop button visible)
    const stopSel = [
      'button[aria-label*="Stop"]',
      'button[aria-label*="停止"]',
      'button.stop-button',
      '.stop-icon'
    ];
    let generating = false;
    for (const s of stopSel) {
      const el = document.querySelector(s);
      if (el && el.offsetParent !== null) { generating = true; break; }
    }

    // Read latest assistant response text
    const nodes = Array.from(document.querySelectorAll('model-response .markdown, model-response message-content, .model-response-text, message-content'));
    let latestText = "";
    let thinkingText = "";
    let responseCount = nodes.length;
    if (nodes.length > 0) {
      const rs = {};
      latestText = readReplyText(nodes[nodes.length - 1], generating, rs);
      if (rs.pending) generating = true;
    } else {
      // Redesigned Gemini Web UI: section[data-test-id="model-response"] with data-turn-status
      const turns = Array.from(document.querySelectorAll('[data-test-id="model-response"]'));
      responseCount = turns.length;
      const last = turns[turns.length - 1];
      if (last) {
        const status = last.getAttribute("data-turn-status");
        if (status && status !== "settled") generating = true;
        // Short progress line such as "Calculating bill split"; the generic "Thinking…" placeholder is dropped.
        const card = last.querySelector('[data-testid="chat-thought-card"]');
        const line = (card?.innerText || "").trim();
        if (line && !/^(正在思考|思考中|thinking)[\\s.…]*$/i.test(line)) thinkingText = line;
        // Only the answer body: the "thinking" card and the action toolbar live outside of it.
        const body = last.querySelector("[data-model-response-turn-id]");
        if (body) {
          // Hide buttons/icons only while reading innerText (synchronous, never painted).
          const style = document.createElement("style");
          style.textContent = '[data-test-id="model-response"] :is(button, [role="toolbar"], [data-hide-from-message-actions]) { display: none !important; }';
          document.head.appendChild(style);
          try {
            const rs = {};
            latestText = readReplyText(body, generating, rs);
            if (rs.pending) generating = true;
          } finally {
            style.remove();
          }
        }
      }
    }

    let awaitingApproval = false;
    if (task) {
      const lowerLatest = latestText.toLowerCase();
      const mentionsTool = /let gemini use (read[ _]inbox|write[ _]outbox)|gemini web bridge mcp|允许\s*gemini\s*使用/.test(lowerLatest);
      const hasButtonsInText =
        (lowerLatest.includes("allow once") && lowerLatest.includes("always allow")) ||
        lowerLatest.includes("don't allow") ||
        (lowerLatest.includes("允许一次") && (lowerLatest.includes("始终允许") || lowerLatest.includes("总是允许")));
      const visibleBtns = Array.from(document.querySelectorAll('button, [role="button"]'))
        .filter((b) => !b.disabled && b.getAttribute("aria-disabled") !== "true" && b.offsetParent !== null)
        .map((b) => ((b.innerText || b.textContent || b.getAttribute("aria-label") || "")).trim().toLowerCase());
      const hasVisibleApprovalBtns =
        (visibleBtns.includes("allow once") && visibleBtns.includes("always allow")) ||
        (visibleBtns.includes("允许一次") && (visibleBtns.includes("始终允许") || visibleBtns.includes("总是允许")));
      awaitingApproval = (mentionsTool && hasButtonsInText) || hasVisibleApprovalBtns;
    }

    return {
      approved,
      rateLimited,
      generating,
      awaitingApproval,
      responseCount,
      latestText,
      thinkingText,
    };
  })()`
}

const GEMINI_USAGE_QUERY = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg="
const GEMINI_USAGE_VARS = {
  g1Request: {
    entrypoints: [
      "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
      "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
      "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER",
    ],
  },
  workspaceRequest: {
    recommendationsForSurfaceRequests: [
      {
        recommendationSurface: { rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL", version: "1" },
        maxRecommendationCount: 1,
      },
    ],
  },
}
const USAGE_POOLS = [
  { type: "GXU_FIVE_HOURLY", name: "5 hours", span: 5 * 3600 },
  { type: "GXU_WEEKLY", name: "7 days", span: 7 * 24 * 3600 },
]
const USAGE_FRESH_MS = 30_000

function findUsagePools(node) {
  if (!node || typeof node !== "object") return []
  if (Array.isArray(node.usagePools)) return node.usagePools
  if (Array.isArray(node.pools)) return node.pools
  for (const val of Object.values(node)) {
    const found = findUsagePools(val)
    if (found.length) return found
  }
  return []
}

export function parseGeminiUsagePayload(rawText = "") {
  const text = String(rawText || "").trim()
  if (!text) return { windows: [] }
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return { windows: [] }
  }
  const pools = findUsagePools(parsed)
  const windows = []
  for (const { type, name, span } of USAGE_POOLS) {
    const p = pools.find((x) => x?.poolType === type)
    if (typeof p?.percentageUsed !== "number" || !(p.percentageUsed >= 0)) continue
    const w = {
      name,
      used: Math.min(100, Math.round(p.percentageUsed * 100)),
      span,
    }
    const at = Date.parse(p.gxu?.windowRefreshesAt ?? "")
    if (Number.isFinite(at)) w.resetsAt = new Date(at).toISOString()
    windows.push(w)
  }
  return { windows }
}

export class GeminiBrowserDriver {
  constructor({ store, mcpServer, tunnel } = {}) {
    this.store = store
    this.mcpServer = mcpServer
    this.tunnel = tunnel
    this._queue = Promise.resolve()
    this._spawnedChrome = null
    this._launching = null
    this.launchTimeoutMs = 30_000
    this.activeRequests = 0
    this.conversations = new ConversationIndex(store?.dataDir || null)
  }

  _cdpBaseUrl() {
    const fromEnv = String(process.env.GEMINI_WEB_CDP_URL || "").trim()
    if (fromEnv) return fromEnv.replace(/\/+$/, "")
    const fromStore = String(this.store?.get?.().cdpUrl || "").trim()
    return (fromStore || `http://127.0.0.1:${DEFAULT_CDP_PORT}`).replace(/\/+$/, "")
  }

  async _fetchJson(url, timeoutMs = 4000) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`)
    return res.json()
  }

  async _listTargets() {
    const base = this._cdpBaseUrl()
    const list = await this._fetchJson(`${base}/json/list`)
    return Array.isArray(list) ? list : []
  }

  async _findOrOpenGeminiTarget({ openIfMissing = false } = {}) {
    const targets = await this._listTargets()
    const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl)
    const devmode = pages.find((t) => String(t.url || "").includes("gemini.google.com/devmode"))
    if (devmode) return devmode
    const chatApp = pages.find((t) => String(t.url || "").includes("gemini.google.com/app"))
    if (chatApp) return chatApp
    const anyGemini = pages.find((t) => String(t.url || "").includes("gemini.google.com"))
    if (anyGemini) return anyGemini
    if (!openIfMissing) return null

    const targetUrl = this.store?.get?.().geminiUrl || GEMINI_DEVMODE_URL
    const base = this._cdpBaseUrl()
    const res = await fetch(`${base}/json/new?${encodeURIComponent(targetUrl)}`, {
      method: "PUT",
      signal: AbortSignal.timeout(5000),
    }).catch(() =>
      fetch(`${base}/json/new?${encodeURIComponent(targetUrl)}`, {
        signal: AbortSignal.timeout(5000),
      }),
    )
    if (!res || !res.ok) {
      throw makeBridgeError("Failed to open Gemini tab via Chrome CDP", 503, "service_unavailable")
    }
    return res.json()
  }

  async ensureBrowserRunning() {
    try {
      await this._fetchJson(`${this._cdpBaseUrl()}/json/version`, 2000)
      return true
    } catch {}
    // One launch at a time: a second click or request while the browser starts waits for the same one.
    this._launching ??= this._launchBrowser().finally(() => {
      this._launching = null
    })
    return this._launching
  }

  async _launchBrowser() {
    const bin = findChromeBinary()
    if (!bin) {
      throw makeBridgeError(
        "Chrome/Chromium not found and CDP endpoint is not reachable. Start Chrome with --remote-debugging-port or set GEMINI_WEB_CHROME_BIN.",
        503,
        "service_unavailable",
      )
    }

    const urlObj = new URL(this._cdpBaseUrl())
    const port = Number(urlObj.port || DEFAULT_CDP_PORT)
    const profileDir = this.store.chromeProfileDir
    fs.mkdirSync(profileDir, { recursive: true })

    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      this.store.get().geminiUrl || GEMINI_DEVMODE_URL,
    ]
    const notStarted = (err) => makeBridgeError(`Could not start the browser (${bin}): ${err.message}`, 503, "service_unavailable")
    let child
    try {
      child = spawn(bin, args, { detached: true, stdio: "ignore" })
    } catch (err) {
      throw notStarted(err)
    }
    let failed = null
    let exitedAt = 0
    child.on("error", (err) => {
      failed = err
    })
    child.on("exit", () => {
      exitedAt = Date.now()
    })
    child.unref()
    this._spawnedChrome = child

    // A cold start on Windows took up to 11s in tests, so allow well over that.
    const deadline = Date.now() + this.launchTimeoutMs
    while (Date.now() < deadline) {
      await sleep(300)
      if (failed) throw notStarted(failed)
      try {
        await this._fetchJson(`${this._cdpBaseUrl()}/json/version`, 1500)
        return true
      } catch {}
      // The new process hands over and quits when a browser already runs on this profile. It also
      // quits when Chrome restarts itself to finish an update, so leave that one time to come back.
      if (exitedAt && Date.now() - exitedAt > this.launchTimeoutMs / 2) {
        throw makeBridgeError(
          `专用浏览器启动后立即退出，可能已有一个使用同一配置的窗口没有开启调试端口 ${port}。请关闭插件的专用浏览器窗口后重试。`,
          503,
          "service_unavailable",
        )
      }
    }
    throw makeBridgeError("Launched Chrome but CDP endpoint did not become ready", 503, "service_unavailable")
  }

  async getStatus() {
    const cdpUrl = this._cdpBaseUrl()
    try {
      const version = await this._fetchJson(`${cdpUrl}/json/version`, 2500)
      const target = await this._findOrOpenGeminiTarget({ openIfMissing: false })
      if (!target) {
        return {
          cdpConnected: true,
          cdpUrl,
          browser: version.Browser || "Chrome",
          geminiTabOpen: false,
          loggedIn: false,
          ready: false,
          tabUrl: "",
          activeRequests: this.activeRequests,
        }
      }
      const session = new CdpSession(target.webSocketDebuggerUrl)
      try {
        await session.connect(5000)
        const info = await session.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 5000 }).catch(() => null)
        if (!info) {
          // The browser answers but the page does not: it is still waiting for the network.
          return {
            cdpConnected: true,
            cdpUrl,
            browser: version.Browser || "Chrome",
            geminiTabOpen: true,
            loading: true,
            loggedIn: false,
            ready: false,
            tabUrl: target.url || "",
            activeRequests: this.activeRequests,
          }
        }
        return {
          cdpConnected: true,
          cdpUrl,
          browser: version.Browser || "Chrome",
          geminiTabOpen: Boolean(info?.isGemini),
          isDevMode: Boolean(info?.isDevMode),
          netError: info?.netError || "",
          loggedIn: Boolean(info?.isGemini && !info?.isLogin && info?.hasInput),
          ready: Boolean(info?.isGemini && !info?.isLogin && info?.hasInput),
          tabUrl: info?.url || target.url || "",
          title: info?.title || target.title || "",
          activeRequests: this.activeRequests,
        }
      } finally {
        session.close()
      }
    } catch (err) {
      return {
        cdpConnected: false,
        cdpUrl,
        browser: "",
        geminiTabOpen: false,
        loggedIn: false,
        ready: false,
        error: err?.message || String(err),
        activeRequests: this.activeRequests,
      }
    }
  }

  async getUsage({ force = false } = {}) {
    const now = Date.now()
    if (!force && this._usageCache && now - this._usageCache.at < USAGE_FRESH_MS) {
      return this._usageCache.value
    }
    try {
      const target = await this._findOrOpenGeminiTarget({ openIfMissing: false })
      if (!target?.webSocketDebuggerUrl) {
        return { error: "Gemini tab is not open in dedicated Chrome", windows: [] }
      }
      const session = new CdpSession(target.webSocketDebuggerUrl)
      try {
        await session.connect(5000)
        const raw = await session.evaluate(
          `(async () => {
            const base = location.pathname.match(/^\\/u\\/\\d+/)?.[0] || "";
            const url = base + "/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?" + new URLSearchParams({
              query_signature: ${JSON.stringify(GEMINI_USAGE_QUERY)},
              variables: ${JSON.stringify(JSON.stringify(GEMINI_USAGE_VARS))},
            });
            const r = await fetch(url, { credentials: "include", headers: { Accept: "application/json" } });
            const text = await r.text();
            const email = (window.WIZ_global_data && window.WIZ_global_data.oPEP7c) || "";
            return { status: r.status, text, email };
          })()`,
          { timeoutMs: 8000 },
        )
        if (!raw || raw.status !== 200) {
          return {
            user: raw?.email || undefined,
            error: `Gemini usage query returned HTTP ${raw?.status || 0}`,
            windows: [],
          }
        }
        const { windows } = parseGeminiUsagePayload(raw.text)
        const value = windows.length
          ? { ...(raw.email ? { user: raw.email } : {}), windows }
          : { ...(raw.email ? { user: raw.email } : {}), error: "Gemini did not return usage pools", windows: [] }
        if (windows.length) this._usageCache = { at: now, value }
        return value
      } finally {
        session.close()
      }
    } catch (err) {
      return { error: err?.message || String(err), windows: [] }
    }
  }

  async openGeminiTab(url = null) {
    await this.ensureBrowserRunning()
    const target = await this._findOrOpenGeminiTarget({ openIfMissing: true })
    const nextUrl = url || (target?.url?.includes("/customize/") ? "https://gemini.google.com/app" : null)
    if (nextUrl && target?.webSocketDebuggerUrl) {
      const session = new CdpSession(target.webSocketDebuggerUrl)
      try {
        await session.connect(5000)
        // A tab whose page failed to load still carries the Gemini address, so ask the page itself.
        const stale = target.url !== nextUrl ||
          Boolean((await session.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 5000 }).catch(() => null))?.netError)
        const netError = stale ? await this._navigate(session, nextUrl) : ""
        if (netError) throw unreachableError(netError)
      } finally {
        session.close()
      }
    }
    return this.getStatus()
  }

  // Loads a page. Returns "" or the reason it could not be reached, e.g. "ERR_CONNECTION_TIMED_OUT".
  async _navigate(session, url, timeoutMs = 20_000) {
    const nav = await session.send("Page.navigate", { url }, timeoutMs)
      .catch((err) => ({ errorText: /timed out/.test(err?.message) ? "ERR_TIMED_OUT" : "" }))
    const reason = String(nav?.errorText || "").replace(/^net::/, "")
    return reason === "ERR_ABORTED" ? "" : reason // another navigation took over
  }

  async runPrompt(fullPromptText, options = {}) {
    const trace = new RequestTrace(this.store?.dataDir || null, {
      model: options.model || null,
      effort: options.effort || null,
      continuing: Boolean(options.conversation?.url),
      chars: String(options.domPromptText || fullPromptText || "").length,
      files: options.files?.length || 0,
    })
    const task = this._queue.then(() => this._executePrompt(fullPromptText, { ...options, trace }))
    this._queue = task.catch(() => {})
    return task
  }

  async _selectModelIfNeeded(session, modelId, signal = null) {
    const target = matchGeminiWebMode(modelId)
    if (!target) return { switched: false, reason: "auto" }

    // A freshly opened chat renders the picker a moment after the composer.
    // After a full page load it can take ~20s.
    let pickerInfo = null
    for (let i = 0; i < 67 && !pickerInfo; i++) {
      if (i) await sleep(300, signal)
      pickerInfo = await this._readPicker(session, target)
    }

    if (!pickerInfo) return { switched: false, reason: "no-picker" }
    if (pickerInfo.alreadySelected) return { switched: false, alreadySelected: true }
    return this._switchMode(session, target, pickerInfo, signal)
  }

  _readPicker(session, target) {
    return session
      .evaluate(
        `(() => {
          const patterns = ${JSON.stringify(target.labelPatterns)};
          const picker = document.querySelector('[data-test-id="bard-mode-menu-button"]');
          if (!picker || picker.disabled || picker.offsetParent === null) return null;
          const label = ((picker.innerText || "") + " " + (picker.getAttribute("aria-label") || "")).toLowerCase();
          if (patterns.some((p) => label.includes(p))) return { alreadySelected: true };
          const r = picker.getBoundingClientRect();
          return {
            alreadySelected: false,
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
          };
        })()`,
        { timeoutMs: 4000 },
      )
      .catch(() => null)
  }

  async _switchMode(session, target, pickerInfo, signal) {
    const clickPoint = async (x, y) => {
      await session.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
      await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
    }

    try {
      await clickPoint(pickerInfo.x, pickerInfo.y)
      await sleep(350, signal)
      const optionInfo = await session
        .evaluate(
          `(() => {
            const patterns = ${JSON.stringify(target.labelPatterns)};
            const hints = ${JSON.stringify(target.testIdHints)};
            const picker = document.querySelector('[data-test-id="bard-mode-menu-button"]');
            const ctrlId = picker?.getAttribute("aria-controls");
            const menu = (ctrlId && document.getElementById(ctrlId)) || document.querySelector('[role="menu"]');
            if (!menu) return null;
            const items = Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], button'));
            for (const el of items) {
              if (el.disabled || el.getAttribute("aria-disabled") === "true" || el.offsetParent === null) continue;
              const testId = (el.getAttribute("data-test-id") || "").toLowerCase();
              if (testId.includes("upsell")) continue;
              const text = (el.innerText || el.textContent || "").toLowerCase();
              if (hints.some((h) => testId.includes(h)) || patterns.some((p) => text.includes(p))) {
                const r = el.getBoundingClientRect();
                return { matched: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
              }
            }
            return { matched: false };
          })()`,
          { timeoutMs: 4000 },
        )
        .catch(() => null)

      if (optionInfo?.matched) {
        await clickPoint(optionInfo.x, optionInfo.y)
        await sleep(250, signal)
        return { switched: true, key: target.key }
      }
      await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }).catch(() => {})
      await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" }).catch(() => {})
      return { switched: false, reason: "unavailable" }
    } catch (err) {
      if (signal?.aborted) throw err
      return { switched: false, reason: "error" }
    }
  }

  // Gemini Web keeps a "thinking level" (低 / 中 / 高) in a submenu of the mode picker.
  async _selectThinkingLevel(session, effort, signal = null) {
    const order = ["low", "medium", "high"]
    const index = order.indexOf(effort)
    if (index === -1) return { switched: false, reason: "unknown" }
    const labels = { low: ["低", "low"], medium: ["中", "medium"], high: ["高", "high"] }[effort]
    const click = async ({ x, y }) => {
      await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
      await session.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
      await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
    }
    const escape = async () => {
      for (let i = 0; i < 2; i++) {
        await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" }).catch(() => {})
        await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" }).catch(() => {})
      }
    }
    const center = (expr) =>
      session
        .evaluate(
          `(() => {
            const el = (${expr})();
            if (!el || el.offsetParent === null) return null;
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, checked: el.getAttribute("aria-checked") === "true" };
          })()`,
          { timeoutMs: 4000 },
        )
        .catch(() => null)
    const findOption = `() => {
        const labels = ${JSON.stringify(labels)};
        const panes = [...document.querySelectorAll(".cdk-overlay-pane")].filter((p) => p.getClientRects().length);
        for (const pane of panes.reverse()) {
          const radios = [...pane.querySelectorAll('[role="menuitemradio"]')];
          if (!radios.length || radios.some((r) => (r.getAttribute("data-test-id") || "").startsWith("bard-mode-option"))) continue;
          const byText = radios.find((r) => labels.includes((r.innerText || "").trim().split("\\n")[0].trim().toLowerCase()));
          return byText || (radios.length === 3 ? radios[${index}] : null);
        }
        return null;
      }`
    try {
      let picker = null
      for (let i = 0; i < 12 && !picker; i++) {
        if (i) await sleep(300, signal)
        picker = await center(`() => document.querySelector('[data-test-id="bard-mode-menu-button"]')`)
      }
      if (!picker) return { switched: false, reason: "no-picker" }
      await click(picker)
      await sleep(350, signal)
      const entry = await center(`() => [...document.querySelectorAll('.cdk-overlay-pane [role="menuitem"]')]
        .find((e) => e.getAttribute("value") === "thinking_level" || /思考等级|thinking level/i.test(e.innerText || ""))`)
      if (!entry) {
        await escape()
        return { switched: false, reason: "no-thinking-level" }
      }
      await click(entry)
      let option = null
      for (let i = 0; i < 8 && !option; i++) {
        await sleep(300, signal)
        option = await center(findOption)
      }
      if (!option) {
        await escape()
        return { switched: false, reason: "no-option" }
      }
      if (option.checked) {
        await escape()
        return { switched: false, alreadySelected: true }
      }
      await click(option)
      await sleep(250, signal)
      await escape()
      return { switched: true, effort }
    } catch (err) {
      if (signal?.aborted) throw err
      await escape()
      return { switched: false, reason: "error" }
    }
  }

  // Returns the page state once the chat input is there. A browser that was just started still
  // shows about:blank, and Gemini draws its input a while after the page has loaded, so neither
  // means "signed out". A sign-in page or any other site is reported right away. netError is set
  // when the page cannot be reached at all.
  async _waitForComposer(session, signal = null, { blankMs = 30_000, geminiMs = 15_000, devmodeMs = 5000 } = {}) {
    const inspect = () => session.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 5000 })
    // A page that is still waiting for the network may not answer at all; keep waiting for it below.
    let info = await inspect().catch((err) => {
      if (/timed out/.test(err?.message)) return null
      throw err
    })
    if (info?.netError) {
      // Left over from an earlier attempt. The network or proxy may be back by now, so try once more.
      const netError = await this._navigate(session, GEMINI_APP_URL)
      if (signal?.aborted) throw new Error("Request aborted")
      if (netError) return { ...info, netError }
      info = await inspect()
    }
    const started = Date.now()
    let geminiAt = 0
    let moved = false
    while (!info?.hasInput && !info?.isLogin) {
      const now = Date.now()
      if (info?.isGemini) {
        geminiAt ||= now
        if (now - geminiAt > geminiMs) break
        const url = String(info.url || "")
        if (!moved && !url.includes("/app") && (!url.includes("/devmode") || now - geminiAt > devmodeMs)) {
          moved = true
          await session.send("Page.navigate", { url: GEMINI_APP_URL }).catch(() => {})
        }
      } else if (info?.url && info.url !== "about:blank") {
        break
      } else if (now - started > blankMs) {
        return { ...info, netError: "ERR_TIMED_OUT" }
      }
      await sleep(500, signal)
      info = await inspect().catch(() => info)
    }
    return info
  }

  async _executePrompt(
    fullPromptText,
    {
      mode = "dom",
      model = null,
      // "low" | "medium" | "high": Gemini Web thinking level for this request.
      effort = null,
      // [{ name, mime, data(base64) }] uploaded into the composer before the prompt.
      files = [],
      timeoutMs = DEFAULT_TIMEOUT_MS,
      signal = null,
      onDelta = null,
      onThinking = null,
      freshChat = false,
      domPromptText = null,
      isNewConversation = false,
      // { url, fp, prevFp, fallbackPrompt, fallbackDomPrompt } from ConversationIndex.plan():
      // url set → continue that chat; url null → new chat. Undefined → legacy behaviour.
      conversation = undefined,
      // One-off request (Antigravity's web search): send it in a Gemini temporary chat.
      temporaryChat = false,
      trace = null,
    } = {},
  ) {
    trace?.step("started")
    try {
      const result = await this._executePromptInner(fullPromptText, {
        mode, model, effort, files, timeoutMs, signal, onDelta, onThinking, freshChat, domPromptText, isNewConversation, conversation, temporaryChat, trace,
      })
      trace?.end({ ok: true, transport: result?.transport, chat: Boolean(result?.chatUrl) })
      return result
    } catch (err) {
      trace?.end({ ok: false, error: err?.code || err?.message || String(err) })
      throw err
    }
  }

  async _executePromptInner(fullPromptText, {
    mode, model, effort, files, timeoutMs, signal, onDelta, onThinking, freshChat, domPromptText, isNewConversation, conversation, temporaryChat, trace,
  }) {
    if (signal?.aborted) throw makeBridgeError("Request aborted", 499, "aborted")
    const attached = shouldAttach(mode, fullPromptText)
    if (attached) freshChat = true
    this.activeRequests += 1
    let browser, targetId
    try {
      await this.ensureBrowserRunning()
      let target
      if (freshChat) {
        const version = await this._fetchJson(`${this._cdpBaseUrl()}/json/version`)
        browser = new CdpSession(version.webSocketDebuggerUrl)
        await browser.connect()
        const url = attached ? ATTACHMENT_URL : "https://gemini.google.com/app"
        const created = await browser.send("Target.createTarget", { url, background: true })
        targetId = created.targetId
        for (let i = 0; i < 30; i++) {
          await sleep(300, signal)
          target = (await this._listTargets()).find((t) => t.id === targetId)
          if (target?.url?.startsWith("https://gemini.google.com/app")) break
        }
        if (!target?.url?.startsWith("https://gemini.google.com/app")) {
          throw makeBridgeError("Could not open a new Gemini chat. Check your network and sign-in.", 503, "service_unavailable")
        }
      } else {
        target = await this._findOrOpenGeminiTarget({ openIfMissing: true })
      }
      if (!target?.webSocketDebuggerUrl) {
        throw makeBridgeError("No Gemini Web tab available in Chrome CDP", 503, "service_unavailable")
      }

      const session = new CdpSession(target.webSocketDebuggerUrl, {
        reconnect: true,
        // Focus emulation is per DevTools session, so restore it after a reconnect.
        onReconnect: (s) => s.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
      })
      await session.connect(8000)

      let mcpTask = null
      try {
        const inspect = await this._waitForComposer(session, signal)
        if (inspect?.netError) throw unreachableError(inspect.netError)
        if (attached && (inspect?.isLogin || !inspect?.hasInput || inspect.url !== ATTACHMENT_URL)) {
          throw makeBridgeError("Expected a signed-in, blank Gemini upload tab", 502, "upstream_error")
        }
        if (inspect?.isLogin || !inspect?.hasInput) {
          throw makeBridgeError(
            `Gemini Web is not signed in or chat input is unavailable (current tab: ${inspect?.url || target.url || "unknown"}). Please open https://gemini.google.com/app in Chrome and sign in with your Google account.`,
            401,
            "authentication_error",
          )
        }

        const tunnelStatus = this.tunnel?.getStatus?.() || { running: false }
        const useMcp =
          mode === "mcp" ||
          (mode === "auto" &&
            Boolean(
              this.mcpServer?.listening &&
                tunnelStatus.running &&
                (inspect?.isDevMode || fullPromptText.length >= 4000),
            ))

        let prevPoll = await session.evaluate(buildPollScript(), { timeoutMs: 5000 }).catch(() => ({}))
        let prevResponseCount = Number(prevPoll?.responseCount || 0)

        // Navigate the tab and wait until the composer is usable. A blank chat must show no
        // replies; an existing chat must show a stable, non-zero reply count (history loaded).
        const openChat = async (url, expectReplies) => {
          // Prefer the app's own links ("发起新对话", sidebar chats): a full reload leaves the
          // mode picker missing for up to ~20s. Fall back to a real navigation.
          const path = new URL(url).pathname
          const clicked = await session
            .evaluate(
              `(() => {
                const path = ${JSON.stringify(path)};
                const link = [...document.querySelectorAll("a[href]")].find(
                  (a) => a.getAttribute("href") === path && a.offsetParent !== null,
                );
                if (!link) return false;
                link.click();
                return true;
              })()`,
              { timeoutMs: 4000 },
            )
            .catch(() => false)
          const netError = clicked ? "" : await this._navigate(session, url)
          if (netError) throw unreachableError(netError)
          let info = null
          let last = -1
          let steady = 0
          for (let i = 0; i < 30; i++) {
            await sleep(400, signal)
            info = await session.evaluate(PAGE_INSPECT_SCRIPT, { timeoutMs: 5000 }).catch(() => null)
            if (!info?.hasInput) continue
            // An in-app navigation swaps the URL first; the previous chat's turns may linger.
            if (clicked && !sameChat(info.url, url)) continue
            const count = Number(info.responseCount || 0)
            if (!expectReplies) {
              if (count === 0) break
              continue
            }
            steady = count > 0 && count === last ? steady + 1 : 0
            last = count
            if (steady >= 2) break
          }
          prevPoll = await session.evaluate(buildPollScript(), { timeoutMs: 5000 }).catch(() => ({}))
          prevResponseCount = Number(prevPoll?.responseCount || 0)
          return info
        }

        let newChat = temporaryChat || (conversation ? !conversation.url : isNewConversation)
        if (!freshChat && conversation?.url) {
          let ok = sameChat(inspect.url, conversation.url) && prevResponseCount > 0
          if (!ok) {
            const info = await openChat(conversation.url, true)
            ok = Boolean(info?.hasInput && sameChat(info.url, conversation.url) && prevResponseCount > 0)
          }
          if (!ok) {
            // The chat was deleted or cannot be opened: start over with the full transcript.
            this.conversations?.forget(conversation.prevFp)
            if (!conversation.fallbackPrompt) {
              throw makeBridgeError("The Gemini chat for this conversation is no longer available", 409, "conversation_lost")
            }
            fullPromptText = conversation.fallbackPrompt
            domPromptText = conversation.fallbackDomPrompt || conversation.fallbackPrompt
            files = conversation.fallbackFiles || files
            newChat = true
          }
        }
        if (newChat && !freshChat && !useMcp && (prevResponseCount > 0 || isChatUrl(inspect.url))) {
          const base = /^\/u\/\d+/.exec(new URL(inspect.url || "https://gemini.google.com/").pathname)?.[0] || ""
          await openChat(`https://gemini.google.com${base}/app`, false)
        }
        // A new chat must match the request: temporary for one-off requests, normal otherwise
        // (the toggle only shows on an empty new chat and resets on "new chat").
        if (newChat && !freshChat && !useMcp) {
          const temp = await session.evaluate(buildTemporaryChatScript(Boolean(temporaryChat)), { timeoutMs: 8000 }).catch(() => null)
          if (temporaryChat || temp?.state === "switched") trace?.step("temporary", temp?.state || "error")
        }
        const prevLatestText = String(prevPoll?.latestText || "")

        // Emulate page focus in the background without stealing the user's active window or tab
        await session.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {})

        trace?.step("chatReady", newChat ? "new" : "continued")
        if (model) {
          const sel = await this._selectModelIfNeeded(session, model, signal)
          trace?.step("model", sel?.switched ? "switched" : sel?.alreadySelected ? "kept" : sel?.reason || "notFound")
          if (effort && matchGeminiWebMode(model) && sel?.reason !== "no-picker") {
            const th = await this._selectThinkingLevel(session, effort, signal)
            trace?.step("thinking", th?.switched ? "switched" : th?.alreadySelected ? "kept" : th?.reason || "notFound")
          }
        }

        let promptToType = domPromptText || fullPromptText
        if (useMcp && this.mcpServer) {
          mcpTask = this.mcpServer.createTask(fullPromptText)
          promptToType = buildMcpTriggerPrompt(mcpTask)
        }
        if (!attached && files?.length) {
          const upload = await attachFiles(session, files, signal)
          trace?.step("upload", { attached: upload.attached, failed: upload.failed.length })
          if (upload.failed.length) {
            promptToType += `\n\n[Bridge Note] These attachments could not be uploaded to Gemini Web, so you cannot see them: ${upload.failed.join(", ")}`
          }
        }

        if (attached) {
          await submitTextAttachment(session, fullPromptText, signal)
        } else {
          const submitRes = await session.evaluate(buildSubmitScript(promptToType), { timeoutMs: submitTimeoutMs(promptToType.length) })
          if (!submitRes?.ok) {
            throw makeBridgeError(submitRes?.error || "Failed to submit prompt to Gemini Web", 502, "upstream_error")
          }
          trace?.step("submitted")
        }

        const pollScript = buildPollScript(this.store?.get?.().autoApproveTools === true ? mcpTask : null)
        const deadline = Date.now() + timeoutMs
        let outboxResolved = null
        let outboxError = null

        if (mcpTask) {
          mcpTask
            .waitForOutbox(timeoutMs, signal)
            .then((text) => {
              outboxResolved = text
            })
            .catch((err) => {
              outboxError = err
            })
        }

        const emitDom = createDomOutput(onDelta)
        const finish = async (text, transport) => {
          let chatUrl = await session.evaluate("location.href", { timeoutMs: 3000 }).catch(() => "")
          // A brand-new chat only gets its /app/<id> URL around the time the reply lands.
          for (let i = 0; conversation?.fp && !isChatUrl(chatUrl) && i < 12; i++) {
            await sleep(500).catch(() => {})
            chatUrl = (await session.evaluate("location.href", { timeoutMs: 3000 }).catch(() => "")) || chatUrl
          }
          if (conversation?.fp) {
            this.conversations?.remember(conversation.fp, chatUrl, conversation.url ? conversation.prevFp : null)
          }
          return { text, transport, chatUrl }
        }

        let lastText = ""
        let lastThinking = ""
        let stableTicks = 0
        let sawGenerating = false
        let approvalTicks = 0

        while (Date.now() < deadline) {
          if (signal?.aborted) throw makeBridgeError("Request aborted", 499, "aborted")
          if (outboxResolved !== null) {
            if (typeof onDelta === "function" && outboxResolved) onDelta(outboxResolved)
            return await finish(outboxResolved, "mcp")
          }
          if (outboxError) throw outboxError

          await sleep(600, signal)
          if (outboxResolved !== null) {
            if (typeof onDelta === "function" && outboxResolved) onDelta(outboxResolved)
            return await finish(outboxResolved, "mcp")
          }

          const poll = await session.evaluate(pollScript, { timeoutMs: 8000 }).catch(() => null)
          if (!poll) continue

          if (poll.rateLimited) {
            throw makeBridgeError(attached ? "Gemini Web rate limit" : `Gemini Web rate limit: ${poll.rateLimited}`, 429, "rate_limit_error")
          }

          if (useMcp && (poll.awaitingApproval || isMcpPermissionPrompt(poll.latestText))) {
            stableTicks = 0
            approvalTicks += 1
            if (approvalTicks >= 30) {
              throw makeBridgeError(
                "Gemini 网页正在等待 MCP 权限确认，请在 Chrome 的 Gemini 页面点击「Always allow」（始终允许）后重试，或在设置中改用 Direct DOM 模式。",
                409,
                "mcp_approval_required",
              )
            }
            continue
          }
          approvalTicks = 0

          if (poll.generating) sawGenerating = true

          // Long chats can lazy-load or recycle older turns, so a changed last reply that was
          // being generated also counts as the new turn.
          const hasNewTurn =
            poll.responseCount > prevResponseCount ||
            (sawGenerating && Boolean(poll.latestText) && poll.latestText !== prevLatestText)

          // Progress lines only make sense before the answer starts.
          if (hasNewTurn && !poll.latestText && poll.thinkingText && poll.thinkingText !== lastThinking) {
            lastThinking = poll.thinkingText
            if (typeof onThinking === "function") onThinking(lastThinking)
          }

          if (!useMcp && hasNewTurn && poll.latestText) {
            if (!trace?.entry.steps.firstText) trace?.step("firstText")
            emitDom(poll.latestText)
          }

          if (hasNewTurn && poll.latestText && poll.latestText === lastText && !poll.generating) {
            stableTicks += 1
          } else {
            stableTicks = 0
            if (hasNewTurn) lastText = poll.latestText || ""
          }

          // In DOM mode, 3 consecutive stable ticks (~1.8s) after generation ends = done.
          // In MCP mode, wait longer (10 stable ticks = ~6s) so Gemini has time to call write_outbox;
          // if it answered directly in DOM without calling write_outbox, gracefully return DOM text.
          const requiredTicks = useMcp ? 10 : sawGenerating ? 3 : 5
          if (hasNewTurn && lastText && !poll.generating && stableTicks >= requiredTicks) {
            emitDom(lastText, true)
            return await finish(lastText, useMcp ? "mcp-dom-fallback" : "dom")
          }
        }

        throw makeBridgeError(`Timed out waiting for Gemini Web response (${Math.round(timeoutMs / 1000)}s)`, 504, "timeout")
      } finally {
        mcpTask?.cleanup?.()
        session.close()
      }
    } finally {
      if (targetId) await browser.send("Target.closeTarget", { targetId }).catch(() => {})
      browser?.close()
      this.activeRequests = Math.max(0, this.activeRequests - 1)
    }
  }
}
