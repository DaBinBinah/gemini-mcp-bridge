import assert from "node:assert/strict"
import test from "node:test"
import { extractToolCallsFromText as extract, ToolCallStreamSplitter } from "../lib/tool-bridge.mjs"

const open = '<client_tool_call id="a" name="echo">'
const close = "</client_tool_call>"
const example = `<client_tool_call name='example'>{}${close}`
const args = { value: `a${close}b` }
const block = open + JSON.stringify(args) + close

function check(input, expected) {
  const result = extract(input)
  assert.equal(result.malformedCount, 0)
  assert.equal(result.text, "")
  assert.deepEqual(result.toolCalls.map(call => JSON.parse(call.arguments)), expected)
  assert.deepEqual(result.events.filter(e => e.type === "tool_call").map(e => e.toolCall), result.toolCalls)
}

test("literal closing tag survives in a JSON argument", () => {
  check(block, [args])
})

test("quoted examples stay data across escapes, mixed case and adjacent calls", () => {
  const data = { nested: [{ [close]: `İ\\\"${close}${example}[cite: 1]`, end: "\\\\" }] }
  const second = `<CLIENT_TOOL_CALL id="b" name="next">${JSON.stringify(data)}${close.toUpperCase()}`
  check(block + second, [args, data])
  const result = extract(`before${block}between${second}after`)
  assert.deepEqual(result.toolCalls.map(c => c.name), ["echo", "next"])
  assert.deepEqual(result.events.map(e => e.text ?? e.toolCall.id), ["before", "a", "between", "b", "after"])
})

test("JSON fences survive literal tags inside an outer XML fence", () => {
  const data = { value: `${close}${example}` }
  const fenced = [open, "```json", JSON.stringify(data), "```", close].join("\r\n")
  check(fenced, [data])
  check(["```xml", fenced, block, "```"].join("\r\n"), [data, args])
})

test("truncation never promotes a quoted example and bad batches stay marked", () => {
  const incomplete = open + JSON.stringify({ value: close + example })
  for (const input of [incomplete.slice(0, -2), incomplete, incomplete + close.slice(0, -1), open + "{bad}" + close]) {
    const result = extract(input)
    assert.ok(result.malformedCount > 0)
    assert.equal(result.toolCalls.length, 0)
    assert.ok(extract(block + input).malformedCount > 0)
  }
})

test("stream boundaries inside escapes and tags never emit an example", () => {
  const data = { value: `\\\"${close}${example}` }
  const input = open + JSON.stringify(data) + close
  const splitter = new ToolCallStreamSplitter()
  for (const ch of input.slice(0, -1)) assert.deepEqual(splitter.push(ch), [])
  const events = [...splitter.push(">" + block), ...splitter.flush()]
  assert.equal(splitter.malformedCount, 0)
  assert.deepEqual(events.map(e => JSON.parse(e.toolCall.arguments)), [data, args])
})

test("many literal tags and repeated unmatched openers", () => {
  const data = { value: close.repeat(10000) }
  check(open + JSON.stringify(data) + close, [data])
  assert.ok(extract(open.repeat(10000)).malformedCount > 0)
})
