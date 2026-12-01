# KuroChat 架构

KuroChat 将聊天界面打包进 Android APK。手机保存会话历史，并在提问时把所需上下文发送给自托管网关。网关验证设备身份、管理配额，调用 OpenAI 或 Gemini，再把回复逐步传回手机。

## 组件与数据

```mermaid
flowchart LR
    App["Android 客户端"] -->|HTTPS| Gateway["Cloudflare Worker"]
    App --- Local["SQLite 和应用私有文件"]
    Gateway --> D1["D1 · 设备与用量"]
    Gateway --> Jobs["Durable Objects · 可补收的回复"]
    Gateway --> Files["R2 · 导出文件与 APK"]
    Gateway --> OpenAI["OpenAI"]
    Gateway --> Gemini["Gemini"]
    Gateway -. 可选 .-> Relay["Vercel 中转"]
    Relay --> OpenAI
```

| 位置 | 保存什么 | 如何使用 |
| --- | --- | --- |
| Android 设备 | SQLite 保存会话、消息、引用和设置，私有目录保存图片与文档原件。设备凭证由 Android Keystore 中的密钥加密。 | 打开历史时从本机读取。换机可通过聊天备份恢复会话，并为新设备单独配对。 |
| D1（`DB`） | 配对码和设备凭证的摘要、设备授权、请求用量、上传附件的供应商引用与有效期 | 网关用这些记录验证身份、限制并发、按 UTC 日期核算额度，并检查附件归属。 |
| Durable Objects（`REPLIES`） | 可补收任务的输入和回复事件 | 输入在任务排队时暂存，生成开始后移除。任务结束后，回复事件保留 7 天，供原设备按请求编号补收。 |
| 私有 R2 桶 | `ARTIFACTS` 存放聊天导出的文件，`APP_RELEASES` 存放签名 APK 和更新清单 | 导出文件经设备鉴权下载，有效期为 7 天。应用更新通过网关独立的下载入口分发。 |

OpenAI 请求可由网关直接发送，也可经配置好的 Vercel 函数转发。中转函数验证网关的服务令牌，并将请求转发到预设的 OpenAI 接口。Gemini 使用自己的原生接口。[自托管部署](deployment.md)

## 一轮对话如何完成

1. **配对与选模型。** 手机用一次性配对码换取设备凭证，从 `GET /v1/config` 读取此设备可用的模型、思考档位和工具。新会话在首条消息保存时确定模型和自定义指令，之后可以逐轮调整思考档位。
2. **组装上下文。** 客户端按原顺序取出已完成的问答，附上本轮问题。上传的图片压缩成 JPEG 随消息发送。文档使用网关分配的附件编号，引用过期时可从本机原件重新上传。普通追问会跳过失败或中断的回复。用户点「接着写」时才会带上对应的未完成片段。
3. **调用与结算。** 客户端向 `POST /v1/chat/stream` 提交唯一请求编号。网关检查设备授权、模型能力、上下文大小和可用额度，在调用供应商前预留额度。网关通过服务器发送事件（SSE）逐段返回文字，在结束事件中附上本轮的用量、引用或文件信息。网关按供应商报告的用量结算，缺少用量时保留预留记录。

客户端和网关共用[请求与事件定义](../packages/protocol/src/index.ts)。两家供应商的适配器将各自的响应转换成这套事件。工具选择、模型配置和接入方式分别见[提示词与工具](prompt-and-tools.md)和[网关联调](gateway-local.md)。

## 断线、停止与重新生成

启用断线补收后，网关将支持补收的请求交给 `ReplyJob`。手机切到后台或关闭连接时，任务可以继续运行。重新打开 App 后，客户端按原请求编号读取服务端已保存的事件。主动点「停止」会取消该任务。暂存过期后，手机仍保留此前已写入本地的内容。Gemini 启用原生联网搜索的请求走实时连接，实际联网得到的回复和搜索建议只在当次打开的会话中展示。[回复任务实现](../apps/gateway/src/reply-job.ts)

「重新生成」会发起一次新请求。对于已记录来源的网页修图，手机随回复保存实际选中的原图链接和编辑要求，重试时网关直接调用一次图片编辑。原图失效时，App 会保留上次成品。要在成品上继续修改，可从预览里点「继续编辑」。

## 构建与发布

`apps/mobile` 使用 React、Vite 和 Capacitor 构建 Android 应用，`apps/gateway` 使用 Hono 运行在 Cloudflare Workers。GitHub Actions 检查类型、测试、Web 构建和 Android 调试包。自托管部署使用自己的网关域名、发行签名和版本配置。手机检查更新时，从网关获取清单并校验 APK，再交给 Android 安装。[Android 本地开发](android-local.md) · [签名与发布](android-release.md) · [设备管理](devices.md)
