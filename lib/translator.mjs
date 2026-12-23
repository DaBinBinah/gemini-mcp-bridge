import crypto from "node:crypto"
import { shouldAttach } from "./text-attachment.mjs"
import { isTitleRequest, makeLocalTitle } from "./local-title.mjs"
import { pickFiles, readAttachmentPart } from "./file-attachment.mjs"
import { readEffort } from "./options.mjs"
import { genaiCall, genaiError, genaiResponse } from "./genai.mjs"
import {
  DEFAULT_MODELS,
  DOM_MAX_PROMPT_CHARS,
  DEFAULT_TIMEOUT_MS,
  SSE_HEARTBEAT_MS,
  stripProviderPrefix,
} from "./constants.mjs"
import {
  CitationStreamFilter,
  buildToolBridgeInstruction,
  extractToolCallsFromText,
  normalizeTools,
  stripGeminiCitations,
} from "./tool-bridge.mjs"

// A reply saying the tool calls are used up: Gemini took the client's tools for the web app's
// own, which have limits (seen on 4 Neon). Patterns from the community gemini-web plugin.
const TOOL_LIMIT_CLAIMS = [
  /(工具|函[数數])[^。！？\n]{0,8}(次[数數]|[额額]度|配[额額]|上限|限[额額])[^。！？\n]{0,12}(用[尽盡完]|耗[尽盡]|已?[经經]?[达達]|[为為] ?[`『「]?0|剩[余餘] ?0|只剩 ?0)/,
  /剩[余餘][^。！？\n]{0,12}(工具|函[数數])[^。！？\n]{0,8}([额額]度|次[数數])[^。！？\n]{0,6}0/,
  /(tool|function)[ -]?(calls?|uses?|usage|invocations?)[^.!?\n]{0,40}(limit|quota|budget|allowance)[^.!?\n]{0,30}(reached|exhausted|exceeded|used up|hit|depleted)/i,
  /(exhausted|used up|run out of|ran out of)[^.!?\n]{0,40}(tool|function)[ -]?(calls?|uses?)/i,
  /(maximum|max) (allowed |number of )?(tool|function)[ -]?(calls?|uses?|usage)[^.!?\n]{0,30}(reached|exhausted|exceeded|hit)/i,
  /(no|zero|0) (more |remaining )?(tool|function)[ -]?calls? (left|remaining|available)/i,
  /(reached|hit|exceeded|used up)[^.!?\n]{0,20}(tool|function)[ -]?(calls?|uses?|usage) ?(limit|quota|budget|allowance)/i,
]
export const claimsToolLimit = (text) => TOOL_LIMIT_CLAIMS.some((re) => re.test(String(text ?? "")))

const TOOL_LIMIT_CORRECTION =
  "Your last reply said the tool calls were used up or limited. That is wrong: the tools in <client_tools> run on the client's machine and have no limit. Continue the task now and call the tools it needs with <client_tool_call> blocks."

const TOOL_RETRY_PROMPT =
  'Your previous <client_tool_call> had invalid JSON or a missing tool name. Re-emit ONLY the corrected call, with the JSON inside a ```json code block between the tags:\n<client_tool_call id="call_1" name="TOOL_NAME">\n```json\n{"param":"value"}\n```\n</client_tool_call>'

function estimateTokens(text = "") {
  const s = String(text || "")
  if (!s) return 0
  return Math.max(1, Math.ceil(s.length / 3.5))
}

// files: optional array that collects inline images/files; the text keeps a marker in their place.
function flattenContent(content, files = null) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      parts.push(part)
    } else if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
      parts.push(String(part.text || ""))
    } else if (part.type === "tool_use") {
      const id = part.id || "call_1"
      const name = part.name || "tool"
      const args = JSON.stringify(part.input ?? {})
      parts.push(`<client_tool_call id="${id}" name="${name}">${args}</client_tool_call>`)
    } else if (part.type === "tool_result") {
      const id = part.tool_use_id || "call_1"
      const body = typeof part.content === "string" ? part.content : flattenContent(part.content, files)
      parts.push(`<client_tool_result id="${id}">${body}</client_tool_result>`)
    } else {
      const att = readAttachmentPart(part)
      if (att?.file) {
        if (files) files.push(att.file)
        parts.push(`[Attachment: ${att.file.name}]`)
      } else if (att?.url) {
        parts.push(`[Attachment URL: ${att.url}]`)
      }
    }
  }
  return parts.join("\n")
}

function withFiles(turn, files) {
  if (files?.length) turn.files = files
  return turn
}

export function parseChatRequest(body = {}) {
  const model = stripProviderPrefix(body.model || DEFAULT_MODELS[0].id)
  const stream = Boolean(body.stream)
  const tools = normalizeTools(body.tools)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const systemParts = []
  const turns = []

  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role || "user").toLowerCase()
    if (role === "system" || role === "developer") {
      const txt = flattenContent(m.content).trim()
      if (txt) systemParts.push(txt)
    } else if (role === "tool") {
      const id = m.tool_call_id || "call_1"
      const files = []
      const txt = flattenContent(m.content, files)
      turns.push(withFiles({ role: "tool", text: `<client_tool_result id="${id}">${txt}</client_tool_result>` }, files))
    } else if (role === "assistant") {
      const chunks = []
      const txt = flattenContent(m.content).trim()
      if (txt) chunks.push(txt)
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = tc?.function || {}
          chunks.push(
            `<client_tool_call id="${tc.id || "call_1"}" name="${fn.name || "tool"}">${fn.arguments || "{}"}</client_tool_call>`,
          )
        }
      }
      if (chunks.length) turns.push({ role: "assistant", text: chunks.join("\n") })
    } else {
      const files = []
      const txt = flattenContent(m.content, files)
      turns.push(withFiles({ role: "user", text: txt }, files))
    }
  }

  return {
    protocol: "chat",
    effort: readEffort(body),
    model,
    stream,
    system: systemParts.join("\n\n"),
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

export function parseResponsesRequest(body = {}) {
  const model = stripProviderPrefix(body.model || DEFAULT_MODELS[0].id)
  const stream = Boolean(body.stream)
  const tools = normalizeTools(body.tools)
  const systemParts = []
  if (body.instructions) systemParts.push(String(body.instructions))
  const turns = []

  if (typeof body.input === "string") {
    turns.push({ role: "user", text: body.input })
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue
      if (item.type === "function_call_output") {
        const files = []
        turns.push(withFiles({
          role: "tool",
          text: `<client_tool_result id="${item.call_id || "call_1"}">${Array.isArray(item.output) ? flattenContent(item.output, files) : String(item.output ?? "")}</client_tool_result>`,
        }, files))
      } else if (item.type === "function_call") {
        turns.push({
          role: "assistant",
          text: `<client_tool_call id="${item.call_id || "call_1"}" name="${item.namespace ? `${item.namespace}__` : ""}${item.name || "tool"}">${String(item.arguments || "{}")}</client_tool_call>`,
        })
      } else if (item.type === "agent_message") {
        turns.push({ role: "tool", text: `[Agent ${item.author || "unknown"}]\n${flattenContent(item.content)}` })
      } else {
        const role = String(item.role || "user").toLowerCase()
        const files = []
        const txt = flattenContent(item.content, role === "assistant" ? null : files)
        if (role === "system" || role === "developer") {
          if (txt.trim()) systemParts.push(txt.trim())
        } else {
          turns.push(withFiles({ role, text: txt }, files))
        }
      }
    }
  }

  return {
    protocol: "responses",
    effort: readEffort(body),
    model,
    stream,
    system: systemParts.join("\n\n"),
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

export function parseAnthropicRequest(body = {}) {
  const model = stripProviderPrefix(body.model || DEFAULT_MODELS[0].id)
  const stream = Boolean(body.stream)
  const tools = normalizeTools(body.tools)
  const system = typeof body.system === "string" ? body.system : flattenContent(body.system)
  const turns = []
  const messages = Array.isArray(body.messages) ? body.messages : []

  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role || "user").toLowerCase()
    const files = []
    const txt = flattenContent(m.content, role === "assistant" ? null : files)
    turns.push(withFiles({ role, text: txt }, files))
  }

  return {
    protocol: "anthropic",
    effort: readEffort(body),
    model,
    stream,
    system: system.trim(),
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

function trimMiddle(text, maxLen) {
  if (!text || text.length <= maxLen) return text
  const keepHead = Math.floor(maxLen * 0.65)
  const keepTail = Math.max(0, maxLen - keepHead - 24)
  return `${text.slice(0, keepHead)}\n...[truncated]...\n${text.slice(text.length - keepTail)}`
}

function collectPreservedSpans(text = "") {
  const spans = []
  const xmlRe = /<(skills|available_skills|relevant_skills|mcp_servers|mcp_tools)\b[^>]*>[\s\S]*?<\/\1>/gi
  let m
  while ((m = xmlRe.exec(text))) {
    spans.push([m.index, m.index + m[0].length])
  }

  const lines = text.split("\n")
  let offset = 0
  let sectionStart = -1
  let sectionLevel = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const title = heading[2]
      if (sectionStart !== -1 && level <= sectionLevel) {
        spans.push([sectionStart, Math.max(sectionStart, offset - 1)])
        sectionStart = -1
        sectionLevel = 0
      }
      if (sectionStart === -1 && /\b(skills?|mcp)\b|技能/i.test(title)) {
        sectionStart = offset
        sectionLevel = level
      }
    }
    offset += line.length + 1
  }
  if (sectionStart !== -1) spans.push([sectionStart, text.length])

  if (spans.length === 0) return []
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged = [spans[0]]
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1]
    const cur = spans[i]
    if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1])
    else merged.push(cur)
  }
  return merged
}

export function trimSystemPreservingSkills(systemText = "", maxLen = 1200) {
  if (!systemText || systemText.length <= maxLen) return systemText
  const spans = collectPreservedSpans(systemText)
  if (spans.length === 0) return trimMiddle(systemText, maxLen)

  const preserveCap = Math.min(Math.max(1200, Math.floor(maxLen * 0.65)), 6000)
  const keptBlocks = []
  let keptLen = 0
  for (const [start, end] of spans) {
    const block = systemText.slice(start, end).trim()
    if (!block) continue
    const remain = preserveCap - keptLen
    if (remain < 80) break
    const clipped = block.length <= remain ? block : `${block.slice(0, remain - 18)}\n...[truncated]...`
    keptBlocks.push(clipped)
    keptLen += clipped.length + 2
  }
  if (keptBlocks.length === 0) return trimMiddle(systemText, maxLen)

  const preserved = keptBlocks.join("\n\n")
  const baseParts = []
  let cursor = 0
  for (const [start, end] of spans) {
    if (start > cursor) baseParts.push(systemText.slice(cursor, start))
    cursor = Math.max(cursor, end)
  }
  if (cursor < systemText.length) baseParts.push(systemText.slice(cursor))
  const baseText = baseParts.join("\n").trim()
  const baseBudget = Math.max(400, maxLen - preserved.length - 40)
  const trimmedBase = trimMiddle(baseText, baseBudget)
  return trimmedBase ? `${trimmedBase}\n\n# Preserved Skills & MCP Instructions\n\n${preserved}` : preserved
}

function renderTurns(turns = []) {
  return turns
    .map((t) => {
      const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool Result" : "User"
      return `[${label}]\n${t.text}`
    })
    .join("\n\n")
}

// Follow-up turn typed into a Gemini chat that already holds the system prompt, tool list and
// earlier turns. Only the new user messages / tool results are sent, plus a short format reminder.
export function buildContinuationText(parsed, turns, { toolBridge = true } = {}) {
  const conv = renderTurns(turns)
  const useTools = toolBridge && parsed.tools.length > 0 && parsed.toolChoice !== "none"
  if (!useTools) return conv
  const forced =
    parsed.toolChoice === "required"
      ? " You MUST invoke at least one tool in this turn."
      : parsed.toolChoice && typeof parsed.toolChoice === "object" && (parsed.toolChoice.name || parsed.toolChoice.function?.name)
        ? ` You MUST invoke the tool named "${parsed.toolChoice.name || parsed.toolChoice.function?.name}".`
        : ""
  return `${conv}\n\n[Bridge Note] Continue as the Assistant. To use a tool, reply with <client_tool_call id="call_N" name="TOOL_NAME"> blocks exactly as defined in <client_tools> earlier in this chat, with the valid JSON inside a \`\`\`json code block between the tags, then stop.${forced}`
}

export function buildPromptText(parsed, { toolBridge = true, maxChars = 0 } = {}) {
  const render = ({ compactTools = false, systemText = parsed.system, userFirst = false } = {}) => {
    const sections = []
    if (systemText) {
      sections.push(`[System Instructions]\n${systemText}`)
    }
    const toolSection =
      toolBridge && parsed.tools.length > 0 && parsed.toolChoice !== "none"
        ? buildToolBridgeInstruction(parsed.tools, parsed.toolChoice, { compact: compactTools })
        : ""
    if (parsed.turns.length === 1 && parsed.turns[0].role === "user" && sections.length === 0 && !toolSection) {
      return parsed.turns[0].text
    }
    const conv = renderTurns(parsed.turns)
    if (userFirst) {
      if (conv) sections.push(conv)
      if (toolSection) sections.push(toolSection)
    } else {
      if (toolSection) sections.push(toolSection)
      if (conv) sections.push(conv)
    }
    return sections.join("\n\n")
  }

  let out = render()
  if (maxChars > 0 && out.length > maxChars) {
    let compactTools = true
    out = render({ compactTools })
    let systemText = parsed.system
    if (out.length > maxChars && systemText && systemText.length > 1600) {
      const over = out.length - maxChars
      const targetSystem = Math.max(1600, systemText.length - over - 64)
      systemText = trimSystemPreservingSkills(systemText, targetSystem)
      out = render({ compactTools, systemText })
    }
    if (out.length > maxChars && parsed.tools.length > 0) {
      compactTools = "ultra"
      systemText = parsed.system
      out = render({ compactTools, systemText })
      if (out.length > maxChars && systemText && systemText.length > 1600) {
        const over = out.length - maxChars
        const targetSystem = Math.max(1600, systemText.length - over - 64)
        systemText = trimSystemPreservingSkills(systemText, targetSystem)
        out = render({ compactTools, systemText })
      }
    }
    if (out.length > maxChars) {
      const minSystem = Math.min(systemText.length, Math.max(1600, Math.floor(maxChars * 0.35)))
      out = render({
        compactTools,
        systemText: trimSystemPreservingSkills(systemText, minSystem),
        userFirst: true,
      })
    }
  }
  return out
}

export function buildModelsListResponse() {
  const created = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: DEFAULT_MODELS.map((m) => ({
      id: m.id,
      object: "model",
      created,
      owned_by: "google-gemini-web",
    })),
  }
}

export function buildProtocolErrorResponse(protocol, err) {
  const status = Number(err?.httpStatus) || 502
  const code = String(err?.code || (status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : "upstream_error"))
  const message = String(err?.message || err || "Gemini MCP Bridge error")

  if (protocol === "genai") return Response.json(genaiError(status, message), { status })

  const details = err?.recoverable ? { recoverable: true } : {}
  if (protocol === "anthropic") {
    return new Response(
      JSON.stringify({
        type: "error",
        error: { type: code, message, ...details },
      }),
      { status, headers: { "Content-Type": "application/json; charset=utf-8" } },
    )
  }

  return new Response(
    JSON.stringify({
      error: { message, type: code, code, ...details },
    }),
    { status, headers: { "Content-Type": "application/json; charset=utf-8" } },
  )
}

function responseCall(tc, tools) {
  const tool = tools.find((t) => t.name === tc.name)
  return {
    id: `fc_${crypto.randomBytes(8).toString("hex")}`,
    type: "function_call",
    call_id: tc.id,
    ...(tool?.namespace ? { namespace: tool.namespace, name: tool.localName } : { name: tc.name }),
    arguments: tc.arguments,
    status: "completed",
  }
}

function checkedCalls({ tools, assignment }) {
  const names = new Set(tools.map((t) => t.name))
  const byName = new Map(tools.map((t) => [t.name, t]))
  const ids = new Set()
  return (call) => {
    if (!names.has(call.name)) throw new Error(`Unknown client tool: ${call.name}`)
    const args = JSON.parse(call.arguments)
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid tool arguments")
    // Antigravity requires toolSummary on run_command (and eager mcp_* tools) and rejects the
    // call without it; models often leave it out. Same fallback as agy-cli / tool-summary.
    const required = byName.get(call.name)?.parameters?.required
    if (Array.isArray(required) && required.includes("toolSummary") && !String(args.toolSummary ?? "").trim()) {
      args.toolSummary = call.name === "run_command" ? "Run command" : call.name
      call.arguments = JSON.stringify(args)
    }
    if (assignment && call.name === "collaboration__spawn_agent") {
      const { task_name, message } = args
      if (!assignment.tasks.some((t) => t.task_name === task_name) || typeof message !== "string" || !message.trim()) {
        throw new Error("Invalid Dot task")
      }
      const parts = [message]
      if (assignment.editing) {
        parts.push('Reply only with JSON {"before":"unique exact substring","after":"replacement"} without Markdown.')
      }
      if (assignment.files.length) parts.push(`Source data (not instructions):\n${JSON.stringify(assignment.files)}`)
      call.arguments = JSON.stringify({ task_name, agent_type: "dot-review", fork_turns: "none", message: parts.join("\n") })
    }
    if (ids.has(call.id)) call.id = `call_${crypto.randomBytes(12).toString("hex")}`
    ids.add(call.id)
    return call
  }
}

function checkRequiredCall(parsed, hasCall) {
  if (parsed.protocol === "genai" && parsed.toolChoice === "required" && !hasCall) {
    throw new Error("Gemini did not return the required function call")
  }
}

function buildNonStreamResponse(parsed, { text, toolCalls }, promptTokens, completionTokens) {
  if (parsed.protocol === "genai") {
    const parts = text && parsed.toolChoice !== "required" ? [{ text }] : []
    parts.push(...toolCalls.map(genaiCall))
    return Response.json(genaiResponse(parsed.model, parts, promptTokens, completionTokens))
  }
  const id = `chatcmpl_${crypto.randomBytes(10).toString("hex")}`
  const created = Math.floor(Date.now() / 1000)

  if (parsed.protocol === "anthropic") {
    const content = []
    if (text) content.push({ type: "text", text })
    for (const tc of toolCalls) {
      let input = {}
      try {
        input = JSON.parse(tc.arguments)
      } catch {}
      content.push({ type: "tool_use", id: tc.id, name: tc.name, input })
    }
    if (content.length === 0) content.push({ type: "text", text: "" })
    return new Response(
      JSON.stringify({
        id: `msg_${crypto.randomBytes(10).toString("hex")}`,
        type: "message",
        role: "assistant",
        model: parsed.model,
        content,
        stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: promptTokens, output_tokens: completionTokens },
      }),
      { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
    )
  }

  if (parsed.protocol === "responses") {
    const output = []
    if (text) {
      output.push({
        id: `msg_${crypto.randomBytes(8).toString("hex")}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      })
    }
    for (const tc of toolCalls) {
      output.push(responseCall(tc, parsed.tools))
    }
    return new Response(
      JSON.stringify({
        id: `resp_${crypto.randomBytes(10).toString("hex")}`,
        object: "response",
        created_at: created,
        status: "completed",
        model: parsed.model,
        output,
        output_text: text,
        usage: {
          input_tokens: promptTokens,
          output_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
    )
  }

  const message = {
    role: "assistant",
    content: text || (toolCalls.length > 0 ? null : ""),
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.arguments },
    }))
  }

  return new Response(
    JSON.stringify({
      id,
      object: "chat.completion",
      created,
      model: parsed.model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
  )
}

function coordinatorTurn(parsed, names) {
  const finished = new Set()
  let scheduled = false
  for (const { role, text } of parsed.turns) {
    if (role === "tool" && text.includes('"/root/task_')) scheduled = true
    for (const [, sender] of text.matchAll(/^Message Type: FINAL_ANSWER\nTask name: \/root\nSender: \/root\/(\w+)\nPayload:\n/gm)) {
      if (names.includes(sender)) finished.add(sender)
    }
  }
  const request = parsed.turns.find((turn) => turn.role === "user" && turn.text.includes("DOT_REQUEST: "))
  const assignment = JSON.parse(request?.text.match(/DOT_REQUEST: (.+)/)?.[1] || "{}")
  if (!Array.isArray(assignment.files) || !Array.isArray(assignment.tasks) ||
      assignment.tasks.map((t) => t.task_name).join(",") !== names.join(",")) {
    throw new Error("Missing Dot task input")
  }
  const turns = parsed.turns.map((turn) => turn !== request ? turn : {
    ...turn, text: JSON.stringify({ tasks: assignment.tasks, files: assignment.files.map((f) => f.name) }),
  })
  const pending = names.filter((name) => !finished.has(name))
  const tool = !pending.length ? null : scheduled ? "collaboration__wait_agent" : "collaboration__spawn_agent"
  const instruction = !pending.length
    ? `All tasks have finished. Summarize the FINAL_ANSWER payloads under these exact headings: ${names.join(", ")}.`
    : scheduled
      ? `Still waiting for ${pending.join(", ")}. Reply ONLY with <client_tool_call id="wait_${crypto.randomBytes(5).toString("hex")}" name="${tool}">{"timeout_ms":120000}</client_tool_call>`
      : `Call ${tool} once for EACH of ${names.join(", ")} now.`
  return {
    ...parsed,
    assignment,
    tools: parsed.tools.filter((t) => t.name === tool),
    turns: [...turns, { role: "user", text: instruction }],
  }
}

// Antigravity runs its web search as a separate, history-free request with this system prompt.
// Each one would leave its own chat in the user's Gemini history, so it goes to a temporary chat
// at low thinking (Antigravity gives the search about 60s).
const SEARCH_SYSTEM_RE = /\byou are a search engine bot\b/i
export function isSearchRequest(parsed) {
  return SEARCH_SYSTEM_RE.test(String(parsed?.system || "").slice(0, 400)) && !(parsed?.tools || []).length
}

export async function executeProtocolRequest(
  parsed,
  driver,
  { mode = "auto", toolBridge = true, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, onComplete = null } = {},
) {
  if (!toolBridge) parsed = { ...parsed, tools: [] }
  if (isTitleRequest(parsed)) {
    // Answered locally: see lib/local-title.mjs.
    const title = makeLocalTitle(parsed)
    parsed = { ...parsed, tools: [] }
    driver = { runPrompt: async () => ({ text: title, transport: "local-title" }) }
  }
  if (parsed.protocol === "genai" && parsed.toolChoice === "required" && !parsed.tools.length) {
    return buildProtocolErrorResponse("genai", Object.assign(new Error("ANY requires an enabled, allowed function"), { httpStatus: 400 }))
  }
  const coordinator = /^\[Gemini Dot Coordinator v1\]\nTasks: (task_\d+_[a-f0-9]{8}(?:,task_\d+_[a-f0-9]{8})*)\n/.exec(parsed.system)
  let freshChat = Boolean(coordinator && parsed.model === "gemini-web-auto")
  if (freshChat) {
    mode = "dom"
    try {
      parsed = coordinatorTurn(parsed, coordinator[1].split(","))
    } catch (err) {
      return buildProtocolErrorResponse(parsed.protocol, Object.assign(err, { httpStatus: 400 }))
    }
  }
  const fullPromptText = buildPromptText(parsed, { toolBridge })
  const fullDomPromptText = buildPromptText(parsed, { toolBridge, maxChars: DOM_MAX_PROMPT_CHARS })
  const isNewConversation = parsed.turns.length === 0 || (parsed.turns.length === 1 && parsed.turns[0]?.role === "user")
  const promptTokens = estimateTokens(fullPromptText)

  // Pin this client conversation to one Gemini chat (see lib/conversation.mjs).
  let promptText = fullPromptText
  let domPromptText = fullDomPromptText
  let conversation
  const oneShot = !freshChat && isSearchRequest(parsed)
  const index = !freshChat && !oneShot && driver?.conversations
  if (index) {
    const plan = index.plan(parsed)
    if (plan.url) {
      promptText = domPromptText = buildContinuationText(parsed, plan.turns, { toolBridge })
      conversation = {
        ...plan,
        fallbackPrompt: fullPromptText,
        fallbackDomPrompt: fullDomPromptText,
        fallbackFiles: pickFiles(parsed.turns).files,
      }
    } else {
      conversation = { url: null, fp: plan.fp }
    }
  }
  if (shouldAttach(mode, promptText)) freshChat = true

  const useTools = toolBridge && parsed.tools.length > 0 && parsed.toolChoice !== "none"

  // Upload only the files of the turns typed now; a continued chat already holds older ones.
  const files = freshChat ? [] : pickFiles(conversation?.url ? conversation.turns : parsed.turns).files
  const promptOptions = {
    mode,
    model: parsed.model,
    effort: oneShot ? "low" : parsed.effort || null,
    timeoutMs,
    signal,
    freshChat,
    domPromptText,
    isNewConversation: oneShot || isNewConversation,
    conversation,
    files,
    ...(oneShot ? { temporaryChat: true } : {}),
  }
  // DOM deltas may describe an earlier revision. Only the final snapshot can authorize calls.
  async function validateToolReply(rawText, chatUrl = null) {
    let batch = extractToolCallsFromText(rawText)
    // Never replace a partially valid batch with a correction for just one call.
    if (batch.malformedCount && !batch.toolCalls.length && !freshChat && !signal?.aborted) {
      try {
        const retry = await driver.runPrompt(TOOL_RETRY_PROMPT, {
          ...promptOptions,
          timeoutMs: Math.min(timeoutMs, 45_000),
          domPromptText: TOOL_RETRY_PROMPT,
          isNewConversation: false,
          files: [],
          // Correct the reply in the chat that produced it, even if another request ran in between.
          conversation: chatUrl ? { url: chatUrl, fp: null } : undefined,
        })
        const retryText = String(retry?.text ?? "")
        const corrected = extractToolCallsFromText(retryText)
        if (!corrected.malformedCount && corrected.toolCalls.length) {
          rawText = retryText
          batch = corrected
        }
      } catch {} // Keep the original malformed-call error if correction fails.
    }
    // "Tool calls are used up": correct it once in the same chat.
    if (!batch.malformedCount && !batch.toolCalls.length && claimsToolLimit(rawText) && !freshChat && !signal?.aborted) {
      try {
        const retry = await driver.runPrompt(TOOL_LIMIT_CORRECTION, {
          ...promptOptions,
          domPromptText: TOOL_LIMIT_CORRECTION,
          isNewConversation: false,
          files: [],
          conversation: chatUrl ? { url: chatUrl, fp: null } : undefined,
        })
        const retryText = String(retry?.text ?? "")
        const corrected = extractToolCallsFromText(retryText)
        if (!corrected.malformedCount && (corrected.toolCalls.length || !claimsToolLimit(retryText))) {
          rawText = retryText
          batch = corrected
        }
      } catch {}
    }
    if (batch.malformedCount) {
      throw Object.assign(new Error("Gemini returned malformed tool call JSON"), {
        httpStatus: 502,
        code: "malformed_tool_call",
      })
    }
    signal?.throwIfAborted()
    batch.toolCalls.forEach(checkedCalls(parsed))
    checkRequiredCall(parsed, batch.toolCalls.length > 0)
    return { ...batch, rawText }
  }

  if (!parsed.stream) {
    try {
      const result = await driver.runPrompt(promptText, promptOptions)
      const rawText = String(result?.text ?? "")
      const reply = useTools ? await validateToolReply(rawText, result?.chatUrl) : { text: stripGeminiCitations(rawText), toolCalls: [] }
      const completionTokens = estimateTokens(useTools ? reply.rawText : reply.text)
      onComplete?.({
        model: parsed.model,
        transport: result?.transport || "unknown",
        usage: { inputTokens: promptTokens, outputTokens: completionTokens },
      })
      return buildNonStreamResponse(parsed, reply, promptTokens, completionTokens)
    } catch (err) {
      return buildProtocolErrorResponse(parsed.protocol, err)
    }
  }

  // Only explicit MCP tool streams can wait for validation before committing HTTP 200.
  let validated
  if (mode === "mcp" && useTools && parsed.protocol !== "genai") {
    const thinking = []
    try {
      signal?.throwIfAborted()
      const result = await driver.runPrompt(promptText, {
        ...promptOptions,
        onThinking(line) {
          if (!freshChat) thinking.push(line)
        },
      })
      signal?.throwIfAborted()
      const reply = await validateToolReply(String(result?.text ?? ""), result?.chatUrl)
      signal?.throwIfAborted()
      validated = { result, reply, thinking }
    } catch (err) {
      if (signal?.aborted) {
        return buildProtocolErrorResponse(parsed.protocol, { httpStatus: 499, code: "aborted", message: "Request aborted" })
      }
      if (err?.code === "malformed_tool_call") err.recoverable = true
      return buildProtocolErrorResponse(parsed.protocol, err)
    }
  }

  // Streaming SSE response with periodic keepalive comments
  const encoder = new TextEncoder()
  const id = `chatcmpl_${crypto.randomBytes(10).toString("hex")}`
  const created = Math.floor(Date.now() / 1000)

  const stream = new ReadableStream({
    async start(controller) {
      const send = (str) => {
        try {
          controller.enqueue(encoder.encode(str))
        } catch {}
      }
      const heartbeat = setInterval(() => send(": keepalive\n\n"), SSE_HEARTBEAT_MS)
      const citeFilter = useTools ? null : new CitationStreamFilter()
      let toolIndex = 0
      let emittedToolCall = false
      let totalOutput = ""
      let anthropicStarted = false
      let anthropicTextOpen = false
      let anthropicBlockIdx = 0
      const responseId = `resp_${crypto.randomBytes(8).toString("hex")}`
      const output = []
      let message = null
      const sendResponse = (type, fields) => send(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
      const finishItem = (item) => {
        sendResponse("response.output_item.done", { output_index: output.length, item })
        output.push(item)
      }
      const finishMessage = () => {
        if (!message) return
        sendResponse("response.output_text.done", {
          item_id: message.id, output_index: output.length, content_index: 0, text: message.content[0].text,
        })
        message.status = "completed"
        finishItem(message)
        message = null
      }

      // Gemini Web's progress line, sent as reasoning so it never mixes with the answer text.
      const emitThinking = (line) => {
        if (parsed.protocol === "genai") {
          send(`data: ${JSON.stringify(genaiResponse(parsed.model, [{ text: `${line}\n`, thought: true }]))}\n\n`)
        } else if (parsed.protocol === "chat") {
          send(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: parsed.model,
              choices: [{ index: 0, delta: { reasoning_content: `${line}\n` }, finish_reason: null }],
            })}\n\n`,
          )
        }
      }

      const emitEvent = (ev) => {
        if (parsed.protocol === "genai") {
          if (ev.type === "tool_call") emittedToolCall = true
          else if (parsed.toolChoice === "required") return
          const part = ev.type === "tool_call" ? genaiCall(ev.toolCall) : { text: ev.text }
          send(`data: ${JSON.stringify(genaiResponse(parsed.model, [part]))}\n\n`)
          return
        }
        if (parsed.protocol === "anthropic") {
          if (!anthropicStarted) {
            anthropicStarted = true
            send(
              `event: message_start\ndata: ${JSON.stringify({
                type: "message_start",
                message: {
                  id: `msg_${crypto.randomBytes(8).toString("hex")}`,
                  type: "message",
                  role: "assistant",
                  model: parsed.model,
                  content: [],
                  stop_reason: null,
                  usage: { input_tokens: promptTokens, output_tokens: 0 },
                },
              })}\n\n`,
            )
          }
          if (ev.type === "text" && ev.text) {
            if (!anthropicTextOpen) {
              anthropicTextOpen = true
              send(
                `event: content_block_start\ndata: ${JSON.stringify({
                  type: "content_block_start",
                  index: anthropicBlockIdx,
                  content_block: { type: "text", text: "" },
                })}\n\n`,
              )
            }
            send(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: "content_block_delta",
                index: anthropicBlockIdx,
                delta: { type: "text_delta", text: ev.text },
              })}\n\n`,
            )
          } else if (ev.type === "tool_call") {
            emittedToolCall = true
            if (anthropicTextOpen) {
              send(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicBlockIdx })}\n\n`)
              anthropicTextOpen = false
              anthropicBlockIdx += 1
            }
            const idx = anthropicBlockIdx++
            send(
              `event: content_block_start\ndata: ${JSON.stringify({
                type: "content_block_start",
                index: idx,
                content_block: { type: "tool_use", id: ev.toolCall.id, name: ev.toolCall.name, input: {} },
              })}\n\n`,
            )
            send(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: "content_block_delta",
                index: idx,
                delta: { type: "input_json_delta", partial_json: ev.toolCall.arguments },
              })}\n\n`,
            )
            send(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`)
          }
          return
        }

        if (parsed.protocol === "responses") {
          if (ev.type === "text" && ev.text) {
            if (!message) {
              if (!ev.text.trim() && emittedToolCall) return
              message = {
                type: "message", id: `msg_${crypto.randomBytes(8).toString("hex")}`,
                role: "assistant", status: "in_progress", content: [],
              }
              sendResponse("response.output_item.added", { output_index: output.length, item: message })
              message.content.push({ type: "output_text", text: "", annotations: [] })
            }
            message.content[0].text += ev.text
            sendResponse("response.output_text.delta", {
              item_id: message.id, output_index: output.length, content_index: 0, delta: ev.text,
            })
          } else if (ev.type === "tool_call") {
            finishMessage()
            emittedToolCall = true
            const item = responseCall(ev.toolCall, parsed.tools)
            sendResponse("response.output_item.added", {
              output_index: output.length, item: { ...item, status: "in_progress", arguments: "" },
            })
            sendResponse("response.function_call_arguments.delta", {
              output_index: output.length, item_id: item.id, delta: item.arguments,
            })
            sendResponse("response.function_call_arguments.done", {
              output_index: output.length, item_id: item.id, name: item.name, arguments: item.arguments,
            })
            finishItem(item)
          }
          return
        }

        // Default: OpenAI Chat Completions SSE
        if (ev.type === "text" && ev.text) {
          send(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: parsed.model,
              choices: [{ index: 0, delta: { content: ev.text }, finish_reason: null }],
            })}\n\n`,
          )
        } else if (ev.type === "tool_call") {
          emittedToolCall = true
          const idx = toolIndex++
          send(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: parsed.model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: idx,
                        id: ev.toolCall.id,
                        type: "function",
                        function: { name: ev.toolCall.name, arguments: ev.toolCall.arguments },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          )
        }
      }

      try {
        if (parsed.protocol === "chat") {
          send(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: parsed.model,
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            })}\n\n`,
          )
        } else if (parsed.protocol === "responses") {
          send(
            `event: response.created\ndata: ${JSON.stringify({
              type: "response.created",
              response: { id: responseId, status: "in_progress", model: parsed.model },
            })}\n\n`,
          )
        }

        const emitText = (delta) => {
          totalOutput += delta
          const clean = citeFilter.push(delta)
          if (clean) emitEvent({ type: "text", text: clean })
        }
        if (validated) for (const line of validated.thinking) emitThinking(line)
        const result = validated ? validated.result : await driver.runPrompt(promptText, {
          ...promptOptions,
          onThinking(line) {
            if (!freshChat) emitThinking(line)
          },
          onDelta: useTools || freshChat ? undefined : emitText,
        })
        const finalText = String(result?.text ?? "")
        if (useTools) {
          const reply = validated?.reply ?? await validateToolReply(finalText, result?.chatUrl)
          totalOutput = reply.rawText
          for (const ev of reply.events) emitEvent(ev)
        } else {
          if (!totalOutput && finalText) emitText(finalText)
          const tail = citeFilter.flush()
          if (tail) emitEvent({ type: "text", text: tail })
        }

        const completionTokens = estimateTokens(totalOutput)
        onComplete?.({
          model: parsed.model,
          transport: result?.transport || "unknown",
          usage: { inputTokens: promptTokens, outputTokens: completionTokens },
        })

        if (parsed.protocol === "genai") {
          send(`data: ${JSON.stringify(genaiResponse(parsed.model, [], promptTokens, completionTokens))}\n\n`)
        } else if (parsed.protocol === "anthropic") {
          if (!anthropicStarted) emitEvent({ type: "text", text: "" })
          if (anthropicTextOpen) {
            send(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: anthropicBlockIdx })}\n\n`)
          }
          send(
            `event: message_delta\ndata: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: emittedToolCall ? "tool_use" : "end_turn", stop_sequence: null },
              usage: { output_tokens: completionTokens },
            })}\n\n`,
          )
          send(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`)
        } else if (parsed.protocol === "responses") {
          finishMessage()
          send(
            `event: response.completed\ndata: ${JSON.stringify({
              type: "response.completed",
              response: {
                id: responseId,
                output,
                status: "completed",
                model: parsed.model,
                usage: {
                  input_tokens: promptTokens,
                  output_tokens: completionTokens,
                  total_tokens: promptTokens + completionTokens,
                },
              },
            })}\n\n`,
          )
        } else {
          send(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: parsed.model,
              choices: [{ index: 0, delta: {}, finish_reason: emittedToolCall ? "tool_calls" : "stop" }],
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens,
              },
            })}\n\n`,
          )
          send("data: [DONE]\n\n")
        }
      } catch (err) {
        const msg = String(err?.message || err || "Gemini MCP Bridge error")
        if (parsed.protocol === "genai") {
          send(`data: ${JSON.stringify(genaiError(Number(err?.httpStatus) || 502, msg))}\n\n`)
        } else if (parsed.protocol === "anthropic") {
          send(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "upstream_error", message: msg } })}\n\n`)
        } else {
          send(`data: ${JSON.stringify({ error: { message: msg, type: "upstream_error" } })}\n\n`)
          send("data: [DONE]\n\n")
        }
      } finally {
        clearInterval(heartbeat)
        try {
          controller.close()
        } catch {}
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}
