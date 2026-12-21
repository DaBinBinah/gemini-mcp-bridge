// Antigravity asks for a 3-5 word conversation title in a separate request next to the real
// one. Sent to Gemini Web, it opens its own chat, waits in the same queue as the coding turn
// (~45s observed) and leaves a stray "Simple Acknowledgement" chat in the user's history.
// The title only labels the conversation, so the bridge writes it locally instead.

const TITLE_SYSTEM_RE = /\byou are a conversation title generator\b/i

export function isTitleRequest(parsed) {
  return TITLE_SYSTEM_RE.test(String(parsed?.system || "").slice(0, 400)) && !(parsed?.tools || []).length
}

const CJK_RE = /[぀-ヿ㐀-鿿가-힯]/
const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "in", "of", "on", "or", "the", "to", "via", "with"])

function firstMeaningfulLine(text) {
  const cleaned = String(text || "")
    .replace(/<(USER_REQUEST|user_request)>/g, "\n")
    .replace(/<\/?[A-Za-z_][\w-]*(?:\s[^>]*)?>/g, "\n")
    .replace(/```[\s\S]*?```/g, "\n")
  for (const raw of cleaned.split("\n")) {
    const line = raw
      .replace(/^[\s>#*\-+\d.)]+/, "")
      .replace(/[`*_~[\]]/g, "")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .trim()
    if (line.length >= 2) return line
  }
  return ""
}

export function makeLocalTitle(parsed) {
  const users = (parsed?.turns || []).filter((t) => t.role === "user")
  const line = firstMeaningfulLine(users.map((t) => t.text).join("\n"))
  if (!line) return "New Conversation"
  if (CJK_RE.test(line)) {
    const clause = line.split(/[。！？!?；;，,：:]/)[0].trim() || line
    return Array.from(clause).slice(0, 16).join("").trim()
  }
  const words = line.replace(/[.,;:!?。]+$/g, "").split(" ").filter(Boolean).slice(0, 5)
  while (words.length > 1 && SMALL_WORDS.has(words[words.length - 1].toLowerCase())) words.pop()
  return words
    .map((w, i) => {
      if (/[A-Z]{2,}|\d|[./_-]/.test(w)) return w // keep acronyms, paths and identifiers as-is
      const lower = w.toLowerCase()
      if (i > 0 && SMALL_WORDS.has(lower)) return lower
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join(" ")
}
