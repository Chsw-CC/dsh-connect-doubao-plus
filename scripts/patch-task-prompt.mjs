/**
 * Rewrite the nightly task prompt from task-prompt.md.
 *
 * The prompt is authored as plain markdown and applied by script so the text can
 * be reorganised without hand-editing a JSON string: every formatting bug so far
 * (a duplicated **** heading, 3.5 stranded after step 7) came from manual splicing.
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

function loadPrompt() {
  const text = readFileSync(PROMPT_FILE, 'utf8').split(String.fromCharCode(13)).join('')
  const missing = REQUIRED.filter(function (m) { return !text.includes(m) })
  if (missing.length) throw new Error('task-prompt.md is missing: ' + missing.join(', '))
  if (text.includes('****')) throw new Error('task-prompt.md contains a malformed **** heading')
  return text
}

function main() {
  const doc = JSON.parse(readFileSync(STORE, 'utf8'))
  const entry = doc && doc.tables && doc.tables.tasks && doc.tables.tasks[TASK_ID]
  if (!entry) throw new Error('task ' + TASK_ID + ' not found')
  const current = String((entry.record && entry.record.prompt) || '')
  const next = loadPrompt()
  if (current === next) { console.log('already up to date; nothing to do'); return }
  if (CHECK_ONLY) {
    console.log('DIFFERENT (' + current.length + ' -> ' + next.length + ' chars)')
    process.exit(1)
  }
  entry.record.prompt = next
  const tmp = STORE + '.tmp'
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + String.fromCharCode(10), 'utf8')
  renameSync(tmp, STORE)
  console.log('rewrote prompt (' + current.length + ' -> ' + next.length + ' chars)')
}

try { main() } catch (e) { console.error('[FAIL] ' + (e && e.message ? e.message : e)); process.exit(1) }
