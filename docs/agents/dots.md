# ChatGPT Dots：独立微信桥怎么接

**wx-bot 目前没有内置的 Dots 适配器。** [MCP Events](https://developers.openai.com/plugins/build/mcp-events) 支持 Dots，但工作区必须允许相关插件和事件触发任务。不要把 ChatGPT 的回调地址直接填进 `webhook.url`：wx-bot 发的是 `wxbot.event.v1`，不是 MCP Events 的签名通知。

## 先选微信桥放在哪里

- **有常开主机**：在该主机运行 `wx-bot run`，持久化 `state_dir`。适配器和 wx-bot 同机时通过回环地址读取收件箱，不要把本地 API 暴露到公网。
- **只有会休眠或重置的云电脑**：可另用常开主机，或评估 [Cloudflare 版](../integrations/cloudflare.md)。后者按 binding 使用 Durable Object，收件箱在 SQLite，附件可选 R2。登录状态和消息会保存在所选平台上，迁移前先征得账号本人的同意。

同一个微信号只在一处轮询。独立部署能把 Agent 停机和微信收件分开，不能保证平台可用、登录长期有效或消息即时送达。若工作区不支持事件任务，可以保留收件箱，等获授权的客户端主动拉取，不要承诺自动唤醒。

## 适配器需要做什么

以下是开发者对接边界，不是现成的安装步骤。先实现单向通知，发微信应当是另一项单独授权的操作。

1. **收件。** 适配器选择一种 [投递方式](../protocol.md)：接 webhook 时校验来源，按 `event_id` 去重，可靠入队后再返回 2xx；用 pull 时通过 `GET /v1/events` 领取，可靠接管后再用 `POST /v1/events/ack` 确认。Cloudflare 路径需加 `/b/<binding>` 前缀。这里拉取的是 wx-bot 收件箱，不是让 Dots 轮询 MCP Events。
2. **订阅。** 由插件的 MCP 服务实现 `events/list`、`events/subscribe` 和 `events/unsubscribe`。让用户选择要监测的绑定；服务端校验绑定归属，验证 HTTPS 回调后再激活订阅。持久保存订阅和到期时间，保护签名密钥。续期不能创建重复订阅；取消、到期或失去授权后停止投递，包括重试。
3. **通知。** 只发送必要的事件摘要，消息内容按数据处理。不要转发微信登录凭据、上下文令牌、原始回复命令或本机文件路径。按 MCP Events 规范使用 Standard Webhooks 签名。遇到临时错误时有限重试，复用 `eventId`，每次重新签名。ChatGPT 返回 2xx 仅表示收到事件，不表示用户已读或微信回复已发送。
4. **回复。** 如需回复，另行核对用户授权、绑定和收件人；仅能回复扫码登录的账号本人。把 `kind: "alert"` 留在 Agent 侧提示，不要当作微信消息回发。

## 如何验收

先用模拟消息测试：断开适配器再恢复，确认待处理事件仍可领取；重复投递同一事件只生成一份待通知记录；模拟撤销授权后，不再向该订阅投递。最后在获准的工作区验证真实订阅、回调、续期和退订。仅看到 `/healthz` 成功，不能证明微信轮询或 Dots 已经接通。
