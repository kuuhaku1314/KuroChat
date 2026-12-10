# 第三方声明与素材说明

KuroChat 的源代码和项目自有素材沿用仓库的 [MIT 许可证](../LICENSE)。第三方软件和字体保留各自的版权和许可证。

| 随包内容 | 来源和许可证记录 |
| --- | --- |
| 网页组件，包括 React、Lucide 图标和 KaTeX 公式渲染 | Vite 每次构建按实际打包的模块收集许可证，输出到 `apps/mobile/dist/THIRD_PARTY_NOTICES.txt`。Lucide 的声明同时包含源自 Feather 的图标。 |
| KaTeX 数学字体 | 字体版权、保留字体名称和许可条款见 [KaTeX 字体声明](../apps/mobile/public/licenses/KaTeX-Fonts.txt)。 |
| Android 原生依赖 | 随包提供 Capacitor 插件、Ionic 文件系统、Apache Cordova 和 Android 运行时组件的声明。[Android 依赖声明](../apps/mobile/public/licenses/Android.txt) |
| 黑猫图标 | 为 KuroChat 制作的项目图标，Android 启动图和应用内黑猫共用该形象。 |
| 离线音色试听 | OpenAI GPT-Realtime-2.1-mini 和 Gemini Flash-Lite TTS 分别合成了四段中文试听。应用根据当前朗读服务播放本地样本。[试听文件](../apps/mobile/public/voice-previews/) |

可以将 APK 作为 ZIP 打开，在 `assets/public/THIRD_PARTY_NOTICES.txt` 查看网页依赖声明，在 `assets/public/licenses/` 查看项目许可证、Android 依赖和字体声明。对应的 Web 构建产物位于 `apps/mobile/dist/`。
