import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const PROVIDER_ID = "gemini-mcp-bridge"
export const PROVIDER_NAME = "Gemini MCP Bridge"
export const PACKAGE_NAME = "gemini-mcp-bridge"
export const PACKAGE_VERSION = "0.1.0"

export const DEFAULT_LOCAL_HOST = "127.0.0.1"
export const DEFAULT_LOCAL_PORT = 14328
export const DEFAULT_MCP_PORT = 14329
export const DEFAULT_CDP_PORT = 29229

export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"

export const GEMINI_DEVMODE_URL = "https://gemini.google.com/devmode"
export const GEMINI_APP_URL = "https://gemini.google.com/app"

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000 // 10 min for long generations
export const SSE_HEARTBEAT_MS = 10_000

export function loadIconDataUri() {
  try {
    const buf = fs.readFileSync(path.join(HERE, "..", "page", "icon.png"))
    return `data:image/png;base64,${buf.toString("base64")}`
  } catch {
    return ""
  }
}

export const ICON_DATA_URI = loadIconDataUri()

export const DEFAULT_MODELS = [
  {
    id: "gemini-web-auto",
    name: "Gemini Web Auto",
    description: "Uses whichever model is currently selected in your Gemini Web DevMode tab",
    context: 1_000_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    description: "Gemini Web Hydrogen model (available on signed-in Google accounts)",
    context: 1_000_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    description: "Gemini Web Carbon model (requires Pro / Ultra Google account)",
    context: 1_000_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    description: "Gemini Web Neon model (requires Pro / Ultra Google account)",
    context: 1_000_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "gemini-3.6-flash",
    name: "Gemini 3.6 Flash",
    description: "Fast Gemini Web Flash model",
    context: 1_000_000,
    output: 65_536,
    reasoning: true,
    attachment: true,
    tool_call: true,
  },
  {
    id: "gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash Lite",
    description: "Lightweight Gemini Web Flash Lite model",
    context: 1_000_000,
    output: 32_768,
    reasoning: false,
    attachment: true,
    tool_call: true,
  },
]

export function stripProviderPrefix(modelId) {
  const s = String(modelId || "").trim()
  if (!s) return DEFAULT_MODELS[0].id
  if (s.startsWith(`${PROVIDER_ID}/`)) return s.slice(PROVIDER_ID.length + 1)
  const slash = s.indexOf("/")
  if (slash > 0 && s.slice(0, slash).includes("gemini")) {
    return s.slice(slash + 1)
  }
  return s
}

export function resolveModelMeta(modelId) {
  const id = stripProviderPrefix(modelId)
  return DEFAULT_MODELS.find((m) => m.id === id) || {
    ...DEFAULT_MODELS[0],
    id,
    name: id,
  }
}

export function toConfigModel(m) {
  return {
    id: m.id,
    name: m.name,
    attachment: Boolean(m.attachment),
    reasoning: Boolean(m.reasoning),
    temperature: true,
    tool_call: Boolean(m.tool_call),
    limit: {
      context: m.context || 1_000_000,
      output: m.output || 65_536,
    },
    modalities: {
      input: m.attachment ? ["text", "image"] : ["text"],
      output: ["text"],
    },
  }
}
