import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
const STORE = join(homedir(), '.dsh', 'storages', 'schedule.json')
const TASK_ID = 'schedule-e84a876a-cd43-41c1-84c6-d5085d5c6697'
const FROM = '→ 报告「无更新」直接结束，不做任何写操作。'
const TO = '→ 报告「无更新」直接结束，不做任何写操作（第 3.8 步的交叉优化同样跳过，不为它单独发版）。'
const doc = JSON.parse(readFileSync(STORE, 'utf8'))
const e = doc.tables.tasks[TASK_ID]
const p = String(e.record.prompt ?? '')
if (p.includes(TO)) { console.log('already patched; nothing to do'); process.exit(0) }
if (!p.includes(FROM)) { console.error('[FAIL] step 2 anchor not found'); process.exit(1) }
e.record.prompt = p.replace(FROM, TO)
const tmp = STORE + '.tmp'
writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
renameSync(tmp, STORE)
console.log('patched step 2 (' + p.length + ' -> ' + e.record.prompt.length + ' chars)')
