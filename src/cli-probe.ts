#!/usr/bin/env node
/**
 * Doubao smoke probe.
 *
 * Runs one real completion against the Doubao upstream with the Doubao app
 * closed, then reports the reply together with both quota windows.
 *
 *   node lib/cli-probe.js --prompt "hi" --json
 *
 * This sends exactly one inference request. It never retries: a risk-control
 * challenge is reported, not worked around, because retrying an automated call
 * against a slider CAPTCHA makes the challenge stricter.
 *
 * Credentials are read into memory only and are never printed.
 */
import { loadDoubaoCredentials } from './doubao-auth.ts'
import { streamChat, probeAccount, moveConversationToProject, listProjects, ensureProject, DoubaoUpstreamError } from './doubao-upstream.ts'
import { fetchQuota, findWindow, millisUntilReset, formatDuration, quotaAmounts, quotaResetPhrase } from './doubao-quota.ts'
import { DOUBAO_MODELS, findDoubaoModel, findReasoningLevel, isKnownModelId, isTaskModel } from './doubao-catalog.ts'
import { liveModels, refreshDiscovery } from './doubao-discovery.ts'

interface Options {
  prompt: string
  json: boolean
  /** Legacy flag kept so older invocations still parse; superseded by --thinking. */
  deepThink: boolean
  timeoutMs: number
  /** `model_item_key` to request; undefined keeps the app default (自动). */
  modelKey?: string | undefined
  /** Reasoning level id. */
  reasoningLevel?: string | undefined
  /** 豆包「项目」id：本回合新建的会话归档进去。 */
  projectId?: string | undefined
  /** 豆包「项目」名称：按名字查找，找不到就新建。 */
  projectName?: string | undefined
}

function parseArgs(argv: string[]): Options {
  const options: Options = { prompt: 'hi', json: false, deepThink: false, timeoutMs: 120_000 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--prompt' || arg === '-p') options.prompt = argv[++i] ?? options.prompt
    else if (arg === '--json') options.json = true
    else if (arg === '--deep-think') options.deepThink = true
    // --model takes a real model_item_key (seed-lite-7b, 5, 3 or 9).
    else if (arg === '--model' || arg === '-m') options.modelKey = argv[++i] ?? options.modelKey
    else if (arg === '--thinking' || arg === '-t') {
      const value = argv[++i]
      if (value !== 'low' && value !== 'mid' && value !== 'high') {
        throw new Error(`--thinking expects low|mid|high, got "${value}"`)
      }
      options.reasoningLevel = value
    }
    else if (arg === '--project') options.projectId = argv[++i] ?? options.projectId
    else if (arg === '--project-name') options.projectName = argv[++i] ?? options.projectName
    else if (arg === '--timeout') options.timeoutMs = Number(argv[++i]) || options.timeoutMs
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: cli-probe [--prompt <text>] [--model <key>] [--thinking <low|mid|high>]\n' +
        '                 [--project <id>] [--project-name <name>] [--json] [--timeout <ms>]\n\n' +
        '  --project       豆包「项目」id：新会话归档进去（默认读 DSH_DOUBAO_PROJECT_ID）\n' +
        '  --project-name  豆包「项目」名称：按名字查找，找不到就新建（默认读 DSH_DOUBAO_PROJECT_NAME）\n' +
        `  --model      any real model_item_key. Built-in keys:\n` +
        `               ${DOUBAO_MODELS.map((m) => `${m.id} (${m.name})`).join(', ')}\n` +
        `               Third-party keys published by the live menu (person-…, e.g.\n` +
        `               person-deepseek-v4-1-flash-261017) also work; \`doctor\` lists them all.\n` +
        '  --thinking   reasoning effort; default matches the desktop app\n',
      )
      process.exit(0)
    }
  }
  return options
}

function fmt(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2))
  const out = options.json ? (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + '\n') : (v: unknown) => process.stdout.write(fmt(v) + '\n')

  const credentials = loadDoubaoCredentials()
  if (!credentials.ok) {
    out(options.json
      ? { ok: false, stage: 'credentials', error: credentials.reason }
      : `FAIL credentials: ${credentials.reason}`)
    return 2
  }
  // Only counts and names are ever surfaced — never values. The source is the
  // sealed browser session, so there is no profile path to report: printing one
  // here used to imply the cookies came from the desktop app and sent anyone
  // debugging this down the wrong path.
  out(options.json
    ? { event: 'credentials', ok: true, cookieCount: credentials.pairs.size, source: 'browser' }
    : `credentials: ${credentials.pairs.size} cookies in the sealed browser session`)

  const account = await probeAccount(credentials)
  out(options.json ? { event: 'account', ...account } : `account: ${account.ok ? 'signed in' : account.detail}`)
  if (!account.ok) {
    out(options.json ? { ok: false, stage: 'account', error: account.detail } : `FAIL account: ${account.detail}`)
    return 3
  }

  const quota = await fetchQuota({ force: true })
  const describeWindow = (window: ReturnType<typeof findWindow>): string => {
    if (window === undefined) return 'not offered by this plan'
    return `${window.usedPercent}% used, ${quotaResetPhrase(window)}`
  }
  const describeGrant = (window: ReturnType<typeof findWindow>): string => {
    if (window === undefined) return 'none'
    return `${window.label ?? 'bonus'}: ${quotaAmounts(window, ' / ')} used, ${formatDuration(millisUntilReset(window))} to expiry`
  }
  const monthly = findWindow(quota, 'monthly')
  const grant = findWindow(quota, 'incentive')
  out(options.json
    ? {
        event: 'quota',
        plan: quota.plan ?? null,
        planActive: quota.planActive ?? null,
        exhausted: quota.exhausted,
        monthly: monthly
          ? { usedPercent: monthly.usedPercent, remainingPercent: monthly.remainingPercent, resetsIn: formatDuration(millisUntilReset(monthly)) }
          : null,
        grant: grant
          ? {
              label: grant.label ?? null,
              usedPercent: grant.usedPercent,
              usedAmount: grant.usedAmount ?? null,
              totalAmount: grant.totalAmount ?? null,
              resetsIn: formatDuration(millisUntilReset(grant)),
            }
          : null,
        error: quota.error ?? null,
      }
      : [
          `quota: ${quota.plan ?? 'unknown plan'}${quota.planActive === false ? ' (inactive)' : ''}`,
          `  monthly quota : ${describeWindow(monthly)}`,
          `  bonus quota  : ${describeGrant(grant)}`,
        ].join('\n'))

  if (quota.exhausted) {
    out(options.json ? { ok: false, stage: 'quota', error: 'quota exhausted' } : 'FAIL quota exhausted; no request sent')
    return 4
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  // Resolve against the live menu first: a third-party key such as
  // person-deepseek-v4-1-flash-261017 has a published name there. Only a key the
  // static catalog does NOT know needs the menu: refreshing costs one
  // authenticated round-trip, and a built-in key already has its name.
  let live = liveModels()
  if (!isKnownModelId(options.modelKey)) {
    try {
      live = await refreshDiscovery()
    } catch { /* offline: keep the cached/static view */ }
  }
  const requestedModel = findDoubaoModel(options.modelKey, live)
  // 工作模式 is a property of the model, not a preference: the live menu files
  // every third-party model (DeepSeek / GLM / Kimi …) under agent_mode 1 /
  // default_mode "3". Sending it down the ordinary-chat shape is what made an
  // earlier probe answer as 豆包 对话 while claiming to test a 工作 model.
  const taskMode = requestedModel.taskMode === true || isTaskModel(requestedModel.id)
  const requestedLevel = findReasoningLevel(options.reasoningLevel)
  out(options.json
    ? {
        event: 'request',
        model_item_key: requestedModel.id,
        model_name: requestedModel.name,
        reasoning_effort: requestedLevel.level,
        reasoning_level: requestedLevel.id,
        task_mode: taskMode,
        // Only 高 was observed on a real request; the others are the documented
        // 10000+level shape and are NOT confirmed.
        reasoning_verified: requestedLevel.verified,
      }
    : `requesting: model=${requestedModel.id} (${requestedModel.name})  task=${taskMode ? '工作' : '对话'}  thinking=${requestedLevel.name}${requestedLevel.verified ? '' : ' [unverified]'}`)

  try {
    const result = await streamChat(options.prompt, {
      // Spread rather than assign: with exactOptionalPropertyTypes an explicit
      // `undefined` is not the same as omitting the key.
      ...options.modelKey === undefined ? {} : { modelKey: options.modelKey },
      ...taskMode ? { taskMode: true } : {},
      ...options.reasoningLevel === undefined
        ? {}
        : { reasoningLevel: options.reasoningLevel as 'low' | 'mid' | 'high' },
      signal: controller.signal,
      credentials,
      callbacks: {
        onEvent: (event) => {
          if (!options.json) process.stderr.write(`  event ${event}\n`)
        },
      },
    })

    // 「项目」归档：探针新建的会话按 --project / DSH_DOUBAO_PROJECT_ID 移入项目。
    // 先核对项目存在，再发起归档；归档失败只降级为提示，不把一个成功的回合判失败。
    const projectId = (options.projectId ?? process.env.DSH_DOUBAO_PROJECT_ID ?? '').trim()
    const projectName = (options.projectName ?? process.env.DSH_DOUBAO_PROJECT_NAME ?? '').trim()
    let projectRow: { projectId: string; name: string | null; archived: boolean; created?: boolean } | null = null
    if ((projectId !== '' || projectName !== '') && result.conversationId !== undefined) {
      try {
        // id 优先：明确的 id 不做任何猜测；只给名字时才走「查—没有就建」。
        let targetId = projectId
        let targetName: string | null = null
        let created = false
        if (targetId === '') {
          const ensured = await ensureProject(credentials, projectName)
          targetId = ensured.project.projectId
          targetName = ensured.project.name
          created = ensured.created
        } else {
          const projects = await listProjects(credentials)
          const target = projects.find((project) => project.projectId === targetId)
          if (target === undefined) throw new Error(`项目 ${targetId} 不在账号的项目列表中`)
          targetName = target.name
        }
        await moveConversationToProject(credentials, result.conversationId, targetId)
        projectRow = { projectId: targetId, name: targetName, archived: true, created }
      } catch (error) {
        projectRow = { projectId, name: null, archived: false }
        process.stderr.write(`project archive failed: ${(error as Error).message}\n`)
      }
    }

    out(options.json
      ? {
          event: 'completion',
          ok: true,
          prompt: options.prompt,
          requested_model: requestedModel.id,
          // What the server says answered — an opaque internal tag, NOT the
          // model_item_key we asked for.
          reported_model_tag: result.model ?? null,
          reasoning_effort: requestedLevel.level,
          thinking: result.thinking,
          conversationId: result.conversationId ?? null,
          messageId: result.messageId ?? null,
          project: projectRow,
          text: result.text,
        }
      : [
          '',
          '--- completion ---',
          `requested: ${requestedModel.id} (${requestedModel.name})`,
          `server tag: ${result.model ?? 'not reported'}`,
          `thinking : ${result.thinking} (effort ${requestedLevel.level}${requestedLevel.verified ? '' : ', unverified'})`,
          `conversation: ${result.conversationId ?? 'not reported'}`,
          `project  : ${projectRow === null ? '未配置' : `${projectRow.name ?? '?'} (${projectRow.projectId})${projectRow.created === true ? ' 新建' : ''} ${projectRow.archived ? '已归档' : '归档失败'}`}`,
          `reply    : ${result.text}`,
        ].join('\n'))
    return 0
  } catch (error) {
    if (error instanceof DoubaoUpstreamError) {
      out(options.json
        ? { ok: false, stage: 'completion', code: error.code ?? null, rateLimited: error.rateLimited, error: error.message }
        : `FAIL completion${error.code ? ` [${error.code}]` : ''}: ${error.message}`)
      return error.rateLimited ? 5 : 1
    }
    out(options.json
      ? { ok: false, stage: 'completion', error: (error as Error).message }
      : `FAIL completion: ${(error as Error).message}`)
    return 1
  } finally {
    clearTimeout(timer)
  }
}

export { main }

// Windows consoles default to a legacy code page; force UTF-8 so CJK plan
// names and emoji in replies are not mangled.
process.stdout.setDefaultEncoding('utf8')

// Only self-execute when this module is the process entrypoint, so the plugin
// bin can import `main` without running a probe as a side effect.
if (process.argv[1] && /cli-probe\.(js|ts|mjs)$/.test(process.argv[1])) {
  main().then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      process.stderr.write(`probe crashed: ${(error as Error).message}\n`)
      process.exitCode = 1
    },
  )
}