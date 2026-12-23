import assert from "node:assert/strict"
import test from "node:test"
import { parseGenaiRequest } from "../lib/genai.mjs"
import { executeProtocolRequest, parseAnthropicRequest, parseChatRequest, parseResponsesRequest } from "../lib/translator.mjs"

const model = "gemini-web-auto"
const messages = [{ role: "user", content: "lookup" }]
const tools = [{ type: "function", name: "lookup", parameters: { type: "object" } }]
const chat = parseChatRequest({ model, messages, tools, stream: true })
const requests = [
  [chat, /"finish_reason":"tool_calls"/],
  [parseResponsesRequest({ model, input: "lookup", tools, stream: true }), /event: response.completed/],
  [parseAnthropicRequest({ model, messages, tools: [{ name: "lookup", input_schema: {} }], stream: true }), /"stop_reason":"tool_use"/],
  [parseGenaiRequest({
    contents: [{ parts: [{ text: "lookup" }] }],
    tools: [{ functionDeclarations: [{ name: "lookup" }] }],
  }, model, true), /"finishReason":"STOP"/],
]
const call = (value, name = "lookup") => `<client_tool_call id="same" name="${name}">{"value":"${value}"}</client_tool_call>`
const good = call("accepted")
const broken = '<client_tool_call name="lookup">{bad</client_tool_call>'
const truncated = '<client_tool_call name="lookup">{"value":'
const toolOutput = /"tool_calls"|"function_call"|"tool_use"|"functionCall"|input_json_delta|client_tool_call|accepted/

async function simulate(parsed, replies, options = {}) {
  const attempts = []
  const completed = []
  const response = await executeProtocolRequest(parsed, {
    async runPrompt(_prompt, opts) {
      const text = replies[attempts.length]
      attempts.push(opts)
      opts.onDelta?.("discarded " + call("obsolete"))
      opts.onDelta?.(truncated)
      return { text, transport: "mock" }
    },
  }, { onComplete: info => completed.push(info), ...options })
  return { status: response.status, body: await response.text(), attempts, completed }
}

for (const [request, finish] of requests) {
  test(`${request.protocol} uses only the stable snapshot and preserves event order`, async () => {
    const final = `before [cite: 1]${good} between ${call("second")} after`
    const { body, attempts, completed } = await simulate(request, [final])
    assert.equal(attempts.length, 1)
    assert.equal(completed.length, 1)
    assert.doesNotMatch(body, /discarded|obsolete|cite:|client_tool_call|"error"/)
    assert.match(body, /before[\s\S]*accepted[\s\S]*between[\s\S]*second[\s\S]*after/)
    assert.match(body, finish)
  })

  test(`${request.protocol} rejects the entire invalid batch in SSE and JSON`, async () => {
    for (const stream of [true, false]) {
      for (const bad of [broken, truncated, "<client_tool_ca", call("other", "unknown"),
        '<client_tool_call>{"name":"lookup","arguments":[]}</client_tool_call>']) {
        const { status, body, attempts, completed } = await simulate({ ...request, stream }, [good + bad, good])
        assert.equal(status, stream ? 200 : 502)
        assert.equal(attempts.length, 1)
        assert.equal(completed.length, 0)
        assert.match(body, /"error"/)
        assert.doesNotMatch(body, toolOutput)
        assert.doesNotMatch(body, finish)
      }
    }
  })
}

for (const [request, finish] of requests.filter(([req]) => req.protocol !== "genai")) {
  test(`${request.protocol} MCP tool streams return a recoverable HTTP error before SSE`, async () => {
    for (const [replies, count] of [[[broken, broken], 2], [[good + truncated], 1]]) {
      const { status, body, attempts, completed } = await simulate(request, replies, { mode: "mcp" })
      assert.equal(status, 502)
      const { error } = JSON.parse(body)
      assert.equal(error.type, "malformed_tool_call")
      assert.equal(error.recoverable, true)
      assert.equal(attempts.length, count)
      assert.equal(completed.length, 0)
      assert.doesNotMatch(body, toolOutput)
    }
  })

  test(`${request.protocol} MCP tool streams replay a corrected batch once in order`, async () => {
    const { status, body, attempts, completed } = await simulate(request, [broken, `before${good}after`], { mode: "mcp" })
    assert.equal(status, 200)
    assert.equal(attempts.length, 2)
    assert.equal(completed.length, 1)
    assert.match(body, /before[\s\S]*accepted[\s\S]*after/)
    assert.match(body, finish)
    assert.doesNotMatch(body, /obsolete|discarded|"error"/)
  })
}

test("DOM tools and GenAI MCP keep in-stream errors", async () => {
  for (const [request, mode] of [[chat, "dom"], [requests.at(-1)[0], "mcp"]]) {
    const { status, body } = await simulate(request, [good + broken], { mode })
    assert.equal(status, 200)
    assert.match(body, /data: .*"error"/)
  }
})

test("MCP tool streams honor cancellation before dispatch and during correction", async () => {
  for (const cancelAt of [0, 1, 2]) {
    const ac = new AbortController()
    if (!cancelAt) ac.abort()
    let attempts = 0
    let completed = false
    const response = await executeProtocolRequest(chat, {
      async runPrompt() {
        if (++attempts === cancelAt) ac.abort()
        return { text: attempts === 1 ? broken : good }
      },
    }, { mode: "mcp", signal: ac.signal, onComplete() { completed = true } })
    assert.equal(response.status, 499)
    assert.equal((await response.json()).error.code, "aborted")
    assert.equal(attempts, cancelAt)
    assert.equal(completed, false)
  }
})

test("a rewritten text-only answer discards provisional calls and keeps ordinary comparisons", async () => {
  const { body, attempts } = await simulate(chat, ["a < b [cite: 1]"])
  assert.equal(attempts.length, 1)
  assert.match(body, /a < b/)
  assert.doesNotMatch(body, toolOutput)
  assert.doesNotMatch(body, /obsolete|cite:|"error"/)
})

test("truncation anywhere after the client_ prefix blocks the preceding call", async () => {
  for (let i = "<client_".length; i < good.length; i++) {
    const { body } = await simulate(chat, [good + good.slice(0, i)])
    assert.match(body, /"error"/)
    assert.doesNotMatch(body, toolOutput)
  }
})

test("correction stays in the same conversation and must itself pass the entire validation", async () => {
  for (const stream of [true, false]) {
    for (const correction of [good, good + broken, good + call("other", "unknown"), truncated, "no call"]) {
      const { attempts, body, completed } = await simulate({ ...chat, stream }, [truncated, correction, good], { timeoutMs: 60000 })
      assert.equal(attempts.length, 2)
      assert.equal(attempts[1].isNewConversation, false)
      assert.equal(attempts[1].freshChat, false)
      assert.equal(attempts[1].timeoutMs, 45000)
      if (correction === good) {
        assert.match(body, /accepted/)
        assert.equal(completed[0].usage.outputTokens, Math.ceil(good.length / 3.5))
      } else {
        assert.match(body, /"error"/)
        assert.doesNotMatch(body, toolOutput)
        assert.equal(completed.length, 0)
      }
    }
  }
})

test("no correction for cancellation, unknown tools or fresh coordinator chats", async () => {
  const task_name = "task_1_12345678"
  const coordinator = {
    ...chat,
    system: `[Gemini Dot Coordinator v1]\nTasks: ${task_name}\n`,
    turns: [{ role: "user", text: `DOT_REQUEST: ${JSON.stringify({ files: [], tasks: [{ task_name }] })}` }],
    tools: [{ name: "collaboration__spawn_agent" }],
  }
  for (const [parsed, reply, options] of [[chat, broken, { signal: AbortSignal.abort() }], [chat, call("other", "unknown")], [coordinator, broken]]) {
    const { attempts, body } = await simulate(parsed, [reply, good], options)
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].freshChat, parsed === coordinator)
    assert.match(body, /"error"/)
    assert.doesNotMatch(body, toolOutput)
  }
})

test("plain text streams before runPrompt resolves, including tool_choice none", { timeout: 3000 }, async () => {
  for (const request of [{ ...chat, tools: [] }, { ...chat, toolChoice: "none" }]) {
    const gate = Promise.withResolvers()
    const response = await executeProtocolRequest(request, {
      async runPrompt(_prompt, { onDelta }) {
        onDelta("early [ci")
        await gate.promise
        onDelta("te: 2] late")
        return { text: "early [cite: 2] late" }
      },
    })
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    try {
      assert.match((await reader.read()).value, /assistant/)
      assert.match((await reader.read()).value, /early/)
    } finally {
      gate.resolve()
    }
    let rest = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      rest += value
    }
    assert.match(rest, /late/)
    assert.doesNotMatch(rest, /early|cite:/)
  }
})
