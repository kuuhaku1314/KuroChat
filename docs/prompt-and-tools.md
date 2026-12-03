# 助手提示词与工具

KuroChat 在网关组装模型请求。聊天提示词约定回答语言、格式、如何引用来源，以及如何处理工具失败。模型可使用的工具取决于所选模型、管理员开启的能力和本轮请求。Android 通过网关下发的配置展示可用选项。[网关配置](gateway-local.md#从服务端管理模型目录)

## 提示词和用户偏好

聊天提示词的正文集中在 `assistant-prompt.ts`。基础部分要求助手跟随用户语言、区分事实与推测，并将网页、附件和工具返回值作为待处理的数据。网关根据当前能力追加搜索、生成图片、编辑图片或执行 Python 的说明，使工具名称与模型能调用的函数相符。[聊天提示词](../apps/gateway/src/assistant-prompt.ts)

用户可以在设置中填写角色、语气、详略或排版偏好，例如「请用中文回答，技术名词保留英文」。App 创建会话时保存当时的自定义指令，之后修改设置会用于新会话。本轮的明确要求优先于已保存的偏好。自定义指令以用户内容发送，设备鉴权、工具权限和配额由网关校验。[会话组装](../apps/mobile/src/use-chat.ts) · [请求校验](../packages/protocol/src/index.ts)

会话标题与语音朗读使用独立提示词。首轮标题接口只接收首轮问题和可选的回答摘录，每段最多 600 个字符。同一设备的同一会话最多受理一次。OpenAI 使用 Luna，Gemini 使用所选模型。朗读提示词控制发音和语速，原回复文字作为待朗读的输入。[标题生成](../apps/gateway/src/title.ts) · [语音合成](../apps/gateway/src/openai-voice.ts)

## 一轮对话怎样送到模型

1. App 按时间顺序读取已完成的用户和助手消息，把本轮问题放在末尾。之前上传的文件保留在对应用户消息的位置。中断且仍待补收的回复会先尝试恢复。普通追问跳过未完成的问答，用户主动点「接着写」才会带上最后一轮可续写的片段。[上下文构建](../apps/mobile/src/chat-model.ts)
2. 网关检查设备授权、上下文长度和附件归属，然后组装供应商请求。OpenAI Responses 的第一条输入是应用的 `developer` 指令，随后是用户偏好和对话。Gemini 聊天使用 `streamGenerateContent` 的 `systemInstruction` 和 `contents`，偏好放在首条用户消息中。[OpenAI 适配器](../apps/gateway/src/openai.ts) · [Gemini 适配器](../apps/gateway/src/gemini.ts)
3. 模型请求工具时，网关根据工具名称、参数、能力和剩余额度决定是否执行。需要模型继续回答时，适配器把这一轮原始调用与结果配对后继续请求，保留该供应商在本轮返回的签名或推理项。App 接收 KuroChat 的状态、正文、图片和完成事件。[事件定义](../packages/protocol/src/index.ts)

会话首条消息发送后，模型保持固定，推理档位仍可调整。OpenAI 适配器保留模型的基础档位，在发生变化的用户轮次前插入 `configuration_update`，后续重放历史时保持其位置。相同的工具定义、偏好和历史顺序有助于复用前缀。更换工具集或重传到期附件可能缩短可复用的前缀。[OpenAI 请求组装](../apps/gateway/src/openai.ts)

`done.usage.cachedInputTokens` 表示已计入输入的缓存命中量，`cacheWriteInputTokens` 表示供应商报告的缓存写入量。一次回复可能因调用工具而产生多次模型请求。网关分别汇总这两项，某项缺少完整数据时便省略该字段。消息详情中的「未提供」表示无法确定命中量，`0` 表示已确认零命中。[多次请求的用量汇总](../apps/gateway/src/provider.ts)

## 时间和计算

| 请求示例 | 处理方式 |
| --- | --- |
| 「东京现在几点？」 | `get_current_time` 使用服务端时钟和指定的 IANA 时区。未指定时采用有效的设备时区，缺失时返回 UTC 并标明来源。 |
| 「三件单价 1299 元的商品打八五折，共多少？」 | `calculate` 支持十进制、括号、四则运算和有界整数幂。结果以字符串返回，需要舍入时附精度标记。 |
| 「运行冒泡排序，再告诉我这组数字的顺序」 | 支持代码执行的模型可调用 `request_python` 实际运行。只问算法原理或示例代码时，可以直接给出说明。 |

时间和计算由网关执行。Python 在供应商的代码执行环境中运行。检查计算路径时可用 `0.1 + 0.2` 验证十进制结果，用 `1 / 3` 检查舍入标记。[时间与计算工具](../apps/gateway/src/assistant-tools.ts) · [计算器实现](../apps/gateway/src/calculator.ts)

## 搜索与图像

启用联网后，模型按问题决定是否需要查证。OpenAI 使用原生 Web Search，Gemini 使用 Google Search Grounding。OpenAI 的链接来自上游引用和检索到的来源。Gemini 返回的搜索来源与搜索建议在本次打开的会话中一起显示。[搜索开关](gateway-local.md#选择联网搜索供应商)

回复末尾的「参考来源」按首次出现的顺序列出网址并编号。正文中有明确引用位置的短语或来源链接可直接点开，普通 Markdown 链接也可正常使用。[OpenAI 联网搜索引用要求](https://developers.openai.com/api/docs/guides/tools-web-search#output-and-citations)

同一张网页图片可以经历查找、解读和编辑三个步骤。以下是支持相应能力的 OpenAI 会话中的实际用法。

| 用户请求 | 模型获得的输入与结果 |
| --- | --- |
| 「找两张黑猫的照片」 | 搜索已有图片，App 按结果顺序展示最多三张卡片及来源。 |
| 「看看第二张，猫在哪儿？」 | 模型通过 `inspect_web_images` 选取最近一组结果中的第 2 张，读取像素。原图读取失败时可尝试该结果的缩略图。 |
| 「把第二张里的猫改成搞怪的表情」 | `edit_web_image` 选定第 2 张，网关把原图链接和编辑描述交给图像编辑接口。App 将两者随回复保存。 |
| 点「重新生成」 | 有编辑来源的回复会直接复用原图链接和编辑描述，再请求一次编辑。原图不可用时保留上次的成品。 |
| 点成品上的「继续编辑」 | 把这次生成的图片作为下一轮的参考，用户可提出新的修改要求。 |

新建图片使用 `generate_image`，编辑本机上传的图片或前面的成品使用 `edit_image`。模型只有在用户要求生成或修改图片时才应调用这些工具。运行前仍要检查来源和设备图片额度。[网页图片解读](../apps/gateway/src/openai-web-image-inspection.ts) · [图片编辑与网关请求](../apps/gateway/src/chat.ts)

## 文件问答与再次导出

问「这份 CSV 的第二行写了什么」时，模型可使用上传文件的引用作答。要求「删掉第二条记录并给我新版 CSV」时，则需要读取原文件、执行处理并生成一份新的下载文件。用户继续处理先前的导出物时，App 提供最近的产物编号，网关按当前设备和会话核对编号与有效期。下载卡片中的文件在 7 天内可取回，过期后可以重新上传本地副本。[文件问答与上下文上限](gateway-local.md#文件问答与上下文上限) · [产物读取和保存](../apps/gateway/src/artifacts.ts)

## 在本地验证

仓库根目录可直接运行以下回归测试。测试使用固定的模型响应，检查发给供应商的请求、函数调用结果、网页图片编号和上下文重建，全程使用模拟上游。

```sh
node --test tests/assistant-tools.test.mjs tests/mobile-context.test.mjs tests/openai.test.mjs tests/gemini.test.mjs tests/web-image-edit-retry.test.mjs
```
