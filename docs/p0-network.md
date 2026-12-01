# 网络自检

`apps/probe` 是独立的网络诊断 Worker。可以用它测试设备到 Worker 的 HTTPS 连接、含中文的 POST 数据是否完整，以及服务器发送事件（SSE）能否逐条到达。探针使用固定样本，运行时无需配对聊天设备或配置模型密钥。

## 本地运行

在仓库根目录运行以下命令，然后打开[本地自检页面](http://127.0.0.1:8787/)。

```sh
npm ci
npm run dev:probe
```

也可以在另一个终端运行命令行测试。最后一个参数是时长，可选 `120` 或 `300` 秒。命令输出 JSON 报告。

```sh
npm run check:probe -- http://127.0.0.1:8787 120
```

## 部署公网探针

先用 `npx wrangler login` 登录管理探针域名的 Cloudflare 账户。

1. 在 `apps/probe` 中将 `wrangler.p0.example.jsonc` 复制为 `wrangler.p0.jsonc`，把 `env.p0.routes` 中的示例主机名改为探针专用子域。
2. 在仓库根目录运行以下两条命令。第一条部署探针，第二条会提示输入自选的 `PROBE_ACCESS_TOKEN`。口令由 32 至 128 个 ASCII 字母、数字、下划线或连字符组成。

```sh
npm run deploy:probe
npm exec --workspace @kuroneko/probe -- wrangler secret put PROBE_ACCESS_TOKEN --config wrangler.p0.jsonc --env p0
```

在手机浏览器打开探针子域，粘贴口令，选择网络类型和测试时长，点「开始自检」。网页和 `/health` 可直接访问，公网 POST 和 SSE 测试会验证口令。命令行测试从环境变量 `KURONEKO_PROBE_TOKEN` 读取同一个口令。

```sh
npm run check:probe -- https://probe.example.com 300
```

## 阅读报告

完整的 2 分钟测试应按序收到 120 个 `tick` 事件和最后的 `done`，5 分钟测试应收到 300 个 `tick` 和 `done`。测试期间让页面保持在前台。完成后点「导出 JSON」，可比较同一设备在 Wi-Fi 和移动数据下的结果。

| 字段 | 用途 |
| --- | --- |
| `stage`、`message` | 测试失败时，查看停在健康检查、POST 校验还是 SSE 接收 |
| `stream.firstEventMs` | 从发起 SSE 请求到第一个 `tick` 抵达的时间，包含探针等待第一秒的时间 |
| `stream.count`、`stream.expected` | 已收到的事件数和本轮预期数 |
| `stream.intervalsMs`、`stream.sourceIntervalsMs` | 对照客户端接收间隔和服务端发送间隔。若服务端每秒发送、客户端长时间停顿后集中收到多个事件，传输链路可能存在缓冲 |

收到 `PROBE_UNAUTHORIZED` 时核对口令。收到 `PROBE_DISABLED` 时检查 Worker 的 `p0` 环境是否已配置符合格式要求的 `PROBE_ACCESS_TOKEN`。
