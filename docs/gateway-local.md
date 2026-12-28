# 网关配置与本地联调

KuroChat 网关负责设备配对、模型调用和用量结算。日常开发可以只用本地模拟模型。要在自己的域名上提供网关，按自托管教程创建 Worker、D1 和 R2。[自托管部署](deployment.md)

## 启动本地网关

在仓库根目录运行以下命令。Wrangler 将本地数据库和对象存储的状态写入 `apps/gateway/.wrangler/`。

```sh
npm ci
npm run db:init:local
npm run pair:local -- --models mock "测试设备"
npm run dev:gateway
```

网关监听 `http://127.0.0.1:8788`。若需要同时启动网关、聊天界面并自动生成模拟设备的配对码，在已安装依赖的仓库根目录直接运行 `npm run dev`。

## 设备配对与聊天流

在另一个 PowerShell 终端兑换上一步的配对码。配对码有效期为 24 小时，每枚只能兑换一次。若还要在 App 里配对，请另发一枚。[设备管理](devices.md)

```powershell
$gateway = 'http://127.0.0.1:8788'
$code = Read-Host '输入配对码'
$pair = Invoke-RestMethod -Method Post -Uri "$gateway/v1/pair" -ContentType 'application/json' -Body (@{code=$code} | ConvertTo-Json)
$headers = @{ Authorization = "Bearer $($pair.token)" }
Invoke-RestMethod -Uri "$gateway/v1/config?grounding=1&artifacts=1" -Headers $headers
```

用同一终端发送第一条测试消息。`requestId` 标识一次生成，后续在同一会话提问时沿用 `conversationId`，并带上先前已完成的问答。

```powershell
$body = @{
  requestId = [guid]::NewGuid().ToString()
  conversationId = [guid]::NewGuid().ToString()
  modelKey = 'mock'
  messages = @(@{ role = 'user'; parts = @(@{ type = 'text'; text = '你好' }) })
} | ConvertTo-Json -Depth 8 -Compress
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$body | curl.exe --no-buffer --silent --show-error -H "Authorization: $($headers.Authorization)" -H 'Content-Type: application/json' --data-binary '@-' "$gateway/v1/chat/stream"
Invoke-RestMethod -Uri "$gateway/v1/usage" -Headers $headers
```

正常文本回复以 `start` 开始，`delta` 携带增量文字，`done` 携带最终用量和可选的引用、搜图结果或下载文件。状态显示用 `status`，图片分片用 `image`，已经开始的流以 `error` 报告失败。[共享协议](../packages/protocol/src/index.ts)

带上查询参数 `parts=1` 可启用有序图文和多步工具调用。先更新网关，再更新客户端。图片回复的事件顺序如下，各段文字与预览都可以省略。

| 事件 | 客户端处理 |
| --- | --- |
| `delta`，`partIndex=0` | 展示图前文字或普通正文 |
| `image_preview` | 按 `preview` 分帧，按 `index` 拼接，收到 `last=true` 时临时展示，不保存 |
| `image` 和 `image_ready` | 组装完整 JPEG，核对 `imageBytes` 后在第 1 号位置显示并保存成品 |
| `status`，`phase=reviewing_image` | 当前聊天模型正在查看成品 |
| `delta`，`partIndex=2` | 在图后继续显示文字 |
| `done` | 记录用量、来源等信息。`followupIncomplete=true` 表示成品已交付，后续文字未完成 |

### 断线续传

网关配置中 `resumableChat` 为真时，App 用 `POST /v1/chat/stream?resume=1` 启动可补收的任务。关闭 App 或连接中断后，任务仍可继续。重新打开时用同一设备凭证和原请求编号请求 `GET /v1/chat/stream/:id`，读取已有事件。主动停止使用 `DELETE /v1/chat/stream/:id`。回复完成后可补收 7 天。使用 Google 原生或共享搜索的联网请求使用实时连接，不支持断线补收。[回复任务实现](../apps/gateway/src/reply-job.ts)

### 配额

设备默认每天 1,000 次请求、1,000 万 token。网关示例配置的全局上限为每天 1,000 万 token，可通过 `GLOBAL_DAILY_UNITS` 调整。生图和语音分别计数，各限每设备每天 100 次、全局每天 300 次。图片编辑占一次生图额度，转写与朗读共用语音额度。各项按 UTC 自然日统计。网关预留用量，再根据上游返回的输入和输出 token 结算。未取得最终用量时保留预留值。缓存命中的输入也计入额度。实际费用见供应商账单。[用量结算](../apps/gateway/src/repository.ts)

## 启用模型供应商

首次配置时，将 `apps/gateway/.dev.vars.example` 复制为同目录的 `.dev.vars`，填写选定供应商的 Key 并重启网关。本地使用 `npm run dev:gateway:proxy` 可以让 Node 的出站请求读取终端的 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`。生产环境的能力开关写在 Worker 配置的 `vars` 中，Key 作为 Worker Secret 发布。[本地变量示例](../apps/gateway/.dev.vars.example) · [生产配置示例](../apps/gateway/wrangler.production.example.json)

| 能力 | OpenAI | Gemini |
| --- | --- | --- |
| 文字和文档问答 | `OPENAI_ENABLED=true` 和 `OPENAI_API_KEY` | `GEMINI_ENABLED=true` 和 `GEMINI_API_KEY` |
| 上传图片问答 | `OPENAI_VISION=true` | 默认开启，可设 `GEMINI_VISION=false` |
| 按序号解读刚搜到的网页图片 | 需开启视觉能力 | Gemini 3 和 4 系列需开启视觉能力 |
| 查找可展示的网页图片 | `IMAGE_SEARCH_PROVIDER=openai` | Gemini 会话可以调用同一个 OpenAI 搜图服务 |
| 网页文字搜索 | `WEB_SEARCH_PROVIDER=shared-openai` | `WEB_SEARCH_PROVIDER=shared-gemini` |
| 按链接阅读网页 | `PAGE_READER_PROVIDER=openai` | `PAGE_READER_PROVIDER=gemini` |
| 会话自动标题 | `TITLE_PROVIDER=openai` | `TITLE_PROVIDER=gemini` |
| 图片生成和编辑 | `IMAGE_PROVIDER=openai`，可指定 `OPENAI_IMAGE_MODEL` | `IMAGE_PROVIDER=gemini`，可指定 `GEMINI_IMAGE_MODEL` |
| 代码执行和文件导出 | `OPENAI_FILE_OUTPUT_ENABLED=true` 并绑定 `ARTIFACTS` | `GEMINI_CODE_EXECUTION_ENABLED=true`、绑定 `ARTIFACTS` 并选用支持的模型 |
| 语音输入 | `TRANSCRIPTION_PROVIDER=openai` | `TRANSCRIPTION_PROVIDER=gemini` |
| 回复朗读 | `SPEECH_PROVIDER=openai` | `SPEECH_PROVIDER=gemini` |

在模型清单中设置 `capabilities.webImageReading: false` 可关闭该模型的网页读图功能。搜图和读图可以使用不同的供应商。

选择 Gemini 生成或编辑图片时，默认使用 Nano Banana 3（`gemini-nano-banana-3`），按所选画幅输出 1K JPEG，直接展示成品。可用 `GEMINI_IMAGE_MODEL=gemini-nano-banana-2.1` 指定上一代模型。透明 PNG、分层和 8K 输出需要单独的应用支持。[Google 图片生成文档](https://aistudio.google.com/docs/image-generation)

`IMAGE_PROVIDER=native`（默认）沿用聊天供应商的生图开关；选定一家时，其他聊天模型也可以调用它生成或编辑图片。`off` 会关闭图片工具。`TITLE_PROVIDER=openai` 使用 GPT-6 Luna 拟定首轮标题，`gemini` 使用 Gemini Flash-Lite，`native`（默认）沿用原有策略，`off` 保留本地标题。跨供应商调用需要设备同时获准使用聊天和工具供应商。标题服务只收到首轮的文字片段。

为测试设备指定供应商后，在单独的终端启动聊天界面。只用一家时将 `--models` 改为 `openai` 或 `gemini`。设置中的设备名称可在配对后修改。[本地聊天](http://127.0.0.1:5179/)

```sh
npm run pair:local -- --models openai,gemini "开发设备"
npm run dev:mobile
```

### 从服务端管理模型目录

省略 `MODEL_CATALOG` 时，网关使用内置 OpenAI 清单和 `GEMINI_MODEL` 指定的 Gemini 型号。可在 Worker 的 `vars.MODEL_CATALOG` 填入完整的 JSON 对象以替换清单。本地的 `.dev.vars` 接受相同内容的 JSON 字符串。例如下面只开放一个 OpenAI 模型，并关闭其联网搜索。

```json
{
  "defaultModelKey": "openai-terra",
  "models": [
    {
      "provider": "openai",
      "key": "openai-terra",
      "id": "gpt-6.1-terra",
      "label": "GPT-6.1 Terra",
      "reasoningEfforts": ["low", "medium", "high"],
      "defaultReasoningEffort": "medium",
      "capabilities": { "search": false }
    }
  ]
}
```

`id` 是上游型号，`key` 是已有会话保存的引用。新型号使用新键。OpenAI 键使用 `openai` 或 `openai-` 前缀，Gemini 键为型号 ID 中的句点替换成连字符。App 从 `GET /v1/config` 取得该设备可用的模型、思考档位和能力。某项能力未出现时，依次检查供应商开关、设备配对权限、模型目录和依赖的 R2 绑定。[模型目录字段](../apps/gateway/src/model-catalog.ts) · [内置 OpenAI 模型](../apps/gateway/src/openai-models.ts)

## 选择联网搜索供应商

`WEB_SEARCH_PROVIDER` 决定网页查询由哪家执行。App 中的「联网搜索」控制当前请求是否向模型提供搜索能力。

| 值 | 可使用的搜索 |
| --- | --- |
| `openai` | OpenAI 会话使用 Web Search |
| `gemini` | Gemini 会话使用 Google Search Grounding |
| `native` | 两类会话各自使用原生搜索 |
| `shared-gemini` | 任一获准的会话都可以提交独立查询给 Google；Gemini 返回最终答案、引用和 Google 搜索建议 |
| `shared-openai` | 任一获准的会话都可以使用 OpenAI 搜索并显示带引用的答案 |
| `off` | 关闭网页文字搜索，独立搜图和网页阅读仍按各自配置启用 |

省略这个变量时，OpenAI 默认提供搜索，Gemini 由 `GEMINI_SEARCH_ENABLED` 控制。可在模型目录中用 `capabilities.search: false` 关闭单个模型的搜索。联调时可以问一个需要当前资料的问题，点开回复中的引用核对来源。搜图、解读和编辑的调用方式见[提示词与工具](prompt-and-tools.md)。

`IMAGE_SEARCH_PROVIDER=openai` 让已获授权的聊天模型使用独立搜图服务。`native`（默认）沿用原生搜图，`off` 关闭搜图。用 `OPENAI_SEARCH_MODEL` 或 `GEMINI_SEARCH_MODEL` 指定执行模型，默认分别为 GPT-6.1 Terra 和 Gemini 3.1 Flash-Lite。

首次搜索发送模型整理的查询。Google 联网结果与搜索建议直接展示给提问者。聊天模型收到用户原话和搜索轮次标记。追问某轮结果时，Google 可以收到该轮先前显示的回答以及新的查询。App 在本次打开中最多提供最近四条可引用的回答，合计 48 KiB。重新打开会话或原文超出此范围时，仍可根据用户原话重新检索。[Google 搜索 Grounding 条款](https://aistudio.google.com/docs/terms#grounding-with-google-search)

## 选择网页阅读供应商

在网关配置中设置 `PAGE_READER_PROVIDER`，所有获授权的聊天模型都可按需调用同一家阅读服务。App 沿用「联网搜索」开关。关闭开关后，本轮不会提供网页阅读工具。

| 值 | 默认阅读模型 | 如何确认已读 |
| --- | --- | --- |
| `gemini` | `gemini-3.1-flash-lite` | [URL Context](https://aistudio.google.com/docs/url-context) 逐个返回指定地址的读取成功记录 |
| `openai` | `gpt-6.1-terra` | [Web Search](https://developers.openai.com/api/docs/guides/tools-web-search#output-and-citations) 返回打开页面的记录、各页非空结果及对应引用 |
| `off` 或未配置 | 无 | 关闭独立网页阅读工具 |

例如，以下配置让 GPT 和 Gemini 都用 Google 阅读链接，同时用 OpenAI 查找图片。

```dotenv
PAGE_READER_PROVIDER=gemini
WEB_SEARCH_PROVIDER=shared-gemini
IMAGE_SEARCH_PROVIDER=openai
```

用 `PAGE_READER_MODEL` 可指定该服务的阅读模型。设备需同时获得聊天和阅读供应商的授权，网关需配置对应密钥。权限不足或读取失败时不会自动改用另一家。模型清单中的 `capabilities.pageReading` 可单独开关网页阅读，省略时沿用该模型的 `capabilities.search`。

网关只在模型选择链接后追加预留用量，按聊天和阅读服务报告的用量合计结算。阅读长网页会消耗额外输入 token。阅读供应商接收选中的公开网址和模型提炼的问题。请勿在聊天中粘贴含密钥、登录凭证或私人分享令牌的链接。

## Vercel OpenAI 转发


默认由 Worker 直接调用 OpenAI。需要中转时使用仓库中的 Vercel Function。它接收聊天、附件、图像、语音和容器的指定接口，通过服务间令牌鉴权并重新构造 OpenAI 请求头。[转发函数](../deploy/vercel/api/openai-responses.js)

1. 在 Vercel 导入仓库，把项目 **Root Directory** 设为 `deploy/vercel`。
2. 在 Vercel 的 Production 环境填写 `OPENAI_API_KEY` 和 `OPENAI_TEXT_RELAY_TOKEN`，然后部署。转发令牌可在本机运行 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 生成。
3. 在 Worker 的 `vars` 中设置 `OPENAI_TEXT_RELAY_ORIGIN`，值为中转项目的 HTTPS 源地址，例如 `https://relay.example.org`。Worker 保留 OpenAI 的启用配置与 Key，在生产密钥文件中填写与 Vercel 一致的 `OPENAI_TEXT_RELAY_TOKEN`。运行 `npm run selfhost -- deploy --apply`。
4. 检查 Worker 能否访问 `/api/openai-responses`。中转函数已配置且可达时，无令牌访问会返回 HTTP 401。若响应是 Vercel 登录页面，请检查该项目的 Deployment Protection。

本地也可把相同的中转地址和令牌写入 `apps/gateway/.dev.vars`。清除 `OPENAI_TEXT_RELAY_ORIGIN` 后重启网关或重新部署即可恢复直连。[中转变量示例](../deploy/vercel/.env.example)

## 文件问答与上下文上限

每个上传文件最多 4 MiB，支持 PDF、TXT、CSV 和 Markdown，文本采用 UTF-8。App 保存本地原件，网关用供应商接口上传文件并记录归属、引用、输入 token 数和过期时间。同一设备在同一模型下可以复用有效引用，过期后可从本地原件重传。[文档限制](../packages/protocol/src/documents.ts)

- 每个文档最多 32,768 个输入 token。每次请求最多携带 3 张图片和 12 份文档。每张图片预留 4,096 个上下文单位。每台设备可保留 12 份有效远程文件，同时只能上传一份，网关最多同时处理 64 个上传任务。
- 新文件开始上传时计入一次设备每日请求额度。复用有效引用、查询状态或删除文件不会重复扣减。文档输入 token 在模型实际读取时随本轮用量结算。移除模型后，网关仍可用对应供应商的密钥删除已上传的文件，建议在撤销密钥前完成清理。
- 文字预算为 65,536 单位。文字按 UTF-8 字节保守估算，另计每条消息的 16 个单位和自定义指令。文字与附件合计最多 98,304 单位，文档按供应商报告的输入 token 数计算。到达上限后 App 提示新建会话，保留完整历史。这些预算用于发送前检查，实际用量以供应商报告为准。[上下文预算](../packages/protocol/src/context-budget.ts)
- 普通聊天每次模型生成的输出上限按思考档位分配，均衡档为 8,192 token，最高档为 16,384 token。推理也会消耗输出预算。模型自动决定实际长度，用到工具时一轮对话可能需要多次生成。标题、网页摘要和图片复核有单独的上限。[输出预算](../apps/gateway/src/provider.ts)
- 测试时可在 CSV 中放入一个独有的记录编号，请模型查出对应数值，再追问上一轮的记录。上传走 `POST /v1/attachments?id=<uuid>&modelKey=<key>`，请求体为文件原始字节，Content-Type 填对应 MIME 类型，Content-Length 填文件字节数。[附件接口](../apps/gateway/src/attachments.ts)

### 长对话摘要

模型配置中的 `summary: true` 表示支持摘要续聊。`POST /v1/chat/summary` 使用原设备凭证、原会话编号和新的请求编号。客户端提交原模型、会话设置和按顺序排列的文字问答。网关单独校验摘要材料，最多 192 KiB 的 UTF-8 问答文本，允许包含使原会话达到上限的最后一条回复。

摘要请求最多生成 4,096 token，成文最多 3,000 个 UTF-16 代码单元，超时为 60 秒。设备授权、并发和每日额度沿用聊天规则。请求直接返回摘要与可用的用量数据，不进入断线补收任务，D1 不存放摘要正文。测试时可在原会话中修订一项数据，生成摘要后询问新会话，检查是否采用了修订值。[请求和响应定义](../packages/protocol/src/index.ts) · [摘要续聊](design.md#摘要续聊)

### 运行 Python、处理文件和下载

OpenAI 在使用代码执行时建立 1 GB 容器，网关取回输出文件后清理容器。容器另设 5 分钟闲置期限。支持代码执行的 Gemini 模型使用 Google 的原生工具，可返回图表、导出 Markdown 和处理已有文本产物。支持的产物取决于模型与适配器。[OpenAI 容器管理](../apps/gateway/src/openai-artifacts.ts) · [Gemini 文件处理](../apps/gateway/src/gemini-artifacts.ts)

文件产物在私有 R2 桶 `ARTIFACTS` 保存 7 天，每轮最多 3 份，每份最多 4 MiB。下载使用设备凭证，请求 `GET /v1/artifacts/:id`。在同一会话可以继续处理最近的 4 份导出文件。例如先让模型生成一个 CSV，然后要求「从刚才的 CSV 删除第二条数据记录，给我新版」。[产物格式与限额](../packages/protocol/src/artifacts.ts)

一轮对话可包含多次模型调用，生成阶段最长 10 分钟。连续 270 秒未收到模型输出或工具进展时，网关会停止等待。手机连接的保活包不延长这个时间。模型完成后，网关另留 2 分钟取回并保存文件。取回文件时按数据传输进度计时，短暂断连时只重试读取同一份成品，最多重试一次。所有文件写入成功后，网关才发布导出说明和下载卡片。支持补收的会话会将两者一起保存，重连时无需再次执行代码。[计时设置](../apps/gateway/src/reply-limits.ts) · [文件交付](../apps/gateway/src/artifact-delivery.ts)

使用 Vercel 中转时，先部署仓库中的 `deploy/vercel`，再升级网关。中转函数单次调用上限配置为 300 秒。沙箱含有输入文件时，网关先通过[容器文件详情](https://developers.openai.com/api/reference/resources/containers/subresources/files/methods/retrieve/)核对文件来源，只将助手生成的文件作为成品提供下载。

## OpenAI 图片生成

开启 `OPENAI_IMAGE_ENABLED` 后，App 可直接发送「画一只在键盘上睡觉的黑猫」。默认使用 GPT Image 2.6 Flare。聊天模型根据需求选择方形、竖版、横版、手机壁纸或宽屏，以及低、中、高三档质量。支持流式生成时最多请求两帧预览，模型也可能直接返回成品。预览和较高质量可能增加供应商费用。每次生图或编辑占一次图片额度，调用后取消也会计数。独立联调接口 `POST /v1/images/generate` 仍使用默认方图。[图像生成实现](../apps/gateway/src/openai-image.ts) · [OpenAI 流式生图文档](https://developers.openai.com/api/docs/guides/image-generation#streaming)

编辑搜索结果可说「把刚才搜到的第二张改成水彩画」。对保留编辑来源的回复，点「重新生成」会沿用原图链接和编辑指令，直接再调用一次图像编辑。「继续编辑」以上次的成品作为输入。原图失效时，App 保留已有成品并提示重新上传。[图像工具与示例](prompt-and-tools.md#搜索与图像)

## 语音输入与朗读

用 `TRANSCRIPTION_PROVIDER` 选择语音识别，用 `SPEECH_PROVIDER` 选择朗读，两项都支持 `openai`、`gemini` 或 `off`。例如在本地 `apps/gateway/.dev.vars` 中配置 Gemini 转写、OpenAI 朗读：

```dotenv
TRANSCRIPTION_PROVIDER=gemini
SPEECH_PROVIDER=openai
```

配置对应的 `GEMINI_API_KEY` 和 `OPENAI_API_KEY` 后重启网关。设备需要聊天和所用语音服务的供应商授权。App 调用语音接口时传入当前模型的 `modelKey`，网关据此核对权限。在模型清单中设 `capabilities.transcription: false` 或 `capabilities.speech: false` 可单独关闭一项，`capabilities.voice: false` 关闭两项。

省略某一项时，它沿用共用的 `VOICE_PROVIDER`。三个配置都省略时，网关沿用 `OPENAI_ENABLED`、`OPENAI_VOICE_ENABLED` 和可用 OpenAI 聊天模型的语音配置。旧版 Android 的语音开关同时控制录音和朗读，网关仅在转写可用且朗读支持旧版 OpenAI 音色时为它打开该开关。

`POST /v1/audio/transcribe?id=<uuid>` 接收最长 45 秒、16 kHz 单声道 PCM WAV。选择 Gemini 时，网关将整段录音提交给 `gemini-3.5-transcribe`，使用逐字模式并自动识别语言。选择 OpenAI 时使用 `gpt-transcribe`。转写结果进入输入框，用户可编辑并发送给当前聊天模型。[Gemini 音频转写](https://aistudio.google.com/docs/transcribe)

`POST /v1/audio/speech` 朗读回复开头最多 1,200 个字符。选择 OpenAI 时，服务端通过 Realtime WebSocket 调用 `gpt-realtime-2.1-mini`，以 1.15 倍速朗读。选择 Gemini 时使用 `gemini-3.8-flash-lite-tts`。两个服务都向 App 返回 WAV。使用 Vercel 中转时，更新中转函数后再更新网关，Realtime 连接由中转函数向 OpenAI 发起。[OpenAI 朗读迁移说明](https://developers.openai.com/api/docs/guides/text-to-speech)

App 会保留 Markdown 链接的可见文字，跳过隐藏网址和引用标签。OpenAI 朗读会比对随音频返回的转录文字，允许常见的数字读法、缩写和短语气词。校验未通过时返回 `VOICE_SCRIPT_MISMATCH`，不保存录音，也不另行调用语音识别。Google 搜索的临时回答不参与朗读。

转写与朗读共用设备的每日语音额度。自动朗读默认关闭，开启后只在语音提问后触发。用户选择温暖、沉稳、亲切或活泼，切换服务时沿用已选风格。试听使用随 APK 附带的样本，重播已保存的回复语音直接读取本机录音。[语音设置与限额](../packages/protocol/src/voice.ts)
