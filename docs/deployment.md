# 自托管部署

KuroChat 在 Cloudflare 上运行一个网关 Worker。它用 D1 管理设备和用量，用 Durable Object 暂存可补收的回复。两个私有 R2 桶分别保存聊天导出的文件和 Android 安装包。以下命令均在仓库根目录运行。

## 准备环境

安装 Node.js 24.5 或更高的 24.x 版本和 npm。准备模型供应商的 API Key，在 Cloudflare 账户开通 R2，并从已激活的域名中选一个空闲子域供网关使用。

```sh
npm ci
npx wrangler login
npx wrangler whoami
```

若能访问多个 Cloudflare 账户，在运行部署和设备管理命令的终端设置 `CLOUDFLARE_ACCOUNT_ID`。下面以 `my-kurochat` 为部署名，以 `chat.example.org` 为网关域名。请将两者替换为自己的值。

## 首次设置

以下示例启用 Gemini。要启用 OpenAI，将 `--provider gemini` 换为 `--provider openai`。两家都启用时使用 `--provider both`。省略 `--apply` 可以先预览。

只启用一家时，网页阅读、语音转写和朗读默认使用该供应商。两家都启用时，脚本使用 Google 阅读网页，使用 OpenAI 转写和朗读。可在网关中分别调整[网页阅读](gateway-local.md#选择网页阅读供应商)和[语音设置](gateway-local.md#语音输入与朗读)。

脚本会为启用的供应商打开相应的图片与代码执行开关。跨供应商使用工具时，请同时配置工具供应商的密钥和设备权限。部署前会检查所选服务需要的密钥。

```sh
npm run selfhost -- setup --name my-kurochat --domain chat.example.org --provider gemini --apply
```

脚本创建或复用以部署名命名的 D1 数据库及两个 R2 桶。它为新建的 `my-kurochat-artifacts` 桶设置 7 天过期规则，供导出的文件使用。复用已有桶时，脚本会检查这项规则。规则缺失时，请先确认桶中只有临时文件，再按提示配置过期时间。`my-kurochat-releases` 单独存放 APK 与更新清单。[R2 生命周期规则](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

脚本在本机生成以下文件，均已列入 Git 忽略规则。

| 文件 | 用途 |
| --- | --- |
| `apps/gateway/wrangler.production.json` | Worker 名称、云资源绑定、API 域名和模型开关 |
| `apps/gateway/.dev.vars.production` | 本次启用的供应商密钥 |
| `apps/mobile/.env.production.local` | 构建 Android 时使用的 HTTPS 网关地址 |
| `apps/mobile/version.local.json` | 本次部署的 Android 版本，初始显示版本为 `0.1.0`，版本代码为 `1` |

打开 `apps/gateway/.dev.vars.production`，填写脚本生成的 `GEMINI_API_KEY`、`OPENAI_API_KEY` 或两者。仅启用 Gemini 时，脚本选择 Gemini 原生搜索。启用 OpenAI 时，脚本默认选择 OpenAI 搜索。搜索供应商与各模型的能力开关可在 Worker 配置中调整。[模型和搜索配置](gateway-local.md#选择联网搜索供应商)

## 初始化和部署

第一条命令打印目标数据库、Worker 名称及域名。核对后执行第二条，初始化远程 D1，随后发布 Worker 和密钥。Wrangler 会记录已应用的建表 SQL，后续发布可重复执行这一步。

```sh
npm run selfhost -- deploy
npm run selfhost -- deploy --apply
```

默认配置使用 Cloudflare 自定义域名，部署时由平台建立 DNS 记录并签发证书。在浏览器访问自己网关的 `/health`，应得到含 `"ok": true` 的 JSON。直接访问 `/v1/config` 应返回 HTTP 401 和 `DEVICE_UNAUTHORIZED`，配对后 App 才能读取模型列表。[Cloudflare 自定义域名](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

## 配对和安装

1. 用部署时启用的供应商为每台设备发放一次性配对码。码自签发起 24 小时有效。[发码和撤销设备](devices.md)
2. 使用自己的网关地址和发行密钥构建 APK，在手机上安装并输入配对码。要提供应用内更新，用同一签名构建更高 `versionCode` 的 APK，再发布到安装包桶。[Android 签名与更新](android-release.md)

## 已有资源与可选部署方式

**复用资源或恢复设置。** 已有完整本机配置时，编辑配置后执行「初始化和部署」即可。`setup` 遇到同名本机文件会退出。云端资源创建报错时，脚本会清理本次预留的本机文件。解决报错并重跑后会复用已建资源。若同名文件桶缺少过期规则，请先确认该桶专用于聊天导出文件，再按错误信息中的命令添加规则。

如需分开准备资源和本机配置，先执行 `resources`，再用它打印的 D1 UUID 替换 `init` 中的示例值。

```sh
npm run selfhost -- resources --name my-kurochat --apply
npm run selfhost -- init --name my-kurochat --domain chat.example.org --provider gemini --database-id 11111111-2222-4333-8444-555555555555
```

**共用网站域名。** 可以把已有网站的 `/v1/*` 转给 Worker。该主机需有启用 Cloudflare 代理的 DNS 记录。在生产配置的 `routes` 中指定路径模式和 Zone，例如 `[{ "pattern": "chat.example.org/v1/*", "zone_name": "example.org" }]`。这种部署可用 `/v1/config` 验证网关。使用 `workers.dev` 域名时，启用 `workers_dev`、移除 `routes`，同时将移动端的网关地址指向分配的域名。[Worker 路由](https://developers.cloudflare.com/workers/configuration/routing/routes/)

**Vercel 中转。** 需要中转 OpenAI 请求时，将 `deploy/vercel` 作为 Vercel 项目根目录，按该目录的 `.env.example` 配置服务端变量。在 Worker 的 `vars` 填写中转地址，并在网关和中转端配置相同的服务令牌。[Vercel 转发说明](gateway-local.md#vercel-openai-转发)

**Web 静态站点。** 若网页与 API 共用域名，可在同源转发好 `/v1/*` 后发布 `apps/mobile/dist`。构建时，从没有配置 Android 网关地址的检出目录运行 `npm run build --workspace @kuroneko/mobile`，前端会从当前域名发起请求。
