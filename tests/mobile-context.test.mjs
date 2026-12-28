import assert from "node:assert/strict";
import test from "node:test";
import { buildContext, ContextLimitError, createId, recentArtifactReferences, replySnapshot, retainedReply, wasCompletedReply } from "../apps/mobile/src/chat-model.ts";
import { chatRequestSchema, googleSearchTurnNote, maxGoogleSearchHistoryBytes } from "@kuroneko/protocol";
import { attachmentContextUnits, defaultTextContextUnits, messageContextUnits } from "@kuroneko/protocol/context-budget";
import { maxDocumentTokens } from "@kuroneko/protocol/documents";

const message = (role, text, status = "completed") => ({ role, text, status, id: createId(), error: null, createdAt: 1 });
const turn = (text, answer, status = "completed") => [message("user", text), message("assistant", answer, status)];

test("仅带附件的旧问题也有可通过网关校验的文字", () => {
  const picture = turn(" ", "图里有只猫。");
  picture[0].image = { id: createId() };
  const file = turn("", "报告有三页。");
  file[0].document = { id: createId(), inputTokens: 30 };
  const { messages } = buildContext([...picture, ...file], "继续", { vision: true, files: true, maxInputBytes: defaultTextContextUnits });
  assert.equal(messages[0].parts[0].text, "请描述这张图片。");
  assert.equal(messages[2].parts[0].text, "请概括这份文件的主要内容。");
  chatRequestSchema.parse({ requestId: createId(), conversationId: createId(), modelKey: "openai", messages });
});

test("同一轮搜索在当前会话、重开、重试失败和关闭联网时都保留原问题与相同的前缀", () => {
  const model = { maxInputBytes: defaultTextContextUnits, liveSearch: true, files: true };
  const [user, reply] = turn("这份名单里排名前三的是谁？", "第一项、第二项、第三项");
  user.document = { id: "file", inputTokens: 20 };
  user.reasoningEffort = "medium";
  Object.assign(reply, { googleSearch: true, searchSuggestionsHtml: "<div>搜索建议</div>", citations: [{ url: "https://example.org" }] });
  const saved = replySnapshot(reply);
  assert.equal(wasCompletedReply(saved), true);
  assert.ok(!JSON.stringify(saved).includes("第二项") && !saved.citations && !saved.searchSuggestionsHtml);
  const follow = "我问的是目前的。";
  const expected = [user.text, googleSearchTurnNote(1), follow];
  for (const [answer, searchMode, available] of [
    [reply, "auto", true], [reply, "off", false], [saved, "auto", false],
    [retainedReply(saved, message("assistant", "", "failed"), "重试失败"), "auto", false],
  ]) {
    const result = buildContext([user, answer], follow, model, { searchMode });
    assert.deepEqual(result.messages.map(m => m.parts[0].text), expected);
    assert.equal(result.messages[0].reasoningEffort, "medium");
    assert.deepEqual(result.attachments, [{ index: 0, messageId: user.id, document: user.document }]);
    assert.deepEqual(result.googleSearchHistory, available ? [{ turn: 1, answer: reply.text }] : undefined);
    const next = buildContext([user, answer, ...turn(follow, "好")], "我问你的第一句话是什么？", model, { searchMode });
    assert.deepEqual(next.messages.slice(0, result.messages.length), result.messages);
  }
  const partial = { ...reply, status: "interrupted", searchSuggestionsHtml: undefined };
  assert.equal(replySnapshot(partial).text, "");
  const continued = buildContext([user, partial], "继续", model, { searchMode: "auto", continueIncomplete: true });
  assert.equal(continued.messages[1].parts[0].text, googleSearchTurnNote(1));
  assert.equal(continued.googleSearchHistory, undefined);
  assert.deepEqual(buildContext(turn("无文字的一问", ""), follow, model).messages.map(m => m.parts[0].text),
    ["无文字的一问", "（这次回复没有可显示的文字。）", follow]);
});

test("联网历史按已发出的轮次编号并限制字节数，普通聊天和重试不携带结果正文", () => {
  const model = { maxInputBytes: defaultTextContextUnits, liveSearch: true };
  const turns = Array.from({ length: 6 }, (_, i) => {
    const [user, reply] = turn("搜索 " + i, String(i).repeat(64));
    return [user, { ...reply, searchSuggestionsHtml: "<div>source</div>" }];
  });
  const history = [...turn("失败的问题", "", "failed"), ...turns.flat()];
  const build = options => buildContext(history, "第二项呢？", model, { searchMode: "auto", ...options });
  let context = build();
  assert.deepEqual(context.googleSearchHistory.map(item => item.turn), [3, 4, 5, 6]);
  const body = { requestId: createId(), conversationId: createId(), modelKey: "openai-terra",
    searchMode: "auto", messages: context.messages, googleSearchHistory: context.googleSearchHistory };
  assert.ok(chatRequestSchema.safeParse(body).success);
  for (const changes of [{ searchMode: "off" }, { imageMode: "retry" }, { messages: body.messages.slice(-1) },
    { googleSearchHistory: [body.googleSearchHistory[0], body.googleSearchHistory[0]] },
    { googleSearchHistory: [{ turn: 1, answer: "字".repeat(Math.ceil(maxGoogleSearchHistoryBytes / 3) + 1) }] }]) {
    assert.ok(!chatRequestSchema.safeParse({ ...body, ...changes }).success);
  }
  assert.equal(build({ retryImage: true }).googleSearchHistory, undefined);
  assert.equal(buildContext(history, "继续", { ...model, liveSearch: false }, { searchMode: "auto" }).googleSearchHistory, undefined);
  turns[5][1].text = "字".repeat(maxGoogleSearchHistoryBytes / 3);
  context = build();
  assert.deepEqual(context.googleSearchHistory, [{ turn: 6, answer: turns[5][1].text }]);
  turns[5][1].text += "字";
  assert.deepEqual(build().googleSearchHistory.map(item => item.turn), [2, 3, 4, 5]);
  assert.deepEqual(build().messages, context.messages);
});

test("Gemini 保留最近的过期导出引用，其他模型只发送仍有效的文件", () => {
  const history = Array.from({ length: 6 }, (_, i) => ({
    ...message("assistant", "已生成文件。"), artifacts: [{ id: String(i), expiresAt: i % 2 === 0 ? 90 : 120 }],
  }));
  history.push({ ...message("assistant", "", "failed"), artifacts: [{ id: "failed", expiresAt: 120 }] });
  assert.deepEqual(recentArtifactReferences(history, "gemini-3-1-flash-lite", 100), ["2", "3", "4", "5"]);
  assert.deepEqual(recentArtifactReferences(history, "openai-terra", 100), ["1", "3", "5"]);
});

test("暂存到期的半条回复不进入正常上下文，主动续写会带上最后的片段", () => {
  const complete = turn("第一问", "完整回答");
  const partial = turn("第二问", "上半段", "interrupted");
  const model = { maxInputBytes: 500 };
  const baseline = buildContext(complete, "下一问", model);
  assert.deepEqual(buildContext([...complete, ...partial], "下一问", model).messages, baseline.messages);
  assert.deepEqual(buildContext([...complete, ...partial], "请继续", model, { continueIncomplete: true })
    .messages.map(({ parts }) => parts[0].text), ["第一问", "完整回答", "第二问", "上半段", "请继续"]);
  partial[1].resumeRequestId = createId();
  assert.deepEqual(buildContext([...complete, ...partial], "下一问", model, { continueIncomplete: true }).messages, baseline.messages);
});

test("多次接着写及其重试保留已采用的原问题、半段回复和附件位置", () => {
  const model = { maxInputBytes: defaultTextContextUnits, vision: true };
  const original = turn("图上说了哪三点？", "第一点", "interrupted");
  original[0].image = { id: "source" };
  const first = turn("接着写", "第二点", "stopped");
  first[1].details = { continued: true };
  const second = turn("接着写", "第三点");
  second[1].details = { continued: true };
  const retry = buildContext([...original, ...first], "接着写", model, { continueIncomplete: true });
  const next = buildContext([...original, ...first, ...second], "上面哪一点最重要？", model);
  assert.deepEqual(next.messages.slice(0, -2), retry.messages);
  assert.deepEqual(next.messages.map(m => m.parts[0].text), [
    "图上说了哪三点？", "第一点", "接着写", "第二点", "接着写", "第三点", "上面哪一点最重要？",
  ]);
  assert.deepEqual(next.attachments, [{ image: original[0].image, index: 0, messageId: original[0].id }]);
  assert.deepEqual(buildContext([...original, ...first], "换个话题", model).messages,
    buildContext([], "换个话题", model).messages);
  assert.throws(() => buildContext([...original, ...first, ...second], "下一问", { ...model, maxInputBytes: 110 }), ContextLimitError);
});

test("编辑只使用实际纳入历史的图片，跳过生成失败或仍待补收的图片轮次", () => {
  const model = { maxInputBytes: defaultTextContextUnits, vision: true };
  const successful = turn("生成图片", "完成");
  successful[1].image = { id: "generated" };
  successful[1].imageGeneration = true;
  const failed = turn("换个颜色", "部分回复", "failed");
  failed[0].image = { id: "excluded" };
  const history = [...successful, ...failed];
  assert.equal(buildContext(failed, "编辑上图", model).editReference, undefined);
  assert.equal(buildContext(history, "编辑上图", model).editReference.id, "generated");
  const current = { id: "current" };
  assert.equal(buildContext(history, "编辑这张", model, { image: current }).editReference, current);
  assert.equal(buildContext(history, "接着写", model, { continueIncomplete: true }).editReference.id, "excluded");
  failed[1].resumeRequestId = createId();
  assert.equal(buildContext(history, "接着写", model, { continueIncomplete: true }).editReference.id, "generated");
});

test("生图对话保留文字上下文，并把图片留在本机历史", () => {
  const generated = turn("画一只戴黄帽的黑猫", "");
  Object.assign(generated[1], { status: "completed", imageGeneration: true, image: { id: "generated" } });
  const context = buildContext(generated, "用同样风格再生成一张", { maxInputBytes: 500, vision: true });
  assert.deepEqual(context.messages.map(({ parts }) => parts[0].text), [
    "画一只戴黄帽的黑猫", "已生成图片。", "用同样风格再生成一张",
  ]);
  assert.deepEqual(context.attachments, []);
});

test("上下文超限时阻止发送，不裁去前缀后偷偷发送", () => {
  const history = [...turn("更早的问题", "更早的回答"), ...turn("最近", "回复")];
  assert.throws(() => buildContext(history, "继续", { maxInputBytes: 93 }), ContextLimitError);
  assert.throws(() => buildContext([], "超长消息", { maxInputBytes: 5 }), ContextLimitError);
});

test("长文续写在文字预算边界完整保留历史，超出一个字节时阻止发送", () => {
  const model = { maxInputBytes: defaultTextContextUnits };
  const first = "请开始写作";
  const next = "继续写";
  const bytes = defaultTextContextUnits - 3 * messageContextUnits - Buffer.byteLength(first + next);
  const history = turn(first, "a".repeat(bytes));
  history[1].finishReason = "length";
  const options = { continueIncomplete: true };
  const context = buildContext(history, next, model, options);
  assert.equal(context.inputUnits, defaultTextContextUnits);
  assert.deepEqual(context.messages.map(m => m.parts[0].text), [first, history[1].text, next]);
  assert.ok(chatRequestSchema.safeParse({ requestId: createId(), conversationId: createId(), modelKey: "openai-terra",
    messages: context.messages }).success);
  assert.throws(() => buildContext(history, next + "!", model, options), ContextLimitError);
});

test("预算范围内超过 24 轮也保留全部原序消息和请求前缀", () => {
  const model = { maxInputBytes: defaultTextContextUnits };
  const history = Array.from({ length: 30 }, (_, i) => turn(`问题 ${i}`, `回复 ${i}`)).flat();
  const first = buildContext(history, "继续", model);
  assert.equal(first.messages.length, 61);
  const next = buildContext([...history, ...turn("继续", "好")], "再补充", model);
  assert.deepEqual(next.messages.slice(0, first.messages.length), first.messages);
});

test("继续发图时保留历史图片的位置，文字模型仍保留文字", () => {
  const older = turn("旧图", "旧图回复");
  const latest = turn("最近的图", "最近的回复");
  older[0].image = { id: "old" };
  latest[0].image = { id: "latest" };
  const history = [...older, ...latest, ...turn("补充", "好的")];
  const vision = { maxInputBytes: defaultTextContextUnits, vision: true };
  const followUp = buildContext(history, "请继续分析图片", vision);
  assert.deepEqual(followUp.attachments, [
    { image: older[0].image, index: 0, messageId: older[0].id },
    { image: latest[0].image, index: 2, messageId: latest[0].id },
  ]);
  assert.equal(followUp.omittedImages, false);
  const newImage = { id: "new" };
  assert.deepEqual(buildContext(history, "这张呢", vision, { image: newImage }).attachments, [
    ...followUp.attachments, { image: newImage, index: 6, messageId: undefined },
  ]);
  const third = turn("第三张", "第三张的回复");
  third[0].image = newImage;
  assert.throws(() => buildContext([...history, ...third], "第四张", vision, { image: { id: "fourth" } }), ContextLimitError);
  const textOnly = buildContext(history, "总结一下", { ...vision, vision: false });
  assert.deepEqual(textOnly.attachments, []);
  assert.equal(textOnly.omittedImages, true);
  assert.deepEqual(textOnly.messages.map(({ parts }) => parts[0].text),
    ["旧图", "旧图回复", "最近的图", "最近的回复", "补充", "好的", "总结一下"]);
});

test("可以比较两个文件，原位置保持不变，合计超预算时停止发送", () => {
  const prior = turn("前面的提问", "前一轮回复");
  const withFile = turn("文件里的标题", "报告标题");
  const file = { id: "first", inputTokens: maxDocumentTokens };
  const second = { id: "second", inputTokens: maxDocumentTokens };
  withFile[0].document = file;
  const model = { maxInputBytes: defaultTextContextUnits, files: true };
  const first = buildContext(prior, "文件里的标题", model, { document: file });
  const followUp = buildContext([...prior, ...withFile], "比较两份文件", model, { document: second });
  assert.deepEqual(followUp.messages.slice(0, first.messages.length), first.messages);
  assert.deepEqual(followUp.attachments, [
    { index: 2, document: file, messageId: withFile[0].id },
    { index: 4, document: second, messageId: undefined },
  ]);
  assert.equal(followUp.textLimit, attachmentContextUnits - 2 * maxDocumentTokens);
  const room = followUp.textLimit - followUp.inputUnits + Buffer.byteLength("比较两份文件");
  const compare = size => buildContext([...prior, ...withFile], "a".repeat(size), model, { document: second });
  assert.equal(compare(room).inputUnits, followUp.textLimit);
  assert.throws(() => compare(room + 1), ContextLimitError);
  const textOnly = buildContext(withFile, "继续", { ...model, files: false });
  assert.deepEqual(textOnly.attachments, []);
  assert.equal(textOnly.omittedDocuments, true);
});

test("支持查看或编辑网页图片的模型获得最近一组有效结果，顺序与卡片相同，历史正文不变", () => {
  const image = (id) => ({ imageUrl: `https://images.example.com/${id}.jpg`, sourceUrl: `https://example.com/page/${id}` });
  const pictured = (label, webImages, status = "completed") => {
    const pair = turn(label, "", status);
    pair[1].webImages = webImages;
    return pair;
  };
  const current = [image(3), image(2), image(5)];
  const history = [
    ...pictured("很早的一组", [image(1)]),
    ...pictured("当前一组", [{ ...image("bad"), sourceUrl: "http://localhost/private" }, ...current, image(4)]),
    ...turn("普通问答", "文字回复"),
    ...pictured("较新的中断回复", [image(6)], "interrupted"),
  ];
  const hiddenSearch = pictured("不纳入上下文的实时搜索", [image(7)]);
  hiddenSearch[1].searchSuggestionsHtml = "<div>suggestions</div>";
  history.push(...hiddenSearch);
  const question = "解读刚刚查到的第二张图片";
  const model = { maxInputBytes: defaultTextContextUnits, vision: true, searchModes: ["off"], webImageReading: true };
  const actual = buildContext(history, question, model);
  assert.deepEqual(actual.webImageReferences, current);
  const editOnly = { ...model, vision: false, webImageReading: false, webImageEditRetry: true };
  assert.deepEqual(buildContext(history, "把第二张图改成绿色", editOnly).webImageReferences, current);
  assert.ok(actual.messages.some(({ parts }) => parts[0].text === "已找到 3 张网页图片。"));
  assert.equal(actual.webImageReferences[1].imageUrl, current[1].imageUrl);
  assert.deepEqual(actual.attachments, []);
  for (const extra of [{ webImageReading: undefined }, { webImageReading: false }, { vision: false }]) {
    const legacy = buildContext(history, question, { ...model, ...extra });
    assert.equal(legacy.webImageReferences, undefined);
    assert.deepEqual(actual.messages, legacy.messages);
    assert.equal(actual.inputUnits, legacy.inputUnits);
  }
  assert.equal(buildContext(history, question, model, { retryImage: true }).webImageReferences, undefined);
  assert.equal(buildContext(turn("普通问题", "旧版本的回复"), question, model).webImageReferences, undefined);
  const interrupted = pictured("只保留半轮", [image(9)], "interrupted");
  assert.equal(buildContext(interrupted, question, model, { continueIncomplete: true }).webImageReferences, undefined);
});

test("ordered replies retain both text segments, image references and offsets in chat context", () => {
  const source = "打算用**夜色**。", comment = "接下来可以修改星空。";
  const history = turn("请画一张夜景", source + comment);
  Object.assign(history[1], { imageGeneration: true, image: { id: "generated" }, details: { imageAt: source.length } });
  const context = buildContext(history, "把星空改亮一点", { vision: true, maxInputBytes: 1024 });
  assert.equal(context.messages[1].parts[0].text, source + "\n\n已生成图片。\n\n" + comment);
  assert.equal(context.editReference.id, "generated");
  const streaming = { ...history[1], status: "streaming", imagePreview: new Blob(["temporary"]) };
  const live = replySnapshot(streaming);
  assert.equal(Object.hasOwn(live, "imagePreview"), false);
  assert.equal(live.status, "completed");
  assert.equal(live.details.followupIncomplete, true);
  const pending = replySnapshot({ ...streaming, resumeRequestId: crypto.randomUUID() });
  assert.equal(pending.status, "streaming");
  assert.equal(pending.details.imageAt, source.length);
  assert.equal(pending.details.followupIncomplete, undefined);
});
