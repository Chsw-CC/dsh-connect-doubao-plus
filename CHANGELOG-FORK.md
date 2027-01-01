# DSH Connect Doubao Plus 更新记录

Plus 与上游独立编号。这里记录 Plus 每次发布的变化和同步内容，原项目的发布历史见[上游更新记录](<./CHANGELOG.md>)。

## 1.25.0 — 未发布

- **CodeRabbit PR #33 旧线程补修**：网关 SSE 流在收到 [DONE] 后立即停止读取并取消响应体，已完成回答不会被 [DONE] 之后的垃圾/超限尾部改成失败；新增回归测试。
- **CodeRabbit 全量审查（v1.20.0..main）第 1–4 轮修复**，停止条件为连续两轮全量 0 发现：
  - **[major] 流预算切换时机**：`readFrames` 原先在首个「已解析帧」才从首字节预算切到空闲预算；SSE 注释不产生帧，纯心跳开头的流会被 4 分钟首字节预算误杀。现改为收到首个原始字节即切换，并新增注释首块回归测试。
  - **[minor] 环境变量预算越界**：`gatewayEnvMs` / `doubaoStreamIdleMs` / `turnBudget` 拒绝超过 2^31-1 ms 的值（Node 会将其钳为 1 ms 导致立即中止），回退默认值；`0` 仍表示禁用。新增越界回归测试。
  - **[major→实证排除] `engines.dsh` 预发布匹配**：DSH 兼容性检查（`dsh-app-boot`）使用 `semver.satisfies(version, range, { includePrerelease: true })`，`0.3.0-rc.5` / `0.4.0-rc.1` 均通过、`0.5.0*` 拒绝；清单测试升级为真实 semver 匹配断言（新增 `semver` 开发依赖），不再只查范围文本。
  - **[major] SSE 解析缓冲无上限**：无换行 torrent 可无限增长 `lineParts` / `frame.data`，且 `onChunk` 会持续续期看门狗。现对未完成行与未完成帧的数据行设 16 MiB 字节 + 65,536 段双重上限（空 `data:` 行按 1 字节/行计入），超限抛 `StreamParseOverflowError`，两个消费端转为可重试网络错误；新增 2 项回归测试。
  - **[minor] ACP 步骤未计入 `reasoning`**：工具/计划步骤原先只经 `onThinking` 发出，返回结果的 `reasoningText` / `thinking` 与用量统计不含步骤，非流式调用方完全丢失步骤。现步骤同步写入 `reasoning` 累加器。
  - **[major] 宿主看门狗与心跳不一致**：宿主 `dsh-llm-pi-ai` 的 `idleWatchdog` 只在 provider 流产出块时续期（`pulse()` 从未被调用，已对 app.asar 实证），SSE 注释心跳到不了宿主——纯心跳长任务会在 30 分钟被宿主中止，尽管插件自身活动感知看门狗会保持其存活。宿主侧 `streamIdleTimeoutMs` 改为固定 24h 最后兜底（死 socket 仍由插件 30 分钟生命周期计时器捕获），env 旋钮只调插件自身的活动感知预算。
- **CodeRabbit 全量审查（v1.20.0..main）第 5–11 轮 + PR 审查修复**（停止条件不变：连续两轮全量 0 发现）：
  - **[major] 解析溢出误判为限流冷却**：`StreamParseOverflowError` → `DoubaoUpstreamError` 转换处把 `error.retryable` 传给了第三个构造参数，而该参数是 `rateLimited` 而非可重试性——解析溢出会按风控命中冷却账号，同时把失败上报为不可重试。现拆分两条路径：溢出 → `transport: true`（`isRetryableFailure` 据此判可重试），静默超时保持原转换。
  - **[minor] 网络分块粒度不再改变判定**：`addLinePart` 片段数超限时合并已有片段而非抛错（修复逐字节分块送达的合法 70 KiB 行被误判溢出）；片段行预算另加 16 字节余量，使线路前缀（`data: ` / `\r`）不会让上限附近的同一内容「单块成功、拆分失败」——值级 `frameDataBytes` 上限仍是权威边界。新增逐字节分块与上限边界回归测试。
  - **[minor] 步骤行独立成行、且不再冒充「有回答」**：TS 侧 `reasoning` 只累加真实思考块，有序 `reasoningAll`（思考 + 步骤）供给 `reasoningText`；仅步骤且以 `max_tokens` 结束或无回答的轮次重新判为截断/空回复（第 6 轮）。步骤行在前文不以换行结尾时补 `\n`，且 `onThinking` 与缓冲区收到同一文本（第 10 轮）。Python 网关同步：新增 `steps` part 类型，流式/非流式两条循环都将其作为 `reasoning_content` 增量转发但不计入空回复检查；无尾换行的思考后步骤补换行（第 10 轮 + PR #33）。
  - **[major] pi-ai 版本断言的拒绝路径有测试**：提取纯核心 `assertPiAiVersion` 与清单遍历 `findPiAiVersionIn`，「无法解析」「版本不支持」两个拒绝分支与基于夹具的清单发现均有用例覆盖（第 6 轮）。
  - **测试强化**：mid-turn 集成测试等待 🔧/✅/📋 三种步骤全部到达后才释放答案，并断言文本仍为空（第 7 轮）；步骤断言改为全文比对（精确换行位置 + 去重），`reasoningText` 必须等于实时流拼接（第 11 轮）；Python 网关新增步骤补换行与 `steps` 类型不计入空回复的用例。
  - **[minor] 部分回答上的溢出/超时不再自动重试**（第 12 轮）：直连与网关在已向客户端送出回答、推理或图片后遇到解析溢出（网关同时覆盖超时），改为 `truncated: true` 且不带 transport 标记——`isRetryableFailure` 不再对客户端已见一半的回答自动重试（重试会开新线程并重复可见内容）；尚未收到任何内容时仍是可重试传输错误。新增 5 项 TS 契约测试（含仅推理的部分回答）。
  - **[minor] 步骤换行状态不再被正文覆盖**（第 12 轮）：Python 网关 `prev_ends_nl` 仅在 reasoning/steps 通道更新——正文块属于 `content` 通道、不进入 `reasoning_content`，此前正文的尾换行会让其后的步骤行失去补换行，思考与步骤被拼到同一行。新增回归测试。
- **CodeRabbit PR 深度审查（head 36cd9de）5 项修复**：
  - **[major] 静默超时不再触发账号限流冷却**：直连路径把 `StreamSilenceError.retryable`（true）传进 `rateLimited` 构造参数——普通超时被当作滑块风控命中（账号冷却数分钟），且缺少 transport 标记反而不可重试。现改为：未交付内容 → 可重试传输错误；已交付内容 → 不可重试 truncated。ACP 路径 `toUpstreamError` 的同款误用（`acp_timeout` → rateLimited=true，被分类为 rate_limited 并记录冷却）一并修正。
  - **[minor] 完成帧不再随溢出一起丢弃**：`push()` 在后续行超限时会丢弃本批全部帧——探针实证「答案帧与溢出 torrent 同块送达」会让完整回答看起来像可重试失败。现溢出被暂存，`readFrames` 交付完成帧后再抛出；在终止帧处停止的消费者（SSE_REPLY_END）完全看不到它。新增 3 项回归测试（含终止帧在前 → 成功、垃圾数据在前 → truncated 两项端到端探针）。
  - **[minor] 任务占位文本不再计为部分回答**：`agent_err_real_answer` 占位文本进入 `notifyTexts` 但从不经 `onText` 交付——部分回答判定改为统计真实交付数（`deliveredNotify`）；尚未交付内容且已识别任务运行时错误时，溢出暴露 `CODE_TASK_RUNTIME_UNAVAILABLE` 的恢复路径而非通用网络错误。
  - **[minor] ACP 中途超时在已交付内容后不再自动重试**：`content`/`reasoningAll` 已交付后 `client.prompt` 超时，`toUpstreamError` 保留 504，而 `isRetryableFailure` 先检查 `httpStatus >= 500`，shim 会对已见一半的轮次自动重试（开新线程、重复可见内容）。现改为 truncated 且不带 httpStatus；未交付时保留 504 可重试恢复。新增独立测试文件（模块加载前钉住环境变量缩小 RPC 超时）。
  - **[minor] 网关 ACP 流式改为增量消费**：此前 `stream=true` 请求用 `list()` 收完整个回合才启动 SSE，工具/计划步骤在生成结束后才到达客户端（探针实证阻断实时交付承诺）。现窥探首个 part（会话设置边界，保留 `auto` 回退），其余按 CLI 产出增量送达；流循环 finally 关闭 parts 源，被放弃的 ACP 流经生成器 finally 取消 CLI 轮次；生成器 `completed` 标志在终止 yield 之前置位，「end」之后关闭不会误触取消。
- **CodeRabbit CLI 第 14 轮修复（4 项）**：
  - **[major] ACP 流式回退边界推迟到首个可交付片段**：`meta` 在 `client.prompt()` 启动前就产出，只窥探 meta 仅能捕获会话准备错误——CLI 在交付任何内容前失败时 `auto` 模式不再回退 HTTP（旧 `list()` 能捕获同一次失败）。现越过 meta 再窥探首个可交付片段，此前的 `AcpError` 仍走既有回退路径；首次交付后转为增量送达。
  - **[major] 「已交付」按实际回调判定而非本地缓冲区**：非流式 shim 路径不提供 onText/onThinking（结果对象是唯一交付，失败轮次不会发生交付），本地缓冲区非空不代表客户端已见内容。ACP 超时与网关溢出/超时的部分回答判定改为只统计回调实际推送的内容；网关缓存的图片 URL 不再计为已交付（图片随成功返回后的结果交付）。新增非流式可重试性回归测试（TS 2 项 + 网关 1 项）。
  - **[minor] 同块探针测试真正同块**：结束帧与超限尾部此前分别 enqueue，消费者可在读取尾部前于结束帧退出，测试无法防止修复回退。现拼接为单一数据块传入。
- **CodeRabbit CLI 第 15 轮修复（5 项：3 修复 + 2 实证排除）**：
  - **[major] 回调返回值显式报告「已写入客户端」**：回调存在 ≠ 内容已交付——图片请求的 `onText` 是活动心跳（`onActivity`），不写正文；非流式调用方只拿到结果对象。`onText`/`onThinking` 返回契约扩为 `boolean | void`（`true` = 已写入最终客户端）：shim 流式回调返回 `true`，活动心跳不返回。ACP / 网关 / 直连三条传输的部分回答判定、包装回调的 `emittedText`（回退规划）全部改按交付上报判定；缓存图片不再计为已交付（图片随成功返回后的结果交付）。
  - **[major] 网关分派层对未交付的可恢复失败重试一次**：任何内容交付前发生的静默超时/溢出，分派层重发一次——`truncated` 即交付信号，客户端已见输出后重发会重复可见内容，故此类错误仍直接传播。避免可恢复失败直达用户（路径指令：「A failure the plugin can retry should not reach the user」）。新增「首次连接被重置、第二次成功」分派重试测试。
  - **[major→实证排除] `piAiVersionCheck` 无默认参数**：参数为 `version: string | undefined`，测试显式传 `undefined` 正确进入「无法读取版本」分支；`resolvedPiAiVersion` 的 mock 属于另一个 runDoctor 用例（其断言的正是「不支持版本」分支）。
  - **[major→实证排除] 静态导入不会在 apply() 前失败**：pi-ai@0.82.1 的导出面已在 1.24.0 对 tarball 实证（两种导入形式均可解析）；版本断言位于 `createDoubaoAdapter`（装配期），`index.ts` 的 try 隔离适配器创建/注册失败——设置页、路由与签到照常运行（详见 1.24.0 记录与隔离测试文档）。
- **CodeRabbit CLI 第 16 轮修复（4 项）**：
  - **[major] 网关 ACP 响应源显式可关闭**：流式路径不再用普通生成器包装 `first_parts` + acp_gen（外层生成器未启动时 close() 不会运行 finally，可能跳过内部取消/注销/释放锁）。新增 _AcpResponseStream：close() 无论是否开始迭代都关闭内部 stream_acp_parts()，把取消 CLI 轮次、注销 update/activity 监听器、释放会话锁的清理贯穿到底；sw.start() 失败同样先关闭响应源。Python 新增两项回归测试：首个步骤已交付且 client.prompt() 阻塞时关闭响应源（断言 client.cancel(sid)、两个监听器注销、同一会话锁可再取得）与未开始迭代即关闭。
  - **[major] 未交付的网关静默首字节超时现在由分派层重试**：确认 chat() 直接走 streamChat()；首次请求只发响应头不发任何正文、触发首字节超时，第二次成功——客户端只收到成功结果，且服务端记录两次请求。ACP 未交付的 504 超时也纳入同一分派重试（仅 504 网络/超时，不重跑工具副作用）；新增 StreamCallbacks.onRetry 供分派层通知调用方清空失败尝试的缓冲状态；新增 `tests/acp-dispatch-retry.test.ts` 覆盖首次静默、第二次成功的 ACP 回合。
  - **[major] shim 仅在文本实际发送后才报告交付**：onText 不再无条件返回 `true`，改为返回 `visibleContentSent`——配额提示暂存前缀、工具仿真围栏/待判定尾部、纯空白被 `emitContent()` 丢弃时均为 `false`，后续超时保持可重试；shim 实现 onRetry 复用统一的重置逻辑清空各尝试累积状态（账号切换同样复用）。新增端到端回归测试：首次仅收到被暂存的额度提示前缀后连接重置，重试成功且客户端只见第二次结果。
  - **[major] 重试前检查回调确认的实际交付，且交付后任何异常统一截断**：streamChat 在 ACP/网关分派层用 `trackDelivery` 包装回调，重试条件同时要求 !track.delivered()；gatewayStreamChat 对已交付后的所有异常（包括普通流读取重置与 SSE error 帧，不再仅静默超时/溢出）统一去掉 transport/httpStatus 并置 `truncated`: true；ACP 已交付后的任何失败同样如此。新增「确认交付后在 reasoning 增量之后断连」回归测试：只发一次请求、isRetryableFailure 为 false。

- **CodeRabbit CLI 第 31 轮修复（8 项：7 修复 + 1 实证排除；PR 渠道同 head 交叉审查 0 发现，CLI 发现均为边缘深化）**：
  - **[major] 隔离重试失败时保留检疫记录与原映射**：round 30 的 `prepare()` 在检查结果前就删除检疫记录并遗忘映射——第二次隔离失败虽抛错，但第三次请求已无检疫记录，可直接新建会话与未隔离旧回合并行。现先检查 `outcome`：失败保留两项状态并继续拒绝；成功后才清除检疫、遗忘映射、新建会话。
  - **[major] 文件写入与会话中止纳入同一生命周期**：`abort_session()` 拒绝 pending prompt RPC 但不等正在执行的写入——`fs/write_text_file` 在读取线程上运行，宽限期结束后清理代码遗忘映射并释放锁，新回合可与旧写入并发修改文件。现写入全程持有 `_side_effect_barrier`，`abort_session` 先限时（5s）取得屏障再清理：在途写入必然结束后才报告隔离成功；等待超时返回 -1（进入检疫流程）。
  - **[major] 副作用监听器在 prompt 启动前注册**：round 30 的注册时机晚于两次 `next(acp_gen)` 预读——第二次预读已启动 prompt 工作线程，其间的文件写入丢失。现注册移到 `acp_gen` 创建后、任何预读前；回退 HTTP 路径、非流式完成、流式 finally、外层 UpstreamFailure 处理器四个出口全部注销（holder `done` 标志 + 惰性自移除兜底）。会话 ID 从 meta part（CLI sid）回填，通知按会话归属过滤：仅本会话或无法归属（无 sessionId）的写入计入——他会话写入不再污染本回合的 truncated 标记。
  - **[major] 网关把文件写入副作用以活动帧告知插件**：写入置位 `tool_step_emitted` 只影响错误帧的 truncated 标记——「写入后静默直至插件预算超时」场景无错误帧，插件收到裸传输错误仍会重发。现监听器在 SSE 已启动时即时发出 `doubao_tool_activity` 帧；预读窗口内的写入（SSE 未启动）在流开始后补发 catch-up 帧。插件侧记录该信号（round 27），静默超时按副作用转为 truncated，重发被阻止。新增「工具活动帧后静默」测试断言恰好一次请求。
  - **[major] `isRetryableFailure` 显式拒绝 truncated**：网关错误帧的合成 502 使 truncated 错误仍被分类为可重试上游 5xx——shim 据此给客户端标 `x-should-retry: true`，客户端重提交可能仍在运行的任务。现 truncated 一票否决：插件分派与客户端重试指引都不会重发。新增 `GW_ACP_TIMEOUT` 等测试已覆盖。
  - **[minor] 副作用监听器注册纳入清理作用域**：round 29 的注册位于 `prepare()` 之后、prompt 的 try/finally 之前——prepare 期间到达的取消（取消检查抛出）或 `stageAcpImages` 失败会泄漏全部订阅到共享客户端。现取消检查与图片暂存包裹进与 prompt 相同的清理作用域：早期退出同样执行监听器移除、idle 计时器清理与 abort 监听器注销。
  - **[minor] doctor 版本测试让网关探测成功**：共享模块 mock 固定 `gatewayProbe → ok:false`，`report.ok === false` 与版本检查无关——「不支持的版本被报告为成功」的回归仍会通过。现该用例改用健康探测，隔离版本检查为报告失败的唯一原因。
  - **[minor Question→实证排除] 分派重试前必调用 onRetry 清空缓冲**：与 round 29 同源核查——三处分派循环重试前都调用 `onRetry`，shim wrapped 回调重置缓冲；pinned 测试断言客户端只收到第二轮文本。
- **CodeRabbit CLI 第 30 轮修复（8 项：5 修复 + 2 实证排除 + 1 加固）**：
  - **[major] abort 失败后隔离检疫，同一 key 不在未隔离会话上启动新回合**：round 29 让 `abort_session()` 在门控不可得时返回 -1 不做清理，但调用方（stream_acp_parts 的取消清理）忽略返回值继续遗忘映射并释放锁——旧会话未隔离、其 fs/write_text_file 仍可执行，同 key 新回合可与旧回合的写入并行操作同一工作目录。现调用方按返回值分支：abort 失败且 worker 仍存活 → 将 key 检疫（记录未隔离 sid、**不**遗忘映射），下一回合 `prepare()` 先重试隔离（此时门控大概率已释放）、成功后遗忘映射新建会话；重试仍失败则报 `acp_unavailable` 而非在未隔离会话上开工。abort 成功或 worker 已退出 → 维持原遗忘逻辑。
  - **[major Question] 网关侧 fs 写入纳入副作用跟踪**：与 TS 侧 round 29 同构——Python 网关的 `AcpClient` 直接执行 `fs/write_text_file`，无 steps/工具活动信号，「推理片段 → 文件写入 → 无工具更新 → CLI 退出」的 `acp_exit` 错误帧不带 truncated，分派重发会二次写入。现 Python `AcpClient` 新增 `on_side_effect` 通道（写入成功即通知），网关 ACP 回合注册监听器置位 `tool_step_emitted`，其后的任何错误帧均标 truncated，分派不重发；流式 finally 在成功与失败路径都注销监听器（防泄漏到后续回合）。
  - **[minor] 成功回合也注销副作用监听器**：round 29 的 `offSideEffect()` 只在 `!completed` 分支执行——共享客户端上连续成功回合不断积累闭包，后续文件写入遍历全部历史监听器。现注销移到两条路径共用的清理段；失败路径仍保持「排空结束后才注销」的顺序。
  - **[minor] 读取异常 name 访问加可选链**：`controller.error(null/undefined)` 拒绝流时，`error.name` 属性访问抛 TypeError 掩盖真实读取失败并跳过网络错误包装与 truncated 标记。现可选链读取，null/undefined 拒绝值正常进入后续分类。
  - **[minor] 统一完整行与分片行的 CRLF 计量**：完整行先剥 `\r` 再检查（M+15 内容通过），分片行的 `addLinePart()` 先计入 `\r`（同输入以 M+17 报错）——同一条行因网络分片不同而结果不同。现完整行在剥 `\r` 前测量，两路径一致计入 `\r`；补 CRLF 边界测试。
  - **[minor] 源码检查复用经过反例测试的检测器**：round 29 的源码断言用的是第二份正则副本——若实际检查再漏掉 default+namespace 导入而当前源码恰好干净，全部断言仍通过。现源码检查改为直接断言 `rejectsPeerImport(source)` 为 false，反例与实际检查共用同一检测逻辑。
  - **[major Question→实证排除] 分派重试前必调用 onRetry 清空缓冲**：三处分派循环（路由 planAttempts 循环、网关 gatewayAttempt、ACP acpAttempt）在开始下一次尝试前都调用 `options.callbacks?.onRetry?.()`，shim 的 wrapped 回调含 `onRetry: resetAttemptBuffers`——chunkRaw/pendingText 残留不会参与新回复组装。现有 pinned 测试（缓冲配额前缀重试）已断言客户端只收到第二轮文本（round 28 加固为精确相等）。
  - **[major Question→实证排除] readFrames 超时路径取消底层 reader**：`readFrames` 的 `finally` 在每个出口（含 `StreamSilenceError` 传播）先 `await reader.cancel()` 再 `releaseLock()`——超时错误到达分派层前旧连接已取消，重试不会遗留仍在运行的旧请求；限时竞态中未决的 read 调用随 cancel 完成收尾。行为不变，文档化验证。
- **CodeRabbit CLI 第 29 轮修复（10 项：7 修复 + 1 由纯函数化消解 + 2 第三次实证排除；审查渠道按限额轮换：CLI 限流 4 次期间用 PR 渠道完成交叉审查并 0 发现）**：
  - **[major] `abort_session()` 门控获取失败时不再无门控清理**：`GATE > SEND` 只约束一次发送——多个排队请求可串行占用门控超过单次等待，限时获取失败后原实现仍无门控地标记中止并拒绝 pending，而目标请求的发送仍在途：调用方已收到 `acp_cancelled`，旧 prompt 随后仍送达 CLI 并可能执行工具，原子中止保证失效。现门控获取改为循环重试（中止随任一持有者释放即取得门控）；仍未取得则记录日志并返回 -1，**不做任何清理、不按成功返回**。新增「门控持续被占→abort 返回 -1 且零清理」测试。
  - **[minor] 发送预算预留门控余量**：`DOUBAO_ACP_SEND_TIMEOUT_SECONDS = threading.TIMEOUT_MAX` 能通过校验，但 GATE 随之升至 TIMEOUT_MAX + 1，`Lock.acquire(timeout=...)` 全部抛 OverflowError。现预算解析为纯函数 `resolve_acp_budgets()`：发送预算无法与门控余量同时满足上限时回退默认值，GATE 封顶 TIMEOUT_MAX。
  - **[minor] 预算测试改为纯函数直测，不再重载模块**：`importlib.reload(acp_mod)` 会重建 `AcpError`，测试文件与 `acp_chat.py` 持有的仍是旧类绑定——真实 `AcpClient.request()` 抛出的新类异常不再通过 `_run_prompt()` 的 `isinstance` 检查，错误码被改写为通用 `acp_error`；且重载式恢复夹在 `patch.dict` 内，模块最终残留缩短后的预算。现删除重载测试，`_env_seconds` 支持注入 env 映射、预算解析为纯函数直测——模块状态零污染，恢复问题随之消失。
  - **[major] 客户端执行的 `fs/write_text_file` 纳入副作用跟踪**：CLI 经 fs 请求让插件直接写文件，该写入不携带 `sessionUpdate` 工具事件——「读取、追加写入、无工具通知、prompt 超时、确认取消」序列下，确认取消的超时仍保留可重试 504，分派重发会二次追加。现 `AcpClient` 新增 `onSideEffect` 通道（写入成功即通知，sessionId 可选）；ACP 回合注册副作用监听器（归属本会话或无法归属时计入 `sawToolActivity`），并保持注册直到排空结束——超时边界落地的写入仍被记录。过高标记只会阻止一次重试，漏标才会重放副作用，取保守方向。
  - **[major] 非流式回调补 `onRetry` 停止旧回合**：内层传输分派可自行重发「已 ACK 但未交付」的尝试，非流式 `turnCallbacks` 无 `onRetry`——重发对本层不可见，新 ACK 覆盖 stopper 记录的旧回合 ID，旧生成在服务端继续运行消耗额度。现非流式回调补 `onRetry`（停止已记录回合 + 重置 stopper），与流式路径的重置语义一致。
  - **[minor] 静态导入检查补两种漏检形式并自证**：`import Schema, * as schema from '@peer/...'`（默认+命名空间组合）与副作用 `import './doubao-config.ts'`（无 `from`）都能绕过检查。现绑定分支补默认+命名空间，配置模块检查合并 from 与副作用两种形态；并以源码字符串断言自证七种禁止形式全部被拒、合法 node: 导入放行——正则回归无法再静默放松检查。
  - **[major Question→第三次实证排除] task-fallback 后网络重试保持普通聊天**：`network-retry` 虽带 `dropsTaskMode: false`，但调用方在 task-fallback 后置粘性 `taskModeDropped` 并同步改写 `facts.taskMode = false`——第三次重试请求仍解析为普通聊天，不会重新进入已确认不可用的任务运行时（round 21 机制，round 26/27 已两次核实）。
  - **[major Question→第三次实证排除] shim 写出分支返回契约完整**：与 round 28 相同的核查——`onThinking` 写出后返回 true；`onText`/`onTurnIds`/`onAccepted` 返回实际交付状态（含 ACK/acceptance 触发的缓冲刷新分支），仅缓冲内容时保持 false/void。
- **CodeRabbit CLI 第 28 轮修复（9 项全部处理 + 2 项预存 e2e 回归修复）**：
  - **[major] 网关侧 ACP 超时错误标记 truncated，重试不进入未确认会话**：网关侧 RPC 超时 → 本地 worker 退出、finally 取消 CLI 轮次，但 worker 退出不确认 CLI 已处理取消（CLI 可能仍在生成甚至执行工具）。此前 acp_timeout 经 round 26 分类为 network（可重试），分派重试会复用仍在运行的会话。现网关错误出口把 `acp_timeout`/`acp_idle_timeout` 一律附加 `truncated: true`——插件分派按 `!error.truncated` 直接上报失败而不重发。同时回答 round 28 的工具副作用 Question：无论工具是否已执行，超时后取消未确认即不可重试。
  - **[major] 排空期间保留仅记录副作用的监听器**：round 25 为防迟到文本污染交付状态，在取消+排空前移除了全部输出监听器——但超时边界正在执行的工具其 `tool_call` 事件在移除后才到达，`sawToolActivity` 不再置位，确认取消的 504 保持可重试，分派重发会再次执行工具。现排空期间挂一个只记录 `sessionUpdate` 含 tool 的监听器（丢弃文本、不碰交付状态），排空结束即移除。假代理新增 `FAKE_ACP_LATE_KIND=tool`（迟到工具事件），新增测试断言确认取消的超时因迟到工具事件而 truncated。
  - **[major] 生产者错误帧携带 `upstream.kind`**：`_SseWriter.error` 只发 `code`，verify 分类的 710022004 丢失 kind，插件数字分支把验证挑战也归为 throttled（暂停账号）而非 rate_limited（引导用户过滑块）。现错误帧统一携带 `upstream: {kind}`；新增生产者级 Python 测试（断言实际 SSE 载荷含 upstream.kind 与 truncated 标记）+ 消费者级 TS 测试（verify 710022004 → rate_limited、rateLimited=true、不可重试）。
  - **[major] 门控预算强制大于发送预算**：操作者把 `DOUBAO_ACP_GATE_TIMEOUT_SECONDS` 配为低于发送预算（如 0.1 < 15）时，`abort_session()` 的限时门控获取会在发送仍在途时超时，其锁内清理报 `acp_cancelled` 而被阻塞的发送随后恢复、旧 prompt 仍送达 CLI——原子中止保证失效。现加载时强制 `GATE = max(GATE, SEND + 1)`：门控超时只可能发生在发送已超时释放门控之后，清理不再与活跃写线程竞争。新增模块重载 clamp 测试。
  - **[minor] 非流式分支同时消费 `plan_steps`**：round 27 让计划事件产出独立 part kind，但非流式（list 路径）只接受 `steps`——同轮含计划+正文时，流式显示计划、非流式的 reasoning_content 丢失计划。现两个分支都接受两种类型，均不计入空回复判定。
  - **[trivial] 测试精确断言替代 contains**：emulated-stream 的模拟回退测试 `toContain('NEW')` 也接受「先流式输出再在完成帧重放 result.text」（NEWNEW）的错误路径——改为解析 delta.content 精确 `=== 'NEW'`；网关缓冲配额通知测试同样改为解析 SSE 增量精确 `=== 'Recovered'`。
  - **[major Question→实证排除] shim 写出分支返回契约完整**：逐一核查四个回调——`onThinking` 写出后 `return true`；`onText` 返回 `visibleContentSent`（配额守卫/围栏尾部/空白丢弃保持 false）；`onTurnIds`/`onAccepted` 在 ACK/acceptance 触发 `flushEmulatedText()`（经 `emitContent` 真实写出时置位 `visibleContentSent`）后返回实际交付状态。接受通知触发的缓冲刷新分支正是审查者担心的路径，已被 round 17 的「ACK flush 后超时按 truncated」测试钉住。
  - **[预存回归] e2e 流契约修复（test_e2e 首次纳入测试轮换）**：`doubao_conversation_id` 元数据帧此前被插在 finish 与 usage 帧之间，违反测试钉住的 OpenAI 流式约定（usage 必须紧跟 finish 之后）——该回归由早前轮次引入但 test_e2e 从未在 `npm run check` 关联的测试命令中运行而漏检。现元数据帧移到 finish 之前；test_05 的 finish_reason 推导加固 `choices` 空数组守卫；test_e2e 纳入测试命令（93 项 Python 测试）。
- **CodeRabbit CLI 第 27 轮修复（8 项：6 修复 + 2 实证排除）**：
  - **[minor] Python 步骤格式化器：首次 tool_call 省略 status 默认 pending**：round 26 只修了 TS 侧（`createAcpStepFormatter`），Python 镜像 `create_step_formatter` 仍读不存在的历史状态返回 None，合法的等待步骤在网关路径丢失。现同步区分 `tool_call`（省略 → pending）与 `tool_call_update`（省略 → 保持上一状态），并更新 Python 测试断言等待步骤输出、`tool_call_update` 无历史时不输出。
  - **[minor] 计划更新不再算工具副作用**：`create_step_formatter` 同时把 plan 转为展示步骤，网关原以展示用的 `steps` part 判定副作用——仅收到计划、尚未执行任何工具就超时的回合也被标 truncated，阻断非流式调用原本安全的重试。现工具事件产出 `steps`、计划事件产出独立的 `plan_steps` part：网关两者都转发为 reasoning 展示，但只有 `steps` 置位副作用标记；计划轮失败保持可重试。新增 Python 测试断言 part kind 区分。
  - **[major] 排空确认绑定到本轮 prompt 的 RPC ID**：等待者只按 sessionId 关联——同一会话上旧 prompt A 超时未确认后，新 prompt B 也超时并注册排空等待者，A 的迟到响应会按会话唤醒 B 的等待者，B 的排空被误确认（其重试可能覆盖仍在运行的 B）。现客户端记录每会话**当前** prompt 的 RPC ID（`currentPromptId`），迟到响应只有属于当前 prompt 时才唤醒排空；prompt 正常完成同样解除绑定，`stop()` 清理。新增两层测试：配置 RPC 的迟到响应不确认排空；旧 prompt 的迟到响应不唤醒新 prompt 的排空。
  - **[major] 只登记超时的 `session/prompt` 为排空等待对象**：原条件登记所有带 sessionId 的 RPC——迟到的配置响应（如 `session/set_config_option` effort 超时）会错误确认本轮 prompt 已排空，后续重试可能与未结束的 prompt 重叠。现仅 `method === 'session/prompt'` 的超时才登记（并绑定当前 prompt ID）。假代理新增 `FAKE_ACP_HOLD_METHODS`/`test/release releaseMethod` 机制，测试精确控制每个 RPC 响应的到达时机。
  - **[major] 工具副作用后流断开（无错误帧）不再重发**：round 25 的 truncated 标记只在错误帧抵达时生效——工具已执行但连接在错误帧之前重置（或静默超时）时，插件收到裸传输错误，非流式调用无交付回调，分派重发会再次执行工具。现网关在工具步骤行后即时发送专门的 `doubao_tool_activity` 帧；插件记录该信号，错误出口把工具活动视同已交付——后续任何失败（含裸读取错误）均标 truncated，分派不重发。新增「工具活动帧后 socket 死亡」测试断言恰好一次请求。
  - **[major Question→实证排除] pi-ai-version 运行时不导入 semver**：`src/pi-ai-version.ts` 仅静态导入 `node:fs`/`node:path`/`node:url`——版本范围判定用正则解析 major/minor、peer 定位用 `import.meta.resolve` + manifest 向上遍历，全程零第三方依赖。`semver` 只出现在 devDependencies（若有也仅测试用），生产包只装生产依赖时版本检查照常加载。前提不成立。
  - **[major Question→实证排除] task-fallback 后的网络重试保持普通聊天**：与第 26 轮发现 4 同源。task-fallback 运行后调用方置粘性 `taskModeDropped = true` 并同步改写 `facts.taskMode = false`；后续传输错误的 `failureOf`/`nextAttempt` 都用改写后的 facts，`network-retry`（dropsTaskMode: false）在 `attempt` 中仍解析为 taskMode: false。双重保证不会重新进入已确认不可用的任务运行时。
- **CodeRabbit CLI 第 26 轮修复（9 项：7 修复 + 1 实证排除 + 1 已知限制）**：
  - **[major] 网关 truncated 标记只认工具副作用，不认正文**：round 25 用 `tool_step_emitted || emitted_content > 0` 标记 truncated，但「网关已发送正文」≠「最终客户端已见正文」——非流式调用只把正文存入插件缓冲区。正文交付与否由插件侧 `track.delivered()` 判定（流式调用经 onText 上报）；网关再按正文标记 truncated 会错误阻止未交付回合的安全重试。现网关只按 `tool_step_emitted`（真实副作用）标记。
  - **[minor] 增量消费期间的 AcpError 保留业务分类**：首个片段之后从 `_run_prompt` 冒出的 `acp_idle_timeout`/`acp_timeout` 等已分类错误，原经通用异常分支统一压成 `kind="server"` 并丢弃 `AcpError.code`。现通用分支之前单独转换 AcpError：超时类映射为 network、其余 server，并保留其业务码。
  - **[minor] 首次 tool_call 省略 status 默认 pending**：ACP v1 允许首个 `tool_call` 省略 `status`（默认 pending）。原逻辑对无历史的首次调用读 `lastState`（undefined）返回 null，合法的等待步骤不显示。现区分 `tool_call`（省略 status → pending）与 `tool_call_update`（省略 status → 保持上一状态）。更新步骤格式测试。
  - **[major Question→实证排除] 任务回退后网络重试不重新启用任务模式**：task-fallback 运行后，调用方用粘性 `taskModeDropped` 标志（`attempt` 中 `plan.dropsTaskMode || taskModeDropped ? false : facts.taskMode`）与同步更新的 `facts.taskMode` 线程化——后续 network-retry（`dropsTaskMode: false`）仍解析为 taskMode:false，已确认不可用的任务运行时不会被重新启用。round 21 的该机制已覆盖此路径。
  - **[major] 数字 710022004 区分验证挑战与普通限流**：710022004 兼作滑块验证挑战与普通限流。round 25 的数字码分支不区分，验证挑战会被归为 throttled（暂停账号）而非 rate_limited（引导用户过滑块）。现按 `upstream.kind` 区分：verify → rate_limited，其余 → throttled，与字符串码分支一致；两者均不可重试。
  - **[major] 取消未确认时超时不再可重试**：round 25 的排空等待代理迟到的 `cancelled` 响应，但 `waitForLateSettle` 超时与完成都正常返回，分派重试无法区分「取消已确认」与「等待超时」——CLI 在 1000ms 排空窗口后才发出旧回合尾随更新时，复用同一会话的重试仍会吸入。现 `waitForLateSettle` 返回是否确认；排空未确认（超时）时，超时错误标记 truncated，阻止复用未确认会话的重试。新增「取消响应延迟 1500ms（超排空窗口）→ 超时不可重试」测试。
  - **[minor] 中止测试加完成期限**：原 GW_RETRY_ABORT 测试即使重试等待完全忽略 abort 信号也会通过——等满 5s 后第二次 fetch 因信号已中止被 Node 在发送前拒绝，仍得到 AbortError + 一次请求。现 abort 后竞态 1s 完成期限（明显短于剩余等待），等待未在中止后立即结束则测试失败。
  - **[minor] 注册隔离测试断言模型发现未注册**：两个隔离测试（适配器构建失败、目录注册失败回滚）原未断言 `registerModelDiscovery` 未被调用——移除 round 25 的门控守卫测试仍通过。现补该断言。
  - **[major→已知限制] 连接在错误帧前重置时的工具重发**：round 25 的 truncated 标记仅在错误帧抵达时生效；若工具已执行（副作用）但连接在错误帧之前重置，插件收到的是可重试传输错误，分派重发会再次执行工具。完整保证需网关幂等键（按请求去重）或网关显式确认「无副作用」——二者均超出插件级改动。鉴于插件↔网关走 localhost（重置极罕见）、且触发窗口狭窄（工具步骤与错误帧之间），round 25 的 truncated 标记已覆盖常见失败路径，此项记为已知限制。
- **CodeRabbit CLI 第 25 轮修复（10 项全部处理）**：
  - **[major] ACP `stop()` 先终止进程再关闭 stdin**：原顺序先 `stdin.close()` 再 `kill()`——写线程阻塞在 `stdin.write()` 时持有管道写锁，缓冲管道 close() 会刷新并等待该锁（CPython `_io/textio`），调用线程随之再次阻塞，永远到不了 `kill()` 与 `_request_gate` 的 finally，发送超时仍不能结束请求。现先 `kill()`（进程死亡关闭管道读端，阻塞写随即抛错退出），再 `close()`。
  - **[major] ACP 排空前先移除本轮输出监听器**：原 finally 先取消+排空、后 `offUpdate()`——排空期间 `AcpClient.dispatch` 仍调用全部监听器，迟到旧轮文本会进入本轮输出回调并把 `clientSawOutput` 置真，使超时被标为 truncated、阻断本应允许的恢复。现先 `offUpdate()/offActivity()` 再取消+排空（会话锁仍由 withLock 持有至排空结束），排空只丢弃尾随更新、不改变失败回合的交付状态。
  - **[major] 网关数字业务码在解析边界分类**：生产者 `_SseWriter.error` 以 `error.code or error.kind` 填充 `code`，可能是数字业务码（如 710020202）；`gatewayFailure` 原只识别字符串 code，数字码被扁平为可重试的通用 502 upstream，分派层重发本应终止的请求。现保留并分类已知终止数字码（710020202 参数拒绝、710022004 限流、710012001 会话失效、712017004 项目约束、710010702 任务运行时），由 `classifyDoubaoFailure` 的码规则或 `isInvalidParamFailure` 判定终止。新增数字码 SSE 错误帧不重发测试。
  - **[minor] 模型发现仅在适配器注册成功后发布**：provider 注册失败回滚后（`adapterRelease === undefined`），外层 catch 仅记录日志、初始化继续，后续 `registerModelDiscovery` 仍无条件执行——宿主模型选择器会列出没有适配器背后的豆包模型，用户选中后得到不透明 provider 错误。现以 `adapterRelease !== undefined` 门控；设置页、路由、签到不受影响。
  - **[trivial] 静态依赖断言覆盖更多导入形式**：round 23 的正则漏掉 `import Foo, { bar }`（默认+命名）、`export * from`、副作用导入 `import '@peer/...'`。现绑定形式补全默认+命名与无 `as` 命名空间，并单独匹配副作用导入。
  - **[trivial] 生图测试断言救援通道未触及**：原只断言 fetch 一次、retries 零——若回归把超时的生图轮次路由进页面救援，`relay.chat` 会被调用（图片生成两次）而两项断言仍通过。现补 `expect(relay.chat).not.toHaveBeenCalled()`。
  - **[trivial] 账号故障转移「恰好一次」断言加稳定等待**：等待循环在第一条 stop 记录即退出，晚到的第二次 `break_stream_msg` 不会被计入。现断言前加 150ms 稳定窗口。
  - **[minor] 「不重试」测试断言请求恰好一次**：四处直连溢出/部分回答测试只断言 truncated/isRetryableFailure，重试回归会在第二次尝试产生相同错误而仍通过（客户端却收到重复增量）。`stubFetch` 现返回 mock，四处补 `toHaveBeenCalledTimes(1)`。
  - **[major] ACP 排空改为等待取消完成信号**：round 24 的固定静默窗口（150ms/1s）是启发式——CLI 在取消后超过窗口才发出的被取消回合最终更新仍会渗入复用同一会话的重试轮（新监听器仅按 sessionId 过滤）。ACP v1 的 cancel 是通知、超时后 prompt 响应被丢弃，看似无完成信号；现让客户端记录超时 prompt 的会话归属，待代理迟到发出该 prompt 的 `cancelled` 响应时唤醒排空等待者。被取消回合的尾随更新先于该响应到达，排空持锁期间它们抵达即被丢弃（本轮监听器已移除、锁定会话无其他监听器），重试订阅前不会泄漏。`stop()` 清理等待者防泄漏。新增「取消后 250ms（超静默窗口）才发出的迟到更新不会进入重试结果」测试——固定窗口排空会在 150ms 退出并泄漏，完成信号排空则等到响应。
  - **[major] 网关把工具副作用传播给插件，避免重发**：网关使用 ACP 后端时，工具/计划步骤只转为 reasoning_content；非流式调用无交付回调，工具执行后连接中断会被分派层当作可重试传输错误重发，导致工具再次执行（真实副作用）。现网关跟踪本轮是否已发出工具步骤或正文，错误帧附加 `truncated: true`；插件 `gatewayFailure` 读取该标记并置 `DoubaoUpstreamError.truncated`，分派重试的 `!error.truncated` 条件据此阻止重发。新增「工具步骤后失败不重发」非流式测试。
- **CodeRabbit CLI 第 24 轮修复（8 项：6 修复 + 2 实证排除）**：
  - **[major] ACP 发送超时终止共享进程，杜绝滞留写线程复活旧请求**：第 23 轮的有界发送超时后仅删除 `pending` 并抛错，被弃写线程仍在守护线程中——CLI 恢复读取后旧请求会被送达并执行工具（响应因无 pending 被丢弃，但副作用已发生），且本地 prompt 工作线程已退出、清理不会进入会话中止分支。现发送超时即调用 `stop()` 终止共享 CLI（stdin 关闭 + kill，滞留写线程随之 EPIPE 退出），下一次 `prepare()` 重启全新进程、陈旧持久化会话回退为新会话；同一 CLI 上所有会话都卡在僵死进程上，故非误伤。错误状态 502（非 504），ACP 分派重试亦不会重发该轮。新增「停读限时失败并终止进程」断言。
  - **[minor] 超时环境值拒绝非有限与超上限值**：`DOUBAO_ACP_GATE_TIMEOUT_SECONDS=inf`/`1e100` 能通过朴素正数检查，但 `Lock.acquire(timeout=...)` 超过 `threading.TIMEOUT_MAX` 会抛 `OverflowError` 而非回退默认。现 `_env_seconds` 同时要求 `math.isfinite` 且 `<= threading.TIMEOUT_MAX`，越界回退默认值。新增边界测试。
  - **[major] ACP 取消后排空迟到更新，防止重试串轮**：ACP v1 允许 CLI 在 `session/cancel` 通知后仍发出被取消回合的最终更新；分派重试复用同一会话、新监听器仅按 sessionId 过滤，迟到旧轮更新会渗入新回合内容。现 `acpStreamChat` 的 finally 在取消后、释放会话锁前排空该会话更新流（静默窗口 + 硬上限双重 bounded），旧轮更新在重试订阅前即被接收并丢弃。假代理新增 `FAKE_ACP_LATE_UPDATE` 模式（取消后延迟发出 distinctive 旧轮更新），集成测试断言重试结果不含迟到内容。
  - **[minor] 直连流预算应用定时器上限**：`consumeStream` 用 `envDuration` 读取首事件/空闲预算，后者接受任意非负有限值；超过 2^31-1 的值被 Node 钳为 1ms，直连请求会几乎立即超时（网络重试同样失败）。现对这两个流预算应用 `MAX_TIMER_DELAY_MS` 上限；`envDuration` 保持不封顶（风控冷却时长也用它）。
  - **[minor] 直连流原始读取错误纳入自动恢复**：`reader.read()` 在 SSE_ACK 前因连接重置失败时原样抛出原始错误，`transientNetwork` 只接受 `DoubaoUpstreamError`，故网络重试不触发、用户直接收到不可重试错误（网关路径会把同类错误转为 transport 并重试）。现按部分回答/确认契约分类：已交付 → truncated；已识别任务错误 → taskRuntimeFailure；否则转为网络错误且仅在任务未确认时带 transport。新增「ACK 前连接重置转为可重试传输错误并重试一次」测试。
  - **[major] SSE_ACK 确认后的失败不再标记可重试**：服务端确认任务后任务可能已计费；插件内部因 `acknowledged` 不重发，但超时/溢出错误始终带 `transport: true`，shim 据此写 `x-should-retry: true`，遵守该标头的客户端会重复提交（生图重复扣费）。现直连两个传输出口按 `turnAcknowledged` 门控 transport（已确认 → 仅 `kind: 'network'`，不可重试）；生图路径非幂等且无内部重试，`imagesCompletion` 错误出口对上游/超时错误一律 `retryable: false`。原「ACK 后溢出仍可重试」测试拆分为「未确认可重试」与「已确认不可重试」两例。
  - **[major→实证排除] 非流式 ACP 工具超时不重发**：`tests/acp-dispatch-retry.test.ts` 的 `does not resend a timed-out turn after a tool already ran` 正是该场景——非流式回调（仅 onRetry）、`FAKE_ACP_TOOL` 先执行工具再静默、500ms 超时，断言 prompt 仅一次、工具仅执行一次、onRetry 零次、`truncated: true`、不可重试。第 17 轮 `sawToolActivity` 截断语义已覆盖，本轮复核无回归。
  - **[major→实证排除] 网关响应体超时先于 30 分钟 idleMs**：插件与本地网关（127.0.0.1）通信，网关系上游 Doubao SSE 的同步代理；Doubao 长任务期间携带周期心跳（插件空闲看门狗正依赖这些心跳续期），故正常长任务下网关响应体不会静默 300s。插件未安装自定义 dispatcher，宿主是否经 `setGlobalDispatcher` 调整属宿主侧配置；结合本地网关 + 上游心跳转发，300s bodyTimeout 场景在正常操作中不可达。网关侧 keepalive 需重构同步流生成器（PeekStream/iter_bytes），对该低概率场景风险 disproportionate，故维持现状并记录决策。
- **CodeRabbit CLI 第 23 轮修复（9 项：6 修复 + 3 实证排除）**：
  - **[major] ACP 请求门控与管道发送有界化**：第 21 轮引入的 `_request_gate` 覆盖同步 `_send()`——CLI 停止读取 stdin 时管道写阻塞会无限期占住门控，`abort_session()` 与其他会话的请求全部停摆，取消清理无法到达 `stop()`、会话锁无法释放。现新增 `_send_bounded()`（守护线程内执行写、join 限时）：超时即释放门控并以 `acp_unavailable` 干净失败，被弃写线程不持锁；`request()`/`abort_session()` 的门控获取同样限时（`DOUBAO_ACP_SEND_TIMEOUT_SECONDS` 默认 15s、`DOUBAO_ACP_GATE_TIMEOUT_SECONDS` 默认 30s，均可 env 调整），中止检查→登记→发送的顺序保证保留（门控持有不超过发送界限）。新增「CLI 停读时限时失败并释放门控」回归测试。
  - **[minor] `transientNetwork` 仅限实际失败的直连尝试**：页面救援发生传输错误后，规划器仍可能安排直连 `network-retry`——该重试命中首次风控错误已打开的熔断器，本地冷却错误覆盖页面故障。现 `failureOf` 接收当前尝试的 `egress`，仅 `direct` 才计入可重试传输错误；直连网络重试后再执行页面救援的正常路径保留。
  - **[minor] 网关分派重试排除已识别参数拒绝**：`gatewayStreamChat` 用固定 502 解析 SSE 错误帧，`upstream_invalid_param`/`invalid_messages` 等业务拒绝（710020202）因此看似瞬态上游 5xx 而被重发。现 `isTransientGatewayFailure` 先排除 `isInvalidParamFailure`，合成状态码不再决定业务错误可否重试。
  - **[minor] 静态依赖断言支持跨行 import**：正则要求 `import`/`export` 与 `from '@deepseek-ai/…'` 同行，多行写法的宿主 peer 导入会绕过检查。现绑定形式显式匹配（花括号内允许换行、命名空间、默认标识符），保持聚焦跨行匹配、不扩展到传递依赖。
  - **[minor] `nextAttempt` 回归测试同时启用两条恢复路径**：原用例只有 `riskChallenge`，`network-retry` 根本不在候选计划中，退化的 `nextAttempt`（不过滤 `tried` 直接返回首项）仍会通过。现同时设置 `transientNetwork` 与 `riskChallenge`，断言候选顺序为 network-retry → risk-rescue，跳过已试项后必须返回 risk-rescue。
  - **[minor] 静默超时测试每次 fetch 独立流并断言次数**：多次尝试复用同一个 `never` 流且不断言 fetch 次数——第一次尝试锁定/取消流后，第二次 `new Response(never)` 的 TypeError 可能让测试因夹具错误而非真实静默超时通过。现每次 fetch 创建新流，并断言 fetch 恰好 2 次、onRetry 恰好 1 次。
  - **[major→实证排除] ACP 工具副作用后未交付失败不会重发（两项 Question 同源）**：`isRetryableFailure` 要求 `transport` 或 `httpStatus >= 500`（`kind: 'network'` 单独不可重试），ACP 分派重试还要求 `httpStatus === 504`；`sawToolActivity` 改写捕获所有 transport/≥500 错误转为 truncated。`acp_cli_missing`/`acp_unavailable`（502 或无状态）要么被改写、要么不可重试且非 504——任何工具执行后的失败都不会进入重发。`tests/acp-dispatch-retry.test.ts` 已断言工具仅执行一次。
  - **[major→实证排除] `import.meta.resolve` 在受支持宿主中可靠可用**：`engines.node` 为 `^22.19.0 || >=24.0.0`，同步 `import.meta.resolve` 自 Node 20.6 起稳定可用，且与适配器静态导入同一解析方式（含 profile 级 hoisting）。「无法确定版本」路径只在 peer genuinely 缺失/损坏时触发——此时拒绝注册并给出明确指引是安全默认；改为「警告并放行」会重新引入该守卫要防的不透明上下文形状错误。决策：维持抛错。
- **CodeRabbit CLI 第 22 轮修复（3 项：2 修复 + 1 已有覆盖验证）**：
  - **[minor] SSE 完整行统一执行长度上限**：此前只有 `addLinePart()`（跨 chunk 的分片行路径）检查行字节上限，一条完整落在单个 chunk 内的超长 `event:`/`id:` 行会完全绕过检查并存入 `frame`——同一输入因网络分块不同而结果不同（整块通过、分片溢出）。现每条完整行在字段解析前按同一上限（cap + 前缀余量）检查，超限照旧暂存、先交付已完成帧再报告溢出。新增「整块超大 event: 行必须溢出」回归测试。
  - **[major→已有覆盖验证] ACP 工具副作用后未交付 504 不会重发**：分派循环的重试条件要求 `!error.truncated && httpStatus === 504`，而 `acpStreamChat` 的 `sawToolActivity` 分支（第 17 轮）已把工具活动后的 5xx/传输失败转为 `truncated: true` 且去掉 httpStatus——工具已执行（如写文件）但无可见输出后超时的场景不会重发。`tests/acp-dispatch-retry.test.ts` 的 `does not resend a timed-out turn after a tool already ran` 用 `FAKE_ACP_TOOL_COUNT_FILE` 断言工具仅执行一次、prompt 一次、onRetry 零次、不可重试。本轮复核无回归，无需额外修改。
  - **[minor] 重试等待中止测试改为确认进入等待后再取消**：此前中止只在「服务端已记录请求」后触发，客户端可能尚未处理首次错误响应——中止若先杀掉首次 fetch，即使重试等待完全忽略 `options.signal` 测试仍会得到 AbortError + 一次请求而通过。现夹具在 503 上线后置同步点标志，测试等标志出现再加 300ms 余量（客户端同步解析错误并进入 5s 等待，余量约为处理时间的百倍）后才 abort；若删除等待阶段的取消处理，等待会跑满并发出第二次请求，两项断言均稳定失败。
- **CodeRabbit CLI 第 21 轮修复（5 项：4 修复 + 1 已有覆盖验证）**：
  - **[minor] ACP 请求的中止检查、登记与发送对 `abort_session()` 原子化**：`request()` 原先在两个独立临界区里做「中止检查 → pending 登记」，并发中止可以漏掉已通过检查但未登记的请求——请求随后仍被发送，共享 CLI 存活时无人停止它。现新增 `_request_gate`（与 `self.lock` 分离：stdin 写可能阻塞，读线程仍需 `self.lock` 弹出 pending 并继续排空管道），`request()` 与 `abort_session()` 持同一把门：中止要么先完成（请求被拒 `acp_cancelled`），要么等登记与发送完成后再中止已登记请求——「已登记未发送」的窗口同样关闭。新增 PausedTimer 并发回归测试：中止阻塞在门外，恢复后请求被拒且只发一次。
  - **[major] 直连生图请求不再进入自动重发**：`transientNetwork` 未排除 `skill === 'imageGen'`——首字节超时不能证明服务端没有开始生图，重发用新的 `unique_key` 会再次生成并消耗额度（网关分派层第 20 轮已因同样原因排除）。现 `failureOf` 与 `planAttempts` 双处排除生图（`imageGen` skill 与 `image-gen` modelKey），普通文本请求的传输错误恢复保留。新增路由规划回归测试。
  - **[major→已有覆盖验证] ACP 工具执行后未交付 504 不会重发**：第 16/17 轮已实现分派循环的 `!truncated` 守卫与 `sawToolActivity` 截断语义（工具活动后的 5xx/传输失败去掉 httpStatus/transport 并标 truncated），`tests/acp-dispatch-retry.test.ts` 断言工具仅执行一次、prompt 一次、onRetry 零次。本轮复核无回归，无需额外修改。
  - **[major] 接受事件也可报告交付（`onAccepted` 返回契约）**：工具仿真开启时 `onText` 可只暂存正文并返回 `false`，而 `onAccepted`/ACK 会把暂存正文刷给客户端——此前 `onAccepted` 不返回交付状态，三条传输的交付跟踪与直连包装层都漏记这次写入，随后的未截断 504 可能重发已展示文本。现 `onAccepted` 返回契约扩为 `boolean | void`：shim 返回 `visibleContentSent`，ACP/网关分派层与直连包装层按上报置交付标记。新增「onAccepted 报告刷新后超时 → truncated 不可重试」回归测试。
  - **[major] 网络重试不再阻断其他恢复路径**：直连循环此前把「已执行 network-retry」当作所有恢复路径的终止条件——第二次失败发生在 ACK 与交付之前时，尚未尝试的页面救援/任务降级不再运行，用户被迫手动重试。现按 `reason` 记录已试路径（`tried` 集合 + `nextAttempt`），同通道重试最多一次，但不消耗其他尚未执行的恢复路径；`task-fallback` 执行后后续尝试固定退出任务模式。新增 `nextAttempt` 路由规划测试。

- **CodeRabbit CLI 第 20 轮修复（7 项：6 修复 + 1 已有覆盖验证）**：
  - **[major] 网关会话映射持久化串行化**：`AcpChatSession._persist()` / `forget()` 此前只持有各自 per-key 锁，却共改 `self.sessions` 并写同一文件；不同 `cwd|model` 并发时旧快照可覆盖新会话映射。新增 `_sessions_lock` 覆盖映射读取/修改、序列化与文件替换；准备阶段读取映射同样在锁内。新增并发 persist/forget 不重叠与最终快照断言测试。
  - **[major] 已中止会话的 server→client RPC 一并拦截**：`AcpClient._dispatch()` 此前仅对通知检查 `_aborted_sessions`，带 `id` 的 `session/request_permission` / `fs/write_text_file` 仍会进入 `_serve_request()` 并执行。现在在任何 method 请求分派前检查会话中止状态，已中止会话直接返回 JSON-RPC 错误 `-32000 session aborted`，其他会话正常处理；新增测试断言权限/写文件不执行且会话 B 仍可用。
  - **[minor] 网关重试尊重 `retryAfterMs` 并有上限**：分派层重发前若错误带 `retryAfterMs`，用可被 `options.signal` 中断的 `delay` 等待；超过 5 秒上限直接抛错，不阻塞也不忽略提示。新增短等待重试、超长提示 fail-fast、abort 中断等待 3 项回归测试。
  - **[minor] 静默超时保留已识别的任务运行时错误**：直连路径 `StreamSilenceError` 分支此前缺少 `taskAgentError` 检查，`agent_err_real_answer` 占位通知后静默会被误报为可重试 `transport/network`。现在与解析溢出分支一致，无交付且已识别任务错误时抛出 `CODE_TASK_RUNTIME_UNAVAILABLE`（710010702）；新增回归测试。
  - **[major] 生图请求不再走网关闭环重发**：`streamChat` 网关分派层对 `isImageGen` 也会重试，而生图 `onText` 只是活动心跳、不返回交付标记，重发会重新生成图片并重复消耗额度。现在网关分派重试显式排除生图请求，保留生图自身的熔断逻辑；新增一次性 503 上游超时仅发一次请求的回归测试。
  - **[major→已有覆盖验证] ACP 工具执行后未交付 504 不会重发**：第 17/19 轮已实现 `sawToolActivity` 截断语义与 `tests/acp-dispatch-retry.test.ts` 工具计数断言（prompt 一次、工具执行一次、`onRetry` 零次、不可重试），本轮复核无回归。
  - **[major→类型用法修正] 测试文件动态导入类的类型断言**：`tests/acp-timeout-partial.test.ts` 4 处 `as DoubaoUpstreamError` 改为 `as InstanceType<typeof DoubaoUpstreamError>`；核实 `npm run typecheck` 当前仅包含 `src` 与 `src/client`（`tsconfig*.json` 的 include 不含 `tests`），因此此前 `npm run check` 未报错，但修正后若未来纳入测试类型检查也不会失败。
- **CodeRabbit CLI 第 19 轮修复（5 项：4 修复 + 1 已有覆盖验证）**：
  - **[minor] 网关分派重试排除永久业务拒绝**：`isRetryableFailure` 先按业务分类，审核拒绝（网关 SSE error 曾被统一包成 502、`kindHint: content_blocked`）、账号冷却、验证要求、认证/额度等永久判定不再因 HTTP 5xx 被判可重试；网关分派层改用 `isTransientGatewayFailure`，只允许 network 类型传输失败/超时/协议错误及未分类的上游 5xx 重发一次。新增网关 `content_blocked` SSE 拒绝只发一次请求的回归测试。
  - **[major] 交付跟踪覆盖 `onTurnIds` 返回值**：`trackDelivery` 除 `onText`/`onThinking` 外也包装 `onTurnIds`，回调返回 `true`（例如 ACK 刷出暂存正文）即记为已交付，后续失败不会被分派层重发。核查 ACP 回调顺序：`accept()` 在首个 `onText` 之前调用 `onTurnIds`，且首个片段前不存在可被 ACK 刷出的缓冲正文，因此「先 onText(false) → 再 onTurnIds(true) → 504」在 ACP 当前路径不可达；加固后任何未来顺序同样安全。
  - **[major] 直连未交付静默超时自动恢复一次**：`planAttempts` 新增 `network-retry` 计划（仅 primary 为 direct、未 `emittedText` 且未 `acknowledged`、错误为可重试的 transport 网络错误）；直连循环在切换计划前调用 `onRetry` 清空 shim 暂存状态，同一通道重发一次，第二次失败直接上抛。新增「首次首事件超时静默无输出、第二次成功」端到端测试（两次 fetch、仅成功结果送达、onRetry 一次）及路由规划测试。
  - **[major→已有覆盖验证] ACP 工具执行后超时不可重试**：`acpStreamChat` 的 `sawToolActivity` 分支已在第 17 轮实现（工具活动后无客户端交付的超时/传输失败去掉 httpStatus/transport 并标 `truncated: true`）；`tests/acp-dispatch-retry.test.ts` 的 `does not resend a timed-out turn after a tool already ran` 用 `FAKE_ACP_TOOL_COUNT_FILE` 断言工具仅执行一次、prompt 一次、onRetry 零次、`isRetryableFailure` 为 false。本轮复核无回归，无需额外修改。
  - **[minor] 假 ACP 代理改为按 prompt 隔离状态**：`tests/fixtures/fake-acp-agent.mjs` 不再共用全局 `cancelled`/`releaseWaiter`/`pendingPromptId`；每个 `session/prompt` 拥有独立取消标志、等待者与响应标志，`session/cancel` 只结束对应会话的等待并立即响应，旧回合安全定时器只影响自身，输出前检查自身状态；`test/release` 支持按 `sessionId`/`promptId` 指定等待者，默认释放最新等待者。新增集成回归测试：取消并复用同一进程后，旧回合不会清掉新回合等待者或泄漏旧答案。
- **CodeRabbit CLI 第 18 轮修复（5 项）**：
  - **[major] 取消 ACP 会话只中止对应会话，不再停掉共享 CLI**：`AcpClient.abort_session(session_id)` 标记该会话中止、只拒绝其 pending RPC 并丢弃其迟到通知；`_run_prompt` 宽限期后优先只放弃本会话映射，仅在 worker 仍存活且同一 `cwd|model` 没有其它活跃会话时才兜底 `client.stop()`。新增并发测试：会话 B 正常完成 `B-OK`，忽略取消的会话 A 被单独中止且其锁可重新取得。
  - **[major] 无宿主 peer 时独立 doctor 启动不再因静态导入失败**：静态链 `cli-doctor.ts → doubao-store.ts / doubao-status.ts → doubao-config.ts` 曾静态导入宿主提供的 `@deepseek-ai/schemastery`。现将纯常量与 reader 拆到零导入的 `doubao-config-values.ts`，`doubao-config.ts` 仅保留 schema；`cli-doctor.ts` / `cli-probe.ts` 不再静态依赖宿主 peer，仅复制 `lib/` 与 `package.json` 到空目录即可运行 `node cli-doctor.js --json`。新增静态依赖图回归测试。
  - **[major] ACK 后文本尚未交付时，重试/切账号前先停止旧服务端 turn**：`resetAttemptBuffers()` 清空 ids 前先调用 `stopActiveTurn('retry')` 发送 `break_stream_msg`；网关合成 ACK 的 `onTurnIds` 推迟到回调实际报告交付（`onText`/`onThinking` 返回 `true`）之后，避免未交付的尝试先登记旧 turn。新增额度提示暂存后切换账号的端到端测试，断言停止请求带账号 A 的会话与旧 turn ids。
  - **[minor] ACP 超时测试夹具不再混入工具活动**：部分回答截断用例改用只发 thought/content 后保持的 `FAKE_ACP_HOLD_ANSWER` 夹具（无工具步骤），并断言确实收到过推理增量；工具活动后的不可重试行为由独立工具计数用例覆盖。
  - **[major] 直连切换回退计划前调用 `onRetry`**：未交付尝试被工具仿真暂存在 `pendingText` 的正文，在任务模式回退的恢复 ACK 到达时会被一并刷出。现于切换 plan 前通知调用方清空缓冲；新增端到端测试，回退后客户端只含 `NEW`、不含 `OLD`。
- **CodeRabbit CLI 第 17 轮修复（4 项）**：
  - **[major] 网关 ACP 取消后等待旧轮次真正退出再释放会话锁**：`AcpClient.cancel` 只发送 `session/cancel` 通知，`_run_prompt` 的 finally 注销监听器、发取消后立即返回，worker 线程（阻塞在 `client.prompt`）仍在运行，而 `stream_acp_parts` 随即释放 `cwd|model` 锁——下一请求可与旧轮次交叠并收到旧轮次的迟到更新。现 finally 在释放锁前 `join` worker：取消后旧 CLI 产出迟到更新时无人接收；若超过宽限期（`CANCEL_GRACE_SECONDS`）仍未退出则调用 `AcpClient.stop()` 拒绝全部 pending RPC、终止子进程并等 worker 退出（下一次 `prepare()` 重启 CLI 并从持久化映射 `session/load`）。Python 新增两项回归测试：旧轮次在取消后延迟发更新且第二个请求必须等其退出、仅收到新轮次内容；CLI 忽略取消时 `stop()` 被调用且锁在 worker 退出后才可获取。
  - **[major] 直连交付状态贯通 `onTurnIds`**：工具仿真模式中 ACK 到达前的正文被暂存（`onText` 返回 `false`），ACK 的 `onTurnIds` 才把缓存正文刷给客户端并置 `visibleContentSent`，但 `onTurnIds` 不返回交付状态，直连包装层 `deliveredText`/`emittedText` 仍为 false——随后静默超时会返回可重试 transport 错误（虽然路由保护以 `acknowledged` 阻止了当前实际重发，但交付记录不一致）。`StreamCallbacks.onTurnIds` 返回契约扩为 `boolean | void`：shim 的 `onTurnIds` 返回 `visibleContentSent`，直连包装层与 SSE_ACK 处理在回调返回 `true` 时置 `deliveredText`/`emittedText`。新增直连回归测试：ACK 前正文暂存（返回 false）→ ACK 刷新（返回 true）→ 流静默，断言返回 truncated 且不可重试、仅一次 fetch。
  - **[major] ACP 工具活动后超时不再重试（防止重复执行工具副作用）**：非流式调用方没有交付回调，`track.delivered()` 恒为 false；CLI 在答案之前先上报工具步骤，超时后 `toUpstreamError` 仍返回可重试 504，分派层重发会再次执行同一工具。`acpStreamChat` 新增 `sawToolActivity`（任何 `kind` 含 `tool` 的更新置位），超时/传输失败且无客户端交付时保留分类但去掉 httpStatus/transport 并标 `truncated: true`，不再可重试。假 ACP 代理新增 `FAKE_ACP_TOOL_COUNT_FILE`（每次到达工具步骤追加一行）与 `FAKE_ACP_HOLD_ANSWER`（仅填本地缓冲、不执行工具）。新增 `chat()` 级测试断言工具只执行一次、prompt 仅一次、无重试；并拆分非流式超时测试：仅本地缓冲（无工具）仍可重试，工具活动后不可重试。
  - **[minor] 网关首事件超时测试不再被服务端兜底断连掩盖**：`GW_SILENT_FIRST` 服务端 800ms 后主动 `res.destroy()`，若客户端 120ms 首事件超时失效，服务端断连也会产生可重试错误让测试通过。现记录 800ms 兜底是否触发，`onRetry` 与最终断言均要求该标记仍为 false。

## 1.24.0 — 2026-12-28

- **CodeRabbit 三轮审查修复**（自审 → 审查 → 修改 → 再审查，直至无新问题）：
  - **[major] `DSH_DOUBAO_REQUEST_IDLE_MS=0` 现在真正禁用空闲中止**：此前 `onActivity()` 仍会装一个 0 ms 计时器导致请求立即中止；同时宿主 `dsh-llm-pi-ai` 校验 `streamIdleTimeoutMs` 必须为正有限值，传 0 会在 provider 注册时抛错——新增 `hostStreamIdleTimeoutMs()` 将禁用映射为宿主可接受的 24h 上限。新增 `tests/request-idle-budget.test.ts`。
  - **[major→已验证排除] pi-ai@0.82.1 静态导入兼容性**：实测该版本 tarball 的导出面（`dist/index.js` 经 `export * from "./models.js"` 重导出 `createProvider`；`./api/*` 通配导出覆盖 `openai-completions.lazy`），两种导入形式均可解析，版本断言能在隔离 try/catch 内执行；结论记录在隔离测试文档中，无需改生产代码。
  - **[minor] 步骤格式化器**：`tool_call_update` 省略 `status` 时保留调用已有状态（不再把终态重置为「执行中」）；`pending` 作为独立状态（⏳ 等待执行）与 `in_progress` 区分；TS 与 Python 网关镜像同步。
  - **[minor] 活动通知补全**：`readFrames` 新增 `onChunk`（任何原始数据块，含被帧解析器丢弃的 SSE 注释），网关与直连路径接入 `onEvent`——「网关心跳刷新生命周期计时器」的承诺由文档修正为事实。
  - 测试强化：计划上限断言恰好 8 行（TS + Python）、mid-turn 集成测试用 `test/release` 信号证明步骤在答案之前送达、状态保留/`pending` 区分用例。

## 1.23.0 — 2026-12-28

- **合并 PR #31（IYun001）：pi-ai 版本不支持时快速失败**。当 Node 实际解析到的 `@earendil-works/pi-ai` 副本不在支持范围（`>=0.85.0 <0.88.0 || >=1.1.0 <2.0.0`，常见于同一 profile 内其他插件把旧版提升到根目录）时，`createDoubaoAdapter` 装配期即抛出带解析版本、支持范围与修复步骤的错误，取代首条带 system prompt 的消息才出现的 `Cannot read properties of undefined (reading 'length')`  opaque 失败；`dsh-connect-doubao-plus-doctor` 新增 `pi-ai` 检查（gateway 模式同样生效），provider 检查在不支持时跳过并说明原因。
- **provider 注册失败与插件其余部分隔离**：适配器创建/注册失败只禁用 provider，设置卡、HTTP 路由与签到定时器照常运行以便诊断修复；部分落地的注册（adapter 已注册、directory 注册失败）会回滚。新增 `tests/pi-ai-version.test.ts`、`tests/provider-registration-isolation.test.ts` 与 doctor 检查测试；合并树 98 文件 / 872 测试通过。

## 1.22.0 — 2026-12-28

- **参考 magpie-doubao-work-auth 同步每一步骤**：ACP 传输下豆包 CLI 的 `tool_call` / `tool_call_update` / `plan` 更新现在会格式化为简洁的步骤行（`🔧 工具执行中：Bash`、`✅ 工具完成：…`、`📋 计划更新（N 项）`），经 `reasoning_content` 实时进入 DSH 的思考面板——长任务不再「黑箱运行」；步骤行同时为各级空闲看门狗续期。格式化器按状态去重、跨更新记住工具名，Python 网关的 ACP 通道同步实现（`create_step_formatter`）。新增 TS 单测 6 项、fake-agent 集成测试 1 项、Python 单测 3 项。
- **修复长会话中断（根因）**：`doubao-http-response.ts` 的请求生命周期空闲计时器原为 5 分钟，且只有正文/思考增量续期——ACP 长时间执行工具（>5 分钟无输出）时它先于栈内所有看门狗触发，把运行中的轮次掐断；该常量同时供给 pi-ai 适配器的 `streamIdleTimeoutMs`，DSH 侧也会在同一静默期放弃。现默认提至 30 分钟（与 ACP 轮次预算一致），支持 `DSH_DOUBAO_REQUEST_IDLE_MS` 覆盖（`0` 禁用），适配器改为按调用时解析环境变量。
- **shim 任意上游事件续期**：流式回调新增 `onEvent`，任何上游事件（ACP 工具/计划步骤、网关注释）都会刷新生命周期空闲计时器，静默的工具执行不再被误判为上游卡死。
- **网关客户端按读取续期的空闲预算**：`doubao-gateway.ts` 的 SSE 读取循环原无任何超时（死 socket 会永久挂起轮次），现复用 `readFrames` 的按读取预算——网关每发一块即续期，长任务不被切断，死 socket 会报错而非挂死；`DSH_DOUBAO_GATEWAY_FIRST_EVENT_MS`（默认 240s）/ `DSH_DOUBAO_GATEWAY_IDLE_MS`（默认 30 分钟）可调，`0` 禁用。

## 1.21.0 — 2026-12-27

- **适配 DeepSeek Harness 0.4.0**：按 0.4.0-rc.1 的升级指南逐项核对插件实际使用的宿主面（`PiAiAdapter`、`resolveRetryPolicy`、`schemastery`、`pi-ai` 1.11.0、Client 注入与 `cordis.patch.yml`）；使用 0.4.0-rc.1 依赖建立隔离环境验证，宿主与客户端 `tsc --noEmit` 均为 0 错误，运行时测试无 API 失败。
- `package.json` 新增明确的 `engines.dsh: ">=0.1.7-rc.1 <0.5.0-0"`（覆盖当前 0.3.0-rc.5 与 0.4.0-rc.1 / 0.4.0，含预发布后缀），避免 DSH 因缺少声明而逐条比对 peerDependencies；同步新增清单回归测试。
- 0.4.0 升级指南中 `cordis` 关联服务键 `.`→`:`、`ctx.on()` 布尔第三参数、pi-ai 1.11 内置模型目录变更均不涉及本插件（`cordis.patch.yml` 无关联服务键、`ctx.on` 仅两参数调用、模型目录由插件自身动态发现）。

## 1.20.0 — 2026-12-27

- **合并 PR #29 并修复网关 API key 自愈**：`ensureGateway()` 不再把 `admin.json` 的管理令牌写进 `apiKey`；改用管理接口签发 `sk-doubao-…` 本地 key，并保留已有可用 key（幂等）。审查修复进一步区分认证拒绝（401/403）与临时探测失败（超时/网络/5xx），按 `gatewayConfig()` 的实际密钥优先级检查 `DOUBAO_GW_API_KEY` / `apiKey` / `key` / `DOUBAO_GW_KEY_FILE`，并发修复合并、写回前重读文件、以 `0600` 权限落盘，且仅本机地址在自动路径上发送管理令牌。新增 4 项回归测试。
- **合并 PR #30 并修复账号池后台签到**：`startDoubaoAutoCheckin()` 遍历账号池中已登录成员，按账号独立重试与结算、预检后领取、账号间随机停顿与全局冷却即停。审查修复补齐 `__active__` 路径的网关凭据回退、所有提前结束分支的账号间等待、上游操作前重新确认池资格、预检触发冷却后立即停止、本地凭据加载失败与 `needs_login` 不再误记为当日已结算（重新登录可当日恢复）。
- 两项 PR 的 CodeRabbit 审查意见均已处理，全量 95 文件 / 836 测试通过，locale 232 键。

## 1.19.0 — 2026-12-25

- **生图接口恢复可用**：网关 `build_chat_body` 现在把 `imageGen` / `musicGen` / `videoGeneration` 技能轮次按创作模式组装（`agent_mode=1`、`mode_id="3"`、`conversation_mode=2`、去掉 `general_task_param`、关闭深度思考、补 `input_token_limit=256k`），与 `dsh-doubao-dock` 的 `buildWorkBody` 对齐；`BlockCollector` / `_image_urls_from_block` 新增解析 `10010 gen_image_block` 与 `10084 rich_media_layout_block`，优先取 `image_ori_raw` 并按资源路径去重。实测流式与非流式均返回 `doubao_images`，新增 3 项协议回归测试。
- **ACP 会话收入 `dsh-connect-doubao-plus` 项目**：豆包 CLI 的 `session/new` 只暴露 `_permissions / model / effort`，没有项目绑定入口。配置了 `projectId` / `projectName` 时，ACP 首轮改由网关 HTTP 建会话（出生即带 `conversation_init_option.project_id`），并把服务端数字会话 ID 交给 `doubao --resume` 续接；网关不可用时回退原生 ACP。网关与插件的项目列表同时从 `dsh-doubao-dock` 交叉移植 `has_more / next_cursor` 分页和重复游标保护，避免项目超过一页时漏配。本机设置补上 `projectName: "dsh-connect-doubao-plus"`。
- **修复豆包 CLI 600 秒意外截断**：ACP 硬超时从 600 秒提到 3600 秒、空闲超时提到 600 秒，同步覆盖 `ACP_TURN_HARD_MS`、`AcpClient.prompt`、`cliResumeConversation` 以及网关 `acp_chat.py` / `acp.py` / `config.py` / `gateway.py`。
- **中断后维持原豆包会话**：取消或异常退出时仍发送 `session/cancel`，但不再调用 `manager.forget` 丢弃会话映射，下一轮通过 `session/load` 恢复同一 CLI / 豆包会话；插件与网关同步调整。
- **超长会话（数小时）与静默期不再误中断**：插件与网关的 ACP 客户端此前有一个 5 分钟空闲看门狗，即使 `session/prompt` 正在进行，只要 CLI 超过 5 分钟没有输出（长时间推理、等待工具结果以外的静默期）就直接 reject 整轮；现改为空闲看门狗只回收**无进行中请求**的 CLI 子进程，进行中的 RPC 由自己的超时与单轮看门狗管理。单轮预算放宽到 30 分钟静默 / 12 小时硬上限，并支持 `DSH_DOUBAO_ACP_IDLE_MS`、`DSH_DOUBAO_ACP_HARD_MS` 环境变量覆盖（`0` 表示禁用）。`--resume` 同步放宽到 12 小时；网关 `config.py` / `acp_chat.py` / `acp.py` 同步调整并支持 `0` 禁用计时器。
- 新增 `tests/acp-project-bootstrap.test.ts`、`tests/doubao-acp-integration.test.ts` 回归用例与网关 `tests/test_project.py`、`tests/test_acp.py`；全量 95 文件测试通过，真实网关 + CLI 冒烟通过。

## 1.18.1 — 2026-12-25

- **修复对话 400 `no usable message content`**：DSH 声明大量工具时，`buildToolContract` 会把**每个工具的完整 JSON schema** 写进提示词契约，契约本身就能超过 220 KB 的请求预算；`fitPromptToByteBudget` 于是算出 `budget <= 0`，把每一轮都裁剪成空串，shim 直接返回 400 —— 即使用户只发了一句话。
  - `fitPromptToByteBudget` 现在按 `min(契约, DOUBAO_CONTRACT_BUDGET_BYTES=24 KB)` 计算预算，契约再大也留出至少一半预算给正文；
  - 单轮裁剪失败时新增兜底：直接从最新消息硬裁剪出非空提示词，绝不返回空串；
  - shim 在正文仍为空且存在契约时，**去掉契约重试一次**，并在拼接前校验「正文 + 契约」是否仍在预算内（放不下就不附契约）。
- **账号状态区块不再冒充全局登录态**：该区块此前叫「账号状态」，实际读的是**网页密封会话**（额度 / 签到 / 生图所需），而对话早已走 CLI 自己的登录、网关另有身份——于是出现「CLI 与网关都显示已登录，这里却说登录态已失效，请重新扫码」。现改名为「网页会话（额度 / 签到 / 生图）」，`session_dead` / `signed_out` / `unreadable` 三条文案都点明「仅影响额度、签到与生图；对话走豆包 CLI，不受影响」，并新增说明指向 CLI 与网关两个区块。
- 新增 `tests/doubao-prompt-budget.test.ts`（4 项：构造超出预算的契约、契约超预算仍返回可用提示词、保留最新轮并报告丢弃数、契约上限留足正文空间）；同步更新 `tests/session.test.ts` 两个按旧「契约不限量」语义编写的用例。全量 94 文件 / 825 测试通过，locale 232 键。

## 1.18.0 — 2026-12-25

- **面板 UI 改为宿主设计令牌驱动（参照插件市场设置面板）**：设置面板与插件市场卡片都用宿主的 `--dsw-alias-*` 令牌体系，本卡片此前自带一套私有暗色调色板（64 个硬编码色值）。现改为读取同一套令牌：新增卡片级变量层 `--dbq-text / --dbq-text-2 / --dbq-text-3 / --dbq-surface / --dbq-surface-2 / --dbq-surface-tile / --dbq-line(-soft/-strong) / --dbq-hover / --dbq-accent / --dbq-ok / --dbq-warn / --dbq-bad / --dbq-radius(-sm/-lg)`，全部绑定 `var(--dsw-alias-label-*, --dsw-alias-bg-*, --dsw-alias-border-l*, --dsw-alias-state-*, --dsw-radius-*)` 并保留原暗色值作为回退。80 处色值映射为令牌，圆角映射到宿主半径（8/12/16px）。
- **液态玻璃随之自适应**：卡片背景的三处渐变与内高光改用 `color-mix(in srgb, var(--dbq-*) …)` 从令牌派生，同一套规则在暗色宿主上仍是玻璃、在亮色宿主上自动变浅，不再依赖固定暗色渐变。
- **背景亮度自动适配（兜底）**：新增 `src/client/theme.ts`，测量卡片背后实际生效的背景色（沿祖先链混合半透明层）并计算 WCAG 相对亮度，给根元素打 `data-dbq-theme="light|dark"`；`useCardTheme` 在卡片挂载时接管，并监听宿主 class/style 变化、系统配色变化与自身尺寸变化。样式表底部的亮色覆盖层作为宿主未提供令牌时的兜底。
- 修复 `parseCssColor` 的 `#abc` 短写解析（此前按切片长度判断分支，会把 `#abc` 读成 `r=171,g=12,b=NaN`）；现按整体长度分支，`#abc → #aabbcc`。
- 新增 `tests/client-theme.test.ts`（9 项：颜色解析、亮度排序、祖先混合、明暗判定、打标签幂等、空元素容错），用最小假元素树覆盖，无需 jsdom。全量 93 文件 / 821 测试通过，`npm run check` 全绿。

## 1.17.1 — 2026-12-25

- **面板新增「客户端登录」按钮**：网关身份的获取方式从「只能附着已开调试端口的客户端」扩展为两种——「网关登录」附着已有 CDP 端口（保持原行为），「客户端登录」由网关执行 `python -m doubao_gw.identity --launch --port <port>` 自动拉起豆包客户端（可用 `userDataDir` 指定用户数据目录）后再采集登录态。后者解决「客户端没开调试口 → 面板报无法连接 CDP」的死路。
- 链路打通：`gateway/doubao_gw/gateway.py` 的 `/admin/api/identity/login` 接受 `launch` / `cdp` / `userDataDir`；插件 `gatewayAuthAction(action, { launchClient, cdpPort })` 透传；路由 `POST /plugins/dsh-connect-doubao-plus/gateway-auth` 接受 `launch` / `cdp`。拉起模式超时放宽到 330 秒（客户端启动+扫码需要时间）。
- 面板增加说明文案，区分两种登录方式的适用场景，并重申两者都只影响网关身份、不影响豆包 CLI 登录。
- 实测：附着模式在无调试口时返回可执行的错误指引（`--launch`）；`identity/clear` 正常；恢复备份身份后 `identity/reload` 读到 11 个 Cookie。全量 92 文件 / 812 测试通过，locale 231 键。

## 1.17.0 — 2026-12-25

- **修复面板「无法连接 doubao-gw / 未找到网关 admin token」的根因**：npm 包的 `files` 白名单**漏了 `gateway/`** —— 安装版根本没有网关代码，因此既无法启动也没有 `data/admin.json`。现在 `files` 含 `gateway`（`gateway/.gitignore` 排除 `data/`，只发代码不发本地状态）。
- **新增伴随网关生命周期管理** `src/doubao-gateway-lifecycle.ts`：定位随包网关目录 → 解析用户级数据目录（默认 `~/.dsh/doubao-gw`，可用 `dataDir` / `DOUBAO_GW_DATA_DIR` 覆盖）→ 缺失时 `python -m doubao_gw.cli init` 初始化（生成 `config.json` / `keys.json` / `admin.json`）→ 不可达时后台拉起 `python -m doubao_gw.gateway`（日志 `<dataDir>/gateway.log`）→ 回写 `~/.dsh/doubao-gw.json` 统一 url / dataDir / apiKey。全程幂等且不抛错。
- **修正环境变量错配**：网关自身读取 `DOUBAO_GW_DATA` / `DOUBAO_GW_ENV`，而插件解析器用 `DOUBAO_GW_DATA_DIR`；此前只传后者会让网关回落到 `<repo>/data`，插件却在别处找 `admin.json`。现在子进程同时注入三个名字（`gatewayChildEnv`）。
- **面板自愈与可诊断**：`gatewayAuthStatus()` 与 `gatewayAuthAction()` 先调用 `ensureGateway()`；视图新增 `lifecycle` 字段，面板显示「已自动初始化并启动 / 未找到 Python / 未找到网关代码」与网关数据目录，错误信息带上实际尝试的地址。
- **实测**：隔离数据目录的全新安装模拟 —— `initialised: true`、`action: started`、`reachable: true`，`admin.json` 落在指定数据目录，插件侧 `gatewayAdminToken()` 立即可用。
- **文案校对**（按实际功能）：卡片副标题与「关于」不再声称「扫码后纯 HTTP」，改为「对话走本机 CLI ACP，额度/签到/生图经伴随网关」；「关于」第四条由已移除的桌面桥接改为「网关会话收入项目 + CLI 接管」；签到未登录提示改为指向「扫码获取网页会话」；CLI 安装说明改为「从 npm 官方源安装」。新增 5 组网关生命周期中英文案（共 229 键）。
- 新增 `tests/doubao-gateway-lifecycle.test.ts`（9 项：随包目录定位、数据目录优先级、admin.json 读取与损坏、状态行）。全量 92 文件 / 812 测试通过。

## 1.16.4 — 2026-12-25

- **清理面板中未实现的 1M 描述**：网关身份区块文案（中/英）与相关模块注释不再声称「HTTP 路径开启 1M 长会话」，改为如实描述「HTTP 路径的额度、签到与会话建立」。1M 上下文功能未实现，不在面板中体现。
- **设置面板改为透明底色 · 液态玻璃**：`.dbq-card` 及内嵌行、按钮、模型项、徽章、标签栏、关于区块、代码块等 17 组样式改为半透明底色 + `backdrop-filter: blur(...) saturate(...)` + 折射高光与细玻璃描边，宿主表面透过模糊层可见；文字保留高对比度显式配色，兼容深色宿主。全量 `npm run check` 通过，locale 224 键。

## 1.16.3 — 2026-12-25

- **网关建会话直接收入 `dsh-connect-doubao-plus` 项目，CLI 续接保持整洁**：会话与项目的绑定只能发生在创建时（事后 move 会被服务端以 712017004 拒绝）。新增 `gateway/doubao_gw/project.py`：按 `DSH_DOUBAO_PROJECT_ID` / `DSH_DOUBAO_PROJECT_NAME`（默认 `dsh-connect-doubao-plus`）通过 IM 命令 4605 查项目、缺失时用 4600 创建并缓存 id；`protocol.build_chat_body` 按插件已验证的字段在 `option.conversation_init_option.project_id`、`ext.conversation_init_option`、`ext.general_task_param`（含 `project_id` / `project_version` / `task_input_json.project_context`）同时写入，网关日志打印 `[project] binding new session to ...`。
- **实机验证**：网新建会话 `38461849993370882` 后，「dsh-connect-doubao-plus」项目会话数 26 → 27，CLI `--resume 38461849993370882 -p ...`（不声明模型）准确召回项目口令且项目会话数保持 27（续接未另建会话）。配合已实现的 `conversation_id` 回传与 handoff 映射，整条链路为「网关建会话（出生即在项目内）→ CLI 接管续聊」，豆包端不再散落插件会话。

## 1.16.2 — 2026-12-25

- **纠正 1M 上下文声明（客户端实测）**：通过豆包客户端用量快捷功能核对，网关此前创建的测试会话实际为 **256K / 300K 上下文**，未成功使用 1M。根因：`memory_profile_key: "1m"` 来自模型名正则推断（在线菜单快照中 `context_length_config` 出现 0 次，从未抓包验证），且与 `model_extra_params.input_token_limit: "256k"` 并存；去掉 `input_token_limit` 的对照会话客户端显示 256K，进一步说明仅改请求字段无法切档。
- 新增 `ONE_MILLION_WIRE_ENABLED = False` 开关，停用未经验证的 `memory_profile_key` 注入与 `/v1/models` 的 `context_window: 1000000` / `one_million: true` 声明（现为 256000 / false，不再误报 1M）。保留 `ONE_MILLION_KEY_PATTERNS` 与开关，待抓到客户端 UI 手动切 1M 的真实 `/chat/completion` 请求体后再按真实字段启用。
- **保留已验证可用的能力**：网关回传 `conversation_id` → CLI `--resume` 接管、网关切模型 → CLI 跟随相同模型、面板网关登录/退出与账号一致性、长会话历史保持。

## 1.16.1 — 2026-12-25

- **模型切换统一由网关进行，CLI 跟随**：`gatewayStreamChat` 从 `/v1/models` 解析网关模型 ID 对应的 CLI 显示名，与服务端 `conversation_id` 一并写入 handoff 映射（兼容旧版纯字符串映射）；`acpStreamChat` 接管时通过 `doubao --resume <id> --model <网关显示名>` 声明**相同模型**，CLI 不再自行选模型。
- **严格 A/B 实测（DeepSeek V4.1 Flash）**：CLI 声明相同模型时，网关 1M 会话累积至 **10 轮 × 50K ≈ 500K 字符**（约 500K–750K token）仍准确召回首轮锚点 `ANCHOR_FIRST_1Q8W3`；网关切模型 → CLI 跟随的端到端流程（含 handoff 映射 `model: DeepSeek V4.1 Flash`）实测通过。单条 250K 字符对照实验中，无 1M 的普通 CLI 会话也能成功，说明 250K 字符不足以区分窗口档位，故改用多轮累积验证会话级上下文保持。
- 新增 `tests/doubao-cli-handoff.test.ts` 旧格式兼容与模型保持用例；全量 90 文件 / 806 测试通过。

## 1.16.0 — 2026-12-25

- **网关回传会话 ID + CLI 自动接管（1M 长会话）**：`doubao-gw` 在 SSE 末尾与非流式响应中回传 `doubao_conversation_id`（从上游 meta 提取，不泄露 Cookie）；插件 `gatewayStreamChat` 解析并绑定该服务端会话 ID 到当前 DSH 会话（`src/doubao-cli-handoff.ts`），后续 ACP 回合自动通过 `doubao --resume <id> -p ...`（**不声明 `--model`**）接管同一会话。ACP `session/load` 只接受本地 UUID，故走 `--resume` 路线。
- **面板网关登录/退出与账号一致性**：新增 `GET|POST /plugins/dsh-connect-doubao-plus/gateway-auth` 与面板「伴随网关身份」区块（登录、退出、账号一致性标签）。网关侧新增 admin `/identity/login`（从本机 CDP 9343 抓取登录态）与 `/identity/clear`（清 `.env` + `identity.json` + `logged_out` 标记，避免从 replay 快照悄悄复活）。面板同时显示网关与 CLI 的 `user_id` 是否一致——会话接管前提。
- **实测（DeepSeek V4.1 Flash）**：网关 1M 会话创建 → CLI `--resume` 接管，250,079 字符（750 KB）材料末尾锚点准确召回；显式声明同一模型 `--model "DeepSeek V4.1 Flash"` 时长会话同样保持；网关与 CLI 均为同一账号 `4202783441430874`。300K 字符（900 KB）在当前账号上触发 `unknown stream error` / `613020001`，实际可用上限约 250K–300K 字符。
- 新增 `tests/doubao-cli-handoff.test.ts`（5 项）；全量 90 文件 / 805 测试通过，locale 224 键。

## 1.15.1 — 2026-12-24

- **修复 v1.15.0 发版 CI 失败**：`tidyCliSessions` 在注入 fake runner 时仍调用 `findCliOrThrow()`，导致没有安装豆包 CLI 的 GitHub Actions runner 上测试失败。注入 runner 时跳过真实 CLI 探测。
- **打通 ACP/CLI 模式图片输入**：ACP `session/prompt` 明确拒绝 `{type:'image'}` 内容块、`resource_link` 要求客户端 `fs/read_text_file` 支持；改为把入站图片写入 CLI 工作区的 `.dsh-doubao-inbound/` 临时目录，在 prompt 中给出文件路径让 CLI 自带 Read 工具读取（实测识别 1×1 红 PNG 并回答「红色（半透明）」）。shim 去掉 ACP 图片的硬拒绝（网关模式保持拒绝），回合完成后清理临时文件且对并发回合安全。新增 `stageAcpImages` 单测。
- **CLI 驱动账户总览（`doctor --cli-daily [--claim]`）**：`src/doubao-cli-info.ts` 通过 CLI 原生 `doubao model list --json` 获取模型目录（21 个模型与推理强度）、`/alice/commerce/sale/subscription/overview/` 读取账户可用积分（实机 2579，仅需登录 Cookie 无需页面签名）、并读取/可选领取当日签到（幂等）。凭证沿用密封网页会话 → 网关身份回退。新增 `parseCliModelList` 单测。

## 1.15.0 — 2026-12-24

- **CLI 会话治理（`--cli-tidy`）**：豆包 CLI 不支持隐藏/归档会话，但支持重命名与删除，且 `--list --json` 会报告每个会话的 `cwd`——插件 ACP 回合固定使用一个工作目录，因此插件产生的会话可以精确识别。新增 `src/doubao-cli-tidy.ts` 与 doctor 入口 `--cli-tidy`：把工作区内未加前缀的会话统一重命名为 `dsh-connect-doubao-plus · <原标题>`（幂等，已加前缀的跳过），豆包端可按前缀识别/分组/批量管理；`--cli-tidy-delete-days <N>` 可选删除超过 N 天的插件会话；`--dry-run` 只报告不动手。逐会话收集错误，单个失败不中断。
- 新增 `tests/doubao-cli-tidy.test.ts`（10 项：日志行过滤、跨目录忽略、幂等跳过、按天数删除、非法时间戳、dry-run 零副作用、逐会话错误收集），夹具用 `JSON.stringify` 正确转义 Windows 路径；实机 dry-run 验证识别 23 个插件会话。全量套件 88 文件 / 793 测试通过。

## 1.14.3 — 2026-12-24

- **工具开关改名与说明纠正（DSH 工具桥）**：ACP-only 下原「让豆包驱动本地工具」标签严重误导——豆包 CLI 自带的本地工具（读写文件、执行命令）始终可用、与该开关无关；开关真正控制的是「DSH 工具桥」：把当前 DSH 请求声明的工具（含 MCP 工具）写入提示词契约，豆包按约定格式返回调用、由 DSH 执行。改名「DSH 工具桥接 / 把 DSH 声明的工具暴露给豆包（由 DSH 执行）」，说明区分两层：CLI 自带工具（不受控、始终可用）与 DSH 工具桥（受此开关控制）；关闭后豆包只能用 CLI 自带工具，DSH 工具不可达。移除该开关会导致 DSH/MCP 工具在 ACP 模式下不可达，故保留。

## 1.14.2 — 2026-12-24

- **一键安装脚本对齐官方文档 + 管理员/位置语义明确化**：面板安装按官方 Agent 安装文档执行——固定 npm 官方源（`--registry=https://registry.npmjs.org/`，避免镜像源/私有 scope 拿到不完整包）、安装 latest 渠道、依赖 postinstall 下载平台原生运行时。安装前新增预检（Node >= 18、平台/架构为 win32-x64 / darwin-arm64 / linux-x64 之一、npm 全局目录可写），不满足直接给中文原因，不再让 npm 跑一半才失败。
- **安装位置 = npm 全局包默认位置**：Windows 为 `%APPDATA%\npm`（按用户安装，无需管理员提权）；macOS/Linux 取 npm prefix（nvm/homebrew 等用户级目录无需提权，系统级 `/usr/local` 需要管理员）。目录需要提权时安装直接返回明确原因并指向官方文档/管理员终端，不做静默提权；`findCli` 已覆盖这些目录（npm 全局 bin + PATH 扫描）。
- 新增预检/安装参数/全局目录单测；全量套件 87 文件 / 783 测试通过。

## 1.14.1 — 2026-12-24

- **面板安装 CLI 失败时提供「让 Agent 安装」**：`npm i -g` 失败（无 npm、代理拦截、精简系统缺 tar.exe 等）时，CLI 区块的错误下方出现「让 Agent 安装」按钮——一键复制「帮我安装豆包 CLI：<官方安装文档>」到剪贴板，粘贴到 DSH 对话框，Agent 按官方文档完成安装；文档链接同时在按钮旁完整展示，便于手动复制。新增中英文案与链接样式。

## 1.14.0 — 2026-12-24

- **签到凭证回退（A1，凭证加固）**：ACP-only 下网页会话不再必然存在，签到/额度可能拿不到凭证。新增 `src/doubao-credential-fallback.ts`：本插件网页会话缺失时，回退使用伴随网关（`gateway/`）维护的身份（`data/identity.json`，本机文件读取，Cookie 不经网络）。来源标记 `credentialSource: 'gateway'` 随视图下发，卡片显示「本次凭证来自豆包网关身份」。回退为只读——网关身份不会写回本插件密封会话，网关不跑也不会污染本插件状态。配置：`~/.dsh/doubao-gw.json` 新增可选 `dataDir` 字段（或 `DOUBAO_GW_DATA_DIR`），未配置则回退不可用并走引导。
- **签到实时进度（实时呈现）**：浏览器签到全程（打开活动页 → 定位按钮 → 领取 → 确认）的进度行实时记录；领取 POST 挂起期间卡片轮询 `GET /checkin` 读取 `progress[]` 并逐行呈现（`aria-live`），完成后清除。
- **缺失凭证一键恢复（A3）**：签到区块在 `needs_login` 且无网关回退时显示「扫码获取网页会话」按钮——复用现有 CDP 浏览器扫码（`POST /auth {action:"login"}`）密封新网页会话后自动重读签到状态；与 CLI 登录相互独立。
- 新增 `tests/doubao-credential-fallback.test.ts`（6 项：无配置、缺文件、正常派生、缺核心 Cookie、文件损坏、env 优先级，全部用临时目录与合成 Cookie，不触真实网关）；全量套件 87 文件 / 780 测试通过，`npm run check` 全绿。

## 1.13.0 — 2026-12-24

- **多端适配（跨操作系统 + 跨宿主面）**：
  - **CLI 探测加固**（`findCli`）：除运行时下载目录外，新增 npm 全局 bin（Windows `%APPDATA%\npm`、macOS/Linux `~/.npm-global/bin`、`/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin`）与 PATH 扫描回退，运行时下载器与 `npm i -g` 两种安装方式都能定位 CLI。
  - **平台感知安装指引**（`cliPlatformLabel` / `cliInstallHint`）：面板「豆包 CLI」区块显示当前平台与对应安装指引——npm 命令 + Windows `tar.exe` 手动回退 + 架构限制说明（上游仅 Windows x64 / Linux x64 / Apple Silicon Mac 有预构建运行时，Intel Mac 与 Linux arm64 暂无）。经 `GET /cli` 的 `platform` / `installHint` 字段下发。
  - **README 平台支持矩阵**：新增「对话传输（CLI/ACP）」与「宿主面（桌面 app / Web GUI / headless）」两张表，说明各平台的 CLI 运行时覆盖、宿主面面板/对话可用性与剪贴板/二维码的渲染进程依赖；会话密封表保留并更新登录描述。
- 新增平台适配测试（`cliPlatformLabel` / `cliInstallHint`）；全量套件 86 文件 / 774 测试通过，`npm run check`（服务端+客户端 typecheck / build / test / locale 207 键）全绿。
- 说明：macOS / Linux / headless 的运行时行为未在本机（Windows）实测，适配以路径加固 + 安装指引 + 文档为主，平台逻辑已单元测试。

## 1.12.0 — 2026-12-24

- **移除账号池（多账号网页 Cookie 管理）**：对话已是 ACP-only（单 CLI 账号），账号池作为网页 Cookie 多账号管理既冗余又带风控暴露。删除设置卡「账号与账号池」区块、composer 账号筹码（`DoubaoComposerAccountChip`）、`/plugins/dsh-connect-doubao-plus/accounts` 路由注册、客户端账号契约类型与 `accounts.*` 中英文案；删除 `client-accounts-add.test.ts` 并更新卡片/速率控制测试。后端 `doubao-accounts.ts` 保留为单账号解析（额度/签到/鉴权仍需要），但不再有面向用户的池管理入口。
- **非 CLI 功能加风控风险提示**：额度、签到、生图这些经网页 Cookie / HTTP 通道（非豆包 CLI 的零 Cookie ACP 通道）的功能，在面板对应区块顶部标注 `⚠ 风控暴露` 提示（`risk.webPathWarn`），说明频繁或异常调用可能触发豆包风控验证（710022004），并注明对话本身走 CLI ACP 不受影响。
- **豆包 CLI 区块加装退出与复制报错按钮**：新增「退出登录」按钮（`doubao logout`，停止 CLI 运行中的任务并清理待扫码登录）；新增「复制报错」按钮，把当前错误/详情一键复制到剪贴板，便于粘贴到问题反馈。后端 `POST /cli {"action":"logout"}` → `cliLogout()`。
- 删除随账号池移除的测试；全量套件 86 文件 / 772 测试通过，`npm run check`（服务端+客户端 typecheck / build / test / locale 205 键）全绿。

## 1.11.0 — 2026-12-24

- **面板清理，豆包 CLI 优先**：设置卡以「豆包 CLI」区块领衔（安装 + 扫码登录），对话传输已是 ACP-only，面板不再堆叠冗余入口。
- **移除桌面客户端桥接（冗余传输）**：对话已只走豆包 CLI 的 ACP 通道，桌面桥接作为另一条对话传输路径已冗余。删除设置卡的桌面桥接区块、`/plugins/dsh-connect-doubao-plus/desktop` 路由、客户端 `DoubaoDesktopSection` 组件、相关契约类型与中英文案；后端 `doubao-desktop.ts` 保留为直连逃生口（`DSH_DOUBAO_UPSTREAM=direct` + 桌面桥接）使用。
- **移除浏览器扫码登录入口（被 CLI 登录取代）**：设置卡不再显示网页会话区块与「重新登录」按钮——登录由「豆包 CLI」区块的扫码完成。网页会话状态仍静默读取用于额度状态分类；账号池的「扫码登录新账号」不受影响。
- 删除随功能移除的测试（`tests/desktop-switch.test.ts`、about-section 的桌面桥接用例），并更新卡片状态测试；全量套件 87 文件 / 775 测试通过，`npm run check`（服务端+客户端 typecheck / build / test / locale 235 键）全绿。

## 1.10.0 — 2026-12-24

- **对话传输改为 ACP-only**：`transportMode()` 默认（且唯一的产品路径）为 `acp`——对话始终走本机豆包 CLI 的 ACP 通道，不再默认回退到带 Cookie 的网关/直连。CLI 缺失时给出明确的「请安装 CLI」错误（由面板的安装按钮解决），而不是静默切换。`DSH_DOUBAO_UPSTREAM` / `DSH_DOUBAO_TRANSPORT` / `DSH_DOUBAO_GATEWAY=0` 仍可作为测试与应急回滚的显式逃生口；生图 / 额度 / 签到 / 账号池继续由 `gateway/` 伴随网关提供（CLI 不实现这些）。
- **面板一键安装豆包 CLI**：新增 `src/doubao-cli.ts` 与路由 `GET/POST /plugins/dsh-connect-doubao-plus/cli`。设置卡新增「豆包 CLI」区块：检测安装状态与版本，未安装时显示「安装 CLI」按钮，点击后台执行 `npm i -g @bytedance/doubao-cli` 并轮询进度（包体 200 MB+，不阻塞路由）。
- **面板扫码登录走 CLI**：登录按钮触发 `doubao login --qr=png`，把临时二维码图片（base64）回传面板显示，轮询 `doubao auth status` 直到登录完成；已登录则直接提示，无需扫码。CLI 登录与网页 Cookie 相互独立，凭据由 CLI 自管，面板不读取也不存储任何 Cookie。
- 新增 `tests/doubao-cli.test.ts`（CLI 状态/安装视图形状）与 ACP-only 默认传输回归测试；全量套件 88 文件 / 783 测试通过，`npm run check`（typecheck 服务端+客户端 / build / test / locale 251 键）全绿。

## 1.9.0 — 2026-12-24

- **传输式替换为原生 ACP（零 Cookie 风控暴露面）**：新增 `src/doubao-acp.ts`（`doubao acp serve` 的 JSON-RPC over stdio 客户端）与 `src/doubao-acp-chat.ts`（OpenAI → ACP 翻译）。对话回合改走字节官方豆包 CLI 的本地 Agent，不再携带网页 Cookie / 设备指纹 / `SamanthaDoubao` UA——这是 `710022004` 风控的主要触发条件。CLI 登录独立（`doubao login` 扫码一次），会话与工具执行全在 CLI 侧。
- **三路传输可切换**：新增 `src/doubao-transport.ts`，`DSH_DOUBAO_UPSTREAM` 支持 `acp`（默认，CLI 可用时）/ `gateway`（本机 `doubao-gw` HTTP 网关）/ `direct`（原直连）。ACP 不可用时自动回退；图片附件 / 额度 / 签到 / 账号池仍走 HTTP 路径（ACP 未实现这些端点）。
- **网关内容并入仓库交叉优化**：`doubao-gw` 的 Python 网关（含 ACP 加固：路径沙箱按组件边界判定、stderr 持续排空、看门狗不误杀在飞回合、按 `cwd|model` 串行化、完整多轮 prompt、异常退出取消并丢弃会话映射、1M 上下文 `memory_profile_key`）整体移入 `gateway/` 子目录，作为可选伴随服务保留；插件 TS 侧的 ACP 客户端与其共享同一套加固语义。
- **1M 上下文**：模型清单对已开放 1M 的模型（DeepSeek V4.1 Flash / V4 Pro、GLM 5.3 / 5.3 Flash / 5.4、Kimi K3 系、Qwen 4 Max、MiMo V2.6 Flash）声明 `context_window: 1000000`；HTTP 路径按预设发 `model_config.memory_profile_key: "1m"`，ACP 路径上下文由 CLI 自管。
- **会话持久化**：ACP 会话按 `工作目录|模型` 持久化到 `~/.dsh/doubao-acp-sessions.json`，DSH 重启后经 `session/load` 复活同一 CLI 历史。
- **适配 DSH 0.4.0**：`@deepseek-ai/dsh-host-webserver` / `dsh-llm` / `dsh-llm-pi-ai` 的 peerDependencies 放宽到 `>=0.4.0-alpha.1 <0.5.0-0`；所用 API（`PiAiAdapter` / `PiAiAdapterOptions` / `ResolvedPiAiProviderProfile` / `resolveRetryPolicy`）经 0.4.0-alpha.1 类型核对兼容。
- 新增 `tests/doubao-acp.test.ts`（25 项：模型 id 映射、错误翻译、档位映射、完整 prompt 渲染、工作目录、路径沙箱组件边界、会话串行化、传输选择器）；全量套件 86 文件 / 771 测试通过。

## 1.8.1 — 2026-12-19

- **反代逻辑替换为本机 `doubao-gw` 网关**：新增 `src/doubao-gateway.ts`，`streamChat` / `stopGeneration` / `ensureProject` 等在网关模式委托给 `http://127.0.0.1:18791`（配置 `~/.dsh/doubao-gw.json`）；模型发现改读网关 `/v1/models?include_keys=1`，只读额度改读 `/v1/quota`（原窗口解析器不变），`doctor` / `probe` 改查网关；Seedream 生图走 `x-doubao-skill: imageGen` + `doubao_images` 帧；`~/.dsh/doubao-accounts.json` 的浏览器登录仍保留给账号面板/签到。可用 `DSH_DOUBAO_UPSTREAM=direct`（或 `DSH_DOUBAO_GATEWAY=0`）回退原直连。网关模式为无状态对话：禁用会话延续、忽略项目绑定、图片附件明确拒绝。
- **放行桌面智能体的动作**：豆包在回合中调用工具（操作文件、运行代码、操作云电脑，或切到本机读文件）不再被视为「智能体没有只回复文字」，不再抛出「任务已停止，这次回复没有采用」。继续轮询直到回复完成；停 3 分钟 / 共 15 分钟的超时边界不变。
- **调用客户端时自动最小化**：桌面桥接的聊天 / 生图回合在确认已登录后会把豆包工作窗口最小化，不再每次调用都弹到前台；窗口已经最小化时保持不动。需要登录时反过来会把窗口恢复显示（未登录的提示路径和 `--desktop-login`）。Windows 用 Win32 `ShowWindow` 实现，按桥接自己的 `--remote-debugging-port` 选进程，不会动到你日常的豆包窗口；其他平台暂不处理。
- **对话收纳进项目**：每个桌面桥接回合结束后，把本轮对话移入豆包客户端侧栏的项目 `dsh-connect-doubao-plus`（真实菜单路径：更多 → 更多 → 移动到项目），不再堆在「最近」列表。用页面内合成的 PointerEvent 驱动 Radix 菜单（Chromium 的 CDP 悬停在后台窗口每次要等约 5 秒，实测整条收纳只需约 1–2 秒）；只点本行的「更多」按钮和名为该项目的菜单项，认不出就什么都不做，绝不点归档 / 删除，失败会重试并最终放弃，不影响本回合结果。
- **批量收纳已有对话**：新增 `dsh-connect-doubao-plus-doctor --desktop-tidy`，把「最近」里已有的对话一次收进该项目；`--desktop-dom` 只读打印当前侧栏结构。
- **修复自动签到重复记录**：此前签到调度器在每次宿主重启后（`settledDayByAccount` 只存在内存里）都会重新拉起浏览器做一次幂等领取，再记一条「自动签到已领取」，同一活动记录里堆出多条。现在先廉价读取面板：今天已领就当天定案，不拉浏览器、不写新记录；只有本进程真的领到才记「自动签到成功」。
- 面板开启桌面桥接时新增两条提示：说明处理本机文件时会切到本机读盘并短暂接管桌面，以及这意味桥接能读写本机文件、建议任务结束就关闭。
- 修正源码中 13 处写成不存在短名 `dsh-connect-doubao-doctor` 的提示（含「尚未登录」与 `--relay` / `--verify` / `--resume` 用法），统一为实际注册的 `dsh-connect-doubao-plus-doctor`。
- 测试隔离：`tests/setup-env.ts` 默认关闭桌面桥接。此前在本机开关为开启的环境里，凡是会走到上游的测试都会尝试拉起豆包客户端并超时。
- 签到测试改用临时主目录，不再向真实的 `~/.dsh/doubao-activity.json` 写入「自动签到成功」。
- **号池新增「扫码登录新账号」**：账号与账号池区新增按钮，走新的 `POST /auth {"action":"add-account"}`：先清掉登录浏览器里的旧登录态再打开官方扫码页（否则浏览器会直接交出当前账号），扫码成功的新账号加入号池的可切换成员，**当前账号不变**；成功后再次清理登录浏览器，避免以后「重新登录」意外返回这个新账号。

## 1.8.0 — 2026-12-17

- 设置卡新增「真实桌面客户端桥接」开关：读取与 `--relay desktop` **同一份配置文件**，面板与命令行不会互相覆盖；开启后显示客户端路径、只接收文本的提醒和首次登录命令。
- 开关带独立只读路由 `GET/POST /plugins/dsh-connect-doubao-plus/desktop`；写请求沿用非简单头校验，非布尔值返回 400。
- 当宿主环境用 `DSH_DOUBAO_DESKTOP_BRIDGE=0|1` 强制指定时，开关置灰并说明原因，而不是让用户切换一个不会被读取的值。
- 修正通道竞态：准入时选定的通道快照会随请求传入上游（对话与生图同一快照），中途关闭开关不再让合成凭据进入 Cookie 校验、把有效账号误判为失效并清除其密封副本。
- 关闭提示不再承诺「已恢复直连」：关闭桥接不会清除此前开启的官方页面中继。

## 1.7.1 — 2026-12-17

- 补上 QQ 群的**可点击邀请链接**（`https://qm.qq.com/q/BIzP9pJOwM`，实测可用）。此前只写了群号：`qm.qq.com/q/<群号>` 并不是有效的邀请地址（返回 404），桌面端用户无法一键加群。
- 关于页的群号、二维码与新增的「点击加群」按钮都指向该邀请链接；二维码加载失败时，回退提示本身也是链接，而不是一段只能手输的文本。
- 中英文 README 的群号、二维码与结尾提示均改为链接；发布清单新增一项：两份 README 必须写出可点击的邀请链接。

## 1.7.0 — 2026-12-17

- 设置卡新增「关于」页，与额度页并列为两个页签：介绍插件定位与四项核心能力，给出仓库主页、问题反馈和 **Star** 入口，并附 **QQ 群 1109770369** 的二维码（可一键复制群号）。二维码由插件自己的只读路由 `GET /plugins/dsh-connect-doubao-plus/qq-group.png` 提供，与 README 使用同一份文件。
- 页签、卡片头部与区块留白统一调整：额度页不再是一条长滚动，窄屏下关于页自动改为纵向排列。
- 页签按无障碍标签页模式实现：方向键 / Home / End 切换并移动焦点，只有当前页签是 Tab 停靠点。两个页面常驻挂载、仅隐藏非活动页，切换不会丢失生图端口 / API Key 或账号重命名等未提交的草稿。
- 中英文 README 顶部加入 Star 徽章与一句邀请，新增「加入交流群 / Join the QQ group」一节（二维码、群号、提问须知，并明确提醒不要发 Cookie 与 `msToken`）。
- 修正文档中的命令行示例：统一为实际注册的 `dsh-connect-doubao-plus-doctor`（此前误写为不存在的短名）。
- 发布清单新增一项：二维码必须进版本库且被两份 README 引用并写出群号。

## 1.6.0 — 2026-12-17

- 参考 [magpie-community/plugins 的 doubao-work](https://github.com/magpie-community/plugins/tree/main/packages/doubao-work)（MIT，核对提交 `c172ca2`）：豆包有时把「本月/本周/今日/今天额度已用完…」作为普通回复文本下发。新增窄匹配识别，仅当整段回复是该提示（可附带升级文案）时才处理；流式路径只暂存可能成为该提示的开头，确认后不把正文发给客户端，而是返回不可自动重试的 HTTP 429 / `RATE_LIMIT`，保留豆包原文和 `retry_after_ms`。账号按北京时间恢复点暂停直连（未说明恢复时间则至少 60 秒）；收到回执前可切换到健康账号。普通回答即使以「本月额度…」开头，也会在判定后完整释放。
- 直连的 HTTP 429 / 不带验证判定的 `710022004` 暂停从仅内存改为**按账号持久化**到现有熔断状态文件；宿主重启或多个插件进程共享登录态时，不会立刻再次撞击同一账号。成功请求只清除该账号的暂停，不解除其他账号的冷却。
- 网页身份抓取补齐低熵 client hints（`sec-ch-ua-mobile`、`sec-ch-ua-platform`）与 `accept-language`；只接受带 `runtime_version`、`device_id` 的完整应用调用，避免把账号接口或上传调用的缩减 query 冻结成身份。直连每次读取最新指纹，指纹文件改为临时文件原子替换并收紧权限；旧指纹缺平台时按 UA 推断，不再一律自称 Windows。`doctor --fingerprint` 重抓后无需重启宿主即可生效。
- 新增可选的**真实桌面客户端桥接**（`dsh-connect-doubao-doctor --relay desktop`，首次用 `--desktop-login` 登录独立 profile）：通过 CDP 驱动真实豆包工作 / 豆包桌面客户端的新工作任务、云电脑、模型与推理强度，并读取渲染后的回复；生图走桌面客户端自己的 Seedream 图片工具。接通 Plus 原有的完整会话上下文拼接、工具 emulation、流式 / 非流式响应、图片下载和 `/v1/images/generations`。桌面桥接不读取 Plus 扫码 Cookie、不参与多账号池，也不在失败后偷偷回退直连；图片输入附件仍走原通道，桌面桥接只接收文本。原有直连与官方页面中继保留，未加入验证码或封禁绕过。

## 1.5.0 — 2026-12-15

- 账号池续聊优先使用上次成功应答的账号，保留新对话的默认账号。轮内换号后，流式与非流式请求均记录最终服务账号。设计参考 [DerekNazh 的会话路由改动](https://github.com/DerekNazh/dsh-connect-doubao-plus/commit/c10f3d5ea182bc150a4f274b87bb7389209a61a6)（MIT），保留现有选号顺序。
- 只有账号一致且历史匹配时才复用旧会话 ID 和增量消息。换号或旧记录缺少归属时，用预算内的历史建立新会话。首次升级后部分旧对话会重建一次。
- 修正设置卡和中英文说明中关于自动切换条件的描述。

## 1.4.0 — 2026-12-14

合并 [PR #10](https://github.com/Chsw-CC/dsh-connect-doubao-plus/pull/10)，支持 DeepSeek Harness `0.3.0-rc.1`，保留 0.2 系列的兼容范围。

- 修复 0.3 设置卡消失。默认导出包含 `Config`，客户端去掉宿主已移除的设置模块。读取动态配置时保留显式关闭的选项和已清空的模型列表，保存后刷新模型缓存。
- 修复视觉模型在准备调用时报 `INVALID_CONFIG` 的问题。对接宿主附件服务，按每轮最多 6 张、每张最多 10 MiB 设置图片预算，并计入 Base64 开销。
- 关闭宿主自动重发。任务被拒绝时最多回退到普通聊天一次。收到回执、已有内容输出或用户取消后，停止通道切换和任务降级。排队期间取消的请求不再发送。保留 `710020202` 旧会话失效时先请求停止再重建的恢复流程。
- 直连收到 HTTP 429 或不带验证判定的 `710022004` 时，仅暂停该账号的直连请求至少 60 秒，保留更长的 `Retry-After`。不再向客户端返回上游 HTTP 错误正文。
- 页面隐藏时暂停输入框的额度轮询，避免请求重叠和切换账号后的过期响应。
- 明确声明各条 0.2 预发布版本范围，修复 npm 默认安装时的依赖冲突。在 DSH `0.2.0-rc.2`、`0.2.1-rc.5` 和 `0.2.2-rc.5` 验证安装、注册、模型切换、调用准备和卸载，分别使用 pi-ai `0.87.1`、`1.1.0`、`1.3.0`。0.3 的调用、读图与流式响应使用离线测试，未验证真实账号对话。

## 1.3.3 — 2026-12-13

- 拆分更新记录：Plus 自己的 43 个版本移到 `CHANGELOG-FORK.md`，`CHANGELOG.md` 与上游 `upstream/main` 逐字节一致，以后同步上游不再把两套版本号混在一起。
- 新增 `CONTRIBUTING.md`：把请求边界、发送前失败回退、会话隔离与凭据轮换写成可执行的规矩，并给出对应的回归用例清单。
- 中英文 README：版本徽章改读 npm `latest`，安装示例换成固定下载地址，补上长对话压缩的说明（DSH 压缩，无需 bili 代理）。
- 手动发版脚本兼容 npm 12 的 `npm pack` 输出格式，旧版数组格式仍然可用；发布检查新增「npm 包内含两份更新记录与贡献指南」。

## 1.3.2 — 2026-12-12

- GitHub Release 保留带版本号的安装包，同时提供[固定名附件](https://github.com/Chsw-CC/dsh-connect-doubao-plus/releases/latest/download/dsh-connect-doubao-plus.tgz)。使用该链接可以下载最新稳定版。插件市场显示的 npm 版本取决于索引刷新时间。

## 1.3.1 — 2026-12-12

- 修复生图插件「测试连接」报「Key 无效或无权限」：`GET /v1/models` 现在与生图接口共用同一把 API Key 校验，返回模型 `image-gen`。这一步不访问豆包、不消耗额度。

## 1.3.0 — 2026-12-12

- 生图接口支持一键启用并生成本地 API Key。设置卡提供可复制的实际 Base URL 和密钥。固定端口与密钥更换可在高级设置中一次保存。
- 生图密钥仅在同源管理页的主动复制操作中返回。通用设置接口会省略密钥，管理请求超时后可重新操作。

## 1.2.0 — 2026-12-12

### 风控防范

- 直连路径遇到带 `extra.decision.verify/slide` 的 710022004 后，账号继续使用账号级阶梯冷却。账号池的下一次直连请求增加短暂的跨账号缓冲，避免同一轮快速撞击多个账号。
- 官方页面救援成功只清除本次被救援账号的冷却，不会解除其它账号的风控状态。
- 新增风险缓冲环境变量 `DSH_DOUBAO_RISK_RETRY_PAUSE_MS`，默认 3000 毫秒，设为 0 可关闭这段短暂缓冲。持久化阶梯冷却仍由 `DSH_DOUBAO_RISK_COOLDOWN_MS` 控制。

### 原生 API 传输

- 直连请求明确声明 SSE 接收语义；同一账号的请求按账号串行，不同账号可以并行，风控后的跨账号缓冲仍然生效。
- shim 为每个请求返回 `x-request-id`；HTTP 错误保留 OpenAI 的 `{ error: { message, type, code } }` 结构，并补充 `retryable` 与 `retry_after_ms`。需要等待时同时返回标准 `Retry-After`，流式错误块也带相同的重试信息。
- 本地风控熔断错误带剩余冷却时间，官方页面不可用时客户端可以按 `Retry-After` 自主退避，不必盲目重试。

### 重构与稳定性

- 将提示词组装、UTF-8 字节预算裁剪、响应生命周期、SSE 背压与生图缓存拆成独立模块，减少请求入口中的重复分支。
- 流式帧解析改为增量状态机，避免大响应在分片到达时重复扫描。
- 模型目录刷新增加并发合并、旧响应淘汰与账号切换失效处理，设置页和模型选择器共享同一份目录快照。
- 请求体校验、超时取消、图片下载和插件卸载增加边界处理，防止无效输入、慢客户端或半注册状态拖住宿主。

## 1.1.1 — 2026-12-10

### 修复

- **`doctor` 在宿主之外跑不起来**：`cli-doctor` 静态 import 了 `doubao-adapter`，而后者是本仓库
  唯一 import `@earendil-works/pi-ai` 的模块——那是宿主提供的 peer 依赖，插件自己的
  `node_modules` 里本来就没有。于是从已安装目录执行 `node lib/cli-doctor.js`，会在**一项检查都
  没跑**之前就 `ERR_MODULE_NOT_FOUND`，而那正是出问题时用户会去的地方。现在改成动态 import，
  只有在 peer 依赖可解析时才加载。
- **skip 被当成失败**：provider 一项在宿主外必然 skip，而原先的判定是「每项都必须 ok」，
  于是六项全绿、只有跳过的那一项时，结论仍是「some checks did not pass」、退出码 1。
  现在 skip 不算失败（本文件里每个 skip 都由上面某个 fail 引起，只有 provider 是环境性的），
  汇总行会点出跳过了几项。

## 1.1.0 — 2026-12-10

### 新增

- **OpenAI 兼容的文生图端点**：`POST /v1/images/generations`，请求体
  `{prompt, n, size}`，返回 `data[].b64_json`（另附 `mime_type` / `url` /
  `width` / `height`）。用的是**同一个豆包登录态、同一个账号池、同一份额度**：
  底下走的就是本插件原有的 `imageGen` 技能轮次，账号轮换、额度闸门、风控熔断、
  每轮 stop 请求和用量统计全部复用，没有另起一套。
  - 以前只有聊天端点，讲 OpenAI images 协议的客户端（`dsh-image-gen` 等）拿到的是
    `404 unsupported route`，只能外挂一个自带登录态和额度记账的桥接进程。
  - **默认关闭**：设置里 `imagegenToken` 留空时这条路由根本不存在，升级插件不会
    凭空多出一个监听。填任意非空字符串即开启，调用方必须带
    `Authorization: Bearer <该 token>`。它不发往豆包（豆包只认桌面客户端 cookie），
    作用是拦住网络上的页面调用这个会花积分的本机接口。
  - **可选固定端口**：`imagegenPort` 填 1024–65535 让外部客户端能在自己设置里写死
    地址；默认 0 = 随机端口（保持原有行为）。端口被占用会自动顺延到空闲端口并在
    stderr 说明，不会导致插件启动失败。改端口需重启宿主（socket 绑定，中途改会
    打断已连上的连接）；token 每请求读取，保存即生效。
  - `n` 逐张串行出图：豆包一轮出一组，`n > 1` 即发起 `n` 轮。串行是故意的——同
    客户端并发出图更容易触发风控，中途 403 会白花积分还拿不到图。
  - `size` **不会**被应用：豆包的 `imageGen` 技能没有尺寸参数，图由 Seedream 决定，
    真实宽高在 `data[].width/height` 里回报，请求的 `size` 原样回显并附
    `size_applied: false`。不做客户端重采样来假装顺从了请求。
  - 卡片新增一节显示**实际**监听地址（固定端口被占用时是顺延后的真实端口，
    而不是你填的那个）。

### 测试

- `tests/imagegen-parse.test.ts`（15 项）：请求体校验、token 常量时间比对、
  magic-byte 类型嗅探、下载超限中止。
- `tests/imagegen-route.test.ts`（12 项）：真起 socket 打真 HTTP——默认关闭、
  bearer 闸门、415/413、`data[]` 形状与 `size_applied: false`、串行 n 轮、
  「豆包只回文字不出图」报 502 而不是空成功、固定端口与占用顺延。

### 修复

- **`imagegenToken` / `imagegenPort` 漏进写入白名单**：设置卡片保存会抛
  `field imagegenToken is not persistable`。`writeStoredSetting` 的白名单与
  `store.test.ts` 的往返用例一并补上（`tests/store.test.ts` 新增一条往返断言）。
- **错误响应发不出去**：终态失败分支先 `abortUpstream()` 再读 `signal.aborted`，
  而中止正是我们自己做的，于是每个上游失败都被判成「客户端已离开」，
  直接 return 而不写响应——客户端只能等到自己超时。现在先取客户端状态再中止。
- **官方页面转发会永久卡在坏句柄上**（`src/doubao-browser-relay.ts`）：模块把启动出来的
  Chromium 句柄一直攥着，进程退出也不清。用户关掉那个浏览器之后，后续每一轮都因为
  `browserProcess !== undefined` 跳过启动，转而去轮询一个没人监听的端口，直到 20 秒超时——
  机器没问题，却一直报「官方浏览器调试端口未就绪」，只有重启宿主才恢复。现在在
  `exit` 与 `error` 上都清句柄（只清自己那个，不误伤之后新起的）。另外 `spawn` 的
  ENOENT / EACCES 是以 `error` **事件**下发的，此前没有监听者，等于让一个过期的浏览器路径
  把整个宿主进程带崩；现在一并接住（`tests/relay-handle-lifecycle.test.ts`）。

## 1.0.2 — 2026-12-08

> **三处真实缺陷，都是实机验证或实测抓出来的**：请求体超限会断开连接、
> 风控熔断会连坐健康账号、裸节流与滑块给的是同一句误导性提示。

### 修复

- **请求体超限时连接被直接断开**：`readBody` 一旦超限就调用 `req.destroy()`，
  随后写 413 时连接已经没了，客户端只看到 `fetch failed`——「图片太大」被误判成
  「服务器挂了」。现在超限后停止缓冲、保留连接、排空剩余字节，正常返回 413。
  实测 89 MB 请求体现在返回 `413 payload_too_large`（496ms），此前是 `fetch failed`。
- **风控熔断连坐健康账号**：熔断状态原先是全进程共享的单个文件，账号 A 被滑块挑战后
  整个插件冻结 5 分钟到 6 小时。实测（A 冷却中、B 健康）：修复前**零个上游请求**就
  直接返回 `RISK_CHALLENGE`，修复后由 B 正常应答。**账号池存在的意义就是绕过被挑战的
  账号，全局熔断恰好把它完全抵消了。** 现在熔断按账号分区，键为会话 cookie 的哈希
  （冷却记录里不存凭据原文），并保留旧全局格式的兼容读取，升级不会静默遗忘冷却。
- **成功轮次会重置其他账号的逐级冷却惩罚**：不论哪个账号成功都清空 strikes，
  等于每次普通成功就抹掉风控的递增惩罚。现在只清除本次真正成功的那个账号。
- **710022004 两种含义给出同一句提示**：服务端带 `extra.decision` 的 `verify/slide`
  才是滑块；没有 decision 的是上游限流（实测额度接近用尽时就是这种），此前它只抛出
  英文原文 `Doubao stream error 710022004: rate limit`，没有任何指引。现在两者分开：
  滑块明确引导人工验证，裸节流明确说明「去过滑块不会改善」。

### 顺带修掉的

- 状态缓存镜像按旧的全局形状判断是否可复用，导致按账号分区后**已解除的冷却在 TTL
  内仍被当成生效**（`until` 是过去时间却仍被拦截）。

### 测试

- 新增 `tests/inbound-body-cap.test.ts`：413 返回、跨越旧 4 MiB 上限仍被接收、上限
  与图片契约公式一致。这条 413 路径此前**没有任何测试覆盖**。
- 新增按账号记录冷却、旧全局格式兼容、A 冷却时 B 照常服务三条回归测试。
- 更新两条固化了旧全局行为的测试。

---

## 1.0.1 — 2026-12-08

> **合并三个已审查的 PR**：#6 修掉五类测试未覆盖的真实缺陷，#7 补上跨平台 CI，
> #8 把账号池的凭据读取从「每账号一次 PowerShell 启动」降到一次。

### 修复

- **工作任务重复输出**：任务运行不可用时，占位文本「任务运行不可用」会先外发给
  客户端，随后又淡入回退后的真正回答。现在占位文本不再外发，且**正文或思考一旦
  可见，同一轮不再回退**——否则用户会看到两次尝试叠在一起。
- **`710020202` 重发丢字段**：重发从 `requestOptions(parsed)` 重建参数，丢失
  `images`、`project_id`、`declaredTools` 与流式回调，导致重发后的新会话可能
  看不到图、桥不上本地工具或落到项目之外。改为从原始 `upstreamOptions` 经
  `withoutThread()` 派生，重发因此仍是同一个回合。
- **多账号中断用错凭据**：中断时重新解析凭据，读的是当前活动账号；而风控切换按
  设计不持久化活动账号，于是 A 的活动账号状态会去停 B 正在跑的生成。现在中断
  与建立连接的凭据绑定，`break_stream_msg` 一定落在同一个会话上。
- **大图被 413 拒绝**：入站上限原本是与图片契约无关的 4 MiB，手机原图常在解码前
  就被拒。改为由同一契约推导：`4 MiB + 6 × 4 × ceil(10 MiB / 3) + 64 KiB`。
- **上传不可取消**：上传发生在请求生命周期创建之前且不响应取消，客户端断连后
  官方页面仍在上传。现在取消前置到上传之前，整批图片作为单个队列项，临时文件名
  加入 UUID 以避免同毫秒碰撞。
- **签到面板串号**：`pending`/`no_task` 两种成功读取不缓存，且签到缓存未按账号
  分桶，自动切换后会显示上一账号的「已签到」并跳过当天签到。现在按账号隔离。

### 性能

- **账号池凭据批量解封**：读一次账号列表原本是每账号一个 PowerShell 子进程，而
  成本几乎全在 PowerShell 启动与 JIT，`spawnSync` 还会阻塞事件循环（冷启动
  Windows runner 实测约 20 s/次）。现在一个子进程处理 N 个 blob，逐项 `try` 保证
  一个损坏的会话不会连累其他账号；任何异常都回退到逐项路径，最坏情况等于旧行为。
- **profile 探测记忆化**：`Get-CimInstance` 原本每个任务轮次都要跑一次，现在按
  平台/override/环境变量记忆，结果不可变且显式失效。

### 工程

- **跨平台 CI**（`.github/workflows/ci.yml`）：Ubuntu / Windows / macOS 三平台矩阵，
  `fail-fast: false`。Windows 上 DPAPI 同步调用会让不相关用例超时，因此该平台只跑
  编译检查与两个「其它平台一律 skip」的 Windows 专属用例。

---

## 1.0.0 — 2026-12-08

> **上下文窗口从 128K 提到 256K。** 上一版把窗口压到 128K，理由是「请求体上限
> 262,144 字节会先卡住」，而这个理由只对了一半：字节墙限制的是**单次请求**，
> 不是整段对话。

### 变更

- **声明窗口 128K → 256K**。续传轮次只发送增量（`continuationDelta`），
  长对话的请求体始终很小，服务端 300K 的会话窗口才是真正的边界。256K 是从
  300K 里留出系统提示与工具契约余量后的取值。
- **需要重发全量的轮次仍受字节墙保护**：首轮、换号、浏览器中转这三类会重发完整
  转录，它们在离开进程前一律经 `fitPromptToByteBudget` 截到 220,000 字节以内，
  表现为「丢掉最旧历史」而非整轮失败——所以更大的窗口是优雅降级，而不是把会话
  弄坏。
- **字节墙重新实测**（2026-12-08）：262,144 字节通过，262,145 失败，返回
  `710020202 common invalid param`。数值与上次测量一致，未放宽。
- **回归守卫重写**（`tests/context-window.test.ts`）：旧版本把「256K 不安全」
  写成断言，现在改为分别约束两个上限——会话窗口必须低于服务端 300K 且压缩阈值
  可解析；单次请求的字节预算必须低于实测的 262,144。

---

## 0.25.0 — 2026-12-08

> **对流传输和账号池做了一次结构性重构**，而不是打补丁：字节/帧、出网路由、事件词表三层各自独立，
> 数据面不再与协议耦合。同时修掉两处会把登录态弄丢的凭据缺陷。

### 新增

- **传输层独立**（`doubao-stream.ts`）：SSE 帧解析、静默看门狗、收尾判定从上游客户端里剥离。
  最后一帧在流未以空行结束时不再丢失；失速判定与协议无关，由调用方映射成上游错误。
- **路由层独立**（`doubao-route.ts`）：出网选择（直连 / 官方页面）与尝试计划集中到一处，
  替代原先散落在调用点的 `relayEligible` 判断。「页面不可用」与「用户强制走页面」分开建模，
  修回了「页面不可用时仍被救援到页面」的老问题。
- **账号轮换策略**（`doubao-rotation.ts`）：按故障类型决定是否换号、是否冷却、是否持久切换；
  冷却只是偏好而非闸门——单账号冷却时当轮照样出结果。

### 修复

- **轮换 cookie 跨账号串用**：轮换得到的 `x-ms-token` 原先存在一个全局表里，换号后会把 A 账号的
  轮换值叠加到 B 账号的 cookie 上。服务端读作被篡改/过期的登录，表现就是「登录频繁丢失」。
  现在按会话分桶，轮换值只可能回放给挣得它的那个账号，写盘时也只覆盖该会话自己的密封副本。
- **换号后沿用旧会话 id**：会话 id 由某个账号签发，不能带走。换号重试现在改用完整上下文开启新会话，
  不再把上一个账号的 `conversationId` 和增量 prompt 发出去。
- 403 从「会话失效」判定中移出，单独识别为风控挑战，不再因此清掉可用的登录。

---

## 0.24.3 — 2026-12-07

> **把 0.24.2 没走完的最后一步补齐。** 0.24.2 的 npm 发布是成功的，同一个 workflow 却在收尾时红了一次：任务只拿到 `contents: read`，`gh release create` 被 403 挡下。

### 修复

- **`release.yml` 权限**：`contents: read` 改为 `write`。发布本身并不动仓库内容，但把 tarball 挂到 GitHub Release 需要写权限；少了它整条任务会标红，而包其实已经在 registry 上——看起来就像发布失败。
- 这个版本顺带把整条链路跑通一次：tag 触发 → 闸门 → OIDC 发布（带 provenance）→ workflow 自行创建 Release 并附 tarball，全程不需要任何人按键。

---

## 0.24.2 — 2026-12-07

> **发版不再依赖任何人的手指。** npm 侧的发布改由 GitHub Actions 用 OIDC 可信发布完成：
> 打 tag 即发布，不需要令牌，也没有安全密钥弹窗等着人去按。

### 新增

- **OIDC 可信发布**（`.github/workflows/release.yml`）：`push` 一个 `v*` tag 就触发发布，`permissions.id-token: write` 换短期凭据，
  带 `--provenance` 记录构建来源。闸门与本地一致（typecheck / build / test / locale），并校验 tag 与 `package.json` 版本一致。
- **半自动兜底**（`scripts/npm-2fa-publish.mjs`）：本机手动发版时，它抓出 npm 默认掩码掉的 `auth/cli/...` 链接并打开浏览器，
  等一次安全密钥确认后重试发布；`--dry-run` 只打印链接。

### 说明

- **为什么必须换路**：npm 的 2FA 只有 WebAuthn 安全密钥，没有 TOTP 可填，弹窗属于操作系统，网页层点不到——
  无人值守发布无从谈起。npm 也已公告 2027 年 1 月起 bypass-2FA 令牌不能再直接发布。
- **已发布的版本不再让 workflow 变红**：本机脚本先发、tag 后到的顺序下，CI 会检测到版本已在 registry 上并跳过发布，只补 Release 资产。

---

## 0.24.1 — 2026-12-06

> **风控冷却不再随重启消失。** 签到接口拒绝过一次之后，记忆现在落在磁盘上：换进程、重启宿主、或者直接点卡片上的按钮，都不会立刻再去撞同一扇关着的门。

### 修复

- **跨进程冷却**（`doubao-checkin.ts`）：拒付后的冷却原先只是一个模块内的 `campaignBlockedUntil`，进程一退就没了，于是宿主重启或卡片按钮（根本不走调度器）会立刻重试——而这正是冷却本该挡住的那件事。现在冷却同时写进 `~/.dsh/dsh-connect-doubao.checkin.json`（temp + rename 原子写），读取时内存与文件取较晚者；只有一次真正成功的领取才会清掉它。
- 缓存失效（切换账号）只清内存，**不**删文件：换账号不是「上游已经不拒绝了」的证据。

---

## 0.24.0 — 2026-12-06

> **可以发图了。** 对话里附上的图片会被真正读懂：插件用官方页面自己的上传通道取回资源 id，再把附件块随请求发出去。视觉能力按模型逐个标注，没有实测过读图的模型不会假装支持。

### 新增

- **图片输入**（`doubao-image-input.ts` + `doubao-browser-relay.ts`）：识别 pi-ai 传来的两种图片形状（`data:` URL 与嵌套 base64 source），单图上限 10 MB、单轮上限 6 张，只取最新一条用户消息里的图片，历史图片不重复上传。
- **附件块**：请求体新增 `block_type: 10052`，与文字块并列而非嵌套。字段（`type: 1`、`parse_state: 0`、`review_state: 1`、`upload_status: 1`、`progress: 100`）逐字段照抄客户端抓包；少发字段服务端会接受块却忽略附件，表现成「模型看不见图」。
- **按模型声明视觉能力**（`VISION_MODEL_IDS`）：实测能读图的「豆包 快速」(0)、2.1 Turbo (3)、自动 (9) 标注为 `['text','image']`，其余仍为纯文本，选到不支持读图的模型时输入框不会给出图片入口。

### 说明

- **为什么必须走浏览器**：豆包没有 base64 或 URL 图片通道。图片由对象存储的一张独立资源承担，签名是服务端按文件现签的 `SpaceKey/…:version:v2:<JWT>`（HS256，密钥不在 STS 凭据里）。用 `prepare_upload` 返回的 STS 三元组自行签名（TOS4、火山 HMAC、Bearer 都试过）一律 `4002 Signature Format Error`，所以离线直传这条路是关的，驱动官方页面上传不是变通而是唯一正解。
- **上传怎么触发**：合成 `ClipboardEvent` 会被页面忽略（它检查 `isTrusted`），而 CDP `Input.dispatchDragEvent` 带真实路径就是一个可信拖放，页面会照常跑自己的上传器。
- **生图与读图是两条轴**：`image-gen` 仍然是让豆包画图，读图的图片不会走生图 skill。

### 测试

- 新增 `tests/image-input.test.ts` 13 例：无图不发块、空列表不发空块、附件块与文字块并列、多图标识唯一、两种图片形状解码、拒绝远程 URL、数量上限、只取最新用户消息、能力按模型标注。

---

## 0.23.0 — 2026-12-06

> **账号从「一份登录」变成「一个池」。** 新增多账号与自动切换、账号备份导出/导入、活动记录页和输入框积分入口，四项都对齐 `dsh-doubao-dock` 的成熟做法；账号仍逐份密封，不把 Cookie 明文写进状态文件。

### 新增

- **多账号注册表**（`doubao-accounts.ts`）：`~/.dsh/doubao-accounts.json`（0600、原子替换、4 MB / 20 个账号上限）。每个账号独立保存标签、稳定用户 id、昵称、来源与密封会话；按用户 id 去重，重复扫码只更新不新增。旧版单账号凭据在启动时自动迁移为「豆包账号 1」，下次扫码会认领该行而不是留下重复账号。
- **账号池与自动切换**：可勾选池成员并开启自动切换。请求入口先按账号读额度缓存，额度耗尽时依次尝试池内下一个账号；本轮已经开始输出（含思考）或服务端已接收会话时不换号。只有 `quota_exhausted` 会触发换号，登录失效、风控 `710022004`、网络错误都不换。
- **账号备份导出 / 导入**（`/accounts`）：导出 JSON 含明文 Cookie，与 dock 的备份格式同思路；导入前逐个用只读账号接口验证并取稳定 id，按 id 合并，返回新增 / 更新 / 失败明细。卡片在导出前明确提示明文风险。
- **活动记录**（`doubao-activity.ts` + `/activity`）：最多 200 条 / 1 MiB，记录账号登录、切换、导入导出、签到与失败；字段长度受限、控制字符剔除，不含 Cookie / 提示词 / 回复正文。支持「只看异常」与清空。
- **对话内积分入口**：`conversation.input.right` 新增积分胶囊，显示当前账号可用额度；点开可看账号余额并直接切换，数据与设置卡共用 `/quota` 与 `/accounts`。
- **按账号的额度缓存**：额度缓存从单例改为 `Map<accountId, cache>`，切号后不会读到上一个账号的「已耗尽」备忘录；单个账号的 single-flight 与失败 TTL 不变。

### 修复与加固

- **登录失效只影响一个账号**：`revokeSession` 不再清空全部凭据，而是把当前行标记为「需登录」；开启自动切换时移到池内下一个健康账号，未开启时如实报「该账号需要重新登录」。
- **单账号限制解除**：`accountCandidates()` 在自动切换关闭时只返回当前账号，池勾选不会变成隐式换号。
- **CLI 跟随活动账号**：`doctor` / `probe` 启动时安装账号解析器，多账号下检查的是当前活动账号，而不是最后一次写入旧文件的会话。
- **最后一个账号移除后真正登出**：注册表存在但为空时不再回落到旧单账号文件，否则刚删除的会话会借旧文件「复活」。

### 测试

- 新增 `tests/accounts.test.ts` 9 例：密封落盘、同用户去重、活动账号优先、池开关、导出/导入、坏会话拒绝、活动日志截断与损坏恢复、移除最后一个账号后不回落旧凭据。
- 新增 `tests/accounts-route.test.ts` 4 例：列表不泄露 Cookie/sealed、写请求必须带 `x-dsh-doubao-write`、池更新与导出、活动清空。
- 全量 `npm run check`：**470 通过 / 2 跳过**（59 个测试文件）。
- 临时 HOME 实测迁移：复制真实密封会话与密钥后运行 `doctor`，账号、额度、shim 均通过；注册表内无 `sessionid=` 明文。

---

## 0.22.0 — 2026-12-06

> **签到恢复了，走官方活动页。** 直接调领取接口必被拒（`710010702`），因为页面自己的流程是「先 report 记录点击，再 checkin 执行」；页面还拒绝脚本 `HTMLElement.click()` 产生的不可信事件。现在改为：一次性无头浏览器载入官方活动页 → 页面 SDK 自己生成请求 → CDP 原生鼠标事件点真实按钮 → 只放行一笔领取请求 → 提交后回查活动与账号，确认到账才返回成功。

### 修复

- **签到改为官方页面驱动**（`doubao-checkin-browser.ts`）：临时 profile 的 headless Chrome / Edge / Chromium，只连接自己拉起的进程；注入保存的 Cookie，读取真实 `navigator.userAgentData` 后同时覆盖 UA 与 Client Hints（只改 UA 会清空 `sec-ch-ua`）；点击前做「唯一可见按钮 + 命中测试」，点击只发 `mouseMoved → mousePressed → mouseReleased`；`Fetch` 域只放行与 `scene=pc_incentive_task_mvp_v3` 匹配的那一笔 `landing/checkin`，其余一律 `failRequest`。
- **提交前后都核验账号**：先用只读账号接口取稳定用户 id，浏览器里再比对一次；不一致直接 `ACCOUNT_CHANGED`，不点按钮。没有存到 id 时也要求页面处于已登录状态且 id 稳定。
- **不确定就不报成功**：领取响应必须 `checked_in=true`、`idempotent` 为布尔、`reward_status=3`，且提交后的活动回查显示今日已签到；任何一步缺失都返回「尚未确认」，提示先去官方页面核对，避免重复提交。
- **解除封存**：`CHECKIN_SEALED=false`，恢复设置卡区块、`POST /plugins/dsh-connect-doubao-plus/checkin` 与每日自动签到调度器；HTTP 面板读取保留（状态展示与领取后的连续天数/累计额度补全），不再调用直接领取接口。
- **风控冷却沿用**：浏览器领取遇到 `RISK_CONTROL` / `RATE_LIMITED` 时，签到接口暂停 15 分钟，避免调度器反复触发账号级风控。

### 新增

- **会话绑定落盘**（`~/.dsh/doubao-conversation-bindings.json`）：以前 `ConversationStore` 只在内存里，宿主一重启就丢掉云端 `conversation_id`，下一轮会把整段对话当成新会话重传。现在按「首条用户消息 + 前缀哈希」持久化，重启后仍能续接；文件里只有哈希，没有用户文本；原子写、0600、2 MB / 256 条上限，文件损坏时丢弃并降级为新建会话，不影响聊天。
- **自动签到重试预算**：失败不再每 10 分钟重试（每次都要拉起浏览器）。每天最多 3 次、两次失败之间至少 1 小时；手动领取不受限。

### 兼容与边界

- 领取需要本机装有 Chromium 内核浏览器（Chrome / Edge / Chromium / Arc 等，`findBrowser()` 的候选与 PATH 兜底同扫码登录）；没有浏览器时返回明确错误，不影响聊天。
- 只读面板仍走 HTTP，不启动浏览器；浏览器只在用户点「领取」或自动签到到期时启动，用完即删临时 profile。
- 未读取、未复用日常浏览器的 profile；保存的 Cookie 只注入本次临时 profile。

### 测试

- 新增 `tests/checkin-browser.test.ts` 5 例：原生鼠标点击且只放行一笔、已签到不点击、账号不一致不点击、按钮不唯一即停止、只读不武装领取。
- `tests/checkin.test.ts` 改为 mock 浏览器领取，覆盖 claimed / already / unavailable / needs_login / 未确认五条映射；全量 **451 通过 / 2 跳过**。
- 实机只读验证（2026-12-06，Linux + Chromium 146）：一次性浏览器成功载入官方活动页，面板返回 `already`、奖励 200；未提交领取。

### 致谢

- 浏览器签到流程移植自 [`Jensen0925/dsh-doubao-dock`](https://github.com/Jensen0925/dsh-doubao-dock)（MIT），其维护者在 2026-12-02 用两个真实账号验证了「原生鼠标事件 + 官方页面 SDK」这条路径。见 `THIRD_PARTY_NOTICES.md`。

---

## 0.21.5 — 2026-12-05

> 两件事：**macOS 上只装了 Arc 的机器终于能扫码登录**（PR #46），以及**签到功能暂时封存**——它的领取接口必须两步调用，单独调用必被拒，封存是为了不再白白消耗账号的风控额度。

### 新增

- **macOS 增加 Arc 浏览器候选**：Arc 是 Chromium 内核且支持同一套 CDP 流程。此前只找 Chrome / Edge / Chromium / Canary，只用 Arc 的机器会报「没找到 Chrome 或 Edge」。来源：上游 PR #46（pengtang1024，MIT），只取 Arc 一项——该 PR 的 Linux 路径与 PATH 查找已在 0.21.4 以更通用的形式融合。

### 变更

- **签到功能封存**（`CHECKIN_SEALED`）：领取接口不能单独调用。豆包页面的真实流程是**两步**——`landing/report` 先在具体卡片上记录点击，`landing/checkin` 才执行；单独调用 checkin 无论请求体是什么都返回 `710010702 系统错误`（参数错误是 `710010202`，两者不同）。
  - 封存期间：不启动调度器、路由返回 `503`、卡片隐藏该区块、`postCampaign` 在读取凭据之前就返回——任何路径都不会联网。
  - 代码保留而非删除：端点、解析与 UI 在补上 report 步骤后即可用，跳过这一步就是拿真实请求去试错。
- **签到接口的错误码不再误报**：`710010702` 此前被当成「这个账号没有签到活动」。实测该码返回的是「系统错误」，而同一会话的面板显示连续 9 天、累计 14350——活动明明存在。现在降级为 `failed`（可重试）并如实说明。
- **签到请求增加节流与冷却**：`postCampaign` 此前绕过所有节流直接 `fetch`，密集探测会把账号推向风控。现在最小间隔 3 秒，遇到系统错误暂停 15 分钟。

### 修复

- **登录态不再无声消失**（`doubao-auth`）：吊销会话时若 `rename` 失败（Windows 上文件被占用时会发生），旧实现回退到删除，于是磁盘上唯一的副本没了，代价是重新扫码。现在改为「复制到 `.dead` 再删」的三级降级，只有文件**读不出来**才会无备份删除。
- **空操作吊销不再清空已有的 `.dead`**：卡片在已登出状态下调用吊销时，不能把恢复用的副本吃掉。
- **「今日未领取」不再记为 `failed`**：新增 `pending`。`failed` 是调度器唯一会重试、也是卡片用来表示真实错误的名字，把健康面板归进去会让两者不可区分。

### 测试

- `tests/browser-candidates.test.ts`、`tests/credential-quarantine.test.ts` 扩充至 7 例（新增空操作吊销与字节保全两条）。
- 签到行为测试改为 `skipIf(CHECKIN_SEALED)`：11 例保留为解封后要满足的规格，不删除。
- 全量 **427 通过 / 18 跳过**。
## 0.21.4 — 2026-12-04

> 补齐 **Linux 上浏览器装不到 `/usr/bin` 的情况**：Flatpak 导出在 `/var/lib/flatpak`，Snap 在 `/snap/bin`，AppImage 与 `/opt` 布局则只能靠 PATH 找到。此前只扫 `/usr/bin`，这些安装形态一律报「没找到 Chrome 或 Edge」。

### 改进

- **`posixCandidates()` 扩充发行版二进制名**：新增 `google-chrome-beta` / `-unstable`、`microsoft-edge-stable` / `-beta` / `-dev` / `msedge`，以及 `brave-browser`、`brave-browser-stable`、`opera`、`vivaldi`。
- **Flatpak 导出**：`/var/lib/flatpak/app/com.google.Chrome|com.microsoft.Edge|org.chromium.Chromium/current/active/export/bin/...`。
- **Snap**：`/snap/bin/chromium`、`/snap/bin/google-chrome`。
- **PATH 兜底**（新增 `whichBinary()`）：用 `which` 解析 `google-chrome` / `chromium` / `chromium-browser` / `microsoft-edge` / `brave-browser`，覆盖 AppImage、`/opt/<name>/bin` 与发行版 alternatives 包装器。找不到时返回 `undefined` 而不是抛错，交给下一个候选。

### 来源

融合自上游 PR #46（pengtang1024，MIT）的 Linux 路径清单与 PATH 查找思路。本 fork 已有的 `posixCandidates()` / `browserCandidates()` 分层与 macOS 分支保持不变——上游那版把 Windows 与 POSIX 逻辑混在单个函数里，并用「环境里有没有 `LOCALAPPDATA`」做启发式判断，与本仓库的按平台分派方式冲突。

### 测试

- 新增 `tests/browser-candidates.test.ts`（5 例）：钉住 Flatpak、Snap、多发行版二进制名、PATH 兜底的存在，以及 `which` 不可用时不抛错。
- 全量 **436 通过 / 7 跳过**；`tsc`、客户端 `tsc`、构建、locale 检查全绿。

### 说明

Linux 仍未在真机走过完整登录链路（README 中保持这一表述）。本轮只是让候选路径覆盖更全，不改变这条路「未实测」的事实。
## 0.21.3 — 2026-12-03

> 把 `710022004` 从「一律当作滑块」改成**按服务端判定分流**：这个码是风控的**上位码**，只有带 `extra.decision` 的 `verify/slide` 才是真正的人机验证，没有判定块时是上游限流。此前把限流也报成滑块，用户被要求去过一个根本不存在的验证。思路来自上游 PR #43（Wahwayhale，MIT），按本仓库的分层手工融合。

### 修复

- **按 `extra.decision` 分流**（`doubao-upstream` 的 `STREAM_ERROR` 处理）：`{ from: 'shark_admin', type: 'verify', subtype: 'slide' }` 才置 `rateLimited`；缺失判定块时按上游限流处理，不再误报为人机验证。
- **熔断只在真滑块时开启**：`openRiskCircuit` 的判据从 `code === 710022004` 收窄为 `error.rateLimited`。此前一次模型级限流就会触发本地冷却，把几十秒的抖动放大成分钟级停机。本仓库的阶梯退避（5m→15m→1h→6h）保持不变，只是入口判据更准。
- **`isRiskChallengeFailure` / 官方页面救援 / `classifyDoubaoFailure` 同步收窄**：三者原本都接受 `code === 710022004 || rateLimited`，现在只看 `rateLimited`，避免无判定的限流被当作挑战而触发页面救援。
- **错误文案同步**：`rate_limited` 改为明确写「服务端返回了 verify/slide 判定」；`upstream` 补充「带 710022004 但无判定时更像上游限流，换模型或等几分钟，不必去过滑块」。

### 测试

- 新增 `tests/risk-umbrella.test.ts`（4 例）：钉住「有判定 → `rate_limited`」「无判定 → `upstream`，且不触发挑战」「本地冷却不算挑战」「限流提示不出现 `--verify`」。
- `risk-controls` / `risk-fallback` / `risk-recovery` / `project-fallback-risk` 的夹具补上 `extra.decision`，否则会从滑块路径静默滑到限流路径、失去原本覆盖意图。
- 全量 **431 通过 / 7 跳过**。

### 其他

- README 中英文版本徽章与安装示例从 `0.21.0` 更新为 `0.21.3`。

## 0.21.2 — 2026-12-02

> 登录态被吊销后**不再当场销毁**，改为改名隔离（`*.dead`）：一次 401/403 不足以证明 cookie 真的失效，但旧实现据此删掉磁盘上唯一的副本，于是代理误判、风控误伤、多账号互顶的代价都是重新扫码。

### 修复

- **吊销 = 隔离，不是删除**（`doubao-auth` 的 `clearBrowserCredentials`）：密封会话被 `rename` 到 `doubao-credentials-browser.dpapi.dead`。所有常规读取（`loadDoubaoCredentials` / `hasBrowserCredentials`）仍然看不到它，卡片照常显示「需要登录」——被删掉时守护的行为一条没少，只是恢复从「重新扫码」变成一次改名。
  - 仅保留**一份**：第二次吊销覆盖第一份，不留历史，避免「该恢复哪一个」的问题。
  - rename 失败（跨卷、异常权限）时回退到删除，保证任何情况下都不会让用户卡在「看似已登录、实际不可用」。
- **恢复入口**：新增 `restoreBrowserCredentials()` / `hasQuarantinedBrowserCredentials()`，以及 `dsh-connect-doubao-doctor --restore-login`。恢复后如果会话其实真的过期，下一次请求仍会要求重新登录——不会假装成功。
- **新登录会清掉残留隔离文件**：`saveBrowserCredentials` 成功后删除 `.dead`。否则「恢复上次登录」会把用户悄悄切回刚刚登出的那个账号（多账号场景下这是串号）。

### 测试

- 新增 `tests/credential-quarantine.test.ts`（5 例）：隔离后读不到但文件仍在、恢复后 `header` 与吊销前逐字相等、新登录清空隔离、无文件时不抛错、二次吊销只留一份。
- 全量 **427 通过 / 7 跳过**；`tsc --noEmit` 通过。
## 0.21.1 — 2026-12-02

> **风控冷却改为阶梯退避**，并把「项目 id 被服务端拒绝」从笼统的 upstream 里拆出来：前者让同一小时内反复触发的滑块挑战不再每次都等满一小时，后者让换号后的配置错误以一个能读懂、且不会被宿主任性重试的错误报出来。

### 改进

- **风控冷却阶梯退避**（`doubao-upstream` 的 `openRiskCircuit`）：状态文件新增 `strikes` 计数，连续被 `710022004` 拒绝时冷却按 **5 分钟 → 15 分钟 → 1 小时 → 6 小时** 递增，不再是固定 1 小时。
  - 任何一轮成功返回都会清零 `strikes`（`clearRiskCircuit` 同时负责「人工过完滑块」与「正常成功」，不区分）。所以正常的重试、换会话不会让今天之后的偶发挑战直接跳到 6 小时。
  - `DSH_DOUBAO_RISK_COOLDOWN_MS` 语义保持不变：**显式设了就用该固定值**（原先行为），`0` 仍是关闭熔断器，且关掉时不计 strike。

### 修复

- **换号后 projectId 失效会让每一轮都报「服务端错误」**：`712017004` 原先落进 `upstream` → 502 `SERVER`，读起来像豆包崩了，还会诱导宿主重试。现在单独归类为 `project_rejected` → 400 `PROJECT_REJECTED`，并在首轮命中时淘汰该 id，**下一轮**改按 `projectName` 解析（`doubao-shim` 的 `retireProjectBinding`）。
  - 只认 `712017004`：风控 / 额度 / 网络类失败一律不降级，否则一次 `710022004` 就会让后续所有会话悄悄脱离项目。
  - **本轮不会自动重试**：失败时响应已经开始吐，重试无法保证不重复输出。淘汰是为了下一轮，提示文案也是这么写的。
  - 未配置 `projectName` 时日志直说「后续新会话将不归属项目」，不再谎称已改用项目名。

### 测试

- 新增 `tests/project-fallback-risk.test.ts`（6 例）：`712017004` 只被该项目谓词识别、与 `710020202` 不重叠、分类落到 `project_rejected`、错误码为 `PROJECT_REJECTED`、以及冷却与 strike 同时被清除。
- 全量 **422 通过 / 7 跳过**；`tsc --noEmit` 与 locale 字面量检查（108 键，zh + en）均通过。

## 0.21.0 — 2026-12-02

> 修**思考内容不连贯**：豆包的深度思考是**累积快照**（每帧重发整段推理），旧实现当作增量逐帧追加，于是推理段重复叠加、跳着往前蹦。另加一条思考死循环守卫（思路借鉴 TRAE 渠道实现）。

### 修复

- **累积快照只发增长**（`doubao-upstream` 的 `collectBlocks`）：`10000` 块的 `text_block.text` 每帧携带「到目前为止的全部推理」。现在按 `block_id` 记住上一份快照，只把新增部分交给流；服务端改写子句时取**最长公共重叠**，只发重叠之后的新内容；快照未变化时**什么都不发**（旧实现会发分隔符，于是推理里多出空行）。
- **不误判真正的增量流**：只有当观察到「后一帧是前一帧的严格扩展」才把该块标记为累积块。`ha` + `ha` 这种两个 token 的增量流仍逐字发出——已有回归测试钉住。
- **`STREAM_MSG_NOTIFY` 回放去重**：原来只在「完全相等」时跳过，最常见的前缀+新增会整段重复；改为同一套重叠取增量。

### 新增

- **思考死循环守卫**（`doubao-thinking-guard`）：尾部 3000 字符窗口内，**按字符加权**的去重率低于 0.35 且持续重复体量超过 2000 字符时判定为病态重复。命中后**只停止转发思考增量**并给出一条说明，**不中止上游回合**——豆包仍可能接着给出正文，砍掉 socket 会把已经在路上的回答一起丢掉。`DSH_DOUBAO_THINKING_GUARD=0` 可关。
  - 判据借鉴 `dsh-our-free-model` 的 TRAE 渠道实现（MIT）：窗口去重率用字符而非行数（短行密集的枚举是正常输出，行数口径会误杀），并保留「持续体量」下限以免把短暂抖动切断。

### 测试

- `tests/thinking-cot.test.ts` 新增 2 例（累积快照只发增长、重复 delta 逐字保留）；新增 `tests/thinking-guard.test.ts` 4 例（命中一次、正常推理不动、恢复后清零、开关语义）。全量 **416 通过 / 7 跳过**。

## 0.20.0 — 2026-12-02

> 合入社区 PR #42：**修复 Windows 上扫码登录 100% 失败**（issue #41）——启动器进程 50 毫秒就退出，而真正的浏览器窗口要 400 毫秒后才开始服务 CDP，旧代码把前者当成「浏览器已关闭」。

### 合入的社区 PR

- **#42（marsma-101）启动器退出不再误判浏览器已关闭** —— 判定依据从「启动器 PID 是否存活」改成「CDP 端点是否可达」：
  - `waitForDevtools()` 在启动器退出后**继续轮询动态端口**直到预算用完，只在默认 9333 端口上确实有实例时才记为「接上已有实例」；
  - 新增 `isBrowserGone(childExited, attachedExisting, port)`：只有「启动器已退出 + 非既有实例 + CDP 探测不通」才算浏览器真的关闭，主循环与 `readCookies` 的 `catch` 都改用它。
  - 实测依据：启动器 `exit` 在 +58 ms，动态端口 `/json/version` 在 +400 ms 返回 200。
- **#30 已由作者关闭**（`CLOSED`），不再纳入评估；其 ImageX 图片上传方向如需引入，另开 PR 重新审计。

### 重构

- **登录失败文案去重**：「浏览器窗口已关闭，登录未完成。」在两处出口各写了一遍，抽成 `BROWSER_GONE_REASON`，避免一处改了另一处不变。

### 测试

- 采纳新增的 `tests/launcher-exit.test.ts`（4 例：启动器退出后继续探动态端口、`isBrowserGone` 在 CDP 存活/不通/既存实例三种情形下的行为）；全量 **410 通过 / 7 跳过**。

## 0.19.0 — 2026-11-29

> 项目归档落地：插件新建的会话**直接创建在指定的豆包「项目」里**，「最近」栏只留用户自己的对话。事后“搬进项目”这条路被服务端封死（`712017004`），此前 PR #5 的实现按错误假设做了 move，本次改为建会话时绑定。

### 功能

- **新会话出生即在项目内** —— 建会话的 `/chat/completion` 请求带 `option.conversation_init_option.project_id`，并在 `ext.general_task_param.task_input_json.project_context` 重复绑定；项目回合按官方网页一致的「工作」形态发出（`agent_mode 1` / `mode_id "3"`）。
- **两种配置，id 优先** —— `projectId` 直接用；只配 `projectName` 时按名字查（cmd 4605），查不到就建（cmd 4600）。名字解析进程内缓存 10 分钟，过期后台刷新，不阻塞当前回合。
- **探针给结论不给猜测** —— `probe` 在回合前后各查一次项目会话数，只有计数真的 +1 才输出「已在项目内」；`doctor` 的口径同步为「新会话将建在该项目」。

### 修复

- **移除 `moveConversationToProject`** —— 实测 `/im/project/move_conversation` 对已建会话返回 `712017004 违反约束条件`；旧实现会静默失败，让会话散落在「最近」。

### 测试

- 全量 **50 文件 / 411 通过 / 2 跳过**；新增用钉死建会话请求字段（`conversation_init_option` / `project_context`）的用例，以及续聊不带项目字段的回归。
- 抓包与实测：官方网页在项目内新建会话的请求字段与插件构造逐项一致，该会话创建后项目会话数 `0 → 1`。

---

## 0.18.1 — 2026-11-29

> 性能收口：把每轮请求里重复扫描整条会话的那一步改成一次线性遍历，卡片不再每秒重绘。功能与行为不变。

### 性能

- **请求前置流水线约快 2 倍** —— 长会话（240 条消息、约 830 KB 转录 + 131 个工具 schema）实测 **4.89 ms → 2.48 ms**（p75 4.75 → 2.39 ms）。改动点：
  - **字节预算拟合从 O(n²) 改为线性**：`fitPromptToByteBudget` 原先每试一个候选前缀就重新拼一次整条转录，240 条消息要拼约 240 次，实测 **2.40 ms → 0.36 ms**，同时把每轮数十 MB 的临时字符串降到一个量级；判定改用后缀和 + 二分，并新增「最小性」用例——把刚被丢掉的最新一轮放回去必须超预算，否则说明丢多了。
  - **不再拼两遍 prompt**：拟合过程已经渲染过每一条消息，直接把拼好的串随结果返回，调用方不再 `buildPrompt` 第二次。
  - **风控状态不再每轮读盘**：`enforceRiskCircuit()` 原本每个请求都 `readFileSync + JSON.parse` 一次熔断文件。现在只缓存「已闭合」状态 5 秒；缓存里若是「冷却中」则仍然每次实读——宁可多一次系统调用，也不能拿过期的冷却去拦一个用户刚手动解除的回合。缓存按文件路径隔离。
- **设置卡不再每秒重绘** —— 倒计时文案最细只到分钟（`<1m`），但卡片原先 1 秒 `setNow()` 一次，每次都重绘额度条、统计块和整份模型勾选清单。改为 **30 秒**，显示内容不变，渲染次数降到 1/30。
- **自动轮询不再强制穿透额度缓存** —— 90 秒一次的自动刷新改为读宿主 5 分钟缓存（单次应答毫秒级），只有「刷新」按钮与领取后的刷新仍然 `force`。每个打开的设置面板对上游的额度请求从约 40 次/小时降到不超过 12 次/小时，同时不再把上游抖动显示成卡片错误。

### 工程

- **新增 `npm run bench`** —— `bench/hot-paths.bench.ts` 固定住转录装配、SSE 帧解析、工具契约、用量计量与整条前置流水线；基准不进 `npm test`，避免把计时噪声变成提交闸门。

### 测试

- 全量 **45 文件 / 376 通过 / 2 跳过**（新增字节预算最小性用例）。

---

## 0.18.0 — 2026-11-27

> 同步上游 0.8.3：**直连被风控拒绝时，自动改走官方页面把这一轮答完**。Node 模仿不了浏览器的 TLS / JS 指纹，换一条真浏览器通道比等冷却有用。

### 同步上游（0.8.3）

- **风控自动降级**（`streamChat` 的 `rescueThroughOfficialPage`）：仅当「还没向客户端输出过任何文字」「不是任务模式/生图」「用户没显式关闭中继」「浏览器配置档可用」时生效；成功后清掉本地熔断，下一轮恢复直连。实测：直连被拒 → 自动降级 → 18.2 秒拿到回复。
- **`forceRelay` 作为参数**而非环境变量，降级不会污染并发回合或用户下一轮。
- **中继少一次整页加载**：页面已在 `/chat/` 时不再 `Page.navigate`，省掉约 10 秒（整轮约 14 秒）。
- **`isRiskChallengeFailure`**：区分「服务端滑块」与「本地冷却」——后者根本没发出请求，不构成挑战，也不该触发降级。

### 本仓库（对比取舍与整合）

- **保留 fork 的流式与停止链路**：上游把 `streamChat` 的调用壳重构成 `call(taskMode, forceRelay)`，本仓库在合并时保留了 `visibleContentSent` / `stopGeneration` / `break_stream_msg` 的完整判定，只接入上游的降级分支。
- **`relayEligible()` 收敛三处判断**：本次新增的降级判断与原有的两处「这一轮能否走官方页面」是同一条规则，散在三处迟早会漂移（例如降级去试一个该轮本就禁用的通道）。抽成一个函数，三处共用。

### 测试

- 采纳上游 `tests/risk-fallback.test.ts`（3 例）；全量 **370 通过 / 7 跳过**。

## 0.17.0 — 2026-11-25

> 同步上游 0.8.2，并合入社区 PR #34：**设置卡里的勾选现在真正决定模型下拉框里出现什么**（包括从客户端菜单新发现的 `person-*` 模型），另加内容审核单独归类、任务模式身份统一与直连间隔收紧。

### 同步上游（0.8.2）

- **内容审核单独归类**：豆包的内容审核提示（`涉嫌违反…使用规范` + `反馈与举报`）现在归为 `content_blocked` 并以 HTTP 400 / `CONTENT_BLOCKED` 返回，不进入宿主的重试集合；错误提示直接说明「换一种表达或拆小问题」，并提示反复触发可能导致账号受限。判定刻意收窄（长度上限 + 三段特征同时命中），避免把模型「解释这条提示」的正文误判成拦截。
- **任务模式与对话统一用抓取到的网页身份**：`tool_local` 端点不再另用冻结的桌面身份 —— 会话本身是网页会话，第二个身份只会重复同一个错配。
- **直连最小间隔 8 秒 → 2 秒**：间隔原本是为了在「桌面身份 + 网页 cookie」时期降低滑块概率；身份对齐后单轮上游耗时约 1.7–4 秒，8 秒只会让标题、摘要、重试这类同轮第二请求白等。队列仍是串行。

### 合入的社区 PR

- **#34（lehuaner）模型勾选真正过滤下拉菜单** —— `enabledModelsOf` 删掉了「静态清单里没有的 id 一律保留」这条后门。那条后门本意是让豆包新上线的模型不必等用户重存就能出现，实际效果相反：真实菜单里 11 个 `person-*` id 全不在静态表里，于是每个都免疫自己的勾选框。现在改为严格按勾选过滤。
- **#34 附带的三态语义**（本仓库采纳并保留 `autoCheckin`）：`undefined`=从未保存（服务整份目录，首次安装不会空选择器）、`[]`=保存过「全不选」（真的什么都不提供）、`[a,b]`=只服务这些。区分只在 `withStoredSettings` 做一次 —— 那是唯一还能分辨「宿主的 schema 默认值」与「用户存的值」的地方。
- **#32（FinaleXia）同一缺陷的较小版本** —— 实现与本仓库及 #34 重合，且其用例断言「`[]` 仍服务整份目录」与新三态语义冲突，故 **不单独合并**，其回归思路已由 #34 的用例覆盖。
- **#30（Archettooo）紧凑 @N 工具路由 + ImageX 图片上传 + 附件桥接** —— **本轮不合并**，理由见报告：13 文件 / +1631 行且与本仓库的流式、工具桥接、会话层大面积重叠；引入新的外发域名（`imagex.volcengineapi.com` / `imagex.bytedanceapi.com` / TOS 上传域）与签名逻辑，需单独一轮完整审计；其图片上传把它方凭据类数据（`upload_auth_token`）纳入请求路径。倾向不合并并在下一轮单独评估。

### 修复（合并后暴露）

- **`DOUBAO_MODELS` 与发现目录的分工**：静态表只用于首启兜底与生图别名，勾选过滤一律以「当前目录」为准，不再混用两套清单。
- **`Config` 类型与三态对齐**：schema 的 `enabledModelIds` 默认 `[]` 是宿主占位值，类型上与 `DoubaoSettings` 的 `undefined` 分开声明，避免把占位值当成用户选择。

### 测试

- 采纳上游 `content-moderation` / `identity-unified` 用例，采用 #34 的 `catalog-filter`、`store` 三态用例；全量 **364 通过 / 7 跳过**。

## 0.16.0 — 2026-11-24

> 同步上游 0.8.1：**登录后自动抓取网页请求身份**（不再需要手动配置），额度读取区分「未登录 / 网络异常 / 本地解不开」，并把风控恢复做成命令。本仓库同时保留自己的共享会话层（凭据代际、单飞额度缓存、断流即停、任务工具桥接）。

### 同步上游（0.8.1）

- **登录即抓取请求身份**：扫码成功的同一个浏览器窗口里记录 `User-Agent` / `Referer` / `sec-ch-ua` 与完整 query（`aid`、`device_id` …），写入 `~/.dsh/doubao-browser-fingerprint.json`，之后 Node 直连用同一套身份，避免「网页 cookie + 桌面端伪装」触发 `710022004`。
- **doctor 新增 `identity` 检查**，并新增四个命令：`--fingerprint`（重取身份）、`--verify`（打开官方页面人工过验证）、`--resume`（清本地熔断）、`--relay on|off`（普通对话改由官方页面中转；任务模式与生图仍走插件通道）。
- **额度状态不再误报「会话无法解密」**：区分 `loading` / `signed_out` / `network` / `unreadable`，卡片在额度失败时保留上一次读数并把真实原因显示出来；`fetchQuota` 增加超时、HTTP 200 业务错误码（`710012001` / `710022004`）与空 `data` 判断。
- **登录稳定性**：浏览器查找补用户级 `%LOCALAPPDATA%` 与注册表 `App Paths`；调试端口改为动态分配（不再固定 9333）；DPAPI 优先走 `System.Security.Cryptography.ProtectedData`（`-EncodedCommand`），失败再回退 `crypt32` P/Invoke；cookie 校验统一为核心集合，辅助跟踪 cookie 迟到不再导致「刚扫码就说没登录」。
- **本地熔断与服务端风控分开**：`DoubaoUpstreamError.local` 的文案指向 `--resume`，真正的滑块风控才指向 `--verify`。

### 本仓库（对比取舍）

- **保留 fork 的凭据代际（epoch）**：上游的 `absorbSetCookies` 不带代际，换号前那轮的会话轮换会被重新吸收；合并后每处调用都带上代际。
- **保留 fork 的额度缓存层**：单飞（`inFlight`）与 `peekQuota()` 快照仍在，且**只让缓存型读取加入单飞**——带自定义凭据或自带 signal 的调用是另一个问题，共享答案或共享 abort 都是错的。上游新增的超时、业务错误码、401/403 归类已并入同一实现，`QUOTA_REQUEST_TIMEOUT_MS` 保持单一定义（10 秒）。
- **保留 fork 的流式实现与断流即停**：不并入上游把普通对话重构成 `callOnce` 的写法，`visibleContentSent` 判定、`stopGeneration` / `break_stream_msg` 停止逻辑与任务工具桥接原样保留；只吸收上游的「超大请求体改报溢出」语义（`overflowIfOversized`）。
- **保留 fork 的绝对路径渲染**：上游新增的 `--relay` 已接入，但 agent/relay 身份分支按本仓库结构合并。

### 修复（合并后暴露）

- **`os.homedir()` 在本机 Windows 上的缓存**：Node 在 Windows 上会固定第一次拿到的家目录，于是把 `HOME`/`USERPROFILE` 改到临时目录的调用方（测试、或把宿主放进沙箱的包装层）写盘和读盘落到两个不同位置。新增 `homeDir()`（读环境变量、退回 `homedir()`），auth / 浏览器 / 指纹 / 设置 / 日志 / 镜像缓存 / 熔断状态等所有本插件自己的路径统一走它。
- **卡片额度失败无提示**：`quota.fetchFailed` 文案已存在但从未渲染，补上「额度获取失败：{原因}」一行。

### 测试

- 采纳上游新增用例（中继、指纹、风控、卡片状态、登录/额度修复），并新增 `ws` 作为 devDependency（两个 CDP 用例需要它）。

## 0.15.0 — 2026-11-22

> 同步上游 0.8.0：**「工作任务」模式真正接上 DSH 的工作区工具**。此前任务模式只要请求带工具就整体拒绝，DSH 在该模式下读写不了任何文件；这一版把任务运行时下发的工作区命令桥接成本次请求已声明的 DSH 工具调用，由宿主执行，`finish_reason` 正确变为 `tool_calls`。

### 同步上游（0.8.0）

- **任务模式工具桥接**：`tool_local` 应答器把 `cmd_call` 里的 `operations`（`write_file` / `append_file` / 建目录建空文件）映射为 `write_file` / `append_file` / Bash 等**本次请求声明过**的工具调用交给 DSH 执行。
- **运行时记账本地完成**：`init_agent_workspace` / `append_workspace_trajectory_memory` / `write_workspace_*` 只写 `.sessions/` 前缀内的路径，由插件本地建目录写文件并回成功。判定按**写入路径**而非命令名清单——此前误转交给 DSH，运行时会回「工作区未就绪」并重发同一条命令，形成死循环。
- **PTC 会话**（只声明 `run_code`）：文件操作编译成程序交给 `run_code` 执行，不再整轮拒绝。
- **越界与不可映射一律显式失败**：路径含 `..`、绝对路径、缺少内容、操作数过多都返回失败，绝不伪报成功；失败时向 `~/.dsh/doubao-task.log` 写一行诊断（命令 id、操作、已声明工具、原因），正常回合不落盘。
- **`append_file` 与 `mode: "append"`** 只路由给真正声明了追加语义的工具，绝不降级成覆盖写入。

### 本仓库（保留与适配）

- **保留 fork 的凭据代际（epoch）**：上游的应答器在 `absorbSetCookies` 时不带代际，会接受换号前那轮请求的会话轮换。合并后签名同时接收 `signal` / `epoch` / `declaredTools`，两条路径的语义都在。
- **保留 fork 的流式实现**：上游把 `consumeStream` 加了 `harvestNotifyText` 选项并在任务模式下改变发出时机；本仓库的流式写出与思考链透传已按自己的时序验证过（含断流即停与停止生成），故不并入该选项，任务模式的工具调用仍通过 `toolCalls` 回传。
- **保留 fork 的 `toolEmulation` 默认值**：上游 schema 默认 `true`，与本仓库既有默认一致；`index.ts` 的默认配置对象按本仓库结构保留 `autoCheckin`，同时采纳上游的 `toolEmulation: true`。

### 重构

- **任务桥接诊断抽成 `logTaskBridgeFailure()`**：刚才的合并把「写 stderr + 落盘 `doubao-task.log`」的内联块带进应答器；抽成一个函数，失败路径一处收口。

### 校对

- README（中/英）补上任务模式的两种 `cmd_call` 处置方式（记账本地完成 / 真实操作桥接给 DSH）、越界拒绝规则与诊断日志位置。

## 0.14.0 — 2026-11-19

> 合入社区 PR #21 的 **macOS 模型发现**：此前 macOS 上登录、对话、额度都通了，但模型清单永远回落成 6 条静态条目 —— 因为数据目录探测整段被一个 `platform !== 'win32'` 判断挡住。这一版让 macOS 也能读到客户端菜单缓存。另把两处重复的额度描述拼装收成共享函数。

### 新增

- **macOS 模型发现**（社区贡献，PR #21，作者 [neu-meng](https://github.com/neu-meng)）—— `listDoubaoProfiles` 不再整函数限定 Windows：真正 Windows 专属的两段（`Get-CimInstance` 探测运行中客户端、`C:\` 盘符扫描）单独加条件，darwin 走 AppData 候选路径。
- **macOS 客户端布局**（同 PR）—— `looksLikeProfile` 增加 `Default/Cookies` 与 `Default/Preferences` 两种判定（macOS 版豆包把 cookie 库放在 `Default/Cookies`，没有 `Network` 这一层），`defaultAppDataBases` 在非 Windows 上追加 `~/Library/Application Support/Doubao`。
- **Linux 仍然返回空**：密封与浏览器查找早已按 POSIX 实现，但没有任何一次真机验证过 Linux 版豆包的目录布局，凭空写一个没见过的路径比说「还没验证」更糟。

### 重构

- **额度描述去重**（`doubao-quota`）—— `doctor` 与 `probe` 各自复制了一份「已用 4% / 重置时间未知 / 开始使用后计时」的拼装逻辑，且两处措辞已经漂移。抽出 `quotaResetPhrase()` 与 `quotaAmounts()`，两个 CLI 共用同一份，行为与措辞不变。

### 未采纳

- **PR #22（macOS 登录钥匙串）不合并**：其 `security add-generic-password -w <blob>` 把整段密封会话放进子进程 **argv**，同机任意进程 `ps` 即可在子进程存活期间读到会话；本仓库现有的 AES-256-GCM + 0600 密钥文件路径已在实测中工作，且没有这个暴露面。

### 测试

- 新增 `tests/macos-support.test.ts`（14 条，社区 PR 提供）；其中密封链路与探测分支在 Windows 上按平台跳过（DPAPI 分支不写密钥文件），断言已对齐本仓库实现。

## 0.13.0 — 2026-11-18

> 同步上游 0.7.2 的额度体系改动，并把豆包客户端顶部的「可用额度」汇总搬进卡片：一块只读面板就能看出**还剩多少**，而不只是百分比。

### 新增

- **可用额度汇总**（本仓库自上游 0.7.2 融合）—— 卡片顶部显示套餐积分与活动赠送额度的**剩余合计**，即豆包客户端自己展示的那个数字。它把互不重叠的额度相加，所以在报文里某个窗口只给百分比时**不出数**（返回 null 并隐藏），而不是编一个 0。
  - 兼容 fork 现有模型：窗口仍叫「月度额度」（`window_type: 4`），上游把这同一桶叫「套餐积分」；本仓库沿用「月度额度」措辞，避免与既有设置页、`/quota` 路由和测试里的字段名冲突。
  - `remainingTotal()` 落在 `doubao-quota` 层（与 `findWindow` / `millisUntilReset` 同一处），shim `/quota`、`doctor`、卡片共用同一份计算，不再各自求和。

### 同步上游

- **0.7.2** —— 豆包 2026-11 改版：滚动 5 小时 / 周额度下线，主额度变为套餐积分（`window_type: 4`）。本仓库早已把 4 映射为月度窗口，故本次无需改动映射；采纳的是同一版里新增的「可用额度」汇总与卡片主额度置顶。
- **未采纳上游的 1/2 类型兼容分支**（窗口类型对比见报告）：本仓库 0.11.0 起有意不再建模已下线的 5 小时 / 周窗口，测试也锁死这一行为；重新引入会渲染出永远为空的进度条。

### 校对

- README 额度描述改为「月度额度 + 活动赠送额度 + 顶部可用额度汇总」，与实际卡片一致。

## 0.12.5 — 2026-11-17

### 修复

- **`Doubao stream error 710020202: common invalid param` 在思考模型上不再能自愈** —— 「记住的会话 id 被服务端
  拒绝后，同一 turn 改发新会话」这条兜底原本用一个 `firstTokenAt !== null` 条件把守：一旦已经吐出过任何非空
  增量就放弃重试。而 `firstTokenAt` 是**首字延迟埋点**，思考内容（`reasoning_content`）也会把它置位。
  于是思考型模型先想一段、再被拒，重试就永远不会发生，错误原样抛给用户。
- 工具模拟（`toolEmulation: true`）下更严重：正文在整轮结束前完全不转发，唯一会先到客户端的就是思考内容，
  正好每次都踩中这个条件。
- 现在改用独立的 `visibleContentSent`：只有**正文**真正发给客户端后才阻止重试。思考走单独的
  `reasoning_content` 字段，重发一遍不会让用户看到重复内容；正文已经流出则不重试，因为那确实会造成重复。
- 新增回归测试：构造「先出思考、再报 710020202」的续传轮次，断言仍会改发新会话且用户看不到错误码。
  该测试在旧判定下失败（只发出 2 次上游请求即报错），在新判定下通过（第 3 次改发成功）。

## 0.12.4 — 2026-11-17

### 性能

- **SSE 帧解析由二次降为线性。** 原实现每帧都 `search()` 后 `slice(剩余全部)`，帧越密越慢；
  改为按行单次前扫、空行收帧，只对当前帧的行取子串。实测：单个 200 KB 帧 20.2 ms → 0.3 ms（70×）；
  600 个小帧 / 60 KB 78.2 ms → 38.3 ms（2×）；40 帧 / 10 KB 1.5×。CRLF 与 LF 两种分隔无需分别探测。
- **流式写出按 tick 合并。** 一次读取里的几十帧原先各发一次 `res.write`，每次都要一次系统调用
  加一层分块编码。现在同一 tick 的首条立即写出（不影响首字节），其余合并为一次写入；新增
  `flush()` 并在成功、失败两条 `res.end()` 前调用，避免尾批被丢掉。loopback 实测 5000 个 SSE 块：
  36–54 ms → 2.6–3.3 ms（约 14×）；一轮 1500 个增量大致由 ~11 ms 降到 ~1 ms。
- **额度检查走快照。** 新增 `peekQuota()`：命中缓存时直接返回读数，不再分配 promise，也不再创建
  看门狗定时器——每个对话轮次本来都要建一次。冷缓存仍走 `quotaGate`。
- **模型列表加一条缓存。** `getModels()` 在每次选择器读取与每次派发时都会被调用，原先每次重建
  十几个 `Model` 对象；现在按「地址 + 勾选串 + 目录实例」比对，三者不变即复用。
- **入队不再重复计算字节数。** 每个块的大小在入队时算一次，批量写出时不再逐块 `Buffer.byteLength`。

### 修复（代码审查）

- **额度缓存加入代际号。** `invalidateQuotaCache()` 原先只清读数：换号前发出的请求在落地后仍会写入 `cached`，`peekQuota()` 随后把上一个账号的额度喂给对话闸门，直到 5 分钟 TTL 过期；`inFlight` 也会被后续强制刷新复用。现在失效时递增代际并清空 `inFlight`，旧请求只应答自己的调用方、不写缓存。
- **Cookie 续期加入代际号。** 登录或 `revokeSession` 期间仍在飞的对话/停止请求，落地时会把旧会话的 `msToken`、`bd_sso_hi3jfd` 写回复用表，覆盖刚保存的新会话。现在每个请求记录发起时的代际，代际不符的响应直接丢弃。
- **任务模型标记不再依赖快照。** `catalogSnapshot()` 在发现结果缺失时回退静态清单，只在客户端菜单里出现过的工作任务模型会因此丢掉 `taskMode`，走成普通对话形态。发现层现在单独记住任务模型 id，请求路径在快照缺失时仍能命中。

### 测试

- `tests/stream-sink.test.ts` 增至 7 例：覆盖"首条直写 + 同 tick 合并"、drain 后合并冲刷、
  `flush()` 在半开 socket 上强制交付（防止尾批丢失）、溢出上限。
- 新增 `tests/quota-cache.test.ts`（3 例）：快照返回缓存值且不触网、按 TTL 过期、随失效清空。
- 新增 `tests/quota-generation.test.ts`（2 例）：换号前发出的读数不写缓存、失效后强制刷新不复用旧请求。
- Linux 全量：**32 文件 / 300 通过 / 1 跳过**。

---

## 0.12.3 — 2026-11-17

### 稳定性

- **插件不应能拖垮宿主进程** —— `createServer` 里的 `void handle(req, res)` 一旦产生未处理的
  拒绝，Node 的默认反应是终止整个进程（DSH 随之退出）。现在顶层兜底：捕获后尽力写 500，
  写不出去（头已发送 / socket 已销毁）就静默丢弃。
- **生图缓存不再无界** —— `~/.dsh/doubao-images` 原先只增不删。现在启动时清理（不在请求路径上）：
  删除 30 天前的图片；总量超过 512 MB 时按最旧优先删到上限；废弃的 `.part` 分片 24 小时回收。
  目录可用 `DSH_DOUBAO_IMAGES_DIR` 覆盖。
- **单张图片不再整块进内存** —— 下载改为 `pipeline` 流式写盘，峰值内存降为一个流块；新增 24 MB
  单图上限与单轮 8 张上限（超出部分保留 URL）。先写 `.part` 再 `rename`，失败/超限/超时不留半截文件。
- **长会话的计费估算不再整段重算** —— 每轮都要为整条 transcript 计价，而 Harness 每轮原样重发。
  `estimateTextTokens` 现在对 256 字符以上的文本按内容摘要缓存结果（LRU，4096 条），
  命中路径 1.2 MB 文本 15.0 ms → 2.1 ms（约 7.2×），定价结果不变。

### 性能

- **设置卡轮询由 30 秒改为 90 秒** —— 每次轮询是「强制额度刷新 + 统计」两次请求，30 秒即约
  120 次/小时，而额度一天只变动几百点。90 秒保留"看着是活的"，上游请求降到三分之一；
  切回窗口、手动刷新、领取签到后仍立即更新。

### 测试

- 新增 `tests/image-cache.test.ts`（7 例）：目录覆盖、失败回落、超限拒绝且不留 `.part`、
  单轮 8 张上限、按龄/按量清理、非本插件文件不动。
- 新增 `tests/token-cache.test.ts`（5 例）：重复读取命中、尾部变更不误用缓存、短串不入缓存、
  4 字符/令牌下限不变、容量有界。
- Linux 全量：**31 文件 / 296 通过 / 1 跳过**。

---

## 0.12.2 — 2026-11-17

### 修复

- **重新登录后仍被判为未登录** —— 服务端会把轮换过的 Cookie（`msToken`、`bd_sso_hi3jfd` 等）下发，
  `absorbSetCookies` 记下来并在后续请求里叠加到 `Cookie:` 头上。这批轮换值**从不清理**：扫码
  登录成功后，旧会话的 `sessionid` / `ttwid` 会被叠加到**新**会话的请求头上，服务端只能判定
  登录态依旧失效。现在 `revokeSession()`（会话判死时）与登录成功落盘后都会调用
  `invalidateRenewals()`，两半凭据一起丢弃。
- **外部注入的凭据被上游忽略** —— `createDoubaoShim` 的 `resolveCredentials` 只作用于入站校验，
  真正发请求的 `streamOnce` 仍然自己去 `loadDoubaoCredentials()` 解封一次。现在门禁解出的会话
  直接下传，既让注入源生效，也把每个请求的凭据解封从两次减到一次。
- **同时点两次「登录」会拉起两个浏览器抢同一个配置目录** —— Chromium 对同一 user-data-dir 是独占
  的，第二个进程直接启动失败，且后完成的一个会覆盖先完成的 Cookie。浏览器登录改为单飞（single
  flight），第二次调用等待第一次的结果。
- **macOS / Linux 上手填的客户端目录不生效** —— `candidateProfileDirs()` 只经由
  `listDoubaoProfiles()`（Windows 专属），导致显式指定的目录在其它平台被完全忽略。现在手动目录
  优先于自动探测，挂载/拷贝过来的 `User Data` 在非 Windows 上也能读。

### 性能

- **冷启动与空闲后的首个请求最多白等 10 秒** —— 额度检查位于每个对话请求的关键路径上，
  未命中缓存时会用满 10 秒预算。现在等待上限 1.5 秒（`quotaGate`），读取仍在后台继续填缓存；
  插件启动时预热一次，正常情况零等待。真实「额度耗尽」的提前拒绝保持不变。
- **生图落盘串行、同步写盘、无超时、同秒同名覆盖** —— 四张图从 4 个串行往返（实测 608ms）
  降到并发（实测 165ms）；写文件改走 `fs/promises`，不再阻塞事件循环；每张图 20 秒超时；
  文件名加随机后缀，两个会话同秒出图不再互相覆盖。
- **请求路径上的同步磁盘扫描** —— `requestOptions()` / `describeRequestedModel()` 每请求都调
  `liveModels()`，十分钟 memo 一失效就在请求线程里同步 `JSON.parse` 客户端 Preferences 并整读
  LevelDB 段。新增 `peekModels()` 只取内存快照，把重读留给目录/卡片/定时刷新。
- **LevelDB 扫描增加 24MB 单文件上限** —— 免得某个超大 `.ldb` 在菜单重建时把主线程拖住。
- **流控队列出队由 `shift()` 改游标** —— 2 万块实测 31.9ms → 0.4ms，且不再有 O(n²) 风险。
- **回环服务补 `requestTimeout`（60 秒）** —— 只连不发体的客户端不再占用连接 300 秒。

### 清理

- 删除从未被调用的 `harvestText`；移除 `consumeStream` 上从未被读取的 `harvestNotifyText` 形参。
- `stripPromptEcho` 更名为 `trimLeadingWhitespace`：它只做 `trimStart()`，注释却声称「去掉回显的
  用户提示」，回显真正处理在 `assembleReplyText` 里。
- 订正三处与实现相反的注释：`toolEmulation` 的默认值（schema 为 `true`，仅显式 `false` 才关）、
  `taskMode` 的「DEFAULTS TO TRUE」（实现默认为关，靠「工作任务」模型或 `DSH_DOUBAO_TASK=1` 打开）。

### 测试

- **测试不再依赖「本机刚好已扫码登录」** —— 签到 9 例、`thinking-cot`、用量集成与
  `fixes-regression` 原先直接读真实凭据文件，在 CI 或任何未登录的机器上必然红。签到用例注入
  假会话；`profile` 用例固定 `platform: 'win32'`（该探测本就是 Windows 专属），仅大小写去重用例
  在非 Windows 上跳过。
- 新增 `tests/renewals.test.ts`：钉住「轮换值会被叠加」与「`invalidateRenewals()` 之后必须完全
  消失」这两条契约。
- Linux 全量：**29 文件 / 284 通过 / 1 跳过**（改前 3 文件 / 26 失败）。

---

## 0.12.1 — 2026-11-17

### 修复

- **会话模型选择器里出现设置中未勾选的模型** —— `enabledModelsOf` 原本对「静态目录里不认识的 id」
  无条件放行：过滤条件是 `wanted.has(id) || !known.has(id)`，后半个条件本意是「豆包新上线的模型别
  因为用户没勾过就藏起来」，实际效果却是把发现到的真菜单里 7 个静态目录没有的 id 全部豁免了勾选。
  于是设置页取消勾选 Kimi / GLM / DeepSeek 完全不生效，选择器照旧全部列出。现在过滤只看勾选列表。
- **首次安装不会因此变空** —— 卡片从刚读到的目录铸造草稿，新 id 一进来就是勾上的，只有用户主动
  取消才会消失。这是原来那半个条件的正当意图，由卡片而不是由过滤器承担。
- 同时移除该函数里已失效的 `known` 集合与描述旧行为的过时注释，并补 7 个断言钉住这四种情形：
  未配置、空选择、勾选生效、勾选里含目录已下线的 id。

## 0.12.0 — 2026-11-17

### 新增

- **每日签到** —— 卡片新增一节：连签天数、今日是否已领、`领取今日额度` 按钮。走豆包活动接口
  `POST /alice/ug/campaign/v3/detail/` 读状态、`POST /alice/ug/campaign/landing/checkin` 领取；
  服务端**幂等**（重复领返回 `idempotent: true`，不会双领），按钮连点也只是空操作。
- **每天自动签到**（卡片开关，默认**关闭**） —— 按**北京时间日界**每天最多领一次。失败下一轮重试
  （10 分钟一跳）；`登录过期` / `无此活动` 不重试，因为重试一万次也不会变。
- **独立降级** —— 签到是加值功能：单独模块 `src/doubao-checkin.ts`、单独路由、单独请求，模块内
无任何 `throw`。接口改版只让这一节显示失败原因，**对话、生图、额度面板不受影响**。

### 说明（实测 2026-11-17）

- 活动接口的查询参数**与对话链路不同**：`aid` 是 `497858`（对话是 `582478`），另外多了 `doubao_pc_version`。用对话参数会得到 HTTP 200 + `code: 1` + 空响应体，看起来像「这个账号没有活动」，其实是参数用错了。只有请求头可以复用 `buildHeaders()`。
- `710012001` 表示登录过期（提示重新扫码）；`710010702` 表示该账号没有签到活动（企业 / 飞书账号），后者按 `no_task` 提示，不算失败。

## 0.11.0 — 2026-11-17

> 流式链路与辅助请求的稳定性加固：上下游两侧都补上了缺失的上界。

### 修复

- **SSE 输出不再无上限缓冲**：`res.write()` 返回 `false` 表示套接字缓冲已满，此前一律忽略。
  客户端读取慢于豆包产出时（窗口被挂起、调试器断点、宿主自己忙），Node 会把本轮剩余内容
  全部堆进内存且没有任何征兆。现在超出的部分进入有界队列并在 `drain` 时按序补发；
  队列超过 4 MB 直接中止本轮并给出可读原因，而不是把宿主堆吃光。
- **静默期不再看起来像断连**：豆包思考期间定期发送 SSE 注释行（`: keepalive`），
  刷新客户端自己的空闲计时器并阻止中间网络元件回收连接。注释行是标准 SSE 空操作，
  OpenAI SDK 的解码器直接丢弃，不会产生额外 chunk。插件自身的 5 分钟看门狗保持不变，
  仍会在豆包真的不返回时中止 —— 以前两个 300 秒超时会同时到期，产生两条互相矛盾的消息。
- **额度接口有 deadline 且并发请求合并**：额度读取位于每个对话请求的关键路径上，此前既无超时
  也无去重。现在 10 秒未响应即放弃（并给出「豆包额度接口 10 秒未响应」），同一时刻的多个
  调用合成为一次请求（缓存只在响应落地后才写入，所以此前突发的第一秒是 N 次请求）。
- **模型目录接口有 deadline**：15 秒未响应即回落到缓存/静态清单，而不是让模型选择器一直转圈。

### 性能

- **回合之间复用连接**：本地回环 HTTP 服务的 `keepAliveTimeout` 从 Node 默认 5 秒提到 65 秒
  （`headersTimeout` 66 秒）。此前对话中自然的思考停顿会丢掉一条本可复用的连接，
  下一回合重新付一次握手。
- **关闭 Nagle**：SSE 响应套接字设 `setNoDelay(true)`，20 字节级的增量不再等待凑满一个报文段。

## 0.10.2 — 2026-11-17

### 修复

- **会话模型选择器与设置页勾选不一致**：在设置页取消勾选某些模型后，对话输入框的模型列表
  仍会列出全部模型（包括已取消勾选的）。原因是宿主在设置变更时会广播它自己那份配置
  （本插件的配置项在宿主里永远读不到，见 0.5.0 说明），插件照单全收地把内存里的勾选
  重置成了空列表 —— 而空列表被解释成「从未配置过」，于是选择器放出了整个目录。
  现在设置变更一律**重新读取插件自己的设置文件**，保存路由与宿主事件走同一条路径，
  两条通道不会再分叉。
- `scripts/check-locale-literals.mjs` 的必备键从 `quota.weekly` 换成 `quota.monthly`
  （上一版移除周额度后该守卫会误报）。

## 0.10.1 — 2026-11-16

> 精简额度面板：移除 5 小时限额与周额度。

### 变更

- **删除 `fiveHour` / `weekly` 窗口**：`QuotaWindowType` 收敛为 `monthly | incentive`，
  `window_type 1` / `2` 不再建模。豆包当前套餐只下发月度窗口（window_type 4），
  这两条进度条此前一直为空，留着只会让人误以为数据坏了。
- `/quota` 路由、shim 镜像、`doctor` / `probe` 输出与客户端卡片同步移除这两个窗口；
  若豆包未来恢复下发 1/2 类窗口，面板不会显示（有意为之，见 `doubao-quota.ts` 注释）。
- 若你的账号仍能看到 5 小时 / 周额度并希望恢复展示，请开 issue 说明套餐类型。

## 0.10.0 — 2026-11-16

> 豆包改版适配：免费体验套餐的限额窗口从「5 小时 + 周」改为**单个月度窗口**（window_type 4）。

### 新增

- **月度额度窗口**：`window_type 4` 映射为 `monthly`，额度看板新增「月度额度 / Monthly quota」进度条，
  含已用百分比与重置倒计时；`/quota` 路由、shim 镜像与 `doctor` / `probe` 输出同步透传。
  5 小时与周额度条保留，仍在下发这两类窗口的账号不受影响。

### 修复

- **登录态迁移**：0.4.x 遗留的 `doubao-credentials.dpapi` 密封缓存（0.5.0 起废弃不再读取）中
  仍有效的浏览器会话被恢复到当前的 `doubao-credentials-browser.dpapi`，老用户无需重新扫码。

## 0.9.0 — 2026-11-15

> 更名版本：fork 从 `dsh-connect-doubao` 改为 **`dsh-connect-doubao-plus`**，
> 仓库同步改为 [Chsw-CC/dsh-connect-doubao-plus](https://github.com/Chsw-CC/dsh-connect-doubao-plus)，
> 并投稿到 awesome-dsh-plugin 插件市场。

### 变更

- **包名 / 插件 id 改为 `dsh-connect-doubao-plus`**：`package.json` 的 `name` / `displayName` /
  三个 `bin` 入口、`cordis.patch.yml` 的 `id` 与 `name`、`PLUGIN_ID`、客户端 `name` 与
  locale 命名空间、只读路由 `/plugins/dsh-connect-doubao-plus/*`、设置页 section id、
  客户端 bundle 的 `__ModuleLoader__.load({ id })` 全部一起改，避免宿主里出现两套 id。
- **仓库元数据指向本 fork**：`repository` / `homepage` / `bugs` 不再是上游
  `Wahwayhale/dsh-connect-doubao`；上游署名（fork 说明、贡献者列表）原样保留。
- **不迁移本地数据**：设置文件仍是 `~/.dsh/dsh-connect-doubao.settings.json`，凭据与生图缓存
  路径不变 —— 升级不需要重新扫码登录，已有设置不会丢。
- **安装说明改写**：本仓库不发 npm；`prepack` 依赖 `npm`，而 Harness 内置运行时只有 `node`，
  因此 git 地址直装会在 prepare 阶段失败。README 改为 GitHub Release tarball 与本地源码目录两种方式。

## 0.8.0 — 2026-11-15

> 同步上游 0.7.0 / 0.7.1，合入社区 PR #12（macOS / Linux 浏览器扫码登录，关联 issue #10），
> 并加入本仓库自有修复：会话续传加固与流中断即停。

### 新增（本仓库）

- **流被掐断即停豆包端生成**（`doubao-shim`）：客户端断开、空闲看门狗、710020202 同turn回退
  触发 abort 时调用网页端 `break_stream_msg`（cmd 2240, break_reason=7），按 `conversation_id` +
  `question_id` 停掉本轮服务端生成，旧线程不再空转烧积分；独立 5s 超时、fire-and-forget。
- **同turn回退被拒续传**：被拒的 conversation id 不再复用（改发前先停被拒线程），同一 turn 内
  改发新会话完成续传；连续三次上游失败触发**熔断阀**，会话记忆有效期收敛为 7 天（`SESSION_TTL_MS`）。

### 同步上游

- **0.7.0**：在线菜单模型发现、对话框计费倍率展示、逐模型思考档位、思考链（CoT）推理透传、
  原生 Token 用量与会话统计。
- **0.7.1**：工具模拟默认开启、解析加固与多轮上下文修复；生图直取无水印原图。

### 跨平台登录（社区 PR #12）

#### 新增

- **跨平台会话密封**（`doubao-auth`）：Windows 继续用 DPAPI；macOS / Linux 改用 AES-256-GCM，
  密钥存于 `~/.dsh/doubao-credentials.key`（0600），密封文件带 `DSHD1:` 版本标记。
- **跨平台浏览器查找**（`doubao-auth-browser`）：`findBrowser()` 按 `process.platform` 选择候选
  （macOS `.app` 包 / Linux 可执行文件），并支持 `DSH_DOUBAO_CHROME` 显式指定任意 Chromium 二进制。

#### 修复

- **POSIX 上登录浏览器残留**（`doubao-auth-browser`）：原 `terminate()` 用 `taskkill`，而
  `spawnSync` 在 ENOENT 时不抛异常，导致 `child.kill()` 兜底从不执行、调试端口 9333 被占用。
  现按平台分支，非 Windows 直接 `SIGTERM`。

#### 测试

- 新增 `tests/macos-compat.test.ts`：覆盖 `DSH_DOUBAO_CHROME` 覆盖、`terminate()` 平台分支，
  以及隔离 HOME 下的 AES-256-GCM 密封往返与篡改拒绝。
