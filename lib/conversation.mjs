import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

// Clients such as Antigravity resend the whole transcript on every request, while a Gemini Web
// chat already remembers everything that was typed into it. This module pins each client
// conversation to one Gemini chat so follow-up requests only type the new turns.
//
// A conversation is identified by the head of its system prompt, its tool names and the
// non-assistant turns (user messages and tool results). Assistant turns are skipped on purpose:
// they are Gemini's own replies, already in the chat, and clients often re-serialize them.

const SYSTEM_HEAD_CHARS = 2000
const MAX_ENTRIES = 200

function sha(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 32)
}

function baseDigest(parsed) {
  const names = (parsed.tools || []).map((t) => t.name).sort().join(",")
  return sha(`${String(parsed.system || "").slice(0, SYSTEM_HEAD_CHARS)}\u0000${names}`)
}

// fps[i] = fingerprint of turns[0..i] (inclusive), ignoring assistant turns.
export function turnFingerprints(parsed) {
  let acc = baseDigest(parsed)
  return (parsed.turns || []).map((t) => {
    if (t.role !== "assistant") acc = sha(`${acc}\u0000${t.role}\u0000${t.text}`)
    return acc
  })
}

// Only remember URLs of a concrete chat (…/app/<id>), never the blank composer.
export function isChatUrl(url = "") {
  try {
    const u = new URL(url)
    return u.hostname === "gemini.google.com" && /^(\/u\/\d+)?\/(app|devmode|gem\/[^/]+)\/[A-Za-z0-9_-]{6,}/.test(u.pathname)
  } catch {
    return false
  }
}

export function sameChat(a = "", b = "") {
  try {
    return new URL(a).pathname.replace(/\/+$/, "") === new URL(b).pathname.replace(/\/+$/, "")
  } catch {
    return false
  }
}

export class ConversationIndex {
  constructor(dataDir = null) {
    this.file = dataDir ? path.join(dataDir, "conversations.json") : null
    this.map = new Map()
    if (this.file) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.file, "utf8"))
        for (const [fp, entry] of Object.entries(saved || {})) {
          if (entry && isChatUrl(entry.url)) this.map.set(fp, entry)
        }
      } catch {}
    }
  }

  _save() {
    if (!this.file) return
    try {
      fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.map)), { mode: 0o600 })
    } catch {}
  }

  // Decide how to send this request. Returns either
  //   { url, fp, prevFp, turns }  → continue the chat at url, typing only `turns`
  //   { url: null, fp }           → start a new chat with the full prompt
  plan(parsed) {
    const turns = parsed.turns || []
    const fps = turnFingerprints(parsed)
    const fp = fps.length ? fps[fps.length - 1] : baseDigest(parsed)
    for (let k = turns.length - 1; k >= 1; k--) {
      if (turns[k].role !== "assistant" || turns[k - 1].role === "assistant") continue
      const entry = this.map.get(fps[k - 1])
      if (!entry) continue
      // Skip the assistant run that starts at k: Gemini already wrote it in that chat.
      let start = k
      while (start < turns.length && turns[start].role === "assistant") start++
      const delta = turns.slice(start)
      if (!delta.length) break // a plain retry of an old point: start over in a new chat
      return { url: entry.url, fp, prevFp: fps[k - 1], turns: delta }
    }
    return { url: null, fp }
  }

  remember(fp, url, prevFp = null) {
    if (!fp || !isChatUrl(url)) return
    // The chat moved on; an older point would now resume with newer turns already in it.
    if (prevFp && prevFp !== fp) this.map.delete(prevFp)
    this.map.delete(fp)
    this.map.set(fp, { url, at: Date.now() })
    while (this.map.size > MAX_ENTRIES) this.map.delete(this.map.keys().next().value)
    this._save()
  }

  forget(fp) {
    if (fp && this.map.delete(fp)) this._save()
  }
}
