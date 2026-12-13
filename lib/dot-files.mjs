import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"

const limit = 8192

export function readProjectFile(root, name) {
  const parts = name.split("/")
  if (path.isAbsolute(name) || /[\\:\p{Cc}\p{Cf}]/u.test(name) ||
      parts.some((p) => !p || p.startsWith(".") || /[. ]$/.test(p))) {
    throw new Error("Use a project-relative path without hidden files, traversal or special characters")
  }
  let target = fs.realpathSync(root)
  for (const part of parts) {
    target = path.join(target, part)
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error("Links are not allowed")
  }
  const stat = fs.statSync(target)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || fs.realpathSync(target) !== target) {
    throw new Error("Expected a regular project file up to 8 KiB without links")
  }
  const data = fs.readFileSync(target)
  if (data.includes(0) || data.length > limit) throw new Error("Invalid text file")
  const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data)
  return { name, text, target, stat }
}

export async function reviewEdit(root, file, proposal, confirm) {
  const { before, after } = JSON.parse(proposal)
  if (typeof before !== "string" || !before || typeof after !== "string" || after.includes("\0") ||
      file.text.indexOf(before) < 0 || file.text.indexOf(before) !== file.text.lastIndexOf(before)) {
    throw new Error("Expected one exact, unique replacement in the selected file")
  }
  const text = file.text.replace(before, () => after)
  if (text === file.text || Buffer.byteLength(text) > limit) throw new Error("Empty or oversized edit")
  if (!(await confirm(file.name, file.text, text))) return false
  const current = readProjectFile(root, file.name)
  if (current.target !== file.target || current.text !== file.text || current.stat.ino !== file.stat.ino ||
      current.stat.dev !== file.stat.dev || current.stat.mode !== file.stat.mode) {
    throw new Error("File changed after preview. Run again.")
  }
  fs.accessSync(file.target, fs.constants.W_OK)
  const tmp = path.join(path.dirname(file.target), `.gemini-dot-${randomUUID()}`)
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 })
  try {
    fs.chmodSync(tmp, file.stat.mode & 0o777)
    fs.renameSync(tmp, file.target)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
  return true
}
