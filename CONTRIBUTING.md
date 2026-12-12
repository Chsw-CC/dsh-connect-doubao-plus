# 参与 DSH Connect Doubao Plus 开发

## 记录版本和来源

Plus 的发版说明写进 [Plus 更新记录](<./CHANGELOG-FORK.md>)，最新版本放在最前面。写清用户能看到的变化、升级条件和相关 PR。同步上游时注明采纳的版本或提交，说明 Plus 保留了哪些差异。

[上游更新记录](<./CHANGELOG.md>) 随 Wahwayhale/dsh-connect-doubao 一起合入。两个项目独立编号，同一个版本号也可能对应不同的改动。合并后可用下列命令和本次合入的上游提交核对。若合入的是历史提交，请把命令中的 `upstream/main` 换成对应的提交号。

```sh
git diff --exit-code upstream/main -- CHANGELOG.md
```

## 修改对话请求

- 普通对话的增强只处理**当前请求**的 URL、请求头和取消信号。保留原始参数，不替换 `globalThis.fetch`。任务、额度、探测、生图和官方浏览器转发继续走原路径。
- 可选增强在**发送前**不可用时，沿用原有路由。请求可能已被受理、已经输出内容或用户已取消时，不要因增强失败而重发，以免重复计费。鉴权失败和风控错误仍交给已有流程处理。
- 用当前请求能验证的信息确定**会话归属**，不要猜测最近活跃的会话。上下文压缩后若历史前缀不匹配，就放弃旧绑定。不要把 DSH 会话标识发给豆包。
- 保持**账号隔离**。由原有逻辑处理响应中的 `Set-Cookie` 和 `x-ms-token`，避免换号前的迟到响应覆盖新账号。不要把对话或凭据转交给第三方进程，也不要将其写入调试日志或问题报告。

## 提交前验证

在[中文说明](<./README.md>)和[英文说明](<./README.en.md>)中同步写清依赖、默认开关、失败时的表现和恢复方式。涉及请求路由时，用模拟响应覆盖增强关闭、发送前失败、流中取消、并发会话和换号后的迟到响应。测试可以从下列用例开始。

```sh
npm test -- --pool=threads tests/route-plan.test.ts tests/session.test.ts tests/renewals.test.ts tests/context-window.test.ts tests/stop-generation.test.ts
```

分开维护发布记录和限定请求改动范围的做法参考了 [dsh-connect-doubao-bili 的变更说明](https://github.com/JYXxXYXxX/dsh-connect-doubao-bili/blob/main/CHANGELOG-BILI.md)。
