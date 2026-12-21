import crypto from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

// Images and files sent by the client (image_url / input_image / image / file / document parts)
// are uploaded into the Gemini composer before the prompt is typed. The prompt keeps a short
// "[Attachment: name]" marker where each one appeared.

export const MAX_FILES_PER_PROMPT = 10
const MAX_TOTAL_BYTES = 40 * 1024 * 1024

const EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
}

function parseDataUrl(url) {
  const m = /^data:([^;,]+)?((?:;[^;,]*)*?);base64,(.*)$/s.exec(String(url || "").trim())
  return m ? { mime: (m[1] || "application/octet-stream").toLowerCase(), data: m[3].replace(/\s+/g, "") } : null
}

function safeName(name) {
  return String(name || "")
    .split(/[\\/]/)
    .pop()
    .replace(/[^\w.\-㐀-鿿 ]+/g, "_")
    .slice(0, 120)
}

function makeFile({ mime, data, name }) {
  if (!data) return null
  const sha = crypto.createHash("sha256").update(data).digest("hex").slice(0, 10)
  const ext = EXT_BY_MIME[mime] || mime.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin"
  const kind = mime.startsWith("image/") ? "image" : "file"
  // Named after the content so the marker text, and with it the conversation fingerprint,
  // stays identical when the client resends the same transcript.
  const fname = safeName(name) || `${kind}-${sha}.${ext}`
  return { name: fname, mime, data, bytes: Math.floor((data.length * 3) / 4) }
}

// Returns { file } for inline data, { url } for a remote reference, or null for other parts.
export function readAttachmentPart(part) {
  if (!part || typeof part !== "object") return null
  if (part.type === "image_url" || part.type === "input_image") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
    const inline = parseDataUrl(url)
    if (inline) return { file: makeFile(inline) }
    return url ? { url: String(url) } : null
  }
  if (part.type === "file" || part.type === "input_file") {
    const f = part.file && typeof part.file === "object" ? part.file : part
    const name = f.filename || f.name
    const inline = parseDataUrl(f.file_data)
    if (inline) return { file: makeFile({ ...inline, name }) }
    if (typeof f.file_data === "string" && f.file_data) {
      const mime = String(f.mime_type || f.media_type || "application/octet-stream").toLowerCase()
      return { file: makeFile({ mime, data: f.file_data.replace(/\s+/g, ""), name }) }
    }
    const url = f.file_url || f.url
    return url ? { url: String(url) } : null
  }
  if (part.type === "image" || part.type === "document") {
    const src = part.source || {}
    if (src.type === "base64" && src.data) {
      return { file: makeFile({ mime: String(src.media_type || "image/png").toLowerCase(), data: src.data, name: part.title }) }
    }
    if (src.type === "url" && src.url) return { url: String(src.url) }
    return null
  }
  return null
}

// Keep the newest files when a request carries more than Gemini accepts in one message.
export function pickFiles(turns = []) {
  const files = []
  const seen = new Set()
  for (const turn of turns) {
    for (const f of turn?.files || []) {
      if (!f || seen.has(f.name)) continue
      seen.add(f.name)
      files.push(f)
    }
  }
  const picked = []
  let total = 0
  for (let i = files.length - 1; i >= 0 && picked.length < MAX_FILES_PER_PROMPT; i--) {
    if (total + files[i].bytes > MAX_TOTAL_BYTES) continue
    total += files[i].bytes
    picked.unshift(files[i])
  }
  return { files: picked, skipped: files.length - picked.length }
}

// Runs in the page. Keep it self-contained: it is serialized with Function#toString.
function uploadStep(action, files) {
  const area = document.querySelector("input-area-v2") || document.querySelector("input-area") || document
  const chips = area.querySelectorAll("uploader-file-preview")
  const state = () => {
    if (area.querySelector('.gem-attachment-error, .upload-error, .file-error, [aria-invalid="true"]')) return "error"
    if (area.querySelector('.gem-attachment-content.loading, .gem-attachment-loading-container, [role="progressbar"], mat-spinner')) return "wait"
    return "ready"
  }
  if (action === "count") return { chips: chips.length, state: state() }
  if (action === "clear") {
    // Drop one chip this request added (the page re-renders after each removal).
    const extra = [...chips].slice(files)
    const chip = extra.at(-1)
    const btn = chip?.querySelector('[aria-label="移除附件"], [aria-label*="Remove"], .gem-attachment-close-button button, button.gem-attachment-close-button')
    btn?.click()
    return extra.length
  }
  if (action === "select") {
    const inputs = [...area.querySelectorAll('input[type="file"]')]
    const pick = (f) => {
      const ext = "." + (f.name.split(".").pop() || "").toLowerCase()
      return (
        inputs.find((i) => f.mime.startsWith("image/") && /image\//.test(i.accept)) ||
        inputs.find((i) => i.accept.split(",").some((a) => a.trim().toLowerCase() === ext)) ||
        inputs.find((i) => i.accept.split(",").some((a) => a.trim().toLowerCase() === f.mime))
      )
    }
    const groups = new Map()
    const unsupported = []
    for (const f of files) {
      const input = pick(f)
      if (!input) {
        unsupported.push(f.name)
        continue
      }
      if (!groups.has(input)) groups.set(input, [])
      groups.get(input).push(f)
    }
    let selected = 0
    for (const [input, list] of groups) {
      const dt = new DataTransfer()
      for (const f of list) {
        const bin = atob(f.data)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        dt.items.add(new File([bytes], f.name, { type: f.mime }))
      }
      input.files = dt.files
      input.dispatchEvent(new Event("change", { bubbles: true }))
      selected += list.length
    }
    return { selected, unsupported, before: chips.length }
  }
  return null
}

// Uploads the files into the composer and waits until Gemini has finished processing them.
// Returns { attached, failed: [names] }; never throws for upload problems.
export async function attachFiles(session, files, signal = null) {
  if (!files?.length) return { attached: 0, failed: [] }
  const run = (action, arg = null) =>
    session.evaluate(`(${uploadStep})(${JSON.stringify(action)}, ${JSON.stringify(arg)})`, { timeoutMs: 30_000 })
  const names = files.map((f) => f.name)
  try {
    const sel = await run("select", files.map(({ name, mime, data }) => ({ name, mime, data })))
    if (!sel?.selected) return { attached: 0, failed: names }
    const want = sel.before + sel.selected
    const deadline = Date.now() + 90_000
    let ready = 0
    while (Date.now() < deadline) {
      await delay(500, undefined, { signal: signal ?? undefined })
      const info = await run("count").catch(() => null)
      if (!info) continue
      if (info.state === "error") break
      ready = info.chips >= want && info.state === "ready" ? ready + 1 : 0
      if (ready >= 2) return { attached: sel.selected, failed: sel.unsupported || [] }
    }
    // A failed upload must not block the prompt or ride along with it.
    for (let i = 0; i < 2 * files.length + 2; i++) {
      const left = await run("clear", sel.before).catch(() => 0)
      if (!left) break
      await delay(400, undefined, { signal: signal ?? undefined })
    }
    return { attached: 0, failed: names }
  } catch (err) {
    if (signal?.aborted) throw err
    return { attached: 0, failed: names }
  }
}
