# 构建和发布 Android 正式版

KuroChat 的包名为 `party.kuroneko.chat`。每套自托管部署用自己的密钥签名，用自己的网关提供 APK。下列命令在仓库根目录运行，适用于 Windows、macOS 和 Linux。

## 第一次准备

1. 安装 Node.js 24、JDK 21、Android SDK Platform 36 和 Build Tools 36。设置 `JAVA_HOME` 和 `ANDROID_HOME`，运行 `npm ci`。
2. 按[自托管部署指南](deployment.md#首次设置)生成配置并部署网关，确认已绑定安装包桶。执行 `selfhost setup --apply` 会创建 `apps/mobile/.env.production.local`。已有部署请核对其中的 `KUROCHAT_GATEWAY_URL`。手动部署时可从 `apps/mobile/.env.example` 复制并填写自己的 HTTPS 网关地址。
3. 在可以输入密码的终端运行下列命令。根据 keytool 提示输入并确认新密钥密码，备份密钥文件和密码。以后覆盖安装都要使用同一把密钥。

```sh
npm run android:release -- --init-key
```

密钥默认保存在用户主目录下的 `.kurochat/android-release.p12`，别名是 `kurochat`。已有发行密钥可在构建时传入 `--keystore 路径 --alias 别名`。自动化构建使用秘密环境变量 `KUROCHAT_KEYSTORE_PASSWORD`。若私钥的密码与密钥库不同，可以再设置 `KUROCHAT_KEY_PASSWORD`。

## 构建

Android 构建优先读取 `apps/mobile/version.local.json`。`selfhost setup --apply` 和 `selfhost init` 会为新部署创建这个文件，初始内容如下。

```json
{
  "versionName": "0.1.0",
  "versionCode": 1
}
```

`versionName` 是手机上显示的版本号，`versionCode` 是 Android 判断升级顺序的整数。下一次发版时修改本地文件，例如改为 `0.1.1` 和 `2`。直接从源码构建且没有本地版本文件时，Gradle 会读取仓库中的 `apps/mobile/version.json`。已有部署首次添加本地版本文件时，请沿用最近已发布 APK 的版本，并在下次更新时递增 `versionCode`。

设置好版本后运行以下命令。

```sh
npm run android:release -- --notes "改进聊天和文件下载"
```

构建脚本以正式配置同步 Capacitor，构建、对齐并签名 APK，再核对签名、包名、版本及包内网关地址。它从签名后的 APK 读取版本，生成以下两个文件。

| 构建产物 | 用途 |
| --- | --- |
| `dist/android/KuroChat-<versionName>.apk` | 首次安装或覆盖安装使用的签名包 |
| `dist/android/latest.json` | 更新清单，记录版本、APK 字节数、SHA-256 及可选更新说明 |

## 发布强制更新

确认网关的 `APP_RELEASES` 已绑定自己的私有 R2 桶，Wrangler 已通过登录或 `CLOUDFLARE_API_TOKEN` 获得该桶的读写权限。同一安装包桶内的多个版本应依次发布。

```sh
npm run android:publish
```

脚本默认读取 `apps/gateway/wrangler.production.json` 和 `dist/android`。发布前会校验 APK 签名、包内网关地址和前端内容安全策略。已有线上版本时，还会核对签名是否一致及新包的 `versionCode` 是否更高。APK 以 SHA-256 命名，上传并回读校验通过后，脚本才切换 `android/latest.json`。

切换后，脚本从公开网关检查下载响应的类型、长度和摘要。校验明确失败且清单仍指向本次发布时，脚本会尝试回滚。仅遇到网络中断时请先核对线上清单和实际下载，再决定是否重试。终端最后打印的下载链接可以用于首次安装。

旧版本 App 会在启动、回到前台或手动检查更新时获取清单。检测到更高版本后会进入强制更新页。Android 校验下载大小、摘要、包名、版本和签名，再打开系统安装界面。Android 8 及以上首次通过 KuroChat 更新时，需要在系统设置中允许该应用安装未知应用。Android 10 及以上会尝试在「下载」中保留安装包副本，更早的版本允许通过系统文件选择器保存副本。

发布命令会沿用终端的 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY`。上传中断后可用同一组产物重试。若提示清单已经变化，先核对当前线上版本。要暂时撤下更新，可从桶中移除 `android/latest.json`，下次成功检查时 App 会清除更新提示。已升级的设备需要用更高的 `versionCode` 接收修复。

## 自定义路径

```sh
npm run android:release -- --keystore "/path/to/release.p12" --alias kurochat --out "./dist/family"
npm run android:publish -- --dir "./dist/family" --config "./apps/gateway/wrangler.production.json"
```

使用 `npm run android:release -- --help` 或 `npm run android:publish -- --help` 查看参数。路径含空格时请用双引号包裹。
