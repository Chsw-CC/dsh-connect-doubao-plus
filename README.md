# DSH Connect Doubao Plus

> 把豆包账号接入 DeepSeek Harness：模型清单直接照抄豆包菜单，扫码登录一次；
> 思考链与逐模型档位、Seedream 生图、原生 Token 用量、只读额度看板都在 DSH 里完成。
> 会话只密封在本机（Windows DPAPI / 其它平台 AES-256-GCM）；Harness 到插件的流量只走 `127.0.0.1`，插件再以你的会话向豆包发起 HTTPS。

[![release](https://img.shields.io/github/v/release/Chsw-CC/dsh-connect-doubao-plus)](https://github.com/Chsw-CC/dsh-connect-doubao-plus/releases)
[![npm](https://img.shields.io/npm/v/dsh-connect-doubao-plus)](<./CHANGELOG-FORK.md>)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](#平台支持)
[![dshfind](https://img.shields.io/badge/dshmarket-dshfind-blueviolet)](https://dshfind.dev)
[![stars](https://img.shields.io/github/stars/Chsw-CC/dsh-connect-doubao-plus?style=social)](https://github.com/Chsw-CC/dsh-connect-doubao-plus)

![豆包卡片：额度面板与模型清单](docs/assets/dsh-connect-doubao-quota-card.png)

> 🍴 本仓库是 [Wahwayhale/dsh-connect-doubao](https://github.com/Wahwayhale/dsh-connect-doubao) 的 **fork**，
> 原作者 **[@Wahwayhale](https://github.com/Wahwayhale)**（[MIT](./LICENSE)）；
> 本 fork 的维护者与全部贡献者来源见文末[致谢](#致谢)。

> ⭐ **如果这个插件省了你的时间，请给仓库点一颗 Star** —— 它是最直接的支持，也能让更多需要它的人找到。
> 有问题或想聊新功能，欢迎[加入 QQ 群 1109770369](https://qm.qq.com/q/BIzP9pJOwM)（[二维码](#加入交流群)）。

---

## 传输式：ACP-only（零 Cookie），面板一键装 CLI + 扫码登录（2026-12-24，v1.10.0）

对话链路**只走**字节官方豆包 CLI 的本地 ACP Agent（`doubao acp serve`，JSON-RPC over stdio）。对话回合**不再携带网页 Cookie / 设备指纹 / `SamanthaDoubao` UA**——这三样是豆包 `710022004` 风控的主要触发条件。CLI 登录独立（扫码一次），会话与工具执行全在 CLI 侧：

```
DSH ── 本插件 shim（127.0.0.1 OpenAI）── src/doubao-transport.ts
        └─ acp（唯一产品路径）── src/doubao-acp-chat.ts ──▶ doubao acp serve（本机 stdio，零 Cookie）
   辅助能力（CLI 不实现）仍走 gateway/ 伴随网关：生图 / 额度 / 签到 / 账号池
```

- **面板一键安装 CLI**：设置卡「豆包 CLI」区块检测安装状态与版本；未安装时点「安装 CLI」即后台执行 `npm i -g @bytedance/doubao-cli` 并轮询进度（包体 200 MB+，不阻塞）。也可手动 `npm i -g @bytedance/doubao-cli`。
- **面板扫码登录**：点「扫码登录」触发 `doubao login --qr=png`，二维码图片直接显示在面板，用豆包 App 扫一次即可；轮询 `doubao auth status` 直到登录完成。CLI 登录与网页 Cookie 相互独立，凭据由 CLI 自管，面板不读取也不存储任何 Cookie。
- **ACP 能力边界**：文本对话、思考链、跨请求记忆（会话按 `工作目录|模型` 持久化到 `~/.dsh/doubao-acp-sessions.json`，重启经 `session/load` 复活）、1M 上下文（CLI 自管）。**不支持**图片附件（CLI 不接收图片输入）；生图 / 额度 / 签到 / 账号池仍走 HTTP 网关。
- **辅助网关**：本机 Python 网关（`gateway/`，随仓库一起分发）提供 Seedream 生图（`x-doubao-skill: imageGen` + `doubao_images`）、只读额度（`/v1/quota`）、账号池 + 分级冷却、签到。配置 `~/.dsh/doubao-gw.json`：`{"url":"http://127.0.0.1:18791","apiKey":"sk-doubao-…"}`（或 `DOUBAO_GW_URL` / `DOUBAO_GW_API_KEY` / `DOUBAO_GW_KEY_FILE`）。
- **逃生口（测试 / 应急）**：`DSH_DOUBAO_UPSTREAM=direct`（或 `DSH_DOUBAO_GATEWAY=0`）可强制原直连 / 桌面桥接路径；`DSH_DOUBAO_UPSTREAM=gateway` 可强制对话走 HTTP 网关。产品默认与唯一推荐路径是 `acp`。
- **错误分级**：ACP 与网关的错误都映射回 `DoubaoUpstreamError` 的原生 kind（rate_limited / throttled / session_dead / upstream / network），shim 的重试、电路阀与提示文案沿用原逻辑。CLI 登录失败只提示执行 `doubao login`，不会误撤网页账号凭据。
- 网关侧代码与线协议记录见 `gateway/`（`README.md` / `WIRE.md`）；ACP 协议细节见 `gateway/WIRE.md` 第 7 节。

---

### 签到与额度：凭证来源与回退（v1.14.0）

签到/额度走网页 Cookie 通道。凭证按顺序解析：**本插件密封的网页会话** → **伴随网关身份**（`~/.dsh/doubao-gw.json` 的 `dataDir` 指向网关数据目录；本机文件读取，Cookie 不经网络）。网关回退在视图上带 `credentialSource: 'gateway'` 标记。两者都不可用时，签到区块提供「扫码获取网页会话」一键 CDP 登录（与 CLI 登录相互独立）。签到浏览器全程的进度行实时显示在面板上。

## 为什么装它

| 你现在的状况 | 装上之后 |
| --- | --- |
| 豆包网页版好用，但 DSH 里选不到 | 注册成 provider，模型选择器出现「豆包（Doubao）」分组，勾选即用 |
| 模型、倍率、档位跟着客户端变，插件永远慢一拍 | 读客户端菜单缓存，豆包上新与调价在下一次刷新就出现，不必等发版 |
| 会员额度花在哪、还剩多少，只能去网页看 | 卡片顶部汇总**可用额度**（套餐积分 + 活动赠送的剩余合计），下面分开展示月度额度与活动赠送额度、各自的重置倒计时；纯只读，不改账号任何设置 |
| 思考过程被中间层吃掉 | `reasoning_content` 全量透传，DSH 原生统计 TTFT、生成速率、上下文缓存命中 |
| 生图要另开网页、另存 | 选择器选「豆包 生图」，回复直接返回可下载的真实图片，并流式落盘 |
| 多个账号之间切换后，长对话可能需要重新发送历史 | 账号池优先用原账号续聊。切换账号时新建会话，不沿用其他账号的会话 ID |

## 核心能力

- **模型目录自动发现** —— 读 `Default/Preferences` 里的菜单缓存，按 `model_item_key` 路由；对话模型与「工作任务」模型（走会员付费额度）分开标注，选任务模型即自动切换完整请求形态。设置卡里的勾选是**唯一依据**：没勾的模型（包括豆包新上线、从菜单里刚发现的 `person-*`）不会出现在下拉框里；「全不选」是真正的空选择器，从未保存过才服务整份目录。
- **思考链与思考档位** —— 思考过程逐字透传（豆包以**累积快照**下发推理，插件按块只转发新增部分，推理段不会重复叠加）；若思考陷入病态重复，守卫会停止转发并说明原因（不中止回合），`DSH_DOUBAO_THINKING_GUARD=0` 可关；档位阶梯来自菜单 `reasoning_effort_config`，逐模型不同，实测值 3 / 4 / 5，更高档仅见菜单声明。深度思考默认开启，`DSH_DOUBAO_DEEP_THINK=0` 可关。
- **图片输入（读图）** —— 对话里附图片会被真正读懂：先用官方页面自己的上传通道取回资源 id，再把 `block_type: 10052` 附件块随请求发出。视觉能力逐模型标注，只有实测能读图的模型才会给出图片入口；单图 10 MB、单轮 6 张，只取最新一条用户消息里的图片。
- **Seedream 生图** —— 端到端打通；图片流式落盘，单图 24 MB、单轮 8 张上限；超限保留远程 URL，不落盘。
- **OpenAI 兼容生图端点（默认关闭）** —— 在设置卡一键启用，复制实际 Base URL 和生成的 API Key。外部客户端通过 `POST /v1/images/generations` 使用当前豆包账号及额度。
- **项目归档** —— 新会话**直接创建**在豆包「项目」里（建会话请求带 `option.conversation_init_option.project_id`），「最近」栏只留用户自己的对话。事后调用 `/im/project/move_conversation` 会被服务端以 `712017004` 拒绝，所以归属只能建会话时一次确定。只填项目**名字**也能用：插件先在账号里按名字查，没有就用 `/im/project/create` 建一个，再把会话建进去；填了 id 则以 id 为准。名字解析结果进程内缓存 10 分钟，不在每轮对话前多打一次请求。
- **额度看板与签到** —— 顶部「可用额度」汇总剩余合计，下面分月度与赠送双窗口、各自倒计时；「天天领额度」一键领取（+200/天，官方活动页驱动，需要本机有 Chromium 内核浏览器），可选每天自动签到（默认关闭，按北京时间日界）。
- **多账号与账号池** —— 最多保存 20 个账号，每份 Cookie 独立密封。勾选池成员并开启「启用账号池自动切换」后，续聊优先回到上次成功应答的账号，不改变新对话的默认账号。若原账号已移出池、不可用或旧记录缺少归属，切换账号时会按新会话发送预算内的历史。关闭自动切换后只使用当前账号。账号与账号池区有「扫码登录新账号」按钮：用另一个豆包账号扫码即可把手里的其他号加入号池，当前账号不变。
- **账号备份导出 / 导入** —— 导出为可移植 JSON（与 `dsh-doubao-dock` 同一思路，含明文 Cookie），导入前逐个调用只读账号接口验证身份、按稳定用户 id 合并，过期会话单独列失败原因。卡片会先提示明文风险；备份不经过服务器落盘。
- **活动记录** —— 本机保留最近 200 条账号、签到、额度和操作结果（1 MiB 上限），可筛「只看异常」、清空。只记元数据，不含 Cookie、提示词或回复正文。
- **对话内积分入口** —— 选中豆包模型时，输入框右侧显示当前账号可用积分；点开可看各账号余额并直接切换，和设置卡共用同一份账号状态。
- **工具模拟（默认开启）** —— OpenAI `tools` → `doubao-tool` 围栏 → `tool_calls`，让豆包驱动 DSH 本地工具；解析只接受本次请求真正声明的工具，工作区权限与实际执行仍在 Harness 一侧；`toolEmulation: false` 可关。
- **网页身份随登录抓取** —— 扫码成功的同一个窗口里顺手记下 `User-Agent` / `Referer` / `sec-ch-ua` / `sec-ch-ua-mobile` / `sec-ch-ua-platform` / `accept-language` 与完整 query（`aid`、`device_id`、`runtime_version` …），写入 `~/.dsh/doubao-browser-fingerprint.json`；只接受带 `runtime_version` 的应用调用，直连每次读取最新身份，重抓后无需重启，避免「网页 cookie + 桌面端伪装」触发 `710022004`。老用户可 `doctor --fingerprint` 补一次。
- **额度状态如实区分** —— `loading` / `signed_out` / `network` / `unreadable` 分开呈现；额度读取失败时保留上一次读数并显示真实原因，不再一律说「会话无法解密」。
- **防止重复发送** —— 宿主不会自动重试失败的对话。收到服务端确认、已有文字或思考输出，或用户已取消时，不再切换通道或降级任务。任务运行环境不可用时，确认前最多回退到普通聊天一次。旧会话被明确拒绝（`710020202`）且未显示回答时，插件会先请求停止旧任务，再新建会话。
- **按账号限流** —— 直连收到 HTTP 429 或不带验证判定的 `710022004` 时，仅暂停该账号的后续直连请求至少 60 秒。服务端指定的 `Retry-After` 更长时，按该时间等待。暂停会按账号持久化，宿主重启后仍生效。这类响应不会触发换号或提示过滑块。
- **额度耗尽提示不当作回答** —— 对照 doubao-work 的窄匹配：当豆包把「本月/本周/今日额度已用完…」的完整提示作为普通回复下发时，流式路径只暂存可能成为该提示的前缀，确认后不输出正文，而是返回不可自动重试的 429（`RATE_LIMIT`）并保留原文和北京时间恢复点；该账号暂停直连至恢复点（未说明时间则至少 60 秒），额度池可在收到回执前换到健康账号。正常回答即使以「本月额度…」开头，判定为非提示后也会完整释放。
- **真实桌面客户端桥接（可选，降低风控的备选通道）** —— 运行 `dsh-connect-doubao-plus-doctor --relay desktop` 后（设置卡已不再提供此开关——对话默认走豆包 CLI 的 ACP 通道，桌面桥接仅作应急逃生口），请求改由独立 profile 的真实豆包工作 / 豆包桌面客户端发出：通过 CDP 新建工作任务、切到云电脑、选择模型和推理强度、输入完整提示词并读取页面回复。Plus 仍负责完整会话上下文拼接（每轮把完整 transcript 作为一条工作任务发送，不复用直连线程）、工具 emulation、流式 / 非流式响应和图片下载；`/v1/images/generations` 及生图模型通过客户端自己的 Seedream 图片工具生成。桌面桥接使用桌面客户端自己的登录，不读取或发送 Plus 的扫码 Cookie，也不参与多账号池；它只接收文本消息，带图片输入的会话请关闭桌面桥接后走直连 / 官方页面。首次使用运行 `dsh-connect-doubao-plus-doctor --desktop-login` 打开专属窗口登录。回合中豆包调用工具、读文件或操作云电脑 / 本机都视为正常任务，继续等待到回复完成；回合结束后的对话会移入侧栏项目 `dsh-connect-doubao-plus`，不再堆在「最近」列表，已有对话可用 `--desktop-tidy` 一次收进去；已登录时调用客户端会把窗口最小化，需要登录时才会恢复显示。
- **验证提示** —— 带验证判定的 `710022004` 仍走原有验证流程。可用 `DSH_DOUBAO_BROWSER_RELAY=0` 关闭页面回退。
- **原生 API 传输语义** —— 外部 HTTP 请求返回 `x-request-id`，错误体保持 OpenAI 的 `{ error: { message, type, code } }` 结构，并补充 `retryable`、`retry_after_ms`；需要等待时同时返回标准 `Retry-After`。同一账号的直连请求串行，不同账号可以并行。
- **内容审核单独归类** —— 豆包的审核提示归为 `content_blocked`（HTTP 400 / `CONTENT_BLOCKED`），不进入重试集合，并直接说明「换一种表达或拆小问题」；插件不绕过审核。
- **本地闭环** —— 对话走只监听 `127.0.0.1` 的 shim，带每进程共享密钥，非本机请求一律 401；凭据用 DPAPI / AES-256-GCM 密封，进程内缓存 10 分钟。
- **命令行体检** —— `doctor` 不消耗额度即可核对凭据、账号、shim、额度、模型、身份六项；`probe` 做一次真实对话冒烟。风控相关命令：`--fingerprint`（重取网页身份）、`--verify`（打开官方页面人工过验证）、`--resume`（清本地熔断）、`--relay on|off|desktop`（普通对话改由官方页面中转 / 回到直连 / 改走真实桌面客户端）、`--desktop-login`（打开独立桌面客户端窗口登录）、`--desktop-dom`（只读打印任务列表的侧栏 DOM）和 `--desktop-tidy`（把「最近」中的对话收进 `dsh-connect-doubao-plus` 项目）。

### 0.12.4 实测（本机数据，非跨环境承诺）

| 项 | 改前 → 改后 |
同一个浏览器窗口还会顺手记录**网页请求身份**（`User-Agent` / `Referer` / `sec-ch-ua` / `aid` /
`device_id` …），写到 `%USERPROFILE%\.dsh\doubao-browser-fingerprint.json`。这样插件发出的请求
和网页自己发出的**是同一套身份**，不会出现「网页 cookie + 桌面端伪装」的错配——那正是触发
`710022004` 风控的典型原因。**新用户扫码即完成，无需任何额外步骤。**

| 要求 | 说明 |
| --- | --- |
| 生图落盘 4 张（150 ms/张） | 608 ms → **165 ms** |
| 12 MB 单图落盘 | 整块入内存 → **流式 28 ms** |
| 5 000 个 SSE 块写出（loopback） | 36–54 ms → **2.6–3.3 ms** |
| 单个 200 KB SSE 帧解析 | 20.2 ms → **0.3 ms** |
| 长文本 token 估算 1.2 MB | 15.0 ms → **2.1 ms** |
| 额度冷读阻塞对话 | 10 s → **1.5 s 上限** |
| 额度卡片上游请求 | 约 120 → **约 40 次/小时** |

## 30 秒开始

1. **装包** —— 下载[最新稳定版安装包](https://github.com/Chsw-CC/dsh-connect-doubao-plus/releases/latest/download/dsh-connect-doubao-plus.tgz)，或直接挂源码目录（二选一，详见 [安装](#安装)）。
2. **登录** —— 设置 → 豆包 →「重新登录」，在弹出的 Chromium 窗口里扫码；会话随即密封到本机。
3. **选模型** —— 在模型选择器勾选需要的条目，保存后即可对话。

```bash
# 从 Release 下载压缩包后安装
dsh plugin --profile desktop add "<路径>/dsh-connect-doubao-plus.tgz"
```

> Release 里的 tarball 是本 fork 的正式分发物，与 tag 一一对应；同名包也发在 npm 上，由 Release workflow 通过 OIDC 可信发布同步，两者版本一致。也不支持 `dsh plugin add <git 地址>`：`prepack` 需要 `npm`，而 Harness 自带运行时只有 `node`。tarball 与源码目录都由已构建的 `lib/` 直接加载，不需要构建步骤。

## 兼容性与前置条件

| 项 | 要求 |
| --- | --- |
| DeepSeek Harness | `0.1.7-rc.1` 起，含 `0.2.0`、`0.2.1`、`0.2.2` 与 `0.3.0` 的 RC（从 `rc.1` 起），稳定版支持至 `0.3.x` |
| Node.js | `^22.19.0 \|\| >=24.0.0` |
| `@earendil-works/pi-ai` | `>=0.85.0 <0.88.0 \|\| >=1.1.0 <2.0.0` |
| 操作系统 | Windows / macOS / Linux，差异见 [平台支持](#平台支持) |
| 浏览器 | 本机 Chromium 内核（Chrome / Edge / Chromium）；Linux 覆盖 deb/rpm、Flatpak（`/var/lib/flatpak`）、Snap（`/snap/bin`）与 PATH 里的 AppImage / `/opt` 布局；`DSH_DOUBAO_CHROME` 可指定任意二进制 |
| 账号 | 扫码登录一次；免费账号也能连，但配额很小 |

没有登录态时插件会提示「还没有浏览器登录态……」。在设置中打开豆包，点击「重新登录」并扫码。

`@earendil-works/pi-ai` 由 DSH 宿主提供。插件启动时会检查实际解析到的副本：若 profile 根被其他插件提升到不受支持的版本（例如 `0.82.x`），只会禁用 provider 装配，设置页、诊断路由和自动签到仍会加载；错误日志会给出解析到的版本、支持范围和修复办法，`dsh-connect-doubao-plus-doctor` 也会把 `pi-ai` 标为失败。修复方式是在 DSH profile 根安装受支持版本（例如 `@earendil-works/pi-ai@1.11.0`），然后重启 DSH。详见[受支持的宿主范围](#受支持的宿主范围)。

**长对话**由 DSH 按配置压缩，无需安装 bili 代理。普通对话直连时，Plus 会核对已保存的历史前缀。若压缩或编辑改变了前缀，插件会放弃旧绑定，用当前消息重新开始。重发内容超过字节预算时，插件会优先裁掉最早的历史。

## 已验证范围与边界

| 环境 | 验证到哪一步 |
| --- | --- |
| Windows x64 · DSH `0.3.0-rc.1` | 已验证设置卡显示。离线测试覆盖配置热更新、模型选择、调用准备和模拟图片上传。真实桌面客户端桥接只有模拟 CDP 测试，未驱动已登录的桌面窗口，也未用真实账号验证对话。 |
| Windows x64 · DSH SDK `0.2.0-rc.2` / `0.2.1-rc.5` / `0.2.2-rc.5` | 用 1.4.0 安装包验证注册、模型切换、调用准备和卸载，分别使用 pi-ai `0.87.1` / `1.1.0` / `1.3.0`。 |
| Windows x64 · 豆包 2.31.4 · DSH 0.2.0-rc.2 | 扫码、鉴权、额度、模型发现、真实对话、卡片渲染（含实拍截图） |
| macOS arm64 | 扫码、鉴权、赠送额度读取、一次真实 `/chat/completion`，`cli-probe --json` 全绿 |
| Linux | 同一套 AES-256-GCM 路径；构建与测试通过，未在真机走登录链路 |

代码级证据：`doctor` 五项全绿 —— 29 个 cookie、9/9 必需会话 cookie 齐备、错误 bearer 返回 401、三个额度窗口可读、模型发现 6 个。

![模型选择器中的豆包条目](docs/assets/dsh-connect-doubao-settings-section.png)

**这不代表什么** —— 以上只对当时那台机器、那个账号成立，不构成兼容性保证。边界与处置见 [已知限制](#已知限制请如实预期)。

## 文档地图

| 想知道 | 去哪 |
| --- | --- |
| 每次发版改了什么 | [Plus 更新记录](<./CHANGELOG-FORK.md>) · [上游更新记录](<./CHANGELOG.md>) |
| 如何参与开发 | [贡献指南](<./CONTRIBUTING.md>) |
| 模型清单从哪来、怎么变 | [模型目录](#模型目录) |
| 怎么发图片、哪些模型能读 | [读图（图片输入）](#读图图片输入) |
| 生图怎么用、存哪 | [生图（技能轴，与模型轴正交）](#生图技能轴与模型轴正交) |
| 架构与请求形态 | [工作原理](#工作原理) |
| 工具调用为什么只能模拟 | [实验性：工具调用](#实验性工具调用提示词模拟默认开启) |
| 装不上 / 登录失败 | [安装](#安装)、[命令行](#命令行) |
| 已知边界 | [已知限制](#已知限制请如实预期) |

---

## 模型目录

**清单不是硬编码的，是照抄豆包客户端菜单。** 客户端每次刷新菜单都会把它写进
`Default/Preferences` 的 `saman.local_storage_for_web['frontend-request-cache']`
（`_DesktopActionBarBriefListRequestCacheDataV1.data.modeSelectData`），插件读这里，
所以豆包上新模型、调价、改档位都会自动出现，不需要等插件发版。IndexedDB 只在 Preferences
尚未写入时兜底。

豆包把模型按**模式**分组（`default_mode`：`1` = 对话，`3` = 工作任务）。当前这台机器读到的：

| 名称 | `model_item_key` | 模式 | 倍率标签 | 思考档位 |
| --- | --- | --- | --- | --- |
| 豆包 快速 | `0` | 对话 | — | 不可推理 |
| 豆包 2.1 Turbo | `3` | 对话 | — | 低 / 中 / 高 |
| 豆包 2.1 Pro | `5` | 工作任务 | 0.65x | 低 / 中 / 高 |
| 自动 | `9` | 工作任务 | 小额免费 | 低 / 中(8) / 高 |
| 豆包 2.1 Lite | `seed-lite-7b` | 工作任务 | 限时优惠 0.01x | 低 / 中 / 高 |
| DeepSeek V4 Pro | `person-deepseek-v4-pro-ga-260813` | 工作任务 | 0.46x | 低 / 中 / 高 / 极高 / 最高 |
| DeepSeek V4.1 Flash | `person-deepseek-v4-1-flash-261017` | 工作任务 | 限时优惠 0.01x | 低 / 中 / 高 / 极高 / 最高 |
| Kimi K3 | `person-kimi-k3-261111` | 工作任务 | 1.48x | 低 / 中 / 高 / 极高 / 最高 |
| Kimi K3.1 Pro | `person-kimi-k3-1-pro-261111` | 工作任务 | 0.95x | 低 / 中 / 高 / 极高 / 最高 |
| Kimi K3.1 Pro 高速 | `person-kimi-k3-1-pro-highspeed-261111` | 工作任务 | 1.44x | 低 / 中 / 高 / 极高 / 最高 |
| GLM 5.3 | `person-glm-5-3-261111` | 工作任务 | 0.80x | 低 / 高 / 最高 |
| GLM 5.3 Flash | `person-glm-5-3-flash-261111` | 工作任务 | 0.08x | 低 / 高 / 最高 |
| 豆包 生图（Seedream 5.5） | `image-gen` | 别名 | — | 低 / 中 / 高 |

> **倍率是客户端菜单的原始文本，只作展示。** 本插件不参与计费，也无法核对实际扣费；
> `限时优惠 0.01x` / `小额免费` 是活动标签，卡片上用描边样式与常价区分。
> 这份表会随客户端菜单变化，以上是 2026-11-12 实测结果。

**思考档位是逐模型的，不是统一三档。** 菜单的 `reasoning_effort_config.option_list` 每个模型
各写一份：GLM 只有 低/高/最高（3/5/7），2.1 Lite 是 低/中/高（3/4/5），「自动」甚至把「中」写在
序号 8 上（所以档位顺序按菜单原序保留，不能按数值排序）。插件按模型自己的阶梯渲染并生成
`thinkingLevelMap`；**实线 = 已在真实请求中验证（3/4/5），虚线 = 仅菜单声明（6 极高 / 7 最高）**。

**「工作任务」模型为什么能用。** 执行侧本来是豆包客户端进程内的 CUA 运行时（`tasks-mode-resource`
+ `sbox`），外部客户端注册不进去，每一轮必然 `710010702`。但 CUA 进程并非必需——服务端真正等的只是
三条 HTTP 应答：

```
POST /alice/office/tool_local/msg/ack               # 轮询本地指令
POST /alice/office/tool_local/upload_command_result  # 回传执行结果
POST /alice/office/tool_local/msg/complete           # 标记该指令完成
```

服务端按 `${unique_key}:${device_id}:${aid}:message:${seq}` 顺序下发（`seq = 0,1,2,…`）：
`command: 6003`（`cmd_call`）需回传结果，`command: 6004`（`agent_finished`）表示本轮结束。
插件在流式生成期间并发跑应答器把这些走完，于是任务回合不再落到 `710010702`。**实测 2026-11-05 通过。**

应答器收到 `cmd_call` 后分两类处理：

- **运行时自己的记账**（`init_agent_workspace`、`append_workspace_trajectory_memory`、`write_workspace_*` 等）：
  只在 `.sessions/` 前缀内建目录/写文件，由插件本地完成并回成功。此前把手误转交给 DSH，运行时会答
  「工作区未就绪」并重发同一条命令，形成死循环。判定按**写了哪些路径**，不按命令名清单，豆包新增命令名不会静默漏判。
- **真正的工作区操作**：映射成**本次请求已声明**的 DSH 工具调用（`write_file` / `append_file` / Bash 等）交给宿主执行；
  `finish_reason` 正确变为 `tool_calls`。路径含 `..`、绝对路径或无法映射时**明确报失败**，不伪报成功。
  PTC 会话（只声明 `run_code`）下，文件操作编译成程序交给 `run_code` 执行。

映射失败时会往 `~/.dsh/doubao-task.log` 写一行诊断（命令 id、操作、已声明工具、拒绝原因），只写失败，正常的回合不落盘。

> ⚠️ **`msg/ack` 必须单条查询。** `{ msg_ids: [0,1,2,3,4,5,6] }` 会整体失败并返回
> `{"code":710010702,"msg":"系统错误"}`——批里只要含一个服务端尚未生成的 `seq`，整批就废。
> 这是逆向时最容易踩的坑，`tests/` 里没有钉它（需要真实上游才能复现）。

**深度思考开关默认打开**（2026-11-07 起）：非「工作任务」模型每轮发 `need_deep_think: 3` 与
`ext.use_deep_think: "3"`；「工作任务」模型（2.1 Lite / Pro / 自动）沿用官方客户端抓到的真实
形态 `10001`。设 `DSH_DOUBAO_DEEP_THINK=0` 可恢复成不思考的普通回合。**档位始终只由
`reasoning_effort` 携带，与开关是两个独立的轴。**

「豆包 快速」**不参与思考**：深度思考全开、档位拉到高，它的回复仍是 `thinking: false`，流里也没有
`10040` 思考容器。所以它被标记为不可推理，模型选择器不再给它显示低/中/高。

> **思考过程为什么看不见**：开关打开后服务端确实在思考（响应里有 `10040` 思考容器和 `10091`
> 计时块），但**推理正文不下发**。2026-11-07 用官方客户端抓包对照确认：思考容器的子块只有一个
> `summary: "正在思考"`，正文块里只有正式答案。这是接口限制，不是插件丢内容。
> 插件的 `collectBlocks` 仍按 `parent_id` 把思考子块与答案分开，shim 也仍以
> `reasoning_content` 转发——服务端哪天真的开始下发，客户端不需要改动就能看到。

---

## 读图（图片输入）

豆包的对话端点**没有**任何 base64 或远程 URL 图片通道。图片是对象存储里的一张独立资源，
请求里只出现它的资源 id：一个与文字块**并列**的附件块。

| 字段 | 值 |
| --- | --- |
| 位置 | `messages[0].content_block[]`（与 `block_type: 10000` 同级） |
| 块类型 | `block_type: 10052`，`content.attachment_block.attachments[]` |
| 附件字段 | `type: 1`、`identifier`、`image.uri`、`parse_state: 0`、`review_state: 1`、`upload_status: 1`、`progress: 100` |
| 资源 id | 形如 `tos-cn-i-<service>/<oid>.png`，由上传产生，不由端点返回 |

**资源 id 只能由官方页面上传产生。** 签名的形式是 `Authorization: SpaceKey/<service>/1/:version:v2:<JWT>`，
JWT 为 HS256，载荷里 `accessKey` 写死成 `fake_access_key`，密钥由服务端按文件现签，
不在 `prepare_upload` 返回的 STS 三元组里。用 STS 自行签名的各种形式（TOS4、火山 HMAC、
Bearer、把 `host` 加进 SignedHeaders）全部返回 `4002 Signature Format Error`；
直接打 imagex 的 `InvalidAuthorization` 也是同一原因。所以本插件让官方页面自己去上传，
再读回它产生的 url —— 这不是绕路，是唯一可行的实现。

**触发上传的是真实的拖放事件。** 合成 `ClipboardEvent` 会被页面忽略（它检查 `isTrusted`），
而 CDP 的 `Input.dispatchDragEvent` 携带真实文件路径就是一个可信拖放。

**能力逐模型标注。** 2026-12-06 用纯蓝 PNG 实测：`0`（豆包 快速）、`3`（2.1 Turbo）、`9`（自动）
都能正确回答颜色；其余条目在模型选择器里不会提供图片入口，而不是假装支持。

**生图与读图是两条轴。** `image-gen` 仍然是「让豆包画图」，读图不会触发绘图技能。

---

## 生图（技能轴，与模型轴正交）

豆包把「能力」做成 **skill**，走的是**同一个** `/chat/completion` 端点 —— 客户端里没有独立的文生图 HTTP 接口
（唯一的生成端点 `/creativity/canvas/exec` 是图片编辑器：抠图 / 扩图 / 分层，不是文生图）。

| 字段 | 值 |
| --- | --- |
| 位置 | `ext.input_skill`（**JSON 字符串**） |
| 内容 | `{"skill_id":"3","skill_type":3,"variables":{}}` |
| 关系 | `skill_id` 就是 `skill_type` 的十进制字符串；普通对话是 `"0"`/0 |
| 响应 | `block_type: 2074` → `content.creation_block.creations[].image.{image_ori,image_preview,image_thumb}` |
| 模型 | `placeholder.description` 显示 **Seedream 5.0 Flash** |

技能全表（客户端枚举原样抄录，非推测）：`0` 自由对话、`2` 写作、`3` 生图、`4` 搜索、`5` 翻译、
`6` 阅读、`7` 网页、`8` 深度搜索、`9` 音乐、`11` 教育、`13` 代码执行、`16` 代码助手、`17` 视频、`18` PPT。

本插件目前只接了 **生图**：模型选择器里的「豆包 生图（Seedream 5.5）」是 DSH 侧的能力别名
（`image-gen`，**不是** `model_item_key`），选中后 shim 发一条普通对话轮并带上 `input_skill: imageGen`，
再把返回的图片以 `![…](url)` 追加到正文。

**四个实测细节**：

- **取无水印原图**：同一次生成，流里同时带 `image_ori`（右下角有「豆包AI生成」）和
  `image_ori_raw`（原图）。插件优先取 `image_ori_raw`，取不到才回落 `image_ori`，
  所以账号没开无水印档位时行为不变、不会报错。
- **自动补「生成图片：」前缀**：桌面客户端靠 `chat_ability.ability_param.reply_message_format`
  改写正文，外部客户端没有这个钩子，服务端会把请求当普通对话回答。`withImagePrefix()`
  补上同样的改写：已有前缀不重复加，普通对话完全不受影响。
- **只把用户那句话发出去**：一轮请求里除了用户描述，还夹着开发者提示、运行时快照、
  技能目录、MCP 列表等机器块。插件按「长度 ≤600 字符、不以 `<` 开头、不含已知框架标记」
  筛出真正的描述，否则豆包会把 `turn 1 step 1` 这类框架文本当成画面内容画进去。
- 图片 URL 的签名有效期极长（抓到的 `x-expires` 在 2037 年），但服务端会把 `.jpeg` 结尾的 URL
  实际返回 **PNG 字节** —— 落盘时按内容判断格式，别信扩展名。

**落盘与缓存**：生成图默认保存到 `~/.dsh/doubao-images`（环境变量 `DSH_DOUBAO_IMAGES_DIR` 可改目录），
下载为**流式写入**（不把整张图读进内存），单图上限 24 MB、单轮最多保存 8 张（其余保留 URL），
先写 `.part` 再改名，失败或超限不会留下半截文件。插件启动时清理缓存：30 天前的图片、总量超过
512 MB 时按最旧优先删除，废弃的 `.part` 分片 24 小时后回收。

验证脚本：`node scripts/verify-imagegen.mjs`（会真实消耗生图额度）。

### OpenAI 兼容生图端点（可选）

1. 打开插件设置中的 **生图接口**，点击 **启用生图接口**。插件会生成本地 API Key。
2. 在 `dsh-image-gen` 等生图客户端选择 **OpenAI 兼容**。复制面板里的 **Base URL**（以 `/v1` 结尾）和 **API Key**，模型填写 `image-gen`。
3. 输入提示词即可出图。直接调用 API 时，向 `POST /v1/images/generations` 发送 `{"prompt":"一座雨中的小城"}` 即可生成一张图，认证头填写 `Authorization: Bearer <API Key>`。

接口只监听 `127.0.0.1`，使用当前豆包登录态和额度。高级设置可以更换 API Key 或设置固定端口（1024–65535，填 0 使用随机端口）。密钥保存后立即生效，端口在宿主重启后生效。端口被占用时，请使用面板显示的实际地址。关闭后再次启用会生成新的 API Key。

也可以通过 `imagegenToken`、`imagegenPort` 或环境变量 `DSH_DOUBAO_IMAGEGEN_TOKEN`、`DSH_DOUBAO_IMAGEGEN_PORT` 预设，面板中保存的值优先。`n` 控制图片数量，返回值为 `data[].b64_json`。分辨率由豆包决定，实际宽高见 `data[].width` 和 `data[].height`。指定 `size` 时，响应会回显请求值并标记 `size_applied: false`。

---

## 模型清单是自动发现的

**插件不再硬编码模型表。** 桌面客户端把服务端下发的 `menuConfV2` 存在自己的 IndexedDB 里，
本插件直接读那份缓存 —— 所以豆包上线新模型后，**不需要等插件更新**就会出现在 DSH 里。

- 缓存值是 **V8 structured clone**（不是 JSON）：字符串 = 标签 + LEB128 长度 + 数据，
  `0x22` 是 Latin-1、`0x63` 是 UTF-16LE。**实测确认 `0x63` 的长度字段是字节数而不是字符数**
  —— 按字符数会正好读多一倍，模型名后面会吃掉下一个字段的字节。
- 客户端给「工作任务」专属模型的名称自带前缀（`工作任务 Pro`、`工作任务 Auto`），
  所以模式归属直接从缓存里就能读出来。**但带前缀不再等于隐藏**：0.4.1 起它们会被
  标记成 `taskMode` 并正常开放，只有 `DOUBAO_UNAVAILABLE_MODELS` 里的条目（目前仅
  「即将下线」的 `4`）被排除。缓存里缺了某条任务模型时，会从内置清单补齐。
- 缓存读不到、或解析结果不可信时，**回落到内置清单**，绝不清空用户的选择器。
- 结果缓存 10 分钟；卡片上的「刷新」（POST）会丢弃记忆重新读盘。
- `doctor` 第 5 项会报告这次到底是从缓存发现的、还是回落的。

当前这台机器上的实测输出：

```
[ ok ] models  客户端缓存 5 个模型，开放 6 个（仅排除「即将下线」等不可用条目）
```

## 实验性：工具调用（提示词模拟，默认开启）

**豆包没有函数调用通道。** 带 OpenAI 风格的 `tools` 发请求，服务端会**静默忽略**
——2026-10-22 实测：HTTP 200、流正常，但它转而使用自己的服务端搜索技能（流里冒出
`block_type 10101` 的「正在搜索」块），从头到尾没引用过我们声明的函数。这和
`model_item_key` 不校验是同一类事：字段根本没被读。

所以工具调用只能**在提示词里模拟**：把工具清单写进提示词，让模型输出一个
```` ```doubao-tool ```` 围栏包一个 JSON，再解析回标准 `tool_calls`。

| 项 | 值 |
| --- | --- |
| 开关 | 设置卡片「实验性：工具调用」，默认**开启**；显式设 `toolEmulation: false` 关闭 |
| 配置字段 | `toolEmulation: boolean` |
| 围栏格式 | ```` ```doubao-tool ``\n`{"name":"…","arguments":{…}}` |
| 解析结果 | `delta.tool_calls` + `finish_reason: "tool_calls"`（流式与非流式一致） |
| 工具结果回传 | 入站 `role: "tool"` 折叠成 `[tool result] <name>: <content>` |

**实测数据**（2026-11-02）：

- 沙箱两工具循环：9 次调用、**0 次 JSON 格式错误**、5/5 轮收敛、平均 **11.5 秒/轮**、1 次重复调用
- 真机走 shim：第 1 轮 `finish_reason=tool_calls`、参数完整；回填结果后给出结论、无误围栏泄漏
- **反例**：让它「查天气」时它**不调用我们的工具**，而是用自带的联网搜索直接答
  —— 所以这套只在豆包自身不具备的能力上可靠（读写文件、跑命令），在它已有技能
  （搜索、生图、翻译）上会绕过。

**失败模式是重复调用**（没有原生 stop token），因此解析层内置去重，调用方仍需设置步数上限。
这是一套**模拟**，上游模型换了输出习惯就可能退化。默认开启是为了开箱可用，但仍保留「实验性」标签与可关闭开关，并且每条注释都写明「measured / simulated」。

验证脚本：`node scripts/verify-tool-emulation.mjs`（只验证协议链路，不执行工具）。

---

## 工作原理

```
DSH (pi-ai provider)
  └─ doubao-adapter ──► 本机 loopback shim (127.0.0.1，仅本进程密钥)
                         └─ doubao-upstream ──► 豆包 /chat/completion
                                                （带上密封会话里的 cookie）
```

1. **凭据**：只来自浏览器扫码 —— 一次 CDP `Storage.getCookies`，立刻密封到
   `~/.dsh/doubao-credentials-browser.dpapi`（Windows 用 DPAPI，其它平台用 AES-256-GCM）；
   读出的值只进请求头，**从不**写日志、命令行、环境变量或其它文件。
2. **provider**：把 pi-ai 的 OpenAI 形状请求翻译成豆包方言（`bot_id` + `reasoning_effort`）。
3. **流式**：上游的三行帧被解析成 pi-ai 的事件流，工具调用 / 压缩 / 权限仍由 Harness 掌控。
4. **只读路由**：`/plugins/dsh-connect-doubao-plus/quota` 与 `/catalog` 提供额度与目录，
   按**显式允许清单**构造响应，不透传上游任何字段，并拒绝非 loopback 来源。

---

## 安装

### 安装方式

```bash
# ① 从 GitHub Release 下载打包好的 tarball，再按本地包安装（推荐）
dsh plugin --profile desktop add "路径\dsh-connect-doubao-plus.tgz"

# ② 本地开发（不发布，直接挂源码目录）
git clone https://github.com/Chsw-CC/dsh-connect-doubao-plus.git
cd dsh-connect-doubao-plus && npm i && npm run build
dsh plugin --profile desktop add "路径\dsh-connect-doubao-plus"
```

> 方式 ② 会写成 `link:` 依赖，改完源码 `npm run build` 即可，**不需要重装**。

> ⚠️ **暂不支持直接 `dsh plugin add` 一个 git 地址**：仓库的 `prepack` 会调用
> `npm run build`，而 Harness 随附的运行时只有 `node`、没有 `npm`，因此 pnpm 的 git
> 安装会在 prepare 阶段失败。请使用上面的 tarball 或本地目录方式；npm 上的同名包也在更新，
> 但版本可能落后于 Release。这几种方式都由 `lib/` 里已构建好的产物直接加载，不需要构建步骤。

### 受支持的宿主范围

| 项目 | 版本 |
| --- | --- |
| DeepSeek Harness | `0.1.7-rc.1` 起，含 `0.2.0`、`0.2.1`、`0.2.2` 与 `0.3.0` 的 RC（从 `rc.1` 起），稳定版支持至 `0.3.x` |
| `@earendil-works/pi-ai` | `>=0.85.0 <0.88.0 \|\| >=1.1.0 <2.0.0` |
| Node.js | `^22.19.0 \|\| >=24.0.0` |

官方 `@deepseek-ai/*` 依赖全部声明为 **`peerDependencies`**（不打包，由宿主提供），
这既是插件市场的硬性要求，也保证运行期用的是宿主那一份。

插件启动时会用 `import.meta.resolve` 检查实际解析到的 `@earendil-works/pi-ai` 版本。若解析结果不在上述范围内（常见原因是同一 profile 里另一个插件把旧版提升到了 profile 根），`createDoubaoAdapter` 会在装配时抛出带版本号与支持范围的错误；该错误只禁用 provider，设置页、诊断路由和自动签到仍会加载，`doctor` 的 `pi-ai` 检查也会失败，从而避免到第一条带 system prompt 的消息才报 `Cannot read properties of undefined (reading 'length')`。恢复方法：在 DSH profile 根安装受支持版本（例如 `@earendil-works/pi-ai@1.11.0`），重启 DSH，再用 `dsh-connect-doubao-plus-doctor` 确认 `pi-ai` 为 ok。

---

## 平台支持

### 对话传输（豆包 CLI / ACP）

对话默认走本机豆包 CLI 的 ACP 通道（零 Cookie）。CLI（`@bytedance/doubao-cli`）的官方预构建运行时覆盖：

| 平台 | CLI 运行时 | 状态 |
| --- | --- | --- |
| **Windows x64** | ✅ 预构建 | ✅ 实测验证（安装 + 扫码登录 + ACP 对话） |
| **macOS arm64（Apple Silicon）** | ✅ 预构建 | 支持（路径与 npm 全局 bin 已适配；未在真机实测） |
| **Linux x64** | ✅ 预构建 | 支持（同一套路径；未在真机实测） |
| **macOS x64（Intel）/ Linux arm64** | ❌ 无预构建 | 上游暂无运行时；面板会显示平台提示 |

CLI 可执行文件按「运行时下载目录 → npm 全局 bin → PATH 扫描」顺序探测（`src/doubao-acp.ts` 的 `findCli`），安装方式（运行时下载器或 `npm i -g`）都能找到。面板的「豆包 CLI」区块会显示当前平台与对应的安装指引（含 Windows `tar.exe` 手动回退与架构限制说明）。

### 宿主面（DSH）

| 宿主面 | 面板 | CLI 对话 | 说明 |
| --- | --- | --- | --- |
| **桌面 app** | ✅ | ✅ | 完整体验：面板渲染 + CLI 安装/登录/对话 |
| **Web GUI** | ✅ | ✅ | 面板在浏览器渲染；CLI 由宿主进程驱动，对话正常 |
| **headless** | —（无设置 UI） | ✅ | 无面板渲染；CLI 对话仍由宿主进程提供 |

面板是注入设置 slots 的 React 组件，桌面与 Web 共用；「复制报错」依赖渲染进程的剪贴板 API（不可用时静默降级），二维码与安装指引仅在面板可见时呈现。后端路由与 CLI 传输在三种宿主面下一致。

### 会话密封（网页辅助功能）

额度 / 签到 / 生图等网页辅助功能仍用网页 Cookie 会话，密封方式按平台：

| 平台 | 状态 | 会话密封 |
| --- | --- | --- |
| **Windows x64** | ✅ **实测验证** | Windows DPAPI（当前用户作用域） |
| **macOS** | ✅ 实测验证 | AES-256-GCM + 本地 0600 密钥 |
| **Linux** | ✅ 支持（未在真机实测） | AES-256-GCM + 本地 0600 密钥 |

**登录态**只有一个来源（`src/doubao-auth.ts` + `src/doubao-auth-browser.ts`）：

1. 卡片点「重新登录」→ 拉一个独立的 Chromium 用户目录（`~/.dsh/doubao-browser-profile`），
   打开 `https://www.doubao.com/chat/`；
2. 扫码（或手机号验证）完成 → 通过 CDP `Storage.getCookies` 一次取回全部 cookie；
3. 只保留豆包/Bytedance 域下、且 9 个必需会话 cookie 齐备的那份，密封到
   `~/.dsh/doubao-credentials-browser.dpapi`：Windows 用 DPAPI（当前用户作用域），
   macOS / Linux 用 `~/.dsh/doubao-credentials.key`（0600）里的密钥做 AES-256-GCM，
   别的账户和别的机器都解不开；
4. 之后所有请求只读这个密封文件，进程内缓存 10 分钟。

**为什么不再解密豆包客户端的 cookie。** 客户端运行时对 `Default\Network\Cookies` 持**独占锁**，
而本插件恰恰是为「客户端正在运行」的账号准备的：读不到 → 回退到 12 小时前的密封副本 →
服务端早已换过会话 → 每个请求都被上游拒绝，而本地状态还显示「已登录」，用户无从判断。
浏览器扫码没有这个死结：cookie 是当场抓到的，密封的也是刚抓到的，不存在更旧的副本可用。

**数据目录（与登录无关）。** `listDoubaoProfiles`（`src/doubao-profile.ts`）按代价从低到高：
配置文件里的 `profileDir` / 环境变量 `DSH_DOUBAO_PROFILE` → AppData 候选 → 运行中客户端的
`--user-data-dir` → 限时扫盘。它现在只用于模型清单的客户端缓存与「工作任务」模式的本地工作区；
命中不到时工作区退回临时目录，仍然可以对话。

macOS 的布局与 Windows 不同：数据目录在 `~/Library/Application Support/Doubao`（没有 `User Data`
这一层），cookie 库在 `Default/Cookies` 而不是 `Default/Network/Cookies`。这两处都已识别；
Linux 版客户端的目录布局没有实测过，故 Linux 上仍不做探测。

---

## 命令行

```bash
# 体检整条链路（不消耗推理额度）
dsh-connect-doubao-plus-doctor
dsh-connect-doubao-plus-doctor --json

# 网页身份：登录时已自动记录；从旧版本升级上来补一次（一次性，不发消息不耗额度）
dsh-connect-doubao-plus-doctor --fingerprint

# 风控恢复
dsh-connect-doubao-plus-doctor --verify     # 打开官方页面，人工过滑块/扫码
dsh-connect-doubao-plus-doctor --resume     # 人工验证完成后解除本地冷却
dsh-connect-doubao-plus-doctor --relay on   # 可选：对话改走真实浏览器（任务模式/生图仍走直连）

风控缓冲默认 3000 毫秒。命中带 verify/slide 判定的 710022004 后，账号池下一次直连请求会短暂等待，避免连续撞击多个账号。可用环境变量 `DSH_DOUBAO_RISK_RETRY_PAUSE_MS=0` 关闭这段缓冲。

# 冒烟探针（会消耗一次推理额度）
dsh-connect-doubao-plus-probe --prompt "hi"
dsh-connect-doubao-plus-probe --prompt "hi" --model 5 --thinking high --json
```

`probe` 的完整参数：

```
--prompt <text>              提示词（默认 "hi"）
--model <key>                模型 id，见上表
--thinking <low|mid|high>    推理强度
--project <id>               本轮新会话直接建在该项目内（等价 DSH_DOUBAO_PROJECT_ID）
--project-name <name>        按项目名解析，找不到就新建（等价 DSH_DOUBAO_PROJECT_NAME）
--json                       输出 JSON
--timeout <ms>               超时（默认 120000）
```

### 项目归档

豆包的会话归属只能**建会话时**确定：新建会话的 `/chat/completion` 请求在
`option.conversation_init_option.project_id` 里带项目 id，并重复在
`ext.general_task_param.task_input_json.project_context`。事后调用
`/im/project/move_conversation`（cmd 4603）会被服务端以 `712017004`（违反约束条件）
拒绝——2026-11-29 实测。因此插件在**发起新会话前**就解析好项目，把 `project_id` 带进请求体；
归档不再是 fire-and-forget，也不影响首字延迟。项目会话按「工作任务」形态发出
（`agent_mode 1` / `mode_id "3"`），与官方网页一致。

两种配置，id 优先：

| 配置 | 行为 |
| --- | --- |
| `projectId` / `DSH_DOUBAO_PROJECT_ID` | 直接使用该 id；id 不在账号里则 doctor 报 fail |
| `projectName` / `DSH_DOUBAO_PROJECT_NAME` | 按名字查（cmd 4605），查不到就建（cmd 4600），再建会话 |
| 都不填 | 完全不碰项目，新会话留在「最近」 |

设置文件在 `~/.dsh/dsh-connect-doubao.settings.json`（0600），也可以用探针验证一轮：探针会在
回合前后各查一次项目会话数，只有计数真的 +1 才输出「已在项目内」：

```bash
dsh-connect-doubao-plus-probe --prompt "hi" --project-name dsh-connect-doubao-plus
```

`doctor` 的 project 一项是**只读**的：只核对项目存在与否，不会替用户建项目——建项目这类写操作
留给第一轮真实对话。

`doctor` 输出六项独立结论：凭据 / 网页身份 / 账号 / provider 装配 / 额度 / 模型发现。
凭据只报**数量**，不报值。

---

## 开发

```bash
npm install
npm run typecheck   # 节点侧 + 浏览器侧两套 tsconfig
npm run build       # 两个 target：node(ESM) + browser(CJS)
npm run test        # 客户端产物格式回归
npm run check       # 以上全部
```

> ⚠️ 浏览器侧产物**必须是 CommonJS**：桌面外壳用 `<script>` 加载它，不加 `type="module"`。
> ESM 会直接抛 `Cannot use import statement outside a module`，
> 并让整个 web boot 失败（`1 entry did not activate`）。
> `tests/client-bundle-format.test.ts` 钉住了这条规则。

---

## 已知限制（请如实预期）

1. **使用非官方接口。** 豆包没有公开的第三方 API，本插件逆向其客户端行为。
   上游任何改动都可能让它失效，且**不会有预告**。
2. **`'4'`（豆包 2.1 Turbo「即将下线」）未实测。** 其余 5 个条目已实测可对话。
3. **无法从响应侧独立验证"确实是这个模型"。** 上游 SSE 的 `message.ext` 里有一个
   不透明标记（实测为 `38`），它**不是**版本号也不是档位，字节跳动从未公布其含义 ——
   所以**没有**一个响应侧的字段可以拿来证明"服务端真的用了你选的那个模型"。
   本插件能确定的是：它把 `model_item_key` 随请求发出（这已抓包确认）。
   至于服务端如何解释这个键，只能由服务端回答。
4. **豆包客户端不需要安装。** 登录态只来自浏览器扫码；会话在 Windows 上用 DPAPI、
   macOS / Linux 上用 AES-256-GCM 密封。数据目录只在两处还会被读到 ——
   模型清单缓存与「工作任务」模式的本地工作区 —— 自动探测几层（配置文件里的 `profileDir`、
   环境变量 `DSH_DOUBAO_PROFILE`、AppData 候选、运行中客户端的 `--user-data-dir`、限时扫盘；
   macOS 上另有 `~/Library/Application Support/Doubao`）；
   全落空时工作区退回临时目录，**不再影响登录**。
5. **风控滑块无法自动处理。** 触发后需在弹出的登录窗口里手动完成验证，再点一次「重新登录」。
6. **多账号，但没有区域切换。** 账号上限 20 个；额度耗尽、登录失效或账号限流可触发换号。请求已受理、已有输出或已取消时不换号重发，普通网络错误也不触发换号。导出的备份是明文 Cookie（导入前会逐个验证），请只保存在自己的设备上。签到需要本机装有 Chrome / Edge / Chromium：领取由官方活动页在一次性无头浏览器里完成（真实鼠标事件 + 只放行一笔领取请求），不读取、也不复用你日常浏览器的登录态。
7. **「工作任务」能跑，但扣不扣费取决于这一轮做了什么。** `agent_mode` 的取值是
   `2 = 普通对话`、`1 = 工作任务`（CDP 抓包实测，2026-10-22）。任务模式下服务端把每一轮交给
   `Agent-GeneralTask`，并由插件并发跑一个 `tool_local` 应答器（`msg/ack` →
   `upload_command_result` → `msg/complete`）把本地指令走完，所以不再必然回 `710010702`。
   **但纯文本、不触发本地工具的小回合，服务端会在 `ext` 里标
   `general_agent_task_mode: "simple"` 与 `mode_downgrade_reason: "success"`，此时活动赠送
   额度的 `usedAmount` 不变**（实测调用前后恒为 782，即「走降级、不计费」）。想让任务模型
   真正消耗付费额度，得让它执行多步工具/文档任务。这一条是实测结论，不是产品承诺。
8. **`model_item_key` 服务端不校验，所以「选中哪个模型」只能靠模式与账号决定。** 三条证据
   （2026-10-23）：
   1. CDP 抓到 App 选 2.1 Pro 时的真实请求：`model_item_key: "5"` + `mode_id: "3"` +
      `agent_mode: 1` + `general_task_param.runtime_type: 2`（本地电脑）。
   2. 用 `mode_id=3` + `key=5` 在对话模式发请求：正常回答，但与 `key=0` 无可测差异
      （耗时 15.1–17.6 s、长度 311–340 字，均在噪声范围内）。
   3. **真正的对照**：把三处 `model_item_key` 全部改成一个不存在的值直接发送，服务端仍返回
      200 与完整正常流，没有任何错误帧 —— 它不校验这个字段。
   所以 0.4.1 能提供的是**「工作任务模式 + 该 key」这一整组请求形态**（实测能出答案），
   而不是「服务端一定会用 Pro 而不是 Lite 来算」。要更强的模型，仍建议在豆包客户端里确认。
9. **本插件的设置不走宿主 settings，存在自己的 JSON 文件里。**
    `~/.dsh/dsh-connect-doubao.settings.json`，由插件自己写入（先写临时文件再原子重命名），
    读取也不依赖任何宿主服务在线。原因是宿主这条路对本插件**完全关闭**：它的 fiber 永远停在
    `state 1`（LOADING，和 `hmr`、`credentials` 一样），因此 `entry.fiber.runtime.Config`
    从不挂载 → 宿主 `describe()` 直接过滤掉这个命名空间 → 任何写入都以
    `No configurable plugin entry "dsh-connect-doubao-plus"` 失败。
    **历史上这个插件的设置一次都没能落盘过**（包括手工改的），所以卡片会出现「点了没反应 /
    `host did not persist the value` / 保存成功但刷新后回退」三种症状。
    schema 里仍然保留 `asVolatile()`：那是宿主侧的正当声明，一旦上游修好 fiber 生命周期，
    走宿主路径也不会再踩坑；只是在当前版本上它不再决定成败。`tests/store.test.ts` 和
    `tests/save-route.test.ts` 钉住文件语义与路由安全边界。

10. **读图需要本机有可用的官方页面通道。** 图片必须先由官方页面上传成资源 id，插件再把这个 id
    放进 `block_type: 10052` 附件块。没有可用的浏览器通道时，带图的请求会明确报错并提示先打开
    官方页面，而不是静默丢掉图片然后假装没看见。能力也逐模型：只有实测能读图的模型会在输入框
    提供图片入口。

---

## 加入交流群

装不上、扫码失败、遇到风控提示，或者想提新功能，都可以在群里问。

<table>
<tr>
<td align="center" width="240">

<a href="https://qm.qq.com/q/BIzP9pJOwM"><img src="docs/assets/dsh-connect-doubao-qq-group.png" alt="QQ 群二维码，群号 1109770369" width="220"></a>

**[QQ 群：1109770369](https://qm.qq.com/q/BIzP9pJOwM)**

</td>
<td>

- **安装与登录** —— 扫码窗口打不开、会话读不出来、多账号导入导出
- **风控与额度** —— `710022004`、滑块验证、额度与签到异常
- **模型与生图** —— 菜单里没出现的模型、读图与 Seedream 生图
- **新功能与反馈** —— 想加的能力、复现步骤、日志片段

> 提问时请附上系统版本、DSH 版本和 `dsh-connect-doubao-plus-doctor` 的输出。
> **不要**发 Cookie、`msToken` 或整段会话内容 —— 那些等同于账号密码。

</td>
</tr>
</table>

[**👉 点这里直接加群**](https://qm.qq.com/q/BIzP9pJOwM) · 也可以扫码，或用手机 QQ 搜索群号 **1109770369**。

---

## 免责声明

本项目仅供**个人学习与研究**使用。

- 使用本插件即表示你同意遵守**豆包（Doubao）的服务条款**；
- 使用风险自负，**本项目作者不对任何账号封禁、额度损失或数据后果承担责任**；
- 本项目与**字节跳动（ByteDance）**、**DeepSeek**、**DeepSeek Harness** 官方**无任何关联或背书**；
- 请勿用于商业用途或任何超出个人学习范围的场景。

---

## 致谢

- **原作者**：本项目由 **[@Wahwayhale](https://github.com/Wahwayhale)** 创建并维护上游仓库
  [Wahwayhale/dsh-connect-doubao](https://github.com/Wahwayhale/dsh-connect-doubao)，
  以 [MIT](./LICENSE) 许可证发布；本仓库是其 fork，上游贡献者名单见
  [contributors](https://github.com/Wahwayhale/dsh-connect-doubao/graphs/contributors)。
- **上游 PR 贡献者**（本 fork 已合并/待合并的改动来源）：
  - [chenyusheng](https://github.com/chenyusheng) — [#12](https://github.com/Wahwayhale/dsh-connect-doubao/pull/12) macOS/Linux 浏览器扫码登录支持
- [neu-meng](https://github.com/neu-meng) — [#21](https://github.com/Wahwayhale/dsh-connect-doubao/pull/21) macOS 客户端菜单模型发现（数据目录探测不再限定 Windows）
  - [zuosus](https://github.com/zuosus) — [#6](https://github.com/Wahwayhale/dsh-connect-doubao/pull/6) macOS 支持
  - [Chsw-CC](https://github.com/Chsw-CC) — [#4](https://github.com/Wahwayhale/dsh-connect-doubao/pull/4)、[#16](https://github.com/Wahwayhale/dsh-connect-doubao/pull/16) 会话续传健壮性修复（710020202）
- **dsh-connect-workbuddy** —— 本插件在**设计思路与插件结构**上借鉴了它的做法
  （loopback shim、provider 注册链路、设置卡片挂载、构建与打包约定），
  **所有代码均为独立实现**，未复制其源码。

## 第三方开源依赖

| 依赖 | 用途 |
| --- | --- |
| `@earendil-works/pi-ai` | 模型 provider 运行时（宿主提供） |
| `@deepseek-ai/*` | Harness 插件框架（宿主提供） |
| `@deepseek-ai/schemastery` | 设置 schema（宿主提供） |

运行时**不引入**任何第三方连接器插件。

## 许可证

[MIT](./LICENSE)
