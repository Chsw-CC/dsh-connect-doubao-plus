/**
 * Add step 3.8: cross-optimization against Jensen0925/dsh-doubao-dock,
 * and name it in step 7 so the report always covers it.
 *
 * Same rationale as patch-release-task.mjs: the running Harness rewrites
 * storages/schedule.json from its in-memory copy, so this is expressed as an
 * idempotent patch that can be re-applied, never as a one-off edit.
 *
 * The step text lives in step-3.8.md so it can be edited without touching code.
 *
 * Usage:
 *   node scripts/patch-cross-optimization.mjs           # apply if needed
 *   node scripts/patch-cross-optimization.mjs --force   # rewrite the step anyway
 *   node scripts/patch-cross-optimization.mjs --check   # exit 1 if either part is absent
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STEP_FILE = join(HERE, 'step-3.8.md')
const STORE = join(homedir(), '.dsh', 'storages', 'schedule.json')
const TASK_ID = 'schedule-e84a876a-cd43-41c1-84c6-d5085d5c6697'

const argv = process.argv.slice(2)
const FORCE = argv.includes('--force')
const CHECK_ONLY = argv.includes('--check')

/** Appears only in the inserted step 3.8. */
const MARKER = '第 3.8 步：与 Jensen0925/dsh-doubao-dock 交叉优化'
/** Step 4 is the insertion point; 3.8 must land immediately before it. */
const ANCHOR = '4. 合并（在 .sync-clone 里）'
/** Step 7 sentence that must learn about 3.8. */
const REPORT_ANCHOR = '同功能对比取舍结论（第 3.7 步：逐项写明 保留/采纳/融合 + 理由）'
const REPORT_REPLACEMENT = '同功能对比取舍结论（第 3.7 步：逐项写明 保留/采纳/融合 + 理由）、与 dsh-doubao-dock 的交叉优化结论（第 3.8 步：逐项写明 已更好/采纳/融合/不动 + 理由）'

function loadStep() {
  const text = readFileSync(STEP_FILE, 'utf8').replace(/\r\n/g, '\n')
  if (!text.includes(MARKER)) throw new Error(`${STEP_FILE} does not contain the 3.8 marker`)
  if (!text.endsWith('\n')) throw new Error(`${STEP_FILE} must end with a newline`)
  return text
}

function patch() {
  const doc = JSON.parse(readFileSync(STORE, 'utf8'))
  const entry = doc?.tables?.tasks?.[TASK_ID]
  if (!entry) throw new Error(`task ${TASK_ID} not found in ${STORE}`)
  const prompt = String(entry.record?.prompt ?? '')

  const anchorAt = prompt.indexOf(ANCHOR)
  if (anchorAt < 0) throw new Error('step 4 anchor not found; refusing to rewrite blindly')
  const markerAt = prompt.indexOf(MARKER)
  const stepPresent = markerAt >= 0

  const hasReport = prompt.includes(REPORT_REPLACEMENT)
  const hasReportAnchor = prompt.includes(REPORT_ANCHOR)
  if (!hasReport && !hasReportAnchor) throw new Error('step 7 anchor not found; refusing to rewrite blindly')

  if (stepPresent && hasReport && !FORCE) return { changed: false }

  let next = prompt
  if (!stepPresent || FORCE) {
    const head = stepPresent ? next.slice(0, markerAt) : next.slice(0, anchorAt)
    const tailAt = stepPresent ? next.indexOf(ANCHOR) : anchorAt
    next = head + loadStep() + next.slice(tailAt)
  }
  if (!next.includes(REPORT_REPLACEMENT)) {
    next = next.replace(REPORT_ANCHOR, REPORT_REPLACEMENT)
  }

  entry.record.prompt = next
  const tmp = `${STORE}.tmp`
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  renameSync(tmp, STORE)
  return { changed: true, from: prompt.length, to: next.length, addedStep: !stepPresent, addedReport: !hasReport }
}

function main() {
  const doc = JSON.parse(readFileSync(STORE, 'utf8'))
  const current = String(doc?.tables?.tasks?.[TASK_ID]?.record?.prompt ?? '')
  if (CHECK_ONLY) {
    const stepOk = current.includes(MARKER)
    const reportOk = current.includes(REPORT_REPLACEMENT)
    console.log(`step3.8=${stepOk ? 'PATCHED' : 'MISSING'} step7=${reportOk ? 'PATCHED' : 'MISSING'}`)
    process.exit(stepOk && reportOk ? 0 : 1)
  }
  const result = patch()
  if (!result.changed) {
    console.log('already patched; nothing to do')
    return
  }
  console.log(`patched (${result.from} -> ${result.to} chars, addedStep=${result.addedStep}, addedReport=${result.addedReport})`)
}

try {
  main()
} catch (error) {
  console.error(`[FAIL] ${error?.message ?? error}`)
  process.exit(1)
}
