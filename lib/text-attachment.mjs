import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

// Opt-in (GEMINI_DOM_TXT_UPLOAD=1): send prompts past this size as a .txt file instead of typing
// them. Kept at the old typing cap; typing itself now goes to DOM_MAX_PROMPT_CHARS.
export const TXT_UPLOAD_MIN_CHARS = 24_000

export const ATTACHMENT_URL = "https://gemini.google.com/app?hl=en"

export function shouldAttach(mode, promptText) {
  return mode === "dom" && process.env.GEMINI_DOM_TXT_UPLOAD === "1" && promptText.length > TXT_UPLOAD_MIN_CHARS
}

// Serialized for CDP. Keep the final checks and the only click in one synchronous evaluation.
function attachmentStep(url, action, name, text) {
  if (location.href !== url || document.querySelector("user-query, model-response")) return "unsafe"
  const areas = document.querySelectorAll("input-area-v2")
  if (areas.length !== 1) return "unsafe"
  const area = areas[0]
  const editors = area.querySelectorAll('.ql-editor[contenteditable="true"]')
  const instruction = `Read the entire attached UTF-8 file ${name} as the complete prompt, including instructions, history and tool results. Answer the latest request here in the specified format.`
  if (editors.length !== 1 || editors[0].textContent !== (action === "send" ? instruction : "")) return "unsafe"
  if (area.querySelector('[aria-invalid="true"], .upload-error, .file-error, .error-message, .gem-attachment-error')) return "unsafe"
  const notices = document.querySelectorAll('[role="alert"], [role="status"], mat-snack-bar-container, [role="dialog"]')
  if ([...notices].some(el => /error|failed|couldn.t|can.t|unable|unsupported|too large|limit reached|try again/i.test(el.innerText))) return "unsafe"

  const previews = area.querySelectorAll("uploader-file-preview")
  if (action === "probe" || action === "select") {
    if (previews.length || area.querySelector(".with-file-preview")) return "unsafe"
    const inputs = area.querySelectorAll('images-files-uploader input[type="file"]')
    if (!inputs.length) return "wait"
    const input = inputs[0]
    if (inputs.length !== 1 || input.matches(":disabled") || input.files.length ||
        !input.accept.split(",").some(type => type.trim() === ".txt")) return "unsafe"
    if (action === "probe") return "ready"
    const bytes = new TextEncoder().encode(text)
    const transfer = new DataTransfer()
    transfer.items.add(new File([bytes], name, { type: "text/plain" }))
    input.files = transfer.files
    if (input.files.length !== 1 || input.files[0].name !== name || input.files[0].size !== bytes.length) return "unsafe"
    input.dispatchEvent(new Event("change", { bubbles: true }))
    return "selected"
  }

  if (previews.length > 1) return "unsafe"
  const preview = previews[0]
  const id = preview?.querySelector(".file-preview-container")?.getAttribute("aria-describedby")
  const filename = id && document.getElementById(id)?.textContent
  if (!filename) return "wait"
  if (filename !== name) return "unsafe"
  const buttons = area.querySelectorAll('.send-button button[aria-label="Send message"]')
  if (buttons.length > 1) return "unsafe"
  const button = buttons[0]
  if (!preview.querySelector("gem-attachment") || area.querySelector('[role="progressbar"], [aria-busy="true"], mat-spinner, .uploading') ||
      !button?.getClientRects().length || button.matches(':disabled, [aria-disabled="true"]')) return "wait"
  if (action === "type") {
    const line = document.createElement("p")
    line.textContent = instruction
    editors[0].replaceChildren(line)
    editors[0].classList.remove("ql-blank")
    editors[0].dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: instruction }))
    return "typed"
  }
  if (action === "send") {
    button.click()
    return "sent"
  }
  return "ready"
}

export async function submitTextAttachment(session, text, signal) {
  const name = `prompt-${randomUUID()}.txt`
  const step = async action => {
    signal?.throwIfAborted()
    const args = [ATTACHMENT_URL, action, name]
    if (action === "select") args.push(text)
    const state = await session.evaluate(`(${attachmentStep})(...${JSON.stringify(args)})`, { timeoutMs: 10_000 })
    signal?.throwIfAborted()
    return state
  }
  const pause = () => delay(300, undefined, { signal: signal ?? undefined })
  const waitForReady = async (action, timeout, required) => {
    const deadline = Date.now() + timeout
    let consecutive = 0
    while (Date.now() < deadline) {
      const state = await step(action)
      if (state === "ready") {
        if (++consecutive === required) return
      } else if (state === "wait") consecutive = 0
      else throw new Error()
      await pause()
    }
    throw new Error()
  }
  try {
    if (!text || !text.isWellFormed()) throw new Error()
    await waitForReady("probe", 15_000, 1)
    if (await step("select") !== "selected") throw new Error()
    await waitForReady("verify", 90_000, 2)
    if (await step("type") !== "typed") throw new Error()
    await pause()
    if (await step("send") !== "sent") throw new Error()
  } catch {
    // CDP errors can include the evaluated expression, including the full prompt.
    if (signal?.aborted) throw Object.assign(new Error("Request aborted"), { httpStatus: 499, code: "aborted" })
    throw Object.assign(new Error("Gemini TXT submission could not be confirmed. Check chat history before retrying."), {
      httpStatus: 502, code: "upstream_error",
    })
  }
}
