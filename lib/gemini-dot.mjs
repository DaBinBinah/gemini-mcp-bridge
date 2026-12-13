#!/usr/bin/env node
import { parseArgs } from "node:util"
import { createInterface } from "node:readline/promises"
import { delegate } from "./dot-session.mjs"
import { readProjectFile, reviewEdit } from "./dot-files.mjs"

const usage = `gemini-dot [--port 3425] [--file PATH ...] TASK [TASK]
gemini-dot [--port 3425] --edit PATH TASK`

function display(text) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => c === "\n" ? c : `\\u{${c.codePointAt(0).toString(16)}}`)
}

async function confirm(name, before, after) {
  console.log(`文件：${name}\n原文：${display(JSON.stringify(before))}\n改为：${display(JSON.stringify(after))}`)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await rl.question("输入 APPLY 确认写入，其他输入取消：") === "APPLY"
  } finally {
    rl.close()
  }
}

async function main() {
  const { values, positionals: tasks } = parseArgs({
    options: {
      file: { type: "string", multiple: true, default: [] },
      edit: { type: "string" },
      port: { type: "string", default: "3425" },
      help: { type: "boolean" },
    },
    allowPositionals: true,
  })
  if (values.help) return console.log(usage)
  const editing = values.edit !== undefined
  if (!tasks.length || tasks.length > 2 || tasks.some((t) => !t.trim()) ||
      (editing && (tasks.length !== 1 || values.file.length))) throw new Error(usage)
  if (editing && !(process.stdin.isTTY && process.stdout.isTTY)) throw new Error("Editing requires a terminal")
  const root = process.cwd()
  const selected = (editing ? [values.edit] : values.file).map((name) => readProjectFile(root, name))
  const files = selected.map(({ name, text }) => ({ name, text }))
  if (Buffer.byteLength(JSON.stringify({ tasks, files })) > 10000) throw new Error("Reduce task or file size")
  const { results, summary } = delegate(tasks, files, Number(values.port), editing)
  for (const result of results) console.log(`${result.name} (Dot):\n${display(result.text)}`)
  if (editing) {
    const applied = await reviewEdit(root, selected[0], results[0].text, confirm)
    console.log(applied ? "已写入" : "已取消")
  } else {
    console.log(summary ? `Gemini 汇总：\n${display(summary)}` : "Gemini 汇总未包含全部任务名，请以上方原文为准。")
  }
}

main().catch((err) => {
  console.error(display(err.message))
  process.exitCode = 1
})
