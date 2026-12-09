/**
 * Rewrite the nightly task prompt from task-prompt.md.
 *
 * The prompt is authored as plain markdown and applied by script so the text can
 * be reorganised without hand-editing a JSON string: every formatting bug so far
 * (a duplicated **** heading, 3.5 stranded after step 7) came from manual splicing.
 *
 * The stored prompt must satisfy the Host's durable schema, which rejects any
 * prompt that is not already trimmed. A trailing newline in the markdown used to
 * reach the store and then fail the whole `schedule` domain on the next open, so
 * every task stopped loading, not just this one. The prompt is therefore trimmed
 * on read, every stored prompt is trimmed before the write, and the result is
 * read back before success is reported.
 *
 * Usage:
 *   node scripts/patch-task-prompt.mjs           # apply
 *   node scripts/patch-task-prompt.mjs --check   # exit 1 if it differs
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROMPT_FILE = join(HERE, 'task-prompt.md')
const STORE = join(homedir(), '.dsh', 'storages', 'schedule.json')
const TASK_ID = 'schedule-e84a876a-cd43-41c1-84c6-d5085d5c6697'
const CHECK_ONLY = process.argv.slice(2).includes('--check')

const REQUIRED = [
  '### 1. 获取更新',
  '### 2. 无更新则结束',
  '### 3. 审查',
  '#### 3.1 安全与合理性',
  '#### 3.2 同功能对比取舍',
  '#### 3.3 与 Jensen0925/dsh-doubao-dock 交叉优化',
  '### 4. 合并',
  '### 5. 校对主页介绍',
  '### 6. 发版前整合优化',
  '### 7. 闸门',
  '### 8. 发版',
  '### 8.1 npm 发布的两种走法',
  '### 9. 报告',
]

/**
 * Read the authored prompt in the only shape the Host accepts.
 * @returns the prompt with CR removed and surrounding whitespace trimmed.
 */
function loadPrompt() {
  const text = readFileSync(PROMPT_FILE, 'utf8').split(String.fromCharCode(13)).join('').trim()
  if (text.length === 0) throw new Error('task-prompt.md is empty')
  const missing = REQUIRED.filter(function (m) { return !text.includes(m) })
  if (missing.length) throw new Error('task-prompt.md is missing: ' + missing.join(', '))
  if (text.includes('****')) throw new Error('task-prompt.md contains a malformed **** heading')
  return text
}

/**
 * Trim every stored prompt the Host would reject. One untrimmed row blocks the
 * whole domain, so a repair sweep is cheaper than a failed open.
 * @param doc - Parsed schedule store.
 * @returns descriptions of the rows that needed trimming.
 */
function trimStoredPrompts(doc) {
  const tasks = (doc && doc.tables && doc.tables.tasks) || {}
  const fixed = []
  for (const key of Object.keys(tasks)) {
    const record = tasks[key] && tasks[key].record
    const current = record && record.prompt
    if (typeof current !== 'string' || current === current.trim()) continue
    record.prompt = current.trim()
    fixed.push(key + ' (' + current.length + ' -> ' + record.prompt.length + ' chars)')
  }
  return fixed
}

/**
 * Read the store back and refuse to report success unless the write landed and
 * no stored prompt can still block the domain.
 * @param expected - Prompt this run wrote.
 */
function verify(expected) {
  const tasks = JSON.parse(readFileSync(STORE, 'utf8'))?.tables?.tasks || {}
  const stored = tasks[TASK_ID] && tasks[TASK_ID].record && tasks[TASK_ID].record.prompt
  if (stored !== expected) throw new Error('stored prompt does not match what was written')
  const bad = Object.keys(tasks).filter(function (key) {
    const prompt = tasks[key] && tasks[key].record && tasks[key].record.prompt
    return typeof prompt === 'string' && prompt !== prompt.trim()
  })
  if (bad.length) throw new Error('stored prompts still untrimmed: ' + bad.join(', '))
  console.log('verified: stored prompt is trimmed and matches (' + expected.length + ' chars)')
}

function main() {
  const doc = JSON.parse(readFileSync(STORE, 'utf8'))
  const entry = doc && doc.tables && doc.tables.tasks && doc.tables.tasks[TASK_ID]
  if (!entry) throw new Error('task ' + TASK_ID + ' not found')
  const current = String((entry.record && entry.record.prompt) || '')
  const next = loadPrompt()
  const strays = trimStoredPrompts(doc)
  if (current === next && strays.length === 0) { console.log('already up to date; nothing to do'); return }
  if (CHECK_ONLY) {
    if (strays.length) console.log('UNSAVED WRITES NEEDED for: ' + strays.join(', '))
    console.log('DIFFERENT (' + current.length + ' -> ' + next.length + ' chars)')
    process.exit(1)
  }
  entry.record.prompt = next
  const tmp = STORE + '.tmp'
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + String.fromCharCode(10), 'utf8')
  renameSync(tmp, STORE)
  if (strays.length) console.log('trimmed stored prompts: ' + strays.join(', '))
  console.log('rewrote prompt (' + current.length + ' -> ' + next.length + ' chars)')
  verify(next)
}

try { main() } catch (e) { console.error('[FAIL] ' + (e && e.message ? e.message : e)); process.exit(1) }
