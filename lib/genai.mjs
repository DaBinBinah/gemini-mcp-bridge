import { DEFAULT_MODELS, stripProviderPrefix } from "./constants.mjs"
import { normalizeTools } from "./tool-bridge.mjs"

export const GENAI_PATH = /^\/(?:v1beta|v1|v1beta1\/projects\/[^/]+\/locations\/[^/]+\/publishers\/google)\/models\/([^/:]+):(generateContent|streamGenerateContent)$/

export function genaiModels() {
  return {
    models: DEFAULT_MODELS.map(m => ({
      name: `models/${m.id}`, displayName: m.name, description: m.description,
      inputTokenLimit: m.context, outputTokenLimit: m.output,
      supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
    })),
  }
}

export function genaiError(code, message) {
  const status = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED",
    404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED", 502: "UNAVAILABLE", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED" }
  return { error: { code, message, status: status[code] || "INTERNAL" } }
}

export function parseGenaiRequest(body, model, stream = false) {
  if (!Array.isArray(body?.contents) || !body.contents.length) throw new Error("Expected nonempty contents")
  const instruction = body.systemInstruction ?? body.system_instruction
  const system = (instruction?.parts ?? []).map(p => p.text).join("\n")
  const turns = []
  // Gemini may omit IDs for parallel calls; same-name replies then follow call order.
  const pending = new Map()
  for (const content of body.contents) {
    if (!Array.isArray(content?.parts) || !content.parts.length) throw new Error("Expected nonempty parts")
    const role = content.role === "model" ? "assistant" : "user"
    const parts = []
    for (const part of content.parts) {
      if (part.thought) continue
      const call = part.functionCall ?? part.function_call
      const result = part.functionResponse ?? part.function_response
      if (typeof part.text === "string") {
        parts.push(part.text)
      } else if (call?.name) {
        const id = call.id || `call_${crypto.randomUUID()}`
        if (!pending.has(call.name)) pending.set(call.name, [])
        pending.get(call.name).push(id)
        parts.push(`<client_tool_call id="${id}" name="${call.name}">${JSON.stringify(call.args ?? {})}</client_tool_call>`)
      } else if (result?.name) {
        if (parts.length) turns.push({ role, text: parts.splice(0).join("\n") })
        const ids = pending.get(result.name) ?? []
        const id = result.id || ids[0] || result.name
        const index = ids.indexOf(id)
        if (index !== -1) ids.splice(index, 1)
        turns.push({ role: "tool", text: `<client_tool_result id="${id}">${JSON.stringify(result.response ?? {})}</client_tool_result>` })
      } else {
        throw new Error("Only text, functionCall and functionResponse parts are supported")
      }
    }
    if (parts.length) turns.push({ role, text: parts.join("\n") })
  }
  if (!turns.length) throw new Error("Missing conversation content")
  const config = body.toolConfig?.functionCallingConfig ?? body.tool_config?.function_calling_config
  const allowed = config?.allowedFunctionNames ?? config?.allowed_function_names
  if (allowed != null && !Array.isArray(allowed)) throw new Error("Expected allowedFunctionNames array")
  const declarations = (body.tools ?? []).flatMap(t => t.functionDeclarations ?? t.function_declarations ?? [])
  const tools = normalizeTools(declarations.map(fn => ({
    name: fn.name, description: fn.description,
    parameters: fn.parametersJsonSchema ?? fn.parameters_json_schema ?? fn.parameters,
  }))).filter(t => !allowed?.length || allowed.includes(t.name))
  return {
    protocol: "genai", model: stripProviderPrefix(model), stream, system, turns, tools,
    toolChoice: config?.mode === "NONE" ? "none" : config?.mode === "ANY" ? "required" : null,
  }
}

export function genaiCall(call) {
  return { functionCall: { id: call.id, name: call.name, args: JSON.parse(call.arguments) } }
}

export function genaiResponse(model, parts, promptTokenCount, candidatesTokenCount) {
  const candidate = { index: 0, content: { role: "model", parts } }
  const response = { candidates: [candidate], modelVersion: model }
  if (promptTokenCount !== undefined) {
    candidate.finishReason = "STOP"
    response.usageMetadata = { promptTokenCount, candidatesTokenCount, totalTokenCount: promptTokenCount + candidatesTokenCount }
  }
  return response
}
