# doubao-gw — 豆包桌面端私有协议的本地 OpenAI 兼容网关

本机回环（`127.0.0.1:18791`）上的 **OpenAI 兼容 SSE 网关**，主路线是**零签名纯 HTTP**：直连豆包桌面端的 `POST https://www.doubao.com/chat/completion`（工作模式 / 对话模式、模型预设、思考档位），把自有的三行 SSE 事件流收敛成标准 `/v1/chat/completions` + `/v1/models`；带本机管理页、本地 API Key、用量账本、模型路由、账号池和只读额度。

> 上游不是 OpenAI 兼容端点，也不是官方 API。这是对豆包桌面端私有通信形态的逆向复刻。提示词会从本机出网转发到豆包；网关只监听回环地址。
>
> 上一轮误交付的 Trae 网关已停止（文件仍在 `../doubao-trae-gateway`，仅作参考）。本目录是豆包实现。

线协议逆向记录与实测依据见 [WIRE.md](./WIRE.md)。

## 当前运行状态（2026-12-19）

- **网关已在后台运行**：`http://127.0.0.1:18791`（回环），OpenAI 入口 `http://127.0.0.1:18791/v1`。管理页地址/令牌：`python -m doubao_gw.cli admin-token`。
- **登录身份**：已通过官方客户端 DevTools 口读出并写入 `.env` / `data/identity.json`：
  `python -m doubao_gw.identity --launch --port 9333 --save`
  → 读得 **11 个 Cookie**（8 个必需 Cookie 全具备：`sessionid, sessionid_ss, sid_tt, sid_guard, uid_tt, uid_tt_ss, ttwid, passport_csrf_token`，外加 `s_v_web_id, bd_sso_hi3jfd, odin_tt`）、`device_id`、`web_id`、`SamanthaDoubao/2.41.12` 的 UA 与桌面端 query。
- 豆包客户端当前以仅回环的调试口运行：`--remote-debugging-port=9333 --remote-debugging-address=127.0.0.1`（**未加** `--remote-allow-origins=*`，端口仅监听 `127.0.0.1`）。随时可 `python -m doubao_gw.identity --cdp 9333 --save` 刷新凭据；`.env` 变化后网关在下一次请求前热重建身份/账号。
- 模型清单：**22 个**（20 个工作模式 + 2 个对话模式：快速/专家），来自 `brief_list` 实时抓取并落盘 `data/models.json`。
- 凭据刷新方式：`--cdp 9333 --save`（重读客户端）、`--cookie "…" --save`（手工粘贴）、`--from-replay --save`（导入 magpie 桌面快照）。

## 架构

```
本地工具 / SDK / IDE 插件
        │  OpenAI Chat Completions + Authorization: Bearer sk-doubao-…
        ▼
┌────────────────────────────── doubao-gw  (127.0.0.1:18791) ──────────────────────────────┐
│ ① 凭据层  .env / data/identity.json ← python -m doubao_gw.identity --cdp 9333 --save      │
│           （CDP Network.getAllCookies + localStorage device_id/web_id；不读磁盘 Cookies 库）│
│           扫码/手动 cookie 写回 .env → 下一次请求即热重建                                 │
│ ② 模型映射 DoubaoModelPreset：brief_list / Preferences 缓存 / 上一份快照 / 静态兜底          │
│           model_item_key · menu_type · agent_mode · mode_id · reasoning_effort · deep_think  │
│           · model_extra_params；未知模型回退 doubao-fast                                  │
│ ③ 协议适配 主端点 POST /chat/completion（client_meta + content_block 10000/10040 + option   │
│           + ext）；auto 回退旧端点 POST /samantha/chat/completion；无状态压平成一条用户消息   │
│ ④ 传输保真 curl_cffi 0.17.1 impersonate=chrome146 http_version=2；头序/查询序/Cookie 对齐    │
│           桌面客户端；不带 a_bogus / msToken                                              │
│                                                                                           │
│  /v1/models  /v1/chat/completions  /healthz  /admin + /admin/api/*                        │
│  data/config.json · keys.json（SHA-256 摘要）· admin.json · usage.jsonl · models.json       │
│  data/accounts.json（账号池/会话绑定/冷却）· identity.json                                 │
└───────────────────────────────────────────────────────────────────────────────────────────┘
        │  POST https://www.doubao.com/chat/completion?<桌面 query>
        │  Authorization 等价物：Cookie + UA SamanthaDoubao/2.41.12 + Referer chrome://doubao-chat/
        ▼
豆包桌面端云代理（私有线协议）
```

## 快速开始

本机 Python：`C:\Users\c9166\AppData\Local\Programs\Python\Python314\python.exe`（3.14）。依赖：`pip install -r requirements.txt`（仅 `curl_cffi`；未安装时自动退回 stdlib HTTP/1.1，但失去 TLS 指纹）。

```powershell
cd C:\Users\c9166\Documents\deepseek-harness\default-workspace\doubao-gateway

python -m doubao_gw.cli init              # 写 data/config.json、admin.json、第一个本地 Key（只显示一次）
python -m doubao_gw.identity --show       # 查看当前 .env 身份（Cookie 值隐藏）
python -m doubao_gw.identity --launch --port 9333 --save   # 启动豆包客户端并从 DevTools 口读 Cookie/设备号
python -m doubao_gw.cli models            # 实时模型清单（22 个）
python -m doubao_gw.cli smoke             # 直连上游做一次最小对话（默认工作模式 doubao-deepseek-v4.1-flash）
python -m doubao_gw.cli quota             # 只读额度
python -m doubao_gw.gateway               # 启动网关（Ctrl+C 停止；scripts\start.cmd 亦可）
python scripts/live_check.py --model doubao-expert   # 对运行中的网关做真实流式自检
```

### 接客户端

- Base URL：`http://127.0.0.1:18791/v1`
- API Key：`sk-doubao-…`（管理页“密钥”页生成，或 `python -m doubao_gw.cli keys create my-tool`）

```powershell
curl.exe http://127.0.0.1:18791/v1/chat/completions ^
  -H "Authorization: Bearer sk-doubao-…" ^
  -H "Content-Type: application/json" ^
  -d "{\"model\":\"doubao-deepseek-v4.1-flash\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"用一句话介绍你自己\"}]}"
```

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/healthz` | 无需鉴权：版本、运行时长、脱敏身份摘要、模型清单摘要、账号数 |
| GET | `/v1/models` | 需要 `models:read`。返回 22 个豆包预设 + 别名条目（`alias:true, root:<id>`） |
| GET | `/v1/models/{id}` | 单个模型 |
| POST | `/v1/chat/completions` | 需要 `chat:write`。支持 `stream`、`stream_options.include_usage`、`messages`（文本多轮自动压平）、`reasoning_effort`/`reasoningEffort`（low/medium/high/xhigh/max/数字/中文档位）、`n=1`、`x-session-id` 会话绑定；`temperature`/`stop` 接受但不转发（豆包端点无需） |
| GET | `/admin` | 管理页（概览 / 密钥 / 模型与路由 / 账号与额度 / 用量 / 接入说明） |
| GET | `/admin/api/overview` | 概览（身份、上游、传输、目录、账号、用量） |
| GET/POST | `/admin/api/keys` | 列出 / 新建本地 Key（明文只返回一次） |
| DELETE | `/admin/api/keys/{id}` | 吊销 Key |
| GET/PUT | `/admin/api/routing` | 读取 / 修改路由（写回 `data/config.json` 并热生效） |
| GET/POST | `/admin/api/models[/refresh]` | 查看 / 立即刷新上游模型清单（失败保留旧清单，返回 502 但不清空） |
| GET/POST/DELETE | `/admin/api/accounts…` | 账号池快照；`sync` 重读 `.env`；`quota` 只读额度；`{id}/reset` 解除冷却；`DELETE {id}` 移除 |
| GET | `/admin/api/usage` | 用量聚合：totals / by_model / by_key / by_day / recent |

错误结构：`{"error":{"message","type","code","param"?,"upstream"?}}`。

## 模型映射与路由

- 22 个模型 → 网关 id `doubao-<slug>`：`doubao-auto`、`doubao-2.2-turbo`、`doubao-deepseek-v4.1-flash`、`doubao-2.1-lite`、`doubao-2.1-pro`、`doubao-kimi-k3.1-pro-fast`、`doubao-kimi-k3.1-pro`、`doubao-qwen-4-max`、`doubao-glm-5.4`、`doubao-deepseek-v4-pro`、`doubao-kimi-k3`、`doubao-glm-5.3`、`doubao-glm-5.3-flash`、`doubao-qwen-3.8-max`、`doubao-qwen-3.8-flash`、`doubao-minimax-m4`、`doubao-minimax-m4-fast`、`doubao-mimo-v2.6-pro`、`doubao-mimo-v2.6-flash`、`doubao-step-5`（以上工作模式 `agent_mode=1 / mode_id=3 / menu_type=need_deep_think`），以及对话模式 `doubao-fast`（快速，key `0`）、`doubao-expert`（专家，key `3`）。
- 请求模型可按网关 id、豆包原始 `model_item_key`、显示名（如 `GLM 5.4`、忽略大小写/空格）或 `routing.aliases` 匹配。
- **未知模型回退 `doubao-fast`**（`routing.unknown_model_fallback`）。
- `routing.aliases` 默认：`gpt-4o → doubao-deepseek-v4.1-flash`、`gpt-4o-mini → doubao-2.2-turbo`、`claude-sonnet-4 → doubao-glm-5.4`、`doubao → doubao-auto`；目标不存在/被禁用的别名不列出。
- `routing.disabled_models` 禁用的模型在 `/v1/models` 与别名中隐藏，直呼返回 404 `model_disabled`。
- **reasoning_effort**：`low/light/低→3`、`medium/mid/中→4`、`high/高→5`、`xhigh/extra_high/极高→6`、`max/最高→7`、`auto/自动→8`、数字原样；不在该模型声明档位内 → 取最近档位（平局取高）；`"none"/"off"/"disabled"` → 关闭深度思考；省略 → 用模型默认档（工作模式默认高/5；自动与 2.1 Lite 默认 8）。
- 工作模式默认 `need_deep_think=10001`；对话模式默认 `0`，显式给 `reasoning_effort` 时 `3`（打开 10040 思考块）。
- `model_extra_params`：工作模式 `{input_token_limit:"256k"}`；`seed-lite-7b` 另加 `reasoning_effort:"low|mid|high|xhigh|max"`。

## 响应映射契约（已按 12 月规格固化并测试）

- 每个上游增量 → 一个 `chat.completion.chunk`（`choices[0].delta`）。
- **首个带内容的 chunk 带 `role:"assistant"`**；不单独发空 role 帧。
- 思考增量 → `delta.reasoning_content`；正文 → `delta.content`；占位标题（正在思考/已思考）不输出。
- 结束 chunk：`delta: {}` + `finish_reason: "stop"`（上游 `length` 类 → `"length"`）。
- `stream_options.include_usage=true` 且上游给出 usage 时：在结束 chunk **之后**追加 `choices: []` + `usage`；否则不追加。
- 最后 `data: [DONE]`。
- 从不输出空的 `tool_calls: []`。
- 非流式：聚合所有增量成一个 `chat.completion`；**usage 仅在上游给出时返回**（实测豆包当前三类响应都不带 token usage，因此省略，不伪造 0）。
- 错误：开始 SSE 之前发现的上游错误以对应 HTTP 状态返回 JSON（403/429/400/502/504）；已经开始 SSE 后出错则写一条 `data: {"error":{…}}` 再 `[DONE]`。

## 回退纪律

`upstream.fallback_mode="auto"`（默认）：

| 情况 | 回退旧端点 `/samantha/chat/completion`？ |
| --- | --- |
| 主端点 HTTP 404 | ✅ |
| 主端点 200 但非 `text/event-stream`（JSON/HTML） | ✅ |
| 网络/传输错误（连接被重置/失败） | ✅ |
| 协议错误（无有效帧/无回答帧的空流） | ✅ |
| 风控 `710022xxx` | ❌ 直接返回 |
| 鉴权 401 / `710012xxx` | ❌ 直接返回 |
| 参数 400/422 / `710020xxx` | ❌ 直接返回 |
| 内容审核 | ❌ 直接返回 |
| 带附件（图片）请求 | ❌ 永不回退（本实现更直接：400 拒绝） |

旧端点请求体为 `messages[{content_type:2001, content:'{"text":…}'}] + completion_option{…, deep_think:bool}`（实测 200）；它没有 `model_item_key / mode_id / reasoning_effort`，回退会丢模型选择与思考语义，账本记 `fallback:"legacy"`。

## 账号池与额度

- 账号池 `data/accounts.json`：`.env` 身份自动登记为主账号；`python -m doubao_gw.accounts add --label X --cookie "…"` 加号；`list` / `remove` / `reset-cooldown` / `quota`。
- 选择：`round_robin`（默认）或 `first`；带 `x-session-id` 时**粘性**：首次请求把 session 绑定到所选账号（`bindings`），之后固定；若绑定账号在冷却 → 返回 **409 `session_account_conflict`**，不切号。
- 失败分级冷却：`auth` 失效 **12 小时**、`verify` 滑块验证 **30 分钟**、`rate_limit` 限流 **3 分钟**；只有这三类冷却并（无会话绑定时）尝试下一个可用账号；**网络错误、协议错误、5xx 不换号、不冷却**。
- 所有账号冷却时返回 429 `all_accounts_cooling` + `Retry-After`。
- 额度只读 `POST /alice/commerce/sale/subscription/quota/summary/`：`quota_remaining_amount` 与 `quota_blance_usage[].total_amount/used_amount` 去千分位后解析；**缺失/空 → `None`，管理页显示 `—`，绝不写成 0**。本机实测当前：套餐 9,000 / 已用 8,557 / 剩余 443；赠送 7,200 / 已用 5,526 / 剩余 1,674；可用合计 2,117。

## 安全与边界

- 只监听回环（`127.0.0.1` / `::1` / `localhost`；配置成其它地址会拒绝启动）；CDP 也只绑 `127.0.0.1`，且不传 `--remote-allow-origins=*`。
- `.env`、`data/identity.json`、`data/accounts.json` 含登录 Cookie（本机明文，建议保持目录私有，已 `.gitignore`）；`data/keys.json` 只存 SHA-256 摘要；`data/admin.json` 是管理令牌。
- 日志只记模型、token、耗时、错误码，不记提示词/回复正文；`/healthz` 与日志凭据脱敏。
- 不读取 Chromium 磁盘 Cookies 库（运行期独占 + App-Bound Encryption v20），只从客户端 DevTools 口读取。

## 已知边界（本版未实现）

- **附件/图片输入**：主端点 `10052` 附件块 + 上传链路（`prepare_upload → ApplyImageUpload(SigV4) → TOS → CommitImageUpload(SigV4) → pre_handle`）未接；带 `image_url` 的请求返回 400 `attachments_not_supported` 且不回退。
- **辅路线（BrowserOnly / 纯算签名）**：网页端多模态（图片/视频/音乐生成）与自动签到（纯算签名 + 真浏览器兜底）未实现；签到端点需要页面签名（`CHECKIN_SEALED`），本网关未接。
- **OpenAI `tools` 模拟**：未启用（`routing.tool_emulation` 预留开关但未接 `<tool_call>` 解析）；请求带 `tools` 会被忽略，不产生 `tool_calls`。
- 工作模式上游在响应前约 55–60 秒才回响应头（实测），网关读超时已按 240 s 起；客户端需耐心等待首字。
- 豆包当前实测响应不带 token usage，因此 `/admin/api/usage` 里 token 统计为 0（不伪造）；请求数/错误/首字/耗时/回退仍照常统计。
- `temperature` / `stop` / `max_tokens` 等采样参数被接受但不转发（豆包该线协议不含这些字段）。

## 验证

```powershell
python -m unittest tests.test_protocol tests.test_e2e -v   # 离线：18 + 24 = 42 项
python scripts/live_check.py --model doubao-expert           # 对运行中的网关真实流式请求（临时 Key，用后吊销）
python -m doubao_gw.cli smoke --model doubao-deepseek-v4.1-flash  # 直连上游工作模式（约 60s 响应头）
```

本次构建本机实际结果：

- 离线测试：**42 passed / 0 failed**。覆盖：模型菜单解析/预设字段、未知模型回退、effort 映射、工作请求体三处 `model_item_key` 与 `agent_mode/mode_id`、无状态压平、SSE 首帧 role、结束帧、usage 帧顺序、不输出空 tool_calls、CHUNK_DELTA/思考累积去重、回退矩阵（404/非 SSE/网络断连/空流→旧端点；400/风控/鉴权/附件→不回退）、账号轮转/冷却/409 会话冲突、额度千分位与缺失显示 `—`、管理 API、JSONL 账本落盘、回环配置约束。
- 线上：`brief_list` 200 → 22 模型；`Preferences` 缓存同样解析出 22 项；`--launch --port 9333 --save` 从客户端 CDP 读出 11 Cookie + device_id/web_id；用该身份 `smoke --model doubao-expert` 返回 `CDP_OK`、工作模式 `deepseek-v4.1-flash` 返回 `PONG`/`PONG2`；经网关 HTTP：`doubao-expert` → `CDP_GATEWAY_OK`、`doubao-deepseek-v4.1-flash` → `WORK_OK`（2 chunk、首帧 role、finish stop、`[DONE]`）；`cli quota` → 可用 2,117，分桶正确；`fallback` 旧端点原始探测 200（`event_type` 2001 流）。
- 说明：本次实测中豆包对 `doubao-expert`/`doubao-deepseek-v4.1-flash` 均未下发可见思考文本（仅 `正在思考` 占位），所以 live 检查 `reasoning_chars=0`；思考增量解析链路由离线测试（fake 流）覆盖。

## 目录结构

```
doubao-gateway/
├─ doubao_gw/
│  ├─ identity.py     凭据层：CDP(最小 WebSocket)/replay/cookie → .env + identity.json；摘要；热重载指纹
│  ├─ models.py       模型发现（brief_list / Preferences / 缓存 / 静态）；DoubaoModelPreset；resolve
│  ├─ protocol.py     头与查询串；主/旧请求体；MainStreamDecoder / LegacyStreamDecoder / BlockCollector；错误分级；回退判定
│  ├─ transport.py    curl_cffi（impersonate + HTTP/2）与 stdlib 回退；流式读取
│  ├─ accounts.py     账号池、会话绑定、分级冷却、只读额度抓取与解析
│  ├─ gateway.py      回环 HTTP 服务、OpenAI 路由、SSE 写出、管理 API
│  ├─ admin.py        管理页（内联 HTML/CSS/JS，无外部资源）
│  ├─ keys.py         API Key（摘要存储）与管理令牌
│  ├─ usage.py        usage.jsonl 账本与聚合
│  ├─ config.py       默认配置、校验、回环约束、.env 读写
│  └─ cli.py          init / status / keys / models / smoke / quota / admin-token
├─ scripts/
│  ├─ live_check.py   对运行中网关的真实流式自检
│  ├─ start.cmd / start.ps1
├─ tests/
│  ├─ fake_doubao.py  假豆包上游（主端点 + 旧端点 + 菜单 + 额度 + 错误注入）
│  ├─ test_protocol.py 18 项
│  └─ test_e2e.py      24 项
├─ WIRE.md            豆包私有线协议逆向记录（含实测）
├─ README.md
├─ pyproject.toml / requirements.txt
├─ .env               本机登录身份（Cookie，勿提交）
└─ data/              运行时状态（config/keys/admin/usage/models/accounts/identity）
```

## 回滚与重置

- 停止网关：当前后台运行中，关掉其终端/进程即可；豆包客户端若不再需要调试口，正常退出即可。
- 重置网关状态：停网关后删除 `data/` 与 `.env`，再 `python -m doubao_gw.cli init`；重新登录身份 `python -m doubao_gw.identity --cdp 9333 --save`。
- 吊销本地访问：管理页“密钥”页吊销对应 Key（立即 401）。
- 恢复 magpie 快照身份：`python -m doubao_gw.identity --from-replay --save`。

---

## ACP 传输（2026-12-23）：零 Cookie 风控暴露面

网关默认改走**字节官方豆包 CLI**（`@bytedance/doubao-cli`）的 `doubao acp serve` 本地 Agent（JSON-RPC over stdio）。对话请求不再携带网页 Cookie / 设备指纹 / `SamanthaDoubao` UA——这些是 `710022004` 风控的主要触发条件。CLI 登录独立（`doubao login` 扫码一次），会话与工具执行全在 CLI 侧。

```
OpenAI 客户端 → doubao-gw (127.0.0.1:18891)
                 ├─ transport=acp（默认）→ doubao acp serve（本地官方 CLI，零 Cookie HTTP）
                 │    └─ 工具（读/写/命令）在 CLI 内本机执行，cwd 取请求头
                 └─ transport=http（回退）→ www.doubao.com/chat/completion（原反代路径）
                      └─ 仅用于：imageGen / 附件 / 额度 / 签到 / ACP 不可用时
```

- **1M 上下文**：`/v1/models` 输出 `context_window` 与 `one_million` 字段；HTTP 路径按预设发 `model_config.memory_profile_key: "1m"`；ACP 路径上下文由 CLI 自管
- **跨请求记忆**：ACP 会话按 `工作目录|模型` 持久化（`data/acp-sessions.json`），重启后经 `session/load` 复活
- **热切换**：`POST /admin/api/transport {"mode":"http"|"acp"|"auto"}`；`GET /healthz` 查看 `transport` 摘要
- **安装 CLI**：`npm i -g @bytedance/doubao-cli && doubao login`（ACP 与网页 Cookie 是两套登录）
- 详细协议与实测数据见 [WIRE.md](./WIRE.md) 第 7 节
