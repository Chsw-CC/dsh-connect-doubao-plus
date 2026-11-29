/**
 * 项目归档：按名字解析、缺则新建，以及「写错字段」这条历史 bug 的回归。
 *
 * 这一层全是副作用（服务端建项目、移会话），出错时最容易被忽略：归档失败
 * 只让会话散在「最近」里，聊天本身照常成功。所以这里用 stub fetch 把请求形状
 * 钉住，避免线上再靠人肉看侧栏。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createProject,
  deleteProject,
  ensureProject,
  listProjects,
  type DoubaoCredentials,
} from '../src/doubao-upstream.ts'
import { readStoredSettings, writeStoredSetting } from '../src/doubao-store.ts'

const credentials: DoubaoCredentials = {
  ok: true,
  header: 'sessionid=test; ttwid=test; msToken=test',
  pairs: new Map([['sessionid', 'test'], ['ttwid', 'test'], ['msToken', 'test']]),
}

/** One `/im/*` reply in the envelope the live endpoints use. */
function reply(cmd: number, downlink: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ cmd, downlink_body: downlink, status_code: 0, status_desc: 'OK' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

interface Call {
  url: string
  body: { cmd?: number; uplink_body?: Record<string, unknown> }
}

let calls: Call[] = []

function stubFetch(handler: (call: Call) => Response): void {
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: unknown }) => {
    const call: Call = {
      url: String(input),
      body: JSON.parse(String(init?.body ?? '{}')) as Call['body'],
    }
    calls.push(call)
    return handler(call)
  })
}

beforeEach(() => {
  calls = []
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('listProjects', () => {
  it('drops tombstones returned by include_invisible_projects', () => {
    stubFetch(() => reply(4605, {
      list_projects_downlink_body: {
        projects: [
          { project_id: '38437326922973186', name: 'dsh-connect-doubao-plus', conversation_count: '0', status: 1 },
          // 删掉的项目会在列表里留一段时间：name 为空、status 0。
          { project_id: '38437341717671938', name: '', conversation_count: '0', status: 0 },
        ],
      },
    }))
    return listProjects(credentials).then((projects) => {
      expect(projects).toEqual([{ projectId: '38437326922973186', name: 'dsh-connect-doubao-plus', conversationCount: 0 }])
    })
  })
})

describe('ensureProject', () => {
  it('adopts an existing project by exact name without creating one', async () => {
    stubFetch(() => reply(4605, {
      list_projects_downlink_body: {
        projects: [{ project_id: '38437326922973186', name: 'dsh-connect-doubao-plus', conversation_count: '3', status: 1 }],
      },
    }))
    const ensured = await ensureProject(credentials, 'dsh-connect-doubao-plus')
    expect(ensured.created).toBe(false)
    expect(ensured.project.projectId).toBe('38437326922973186')
    expect(calls.map((call) => call.body.cmd)).toEqual([4605])
  })

  it('creates the project when the name is absent, then returns the new id', async () => {
    stubFetch((call) => {
      if (call.body.cmd === 4605) {
        return reply(4605, { list_projects_downlink_body: { projects: [] } })
      }
      return reply(4600, {
        create_project_downlink_body: {
          project: { project_id: '38437399999999999', name: 'fresh', conversation_count: '0', status: 1 },
        },
      })
    })
    const ensured = await ensureProject(credentials, 'fresh')
    expect(ensured.created).toBe(true)
    expect(ensured.project.projectId).toBe('38437399999999999')
    // 建项目必须带名字，且 uplink key 与线上一致（改动它会 712012002 / 无响应）。
    const create = calls.find((call) => call.body.cmd === 4600)
    expect(create?.body.uplink_body).toEqual({ create_project_uplink_body: { name: 'fresh' } })
  })
})

describe('createProject / deleteProject', () => {
  it('refuses an empty name before touching the network', async () => {
    stubFetch(() => reply(4600, {}))
    await expect(createProject(credentials, '  ')).rejects.toThrow('项目名不能为空')
    expect(calls).toHaveLength(0)
  })

  it('throws when the server created nothing', async () => {
    stubFetch(() => reply(4600, { create_project_downlink_body: {} }))
    await expect(createProject(credentials, 'x')).rejects.toThrow('没有返回 project_id')
  })

  it('only treats success:true as a deleted project', async () => {
    stubFetch(() => reply(4602, { delete_project_downlink_body: { success: false } }))
    await expect(deleteProject(credentials, '38437341717671938')).rejects.toThrow('拒绝删除')
  })
})

describe('settings: project fields', () => {
  let dir = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dsh-project-settings-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('writes projectId into projectId, not profileDir', () => {
    // 回归：早前 projectId 落进了 else 分支，把 profileDir 覆盖成项目 id。
    const file = join(dir, 'settings.json')
    writeStoredSetting('projectId', '38437326922973186', file)
    const stored = readStoredSettings(file)
    expect(stored.projectId).toBe('38437326922973186')
    expect(stored.profileDir).toBeUndefined()
  })

  it('rejects a project id that is not numeric', () => {
    const file = join(dir, 'settings.json')
    expect(() => { writeStoredSetting('projectId', 'dsh-connect-doubao-plus', file) }).toThrow('numeric project id')
  })

  it('clears projectId on an empty string', () => {
    const file = join(dir, 'settings.json')
    writeStoredSetting('projectId', '38437326922973186', file)
    writeStoredSetting('projectId', '', file)
    expect(readStoredSettings(file).projectId).toBeUndefined()
  })

  it('round-trips the project name', () => {
    const file = join(dir, 'settings.json')
    writeStoredSetting('projectName', ' dsh-connect-doubao-plus ', file)
    expect(readStoredSettings(file).projectName).toBe('dsh-connect-doubao-plus')
    writeStoredSetting('projectName', '', file)
    expect(readStoredSettings(file).projectName).toBeUndefined()
  })
})

describe('buildChatBody 的项目绑定', () => {
  it('把 project_id 写进建会话的两处字段，并按工作任务形态发出', async () => {
    const { buildChatBody } = await import('../src/doubao-upstream.ts')
    const body = buildChatBody('hi', {
      modelKey: 'person-deepseek-v4-1-flash-261017',
      taskMode: true,
      project: { projectId: '38437326922973186', projectName: 'dsh-connect-doubao-plus' },
    }) as {
      option: {
        agent_mode: number
        conversation_init_option: { project_id?: string; need_ack_conversation?: boolean }
        conversation_init_ext: { mode_id: string }
        general_task_param: { project_id?: string; task_input_json?: string }
      }
      ext: { conversation_init_option: string; general_task_param: string }
    }
    expect(body.option.agent_mode).toBe(1)
    expect(body.option.conversation_init_ext.mode_id).toBe('3')
    expect(body.option.conversation_init_option).toEqual({
      project_id: '38437326922973186',
      need_ack_conversation: true,
    })
    expect(JSON.parse(body.ext.conversation_init_option)).toEqual({
      project_id: '38437326922973186',
      need_ack_conversation: true,
    })
    expect(body.option.general_task_param.project_id).toBe('38437326922973186')
    const taskInput = JSON.parse(body.option.general_task_param.task_input_json ?? '{}') as {
      project_context?: { project_id?: string; project_name?: string; projectUserRole?: string }
    }
    expect(taskInput.project_context).toMatchObject({
      project_id: '38437326922973186',
      project_name: 'dsh-connect-doubao-plus',
      projectUserRole: 'owner',
    })
    expect(JSON.parse(body.ext.general_task_param).project_id).toBe('38437326922973186')
  })

  it('续聊不带项目字段：项目只决定会话出生地', async () => {
    const { buildChatBody } = await import('../src/doubao-upstream.ts')
    const body = buildChatBody('hi', {
      modelKey: 'person-deepseek-v4-1-flash-261017',
      taskMode: true,
      conversationId: '38457322720226050',
      continueConversation: true,
      project: { projectId: '38437326922973186' },
    }) as { option: { conversation_init_option: Record<string, unknown> } }
    expect(body.option.conversation_init_option.project_id).toBeUndefined()
  })
})
