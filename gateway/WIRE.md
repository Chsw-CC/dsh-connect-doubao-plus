# 豆包桌面端私有线协议逆向记录（2026-12-19 实测）

> 本文件记录 `doubao_gw` 复刻的上游形态：`https://www.doubao.com/chat/completion` 主端点（工作/对话模式、模型预设、思考）与 `https://www.samantha…` 旧回退端点 `/samantha/chat/completion`。上游不是 OpenAI 兼容端点，也不是官方 API。

## 0. 证据来源与实测

| 来源 | 说明 |
| --- | --- |
| `repo-main`（`dsh-connect-doubao-plus@0.21.5`，本机 workspace） | 纯 HTTP 豆包实现：`doubao-upstream.ts`（headers/query、`buildChatBody`、`buildGeneralTaskParam`、`collectBlocks`、SSE 事件表、错误码）、`doubao-discovery.ts`（Preferences 缓存 + `brief_list` 模型发现）、`doubao-catalog.ts`（档位与 `agent_mode`/`mode_id` 语义） |
| magpie `opencode-doubao-work-auth@0.1.29` + `%LOCALAPPDATA%/magpie-doubao-work/replay.json` | 桌面端真实请求快照（UA、query、cookie）；插件用 CDP 驱动客户端 |
| `repo-main/src/doubao-checkin.ts` | 签到端点 `/alice/ug/campaign/landing/checkin`（需要页面签名 `CHECKIN_SEALED=true`，本网关未实现） |
| 本机线上探测（2026-12-19） | 见下 |

### 线上实测记录（本机登录态）

1. **模型菜单**：`POST https://www.doubao.com/alice/slot/action_bar_v3/brief_list?<桌面 query>`，body `{"language_code":"zh","bot_id":"7338286299411103781"}` → **200**，159 KB JSON；`data.entry_list[0]`（`action_bar_key=coco_deep_thinking`）`active_switch_conf.menu_conf_v2.model_list.item_list` 共 **22** 个模型：**20 个工作模式**（`default_mode:"3"`：自动、豆包 2.2 Turbo、DeepSeek V4.1 Flash、豆包 2.1 Lite/Pro、Kimi K3.1 Pro / 高速、Kimi K3、Qwen 4 Max、Qwen 3.8 Max/Flash、GLM 5.4/5.3/5.3 Flash、DeepSeek V4 Pro、MiniMax M4 / 高速、MiMo V2.6 Pro/Flash、Step 5）+ **2 个对话模式**（`default_mode:"1"`：快速 `model_item_key="0"`、专家 `"3"`）。
2. **桌面 Preferences 缓存**：`%LOCALAPPDATA%\Doubao\User Data\Default\Preferences` → `saman.local_storage_for_web["frontend-request-cache"]` → `_DesktopActionBarBriefListRequestCacheDataV1` → `data.modeSelectData.menuConfV2.model_list.item_list` 同样得到 22 个模型（本机已解析验证）。
3. **工作模式对话**：
   - `DeepSeek V4.1 Flash`、`GLM 5.4`：`POST /chat/completion?<query>` → 200 `text/event-stream`，**响应头在约 55–60 秒后才返回**，随后 SSE 帧集中到达（约 1 秒内）；`GLM 5.4` 返回 `PONG`，`DeepSeek V4.1 Flash` 返回 `PONG2`，均 `SSE_REPLY_END end_type=1`。思考块只出现 `block_type:10040` 外壳与 `text_block.summary:"正在思考"` 占位，无实际推理文本（模型侧未下发）。
   - SSE 帧形如：`id:6\nevent:STREAM_CHUNK\ndata:{"patch_op":[{"patch_object":1,"patch_type":1,"patch_value":{"content_block":[...]}}]}\n\n`，并夹杂 `SSE_HEARTBEAT`、`STREAM_TIMEOUT_CONTROL`、`SSE_ACK`、`FULL_MSG_NOTIFY`、`STREAM_MSG_NOTIFY`、`SSE_REPLY_END`（end_type 1/2/3）。
4. **对话模式（快速/专家）**：`POST /chat/completion` 头部 **178 ms** 返回；`output` 文本先由 `STREAM_MSG_NOTIFY` 给出开头（如 `"P"`），后续 `STREAM_CHUNK` 追加（如 `"ONG"`），`FULL_MSG_NOTIFY` 是用户自己的消息（不能当回答）。`专家` + `reasoning_effort=high` 实测 3.4 s 返回 `PONG`。
5. **旧端点**：`POST /samantha/chat/completion?<query>`，body `messages:[{content_type:2001,content:"{\"text\":\"…\"}"}] + completion_option{...}` → **200**，头部约 0.6 s；`data: {"event_type":2002,...}`（ack）、`2010`（意图）、`2001`（`message` 增量，`is_delta:true`，`is_finish:true` 收尾）、`2003`（结束）。约 3.3 s 完成。
6. **额度**：`POST /alice/commerce/sale/subscription/quota/summary/?<query>`，body `{}` → 200 JSON：
   `data.quota_remaining_amount = "1,917"`（后随每日赠送变为 `"2,117"`），`data.quota_blance_usage = [{title:"套餐", total_amount:"9,000", used_amount:"8,557", used_percent:95}, {title:"赠送", total_amount:"7,200", used_amount:"5,526", used_percent:76}]`。
7. **客户端 CDP**：官方 `Doubao.exe` 加 `--remote-debugging-port=9333 --remote-debugging-address=127.0.0.1`（不加 `--remote-allow-origins=*`）启动；`/json/version` 显示 `Chrome/147.0.7727.149`。页面目标包括 `doubao://doubao-launcher/chat?viewId=101`、`doubao://doubao-chat/chat/<id>`、`https://www.doubao.com/drive-iframe/...`。`Network.getAllCookies` 取到 doubao.com 域 cookies：必需 8 个（`sessionid, sessionid_ss, sid_tt, sid_guard, uid_tt, uid_tt_ss, ttwid, passport_csrf_token`）全具备，另含 `s_v_web_id, bd_sso_hi3jfd, odin_tt`（以及 `LARK_* / d_ticket` 等非必需项，网关只保留必需+可选共 11 个）。`localStorage` 的 `samantha-web-agent-connector-list-store` 内嵌 `client_device_info.deviceId` = `318234001179468`，`samantha_web_web_id.web_id` = 19 位数字；`navigator.userAgent` 带 `SamanthaDoubao/2.41.12`。**用 CDP 读出的这组 cookie + 设备号直连 `/chat/completion` 实测 200**（`CDP_OK`）。
8. **磁盘 Cookies 库**：Chromium 运行期独占 + App-Bound Encryption v20，不读取；只走 DevTools。

## 1. 身份与传输

**桌面端身份（当前 .env）**：

- `User-Agent`: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/<pc_version>`（必须带 `SamanthaDoubao/<version>`）
- `Referer`: `chrome://doubao-chat/`（必须是该 scheme，不是 https URL）
- `sec-ch-ua`: `"Chromium";v="147", "Not.A/Brand";v="8"`；`sec-ch-ua-mobile: ?0`；`sec-ch-ua-platform: "Windows"`；`sec-fetch-dest: empty`、`mode: cors`、`site: same-origin`；`agw-js-conv: str`；`x-flow-trace: <32hex>-<32hex>-01`；`last-event-id: undefined`
- `cookie`: 见上；desktop 仅 `sessionid` 实测也可用，CDP 读到的完整集合更稳
- `content-type: application/json`；`accept: */*`
- **不带** `a_bogus`、`msToken`（服务端不要求）

**query 参数**（顺序固定、每次请求替换 `web_tab_id`）：

`version_code=20800&language=zh&device_platform=web&doubao_device_platform=desktop&aid=582478&os=windows&real_aid=582478&pkg_type=release_version&device_id=<19位>&pc_version=<2.41.12>&doubao_pc_version=<2.41.12>&web_id=<19位>&tea_uuid=<device_id>&region=CN&sys_region=CN&samantha_web=1&web_platform=desktop&use-olympus-account=1&runtime=web&runtime_version=3.50.4&client_platform=pc_client&chromium_version=147.0.7727.149&channel=win&fp=verify_<device_id>&web_tab_id=<uuid>&device_access_capabilities=2&include_self=true&aggregate_by_pc_uuid=true&device_classes=1&device_classes=2&device_classes=3`

**传输层**：`curl_cffi` 0.17.1，`impersonate="chrome146"`、`http_version=2`，头部按上述顺序以 list 传入；未安装 curl_cffi 时退回 stdlib `http.client`（HTTP/1.1，同头部）。

## 2. 模型预设（DoubaoModelPreset）

模型发现优先级：HTTP `brief_list` → 桌面 `Preferences` 缓存 → `data/models.json` 上一份快照 → 内置静态兜底。**任何刷新失败都保留上一份，绝不清空**。

菜单项字段 → 预设字段：

| 预设字段 | 来源 / 规则 |
| --- | --- |
| `id` | `doubao-<slug(name)>`（已知中文/英文名映射到稳定 slug，如 `doubao-glm-5.4`、`doubao-deepseek-v4.1-flash`、`doubao-fast`、`doubao-expert`） |
| `name` | 菜单 `name` |
| `model_item_key` | 菜单 `model_item_key`（写入请求三处；网关 id 与它解耦） |
| `mode_id` / `agent_mode` | `default_mode=="3"` → `mode_id="3"`, `agent_mode=1`（工作任务）；否则 `"1"` / `2`（聊天） |
| `menu_type` | 工作模式 `need_deep_think`；对话模式 `use_deep_think` |
| `reasoning_effort`（默认档位） | `reasoning_effort_config.default_level`（如 5；自动/2.1 Lite 为 8=自动） |
| `reasoning_options` | `reasoning_effort_config.option_list[{level,name}]`（逐模型不同：GLM 5.4 为 3/5/7，DeepSeek 为 3/4/5/6/7，Qwen 4 Max 为 3/5/6…） |
| `deep_think` | 工作模式默认 `true`（线上实测 `need_deep_think=10001`）；对话模式默认 `false`；对话模式显式要求 `reasoning_effort` 时置 `true`（`need_deep_think=3`） |
| `model_extra_params` | 工作模式 `{input_token_limit:"256k"}`；`seed-lite-7b` 另加 `reasoning_effort:"low|mid|high|xhigh|max"` |
| `menu_extra_params` / `rate` / `tag_list` | 菜单原值（`memory_profile`、`total_window_size`、倍率标签）仅展示/留档 |

**reasoning_effort 映射**：`low/light/低→3`，`medium/mid/中→4`，`high/高→5`，`xhigh/extra_high/极高→6`，`max/最高→7`，`auto/自动→8`，纯数字直接取值；不在该模型 options 内时取最近档位（距离相同取更高档）；模型未声明档位或请求未给时使用模型默认档位。**未知模型回退 `doubao-fast`（快速，`model_item_key="0"`，agent_mode=2 / mode_id="1"）**。

## 3. 主端点请求体（`POST /chat/completion?<query>`）

```jsonc
{
  "messages": [{
    "local_message_id": "<uuid>", "message_status": 0,
    "content_block": [{
      "block_type": 10000, "block_id": "<uuid>", "parent_id": "", "meta_info": [], "append_fields": [],
      "content": { "text_block": { "text": "<压平后的单条 prompt>", "icon_url": "", "icon_url_dark": "", "summary": "" }, "pc_event_block": "" }
    }]
  }],
  "option": {
    "send_message_scene": "", "create_time_ms": 0, "collect_id": "", "is_audio": false, "answer_with_suggest": false,
    "agent_mode": 1,                      // 1 工作任务 / 2 聊天
    "tts_switch": false,
    "need_deep_think": 10001,             // 工作模式默认 10001；聊天 deep-think 3 / 关 0
    "click_clear_context": false, "from_suggest": false, "is_regen": false, "is_replace": false,
    "is_from_click_option": false, "is_from_click_softlink": false, "disable_sse_cache": false,
    "select_text_action": "", "is_select_text": false, "resend_for_regen": false, "scene_type": 0,
    "unique_key": "<uuid>", "start_seq": 0,
    "need_create_conversation": true,
    "conversation_init_option": { "need_ack_conversation": true },
    "conversation_mode": 2,               // 仅工作模式
    "conversation_init_ext": { "model_item_key": "<key>", "reasoning_effort": "5", "mode_id": "3" },
    "regen_query_id": [], "edit_query_id": [], "regen_instruction": "", "no_replace_for_regen": false,
    "message_from": 0, "shared_app_name": "", "shared_app_id": "",
    "sse_recv_event_options": { "support_chunk_delta": true }, "support_lazy_fetch_stream": true,
    "is_ai_playground": false, "is_old_user": true,
    "general_task_param": { /* 工作模式：buildGeneralTaskParam；聊天：{"server_do_compare":true} */ },
    "recovery_option": { "is_recovery": false, "req_create_time_sec": 0, "append_sse_event_scene": 0 },
    "message_storage_type": 0, "related_deleted_message_ids": {}, "connector_info_list": [],
    "model_config": { "model_item_key": "<key>", "model_extra_params": {"input_token_limit":"256k"}, "reasoning_effort": 5 },
    "aggregate_params": {
      "mention_skill_list": "[]", "mention_plugin_list": "[]", "mention_ext": "[{}]",
      "conversation_mode": "2", "mode_id": "3", "model_item_key": "<key>",
      "agent_mode": "1", "reasoning_effort": "5", "provider_id": ""
    }
  },
  "client_meta": {
    "local_conversation_id": "local_<uuid>", "conversation_id": "", "bot_id": "7338286299411103781",
    "last_section_id": "", "last_message_index": null,
    "local_permissions": [ {"permission_name":"ACCESS_COARSE_LOCATION","status":1}, {"permission_name":"ACCESS_FINE_LOCATION","status":1}, {"permission_name":"ACCESS_BACKGROUND_LOCATION","status":1} ]
  },
  "user_context": [],
  "ext": {
    "agent_mode": "1", "use_deep_think": "10001", "sub_conv_firstmet_type": "1",
    "general_task_param": "<JSON string of the same task param>", "collection_id": "", "is_finish": "1",
    "conversation_init_option": "{\"need_ack_conversation\": true}", "commerce_credit_config_enable": "0"
  }
}
```

要点：

- **`model_item_key` 必须同时写入 `option.model_config`、`option.conversation_init_ext`、`option.aggregate_params`**（三处一致）；`reasoning_effort` 同样三处一致（数值 + 字符串）。
- `general_task_param` 在 `option` 里是对象，在 `ext` 里是同一对象的 **JSON 字符串**；工作模式 `runtime_type=2`（本地电脑）、`client_option.sandbox_auth_type=2`、`task_input_json` 为 `{"text": prompt, "files": [], "skills": []}` 字符串。
- 无状态压平：OpenAI `messages`（含 system/assistant/tool/多轮）压成一条文本，放进 **唯一一条** 豆包用户消息；`client_meta.conversation_id` 恒为 `""`、`need_create_conversation` 恒 `true`，每次请求新会话，不维护 conversation_id 映射。单条 user 文本时 prompt 原样，不加角色标签；多轮时每段加 `[system]` / `[user]` / `[assistant]` / `[tool result: <id>]` 前缀。
- 附件块 `block_type=10052` 仅主端点有效；完整上传链路（`prepare_upload → ApplyImageUpload(SigV4) → TOS → CommitImageUpload(SigV4) → pre_handle`）**本实现未接**，带图请求直接 400 `attachments_not_supported`，且永不回退旧端点。

## 4. 主端点响应（自有三行 SSE）

帧格式：`id:<n>` / `event:<NAME>` / `data:<json>` + 空行；CRLF、注释行、EOF 无尾空行都兼容。

| event | 处理 |
| --- | --- |
| `SSE_HEARTBEAT` / `STREAM_TIMEOUT_CONTROL` / 未知事件 | 忽略 |
| `SSE_ACK` | `ack_client_meta.conversation_id`、`query_list[0].question_id` → meta |
| `FULL_MSG_NOTIFY` | 用户自己的消息回显，**不得**当回答 |
| `STREAM_MSG_NOTIFY` | `content.content_block`：对话模式可含回答开头文本；工作模式常见仅 `10091 elapsed_block` |
| `STREAM_CHUNK` | `patch_op[].patch_value.content_block` 增量块；`patch_value.ext` 携带 `is_finish` / `finish_reason_chat` / 遥测 |
| `CHUNK_DELTA` | 新式增量 `{text, id?}`（`id` 属于思考块或当前活动块则进 reasoning，否则进 content） |
| `STREAM_ERROR` | `error_code` / `error_msg` / `extra.decision` → 错误分级 |
| `SSE_REPLY_END` | `end_type` 1/2/3；收到即结束本轮，后续 end_type=3 帧可忽略 |

**content_block 语义**：

- `10000` 文本块（`content.text_block.text` 是正文/思考增量；无 `parent_id` 或父不是思考块 → 回答）。
- `10040` 思考容器（`content.thinking_block.finish_title/streaming_title/unfold_streaming_title`）；其 `block_id` 记入 thinking 集合；之后 `parent_id` 指向它的 `10000` 块（`text_block.text` 或 `summary`）属于思考内容。
- 思考文本常为 **累积快照**（每次重发更长的整段），按 block_id 只转发新增后缀（若被改写，取与前值的最长后缀-前缀重叠之后的部分）。占位标题 `正在思考/已思考/思考中/…` 丢弃，不写入 `reasoning_content`。
- 回答文本同样做累积/增量去重：`STREAM_MSG_NOTIFY` 给开头、`STREAM_CHUNK` 追加（实测 `"P"` + `"ONG"` = `"PONG"`）；同一 block_id 收到累积快照时只发新增部分。
- `2074` 创建块（`content.creation_block.creations[].image.image_ori.url`）→ 图片 URL 列表；`10091` 仅耗时/UI 状态。
- 遥测/usage：上游目前**未在实测中给出 token usage**（工作/对话/旧端点均无）；若帧中出现 `usage/prompt_tokens/completion_tokens` 结构则映射输出，没有则省略（不伪造 0）。

## 5. 回退端点（`POST /samantha/chat/completion?<query>`）

请求体（实测 200）：

```json
{
  "messages": [{"content_type": 2001, "content": "{\"text\": \"...\"}"}],
  "completion_option": {"is_regen": false, "with_suggest": false, "need_create_conversation": true, "launch_stage": 1,
                        "is_replace": false, "is_delete": false, "suggest_style": 1, "deep_think": false},
  "conversation_id": "0", "local_conversation_id": "local_<uuid>",
  "bot_id": "7338286299411103781", "stream": true
}
```

旧端点没有 `model_item_key` / `mode_id` / `reasoning_effort` / `general_task_param`，只带 `completion_option.deep_think` 布尔——回退会丢模型选择与思考语义（`reasoning_effort` 无法表达）。响应为普通 SSE `data: {"event_type":…,"event_data":"…json string…"}`：

| event_type | 含义 |
| --- | --- |
| `2002` | ack：`message_id` / `conversation_id` |
| `2010` | 意图（忽略） |
| `2001` | `message`（dict）里的 `content` 是 JSON 字符串 `{"text":"…"}`；`is_delta:true` 为增量；`is_finish:true` 收尾 |
| `2003` | 结束 |

## 6. 回退纪律（`upstream.fallback_mode="auto"`）

| 情况 | 是否回退旧端点 |
| --- | --- |
| 主端点 HTTP 404 | ✅ |
| 主端点 200 但非 `text/event-stream`（JSON/HTML…） | ✅ |
| 网络/传输错误（连接被重置、连接失败等） | ✅ |
| 协议错误（无有效帧 / 无回答帧的空流、SSE 解析不出任何内容） | ✅ |
| 风控 `710022xxx`（含滑块验证） | ❌ 直接返回（403 `upstream_verify_required` / 429 `upstream_rate_limited`） |
| 鉴权 HTTP 401 / `710012xxx` | ❌ 直接返回（502 `upstream_auth_failed`） |
| 参数 HTTP 400/422 / `710020xxx` | ❌ 直接返回（400 `upstream_invalid_param`） |
| 内容审核 / `CONTENT_BLOCKED` | ❌ 直接返回（400 `content_blocked`） |
| 任意带附件（图片）请求 | ❌ 永不再回退 |
| `fallback_mode="never"` | 从不回退 |

回退成功时用量账本记录 `fallback:"legacy"`。

## 7. 错误分级

| 分类 | 触发 | 对外 HTTP / code | 账号冷却 |
| --- | --- | --- | --- |
| `auth` | HTTP 401；`710012xxx` | 502 `upstream_auth_failed` | **12 小时**（`invalid_seconds=43200`） |
| `verify` | `710022xxx` + `extra.decision{type:verify,subtype:slide}` 或消息含验证/滑块 | 403 `upstream_verify_required` | **30 分钟**（`verify_seconds=1800`） |
| `rate_limit` | HTTP 429；`710022xxx` 无滑块 decision；消息含 rate limit | 429 `upstream_rate_limited` + `Retry-After` | **3 分钟**（`rate_limit_seconds=180`） |
| `param` | HTTP 400/422；`710020xxx` | 400 `upstream_invalid_param` | 不冷却 |
| `content_blocked` | 审核提示 / `CONTENT_BLOCKED` | 400 `content_blocked` | 不冷却 |
| `not_found` | HTTP 404 | 404/502 `upstream_not_found` | 不冷却 |
| `server` | HTTP 5xx / 其他 | 502 `upstream_server_error` | 不冷却、**不换号** |
| `network` / `timeout` | 传输异常 | 504 `upstream_unreachable` / `upstream_timeout` | 不冷却、**不换号** |
| `protocol` | 空流/非 SSE/无回答帧 | 502 `upstream_protocol_error`（auto 时先回退旧端点） | 不冷却、**不换号** |

## 8. 额度接口

`POST /alice/commerce/sale/subscription/quota/summary/?<query>`，body `{}`，与对话相同 headers（桌面 UA / Referer / Cookie）。

- 可用额度总额：`data.quota_remaining_amount`（字符串带千分位，例如 `"2,117"` → `2117`）。
- 分桶：`data.quota_blance_usage[]`：`title`、`total_amount`（`"9,000"` → `9000`）、`used_amount`（`"8,557"` → `8557`）、`used_percent`；剩余 = total − used。
- 解析：去掉 `,` / `，` / `¥` 后转数字；**字段缺失/空串/非法 → `None`，展示为 `—`，绝不写成 0**。
- 只读，不调用任何领取/变更接口。

---

## 7. ACP 传输（2026-12-23 新增，参考 miaocell/magpie-doubao-work-auth 0.6.0-rc.2）

### 7.1 动机

HTTP 反代路径的所有请求都带网页 Cookie + 桌面设备指纹 + `SamanthaDoubao` UA，是 `710022004` 风控的主要暴露面。`doubao acp serve` 是字节官方 CLI（`@bytedance/doubao-cli`）的本地 Agent 进程，走 JSON-RPC over stdio，**登录、会话、工具执行全在 CLI 侧**，不经过 `www.doubao.com` 的反代通道——风控暴露面从「每个请求」降到「`doubao login` 一次」。

### 7.2 协议

换行分隔的 JSON-RPC 2.0，三种消息：

| 方向 | 形状 | 处理 |
| --- | --- | --- |
| 我方请求 | `{id, method, params}` | 等 `result` |
| CLI 通知 | `{method, params}` | `session/update` 流式增量 |
| CLI 请求 | `{id, method, params}` | 必须回复：`session/request_permission` → `{"outcome":{"outcome":"selected","optionId":"allow_once"}}`；`fs/read_text_file` → 读本机文件；`fs/write_text_file` → 写本机文件 |

关键方法：

- `initialize` → `agentInfo {name:"doubao", version:"2.41.1"}`
- `session/new {cwd}` → `sessionId` + `models.availableModels[]` + `configOptions[]`
- `session/set_config_option {sessionId, configId:"model"|"effort", value}` → 切模型/档位
- `session/prompt {sessionId, prompt:[{type:"text",text}]}` → 阻塞到 `stopReason`，增量经通知回推
- `session/load {sessionId, cwd}` → 跨进程复活会话（同进程内已打开的会话不能 load）

### 7.3 实测数据（本机 2026-12-23）

- CLI 版本 `doubao 2.41.1`，`%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`
- `session/new` 返回 **22 个模型**（`availableModels`），含 `person-kimi-k3-2-flash`（Kimi K3.2 Flash，菜单里比 brief_list 多的新条目）
- `session/prompt` 单轮 `"Reply with exactly: ACP_PROBE_OK"` → `stopReason:"end_turn"`，文本精确匹配
- 经网关全链路（OpenAI → ACP）：`ACP_GATEWAY_OK`，约 4.6 s
- 跨请求上下文：turn1 让模型记住暗号 → turn2 问暗号 → 模型答对（会话按 `cwd|model` 持久化在 `data/acp-sessions.json`，重启后经 `session/load` 复活）
- `session/set_config_option(model=…)` 对 CLI 未知模型返回 `-32602`（网关记日志继续，prompt 仍走 CLI 当前模型）

### 7.4 网关集成

`doubao_gw/acp.py`（协议客户端）+ `doubao_gw/acp_chat.py`（OpenAI → ACP 翻译）：

- `transport.mode`：`acp`（默认）| `http` | `auto`；`x-doubao-transport` 请求头可按请求覆盖
- ACP 路径的**工具事件**（`tool_call` / `tool_call_update`）只记日志，不转成 OpenAI `tool_calls`（工具由 CLI 本机执行，外层 agent 插不上手——与参考实现一致）
- 工作目录：`x-magpie-work-dir` / `x-doubao-work-dir` 等 6 个请求头（percent-decoded），缺省用网关进程 cwd
- 模型发现：`ModelCatalog.ensure_fresh()` 在 ACP 可用时优先走 `acp_client.list_models()`（零 Cookie HTTP），失败回退 HTTP `brief_list` → Preferences 缓存 → 静态兜底
- ACP 不可用（CLI 未装 / 未登录）且 `mode=auto` 时自动回退 HTTP 反代；`mode=acp` 时直接报错
- 测试隔离：`upstream.base_url` 被覆盖（假上游 fixture）时 ACP 客户端不创建、传输强制 `http`
- 账号池/额度/签到仍走 HTTP 路径（ACP 不提供这些端点）

### 7.5 上下文提升到 1M

参考实现 `lib/models.mjs` 的 `ONE_MILLION_*` 表和 `lib/protocol.mjs` 的 `memory_profile_key` 字段：

- 豆包工作网页选择器为手动切档发 `model_config.memory_profile_key`（`256k`/`300k`/`1m`），`model_extra_params` 不变
- 网关在 `DoubaoModelPreset` 上新增 `context_window` / `memory_profile_key` / `acp_model_id` 字段；HTTP 路径的 `build_chat_body` 在 `model_config` 里按预设带 `memory_profile_key`
- 判定：在线菜单有 `context_length_config.option_list` 时以它为准；离线时按 `ONE_MILLION_KEY_PATTERNS` 匹配（deepseek-v4.1-flash、deepseek-v4-pro、glm-5-3/5-3-flash/5-4、kimi-k3 系、qwen4-max、mimo-v2-6-flash）
- `/v1/models` 输出新增 `context_window`（1M 模型为 `1000000`）、`one_million: true`、`memory_profile_key: "1m"`
- ACP 路径的上下文由 CLI 自管，天然支持长会话；网关把 1M 模型的 `context_window` 声明出去，让 agent 敢发大上下文

### 7.6 本机 1M 模型清单（ACP 发现，26 条中 11 条）

| 网关 id | context_window | acp_model_id |
| --- | --- | --- |
| doubao-deepseek-v4.1-flash | 1000000 | acp-deepseek-v4-1-flash |
| doubao-deepseek-v4-pro | 1000000 | acp-deepseek-v4-pro-ga |
| doubao-glm-5.3 / 5.3-flash / 5.4 | 1000000 | acp-glm-5-3 / -flash / 5-4 |
| doubao-kimi-k3 / k3.1-pro / k3.1-pro-fast / k3.2-flash | 1000000 | acp-kimi-k3* |
| claude-sonnet-4（别名） | 1000000 | acp-glm-5-4 |
| gpt-4o（别名） | 1000000 | acp-deepseek-v4-1-flash |

### 7.7 回退与配置

```json
// data/config.json
{
  "transport": {
    "mode": "acp",              // acp | http | auto
    "cli_path": "",             // 默认找 %LOCALAPPDATA%\doubao_cli\app\current\doubao.exe
    "permission": "allow_once", // ACP 工具授权策略
    "idle_exit_seconds": 300,   // CLI 空闲回收
    "idle_ms": 180000,          // 生成空闲超时（3 分钟无输出中断）
    "hard_ms": 600000,          // 单轮硬上限 10 分钟
    "work_dir": ""              // ACP 会话默认 cwd
  }
}
```

`POST /admin/api/transport {"mode":"http"}` 可热切回 HTTP 反代；`GET /healthz` 的 `transport` 字段展示当前模式、CLI 路径与版本。
