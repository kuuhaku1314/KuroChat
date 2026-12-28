# Android 本地联调

调试版通过 ADB 访问开发机的网关，包名为 `party.kuroneko.chat.debug`，可以和正式版同时安装。只想在浏览器里调试界面时，可从仓库根目录执行 `npm ci` 和 `npm run dev`，按终端提示打开本地地址并配对。[快速开始](../README.md#快速开始)

## 启动本地网关

准备 Node.js 24、JDK 21、Android SDK Platform 36、Build Tools 36 和 Platform Tools。将 `JAVA_HOME` 指向 JDK，`ANDROID_HOME` 指向 SDK，并把 SDK 的 `platform-tools` 加入 `PATH`。

在仓库根目录安装依赖，初始化本地 D1，生成一次性配对码，然后启动网关。使用 `mock` 模型可以在本机收发聊天消息，无需供应商密钥。

```sh
npm ci
npm run db:init:local
npm run pair:local -- --models=mock "Android 调试设备"
npm run dev:gateway
```

## 安装并连接设备

启动 Android 模拟器，或用 USB 连接已开启 USB 调试的手机。在另一个终端进入仓库根目录，确认 `adb devices` 将目标设备列为 `device`，然后构建并安装 APK。

```sh
adb devices
npm run android:debug
adb reverse tcp:8788 tcp:8788
adb install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

打开调试版 KuroChat，输入终端中的配对码，选择「本地模拟」。调试版访问的是设备上的 `127.0.0.1:8788`，`adb reverse` 会把该端口转发到开发机的网关。重新连接 USB 后若访问失败，用 `adb reverse --list` 检查转发。连接多台设备时，在每条 `adb` 命令中用 `-s <设备序列号>` 选择目标。

要使用真实模型，在本地网关配置 OpenAI 或 Gemini 并重启网关。为新设备发码时将 `--models=mock` 换成 `--models=openai` 或 `--models=gemini`。已用模拟模型配对的设备，可以在设置中解除配对，再用新码连接。[网关联调与供应商配置](gateway-local.md)

## 会话、附件和断线恢复

Android 将会话、消息和设置保存在 SQLite 中，将图片和文档原件保存在应用私有目录中。设备凭证由 Android Keystore 中的密钥加密。新会话在首条消息保存时固定模型和自定义指令，后续各轮可以调整思考深度。[系统架构](design.md)

发送后，聊天页会把本次提问和回复开头放在屏幕上方。长回复超出一屏时可以按自己的速度往下读。点底部的向下箭头会跳到最新内容并跟随输出，手动上滑查看前文就会停止跟随。

对于支持补收的请求，断网或关闭 App 后，重新打开同一台设备上的 App 会按原请求编号取回回复。网关暂存回复 7 天。手动点「停止」会取消生成。使用 Google 原生或共享搜索的联网回复只在当前打开的会话中展示。[断线续传](gateway-local.md#断线续传)

## 保存文件与备份

本机图片可长按缩略图保存，也可在预览中点「保存」。助手导出的文件可从消息里的文件卡片保存，网关保留文件 7 天。这些操作会打开 Android 的系统文件选择器。

从「设置 → 聊天记录备份」选择「导出备份文件」，可将聊天、引用、图片、上传的文档和自定义指令打包为 ZIP。附件原件缺失时，可选「仅导出文字」保存对话正文、引用和回答偏好。如果配对已失效，配对页仍提供「导出本机聊天记录」入口。助手导出的文件需在到期前从文件卡片单独保存。

备份 ZIP 未加密，请保存在私密位置。换机后，用新的配对码连接网关，在「聊天记录备份」中点「选择备份文件」。预览会显示将新增的对话和消息数，以及按会话编号跳过的已有对话数。点「确认导入」即可恢复。本机回答偏好为空时，也会恢复备份中的全局回答指令。未发送的草稿和已合成的朗读仅保存在原设备。

侧栏的搜索框可查本机对话标题和消息正文。正文结果附带匹配文字附近的摘录，最多列出最近 30 条。点一条结果即可跳到那条消息。

## 运行原生测试

构建调试版并连接设备后，在 `apps/mobile/android` 下运行 Gradle Wrapper。测试覆盖聊天备份、文件保存、系统分享接收、原生存储和更新包校验。

```sh
./gradlew :app:connectedDebugAndroidTest
```

Windows PowerShell 使用 `.\gradlew.bat :app:connectedDebugAndroidTest`。测试应用内更新需要已签名的正式版，发行配置和命令见 [Android 签名与发布](android-release.md)。
