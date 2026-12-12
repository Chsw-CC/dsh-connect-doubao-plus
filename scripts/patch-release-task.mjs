/**
 * Make the nightly release task publish to npm and wire the marketplace.
 *
 * WHY A SCRIPT AND NOT A ONE-OFF EDIT: `storages/schedule.json` belongs to the
 * running Harness process, which rewrites it from its in-memory copy. Editing the
 * file while that process is alive loses the change at its next flush -- observed
 * directly, the prompt reverted from 6472 to 5077 characters within hours. So the
 * change is expressed as an idempotent patch that can be re-applied any time.
 *
 * Idempotent: it looks for the marker only the new step 6 carries and exits 0
 * without touching the file when present.
 *
 * Usage:
 *   node scripts/patch-release-task.mjs           # apply if needed
 *   node scripts/patch-release-task.mjs --force   # rewrite the step anyway
 *   node scripts/patch-release-task.mjs --check   # exit 1 if the patch is absent
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const STORE = join(homedir(), '.dsh', 'storages', 'schedule.json')
const TASK_ID = 'schedule-e84a876a-cd43-41c1-84c6-d5085d5c6697'

const argv = process.argv.slice(2)
const FORCE = argv.includes('--force')
const CHECK_ONLY = argv.includes('--check')

/** A phrase that appears ONLY in the patched step 6. */
const MARKER = 'npm、GitHub Release、插件市场三件事必须同一次做完'

const NEW_STEP_6 = [
  '6. 发版（仅当本次确有新内容合入）—— npm、GitHub Release、插件市场三件事必须同一次做完：',
  '   - 在 CHANGELOG-FORK.md 顶部增补本次版本，CHANGELOG.md 只跟随上游。package.json version 按语义化版本递增（基于**已发布**版本而不是工作区的旧 version：纯同步为 patch，含 fork 自有功能/修复为 minor）。',
  '     · 先取基线：`npm view dsh-connect-doubao-plus version`。包名已由 chsw 拥有，**必须发 npm**。',
  '     · 版本号必须写进 `package.json` **和** `package-lock.json`（含 `packages[""].version`）；只改前者会让 `npm ci` 装到旧版本。',
  '   - 一键脚本优先：`node scripts/release-and-market.mjs --market-dir <市场仓库路径>`。按序做完 闸门→改版本→commit→tag→push→npm publish→GitHub Release→改市场条目→开 PR，任一步失败即停，不会发出半套版本。',
  '     · 想只做一部分：`--dry-run` 预演、`--skip-market` 只发 npm+Release、`--skip-npm` 只发 Release。',
  '     · 手动等价步骤（脚本不可用时按此顺序）：',
  '       git commit -am "chore(release): vX.Y.Z" → git tag -a vX.Y.Z -m vX.Y.Z → git push origin main --tags',
  '       npm publish --registry=https://registry.npmjs.org/ --access public   （**必须显式带 --registry**，否则会打到 npmmirror 只读镜像并报 ENEEDAUTH）',
  '       gh release create vX.Y.Z -R Chsw-CC/dsh-connect-doubao-plus --title "vX.Y.Z ..." --notes "（本版内容）" <打包出的 .tgz>',
  '   - **市场连接（必做）**：把本次 Release 附件地址写进插件市场条目，让市场发的是刚发布的这一版。',
  '     · 条目文件：awesome-dsh-plugin 仓库的 `data/plugins/Chsw-CC__dsh-connect-doubao-plus.yml`；本仓库的 `awesome-dsh-plugin-submission/Chsw-CC__dsh-connect-doubao-plus.yml` 是它的源，改完两边保持一致。',
  '     · 只改 `tarball:` 一行，指向 https://github.com/Chsw-CC/dsh-connect-doubao-plus/releases/download/vX.Y.Z/dsh-connect-doubao-plus-X.Y.Z.tgz ；description/icon/category 保持评审过的原样。',
  '     · 条目必须从 **upstream/main** 切分支（fork 的 main 落后数百条，直接切会找不到文件、并把别人的删除带回来）：git fetch upstream → git checkout -B market/dsh-connect-doubao-plus-X.Y.Z upstream/main。',
  '     · 推自己的 fork（`Chsw-CC/awesome-dsh-plugin`，推上游会 403），再 `gh pr create -R awesome-dsh-plugin/awesome-dsh-plugin --head Chsw-CC:market/... --base main`；同名分支已有 PR 就复用，不重复开。',
  '     · 开 PR 前跑 `node scripts/validate-submission.mjs` 与 `node scripts/publish-checklist.mjs`，两个都要过。',
  '     · 市场 PR 合入前，条目指向的 Release 必须已存在，否则用户装到 404。PR 合入由上游维护者决定，**不能假定已生效**，报告里要写明 PR 链接与状态。',
  '   - 部署（本地安装）：把构建出的 lib/ 整目录覆盖到 C:\\Users\\c9166\\.dsh\\profiles\\desktop\\node_modules\\dsh-connect-doubao\\lib\\（先删旧 lib 再拷），同时更新该目录的 cordis.patch.yml 与 package.json（name 保持 dsh-connect-doubao 以匹配目录，version 跟随发版），并在已安装目录里 grep 确认新代码标记与 `dsh-connect-doubao-plus` 的 id 存在。',
  '   - Release 附件：`npm pack` 生成的 .tgz（与发布到 npm 的是同一份），上传为 Release 资产；市场条目指向的正是它。',
  '',
].join('\n')

/**
 * Under the running Harness the in-memory copy wins, so a patch can be lost.
 * Retrying is safe and cheap; refusing to write a valid change is not.
 */
function patch() {
  const doc = JSON.parse(readFileSync(STORE, 'utf8'))
  const entry = doc?.tables?.tasks?.[TASK_ID]
  if (!entry) throw new Error(`task ${TASK_ID} not found in ${STORE}`)
  const prompt = String(entry.record?.prompt ?? '')
  if (prompt.includes(MARKER) && !FORCE) return { changed: false, from: prompt.length, to: prompt.length }

  const start = prompt.indexOf('6. 发版')
  const end = prompt.indexOf('7. 报告')
  if (start < 0 || end < 0 || end < start) throw new Error('step 6/7 anchors not found; refusing to rewrite blindly')

  entry.record.prompt = prompt.slice(0, start) + NEW_STEP_6 + prompt.slice(end)
  const tmp = `${STORE}.tmp`
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  renameSync(tmp, STORE)
  return { changed: true, from: prompt.length, to: entry.record.prompt.length }
}

function main() {
  const doc = JSON.parse(readFileSync(STORE, 'utf8'))
  const current = String(doc?.tables?.tasks?.[TASK_ID]?.record?.prompt ?? '')
  const patched = current.includes(MARKER)

  if (CHECK_ONLY) {
    console.log(patched ? 'PATCHED' : 'NOT PATCHED (step 6 still forbids npm publish)')
    process.exit(patched ? 0 : 1)
  }
  const result = patch()
  if (!result.changed) {
    console.log('already patched; nothing to do')
    return
  }
  console.log(`patched step 6 (${result.from} -> ${result.to} chars)`)
}

try {
  main()
} catch (error) {
  console.error(`[FAIL] ${error?.message ?? error}`)
  process.exit(1)
}
