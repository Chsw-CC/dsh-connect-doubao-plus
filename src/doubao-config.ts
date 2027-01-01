/**
 * Persisted settings for the Doubao plugin.
 *
 * The Loader supplies plain fields on older hosts and live references on 0.3.
 * Convert them to a single snapshot per settings update.
 *
 * IMPORTANT: pure value constants/types/readers live in
 * `doubao-config-values.ts` (no host-peer imports) so standalone consumers
 * such as `cli-doctor` and the persisted store can load without
 * `@deepseek-ai/schemastery`. This module holds the schemastery `Config`
 * schema and re-exports the values module for existing importers.
 *
 * @module dsh-connect-doubao-plus/config
 */
import z from '@deepseek-ai/schemastery'
export * from './doubao-config-values.ts'

/**
 * The settings SCHEMA the Loader reads.
 *
 * It MUST be a real schemastery schema: Cordis calls `.validate()` on it while
 * resolving the entry's config, so a plain object literal throws
 * `TypeError: Cannot read properties of undefined (reading 'validate')` and the
 * Loader reports `1 entry did not activate` — the plugin then contributes
 * nothing at all (no provider, no routes), with only that one warning to show
 * for it. Verified against a real DSH 0.2.0-rc.2 host (M5-B).
 *
 * schemastery is a peer dependency resolved from the Harness at runtime and is
 * never bundled (see tsdown.config.ts).
 */
/**
 * Mark one schema field as volatile.
 *
 * This is what makes the field WRITABLE from a settings form at all. The host
 * only surfaces volatile fields (`Forms expose only volatile fields from
 * active, uniquely addressed profile entries`), and its write gate rejects
 * everything else:
 *
 *   Plugin entry "<id>" has no volatile fields
 *
 * — which is exactly why `settings.describe()` listed 33 namespaces and this
 * plugin's was the one missing: the namespace is derived from the marker, not
 * from the Loader entry. The comparison plugin states the failure verbatim:
 * "the scope's `set()` still resolves — so the card would look like it saved
 * and silently revert", which is precisely the symptom that started this hunt.
 *
 * Older hosts can supply a schema without volatile(). Keep the plain field
 * in that case and let the settings merger read either representation.
 */
function asVolatile<S, R>(schema: S & { volatile(): R }) {
  return typeof schema.volatile === 'function' ? schema.volatile() : schema
}

// The schema's `enabledModelIds` default is `[]` (a plain array), while
// `DoubaoSettings` allows `undefined` for "never saved"; `withStoredSettings` is
// what folds the placeholder into that third state.
export const Config = z.object({
  enabledModelIds: asVolatile(z.array(z.string()).default([]))
    .description('Catalog ids offered in the DSH model picker. A new installation starts with the whole catalog.'),
  toolEmulation: asVolatile(z.boolean().default(true))
    .description('使用提示词模拟工具调用（OpenAI tools → doubao-tool 围栏 → tool_calls），让豆包及客户端接入的第三方模型能驱动 Harness 的本地工具。默认开启。'),
  autoCheckin: asVolatile(z.boolean().default(false))
    .description('每天自动领取豆包「每日签到」额度（+200）：按北京时间日界，每天最多一次；失败会在下一轮重试。默认关闭。'),
  profileDir: asVolatile(z.string().default(''))
    .description('豆包客户端 User Data 目录。留空表示自动探测（%LOCALAPPDATA%、%APPDATA%、运行中客户端的 --user-data-dir、全盘扫描）。只有当豆包把数据放在自动探测找不到的位置时才需要填。'),
  projectId: asVolatile(z.string().default(''))
    .description('豆包「项目」id（纯数字）。填写后，插件创建的新会话会直接建在该项目内；留空则不启用。也可用环境变量 DSH_DOUBAO_PROJECT_ID 指定。'),
  projectName: asVolatile(z.string().default(''))
    .description('豆包「项目」名称（如 dsh-connect-doubao-plus）。只填名字时，插件会在账号里按名字查找，找不到就新建，然后把新会话直接建进去；projectId 同时存在时以 id 为准。'),
  imagegenPort: asVolatile(z.number().default(0))
    .description('生图接口的首选本地端口，支持 1024–65535。0 表示自动分配。若端口已被占用，请复制生图设置卡显示的实际地址。'),
  imagegenToken: asVolatile(z.string().default(''))
    .description('开启 POST /v1/images/generations（文生图，豆包「生图」Seedream）并规定调用方必须带的 Bearer（任意非空字符串）。留空 = 该端点完全不开启。这个 token 不会发给豆包（豆包只认桌面客户端的 cookie），它的作用是拦住网络上的页面调用本机这个会消耗你豆包积分的接口。也可用环境变量 DSH_DOUBAO_IMAGEGEN_TOKEN 指定。'),
})
