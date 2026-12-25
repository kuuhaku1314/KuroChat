# KuroChat

KuroChat 是可自托管的 Android AI 聊天应用。聊天记录、原始附件和个人设置保存在设备上。Cloudflare Worker 负责设备配对、用量控制、模型调用和中断后补收回复。

<p align="center">
  <a href="docs/screenshots/chat.png"><img src="docs/screenshots/chat.png" width="255" alt="日常问答：用表格列出手冲咖啡的步骤和时间"></a>
  <a href="docs/screenshots/vision.png"><img src="docs/screenshots/vision.png" width="255" alt="图片问答：读取步道海拔图，比较三段路线的平均坡度"></a>
  <a href="docs/screenshots/history.png"><img src="docs/screenshots/history.png" width="255" alt="历史搜索：用「冷萃」查找会话标题和消息正文"></a>
</p>

- 支持 OpenAI 和 Gemini，可由部署者按设备和模型开放能力。
- 发来公开网页链接即可请助手总结、比较或回答问题。网页阅读、联网搜索和搜图可[分别配置供应商](docs/gateway-local.md#选择网页阅读供应商)。
- 在聊天中直接描述想画的内容和用途，助手可以选择画幅，展示生成中的预览，并在需要时查看成品再回答。支持在同一轮里阅读网页、计算和导出文件。
- 回复会边生成边排版，支持 Markdown 列表、代码、表格和公式。联网引用、图片编辑、附件问答、Python 执行和文件下载由所选模型提供。
- 可置顶常用对话、搜索消息正文、引用回复追问或编辑最后一问。每个会话单独保存草稿。
- 长对话可[带摘要开启新对话](docs/design.md#摘要续聊)。即使原会话已满，仍能生成、核对和编辑摘要，保留原来的聊天记录。
- 可分别设置回答详略和语气，新对话沿用当时的偏好，思考深度可逐轮调整。
- Android 支持从系统分享菜单加入文字、图片或文档，支持聊天备份、语音输入、已合成朗读的离线重播和签名更新。

## 快速开始

先用本地模拟模型试用聊天界面。准备好 Git、Node.js 24.5 或更新的 24.x 版本以及 npm，然后运行以下命令。

```sh
git clone https://github.com/kuuhaku1314/KuroChat.git
cd KuroChat
npm ci
npm run dev
```

打开终端显示的地址，粘贴同一终端里的一次性配对码即可聊天。脚本会初始化本地数据库、启动网页和网关，整个流程无需 Cloudflare 账户或模型 Key。按 Ctrl+C 可关闭两个服务。浏览器预览的配对凭证保存在当前标签页。[默认预览地址](http://127.0.0.1:5179/)

构建本地 Android APK 需要 JDK 21 和 Android SDK 36。运行 `npm run android:debug`，连接模拟器或测试设备后按 [Android 开发说明](docs/android-local.md) 配置 ADB 转发并安装。

## 自托管

准备一个由 Cloudflare 托管的域名、开通 R2 的账户，以及 OpenAI 或 Gemini 的 API Key。自托管脚本按部署名准备云资源，并为网关与 Android 生成配套配置。首次部署、安装到手机的顺序见[自托管教程](docs/deployment.md)。

| 要做的事 | 从仓库根目录运行 |
| --- | --- |
| 查看云资源、配置生成和部署命令 | `npm run selfhost -- --help` |
| 构建并签名自己的 APK | `npm run android:release -- --help` · [首次签名与构建](docs/android-release.md) |
| 发布应用内更新 | `npm run android:publish -- --help` · [发布步骤](docs/android-release.md) |
| 给手机发码 | `npm run pair:production -- --models openai "手机 A"` · [设备管理](docs/devices.md) |
| 列出已配对设备 | `npm run devices:production -- list` |
| 启动本地网络自检 | `npm run dev:probe` · [本地与公网探针](docs/p0-network.md) |

## 仓库结构

| 目录 | 用途 |
| --- | --- |
| `apps/mobile` | React、Capacitor 和 Android 客户端 |
| `apps/gateway` | Cloudflare 网关、D1 建表 SQL 和模型适配 |
| `packages/protocol` | 客户端与网关共用的请求、事件和限额定义 |
| `apps/probe` | 独立的 HTTPS 和 SSE 网络自检 |
| `deploy/vercel` | 可选的 OpenAI 请求中转 |

## 开发文档

| 文档 | 内容 |
| --- | --- |
| [系统架构](docs/design.md) | 一轮聊天的请求流程、数据存放位置和断线补收 |
| [Gateway 联调](docs/gateway-local.md) | 启用模型、配对、附件和用量 |
| [Android 开发](docs/android-local.md) | 构建、覆盖安装、备份和测试 |
| [网络自检](docs/p0-network.md) | 检测 HTTPS、POST 和 SSE |
| [提示词和工具](docs/prompt-and-tools.md) | 模型提示、工具调用和上下文设计 |

```sh
npm run typecheck
npm test
npm run build
```

## 许可与维护

项目采用 [MIT 许可证](LICENSE)。第三方组件和素材详见[许可与来源](docs/notices.md)。暂不接收 Pull Request。
