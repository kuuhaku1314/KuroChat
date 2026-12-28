# 设备配对与撤销

一台设备使用一个配对码。App 首次配对时用它换取独立的设备凭证。配对码自签发起 24 小时内可兑换一次，已配对设备之后凭设备凭证使用网关。以下命令均在仓库根目录运行。

## 为正式安装发码

先完成[自托管部署](deployment.md)。生产命令使用 `apps/gateway/wrangler.production.json` 中绑定的远程 D1。为每台设备提供一个显示名，并指定允许使用的供应商。

```sh
npm run pair:production -- --models openai,gemini "测试平板" "测试手机"
```

仅启用一家供应商时，填写 `--models openai` 或 `--models gemini`。省略此选项时默认授权 OpenAI。每次可以为 1 至 20 台设备发码。脚本在运行命令的目录新建带时间戳的文本文件，终端打印路径。文件中各设备名称下方即对应的配对码。

用 `--output <新文件路径>` 可以指定保存位置。建议选择仓库外的私有目录。仓库内的自定义路径必须被 Git 忽略，脚本不会覆盖已有文件。发码后请妥善保管并及时删除明文副本。

## 查看设备

```sh
npm run devices:production -- list
```

列表显示设备 ID、显示名和状态。用户可在 App 设置里修改显示名，多个设备也可同名。撤销凭证时使用列表中的完整 ID。

## 撤销设备

手机丢失或更换设备时，将示例 ID 替换为要撤销的设备 ID。撤销后，该凭证发起的下一次鉴权请求会被拒绝。

```sh
npm run devices:production -- revoke 00112233-4455-4677-8899-aabbccddeeff
```

可再次运行 `list` 检查状态是否为 `revoked`。需要恢复访问时，为设备签发新配对码并重新配对。

## 本地开发

`npm run dev` 会准备本机 D1、启动模拟聊天并在终端打印配对码。浏览器预览将凭证保存在当前标签页的 `sessionStorage`，刷新该标签页后可以继续使用。也可用以下命令为已初始化的本机 D1 单独发码和管理设备。

```sh
npm run pair:local -- --models=mock "本地测试机"
npm run devices:local -- list
npm run devices:local -- revoke 00112233-4455-4677-8899-aabbccddeeff
```

单独运行这些命令前，可用 `npm run db:init:local` 初始化本机数据库。执行最后一条命令时，用本机列表中的目标设备 ID 替换示例值。
