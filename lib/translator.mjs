import crypto from "node:crypto"
import {
  DEFAULT_MODELS,
  DEFAULT_TIMEOUT_MS,
  SSE_HEARTBEAT_MS,
  stripProviderPrefix,
} from "./constants.mjs"
import {
  ToolCallStreamSplitter,
  buildToolBridgeInstruction,
  extractToolCallsFromText,
  normalizeTools,
} from "./tool-bridge.mjs"

function estimateTokens(text = "") {
  const s = String(text || "")
  if (!s) return 0
  return Math.max(1, Math.ceil(s.length / 3.5))
}

function flattenContent(content) {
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
      const body = typeof part.content === "string" ? part.content : flattenContent(part.content)
      parts.push(`<client_tool_result id="${id}">${body}</client_tool_result>`)
    } else if (part.type === "image_url" || part.type === "image" || part.type === "input_image") {
      parts.push("[Image attachment omitted in text bridge]")
    }
  }
  return parts.join("\n")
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
      const txt = flattenContent(m.content)
      turns.push({ role: "tool", text: `<client_tool_result id="${id}">${txt}</client_tool_result>` })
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
      const txt = flattenContent(m.content)
      turns.push({ role: "user", text: txt })
    }
  }

  return {
    protocol: "chat",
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
        turns.push({
          role: "tool",
          text: `<client_tool_result id="${item.call_id || "call_1"}">${String(item.output ?? "")}</client_tool_result>`,
        })
      } else if (item.type === "function_call") {
        turns.push({
          role: "assistant",
          text: `<client_tool_call id="${item.call_id || "call_1"}" name="${item.name || "tool"}">${String(item.arguments || "{}")}</client_tool_call>`,
        })
      } else {
        const role = String(item.role || "user").toLowerCase()
        const txt = flattenContent(item.content)
        if (role === "system" || role === "developer") {
          if (txt.trim()) systemParts.push(txt.trim())
        } else {
          turns.push({ role, text: txt })
        }
      }
    }
  }

  return {
    protocol: "responses",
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
    const txt = flattenContent(m.content)
    turns.push({ role, text: txt })
  }

  return {
    protocol: "anthropic",
    model,
    stream,
    system: system.trim(),
    turns,
    tools,
    toolChoice: body.tool_choice ?? null,
  }
}

export function buildPromptText(parsed, { toolBridge = true } = {}) {
  const sections = []
  if (parsed.system) {
    sections.push(`[System Instructions]\n${parsed.system}`)
  }
  if (toolBridge && parsed.tools.length > 0 && parsed.toolChoice !== "none") {
    sections.push(buildToolBridgeInstruction(parsed.tools, parsed.toolChoice))
  }
  if (parsed.turns.length === 1 && parsed.turns[0].role === "user" && sections.length === 0) {
    return parsed.turns[0].text
  }
  const conv = parsed.turns.map((t) => {
    const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool Result" : "User"
    return `[${label}]\n${t.text}`
  })
  sections.push(conv.join("\n\n"))
  return sections.join("\n\n")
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

  if (protocol === "anthropic") {
    return new Response(
      JSON.stringify({
        type: "error",
        error: { type: code, message },
      }),
      { status, headers: { "Content-Type": "application/json; charset=utf-8" } },
    )
  }

  return new Response(
    JSON.stringify({
      error: { message, type: code, code },
    }),
    { status, headers: { "Content-Type": "application/json; charset=utf-8" } },
  )
}

function buildNonStreamResponse(parsed, rawText, promptTokens) {
  const useTools = parsed.tools.length > 0 && parsed.toolChoice !== "none"
  const { text, toolCalls } = useTools ? extractToolCallsFromText(rawText) : { text: rawText, toolCalls: [] }
  const completionTokens = estimateTokens(rawText)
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
      output.push({
        id: `fc_${crypto.randomBytes(8).toString("hex")}`,
        type: "function_call",
        call_id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
        status: "completed",
      })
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

export async function executeProtocolRequest(
  parsed,
  driver,
  { mode = "auto", toolBridge = true, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null, onComplete = null } = {},
) {
  const promptText = buildPromptText(parsed, { toolBridge })
  const promptTokens = estimateTokens(promptText)

  if (!parsed.stream) {
    try {
      const result = await driver.runPrompt(promptText, { mode, timeoutMs, signal })
      const rawText = String(result?.text ?? "")
      const completionTokens = estimateTokens(rawText)
      onComplete?.({
        model: parsed.model,
        transport: result?.transport || "unknown",
        usage: { inputTokens: promptTokens, outputTokens: completionTokens },
      })
      return buildNonStreamResponse(parsed, rawText, promptTokens)
    } catch (err) {
      return buildProtocolErrorResponse(parsed.protocol, err)
    }
  }

  // Streaming SSE response with periodic keepalive comments
  const encoder = new TextEncoder()
  const id = `chatcmpl_${crypto.randomBytes(10).toString("hex")}`
  const created = Math.floor(Date.now() / 1000)
  const useTools = toolBridge && parsed.tools.length > 0 && parsed.toolChoice !== "none"

  const stream = new ReadableStream({
    async start(controller) {
      const send = (str) => {
        try {
          controller.enqueue(encoder.encode(str))
        } catch {}
      }
      const heartbeat = setInterval(() => send(": keepalive\n\n"), SSE_HEARTBEAT_MS)
      const splitter = useTools ? new ToolCallStreamSplitter() : null
      let toolIndex = 0
      let emittedToolCall = false
      let totalOutput = ""
      let anthropicStarted = false
      let anthropicTextOpen = false
      let anthropicBlockIdx = 0

      const emitEvent = (ev) => {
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
            send(
              `event: response.output_text.delta\ndata: ${JSON.stringify({
                type: "response.output_text.delta",
                delta: ev.text,
              })}\n\n`,
            )
          } else if (ev.type === "tool_call") {
            emittedToolCall = true
            send(
              `event: response.output_item.done\ndata: ${JSON.stringify({
                type: "response.output_item.done",
                item: {
                  type: "function_call",
                  call_id: ev.toolCall.id,
                  name: ev.toolCall.name,
                  arguments: ev.toolCall.arguments,
                  status: "completed",
                },
              })}\n\n`,
            )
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
              response: { id: `resp_${crypto.randomBytes(8).toString("hex")}`, status: "in_progress", model: parsed.model },
            })}\n\n`,
          )
        }

        const result = await driver.runPrompt(promptText, {
          mode,
          timeoutMs,
          signal,
          onDelta(delta) {
            totalOutput += delta
            if (splitter) {
              for (const ev of splitter.push(delta)) emitEvent(ev)
            } else {
              emitEvent({ type: "text", text: delta })
            }
          },
        })

        // If driver returned full text without calling onDelta (e.g. mock driver), emit it now
        const finalText = String(result?.text ?? "")
        if (!totalOutput && finalText) {
          totalOutput = finalText
          if (splitter) {
            for (const ev of splitter.push(finalText)) emitEvent(ev)
          } else {
            emitEvent({ type: "text", text: finalText })
          }
        }
        if (splitter) {
          for (const ev of splitter.flush()) emitEvent(ev)
        }

        const completionTokens = estimateTokens(totalOutput)
        onComplete?.({
          model: parsed.model,
          transport: result?.transport || "unknown",
          usage: { inputTokens: promptTokens, outputTokens: completionTokens },
        })

        if (parsed.protocol === "anthropic") {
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
          send(
            `event: response.completed\ndata: ${JSON.stringify({
              type: "response.completed",
              response: {
                id: `resp_${crypto.randomBytes(8).toString("hex")}`,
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
        if (parsed.protocol === "anthropic") {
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
