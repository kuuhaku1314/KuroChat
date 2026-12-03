import assert from "node:assert/strict";
import test from "node:test";
import { buildContext, ContextLimitError, createId, recentArtifactReferences } from "../apps/mobile/src/chat-model.ts";
import { defaultTextContextUnits } from "@kuroneko/protocol/context-budget";

const message = (role, text, status = "completed") => ({ role, text, status, id: createId(), error: null, createdAt: 1 });
const turn = (text, answer, status = "completed") => [message("user", text), message("assistant", answer, status)];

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
  const file = { id: "first", inputTokens: 11_900 };
  const second = { id: "second", inputTokens: 11_900 };
  withFile[0].document = file;
  const model = { maxInputBytes: defaultTextContextUnits, files: true };
  const first = buildContext(prior, "文件里的标题", model, { document: file });
  const followUp = buildContext([...prior, ...withFile], "比较两份文件", model, { document: second });
  assert.deepEqual(followUp.messages.slice(0, first.messages.length), first.messages);
  assert.deepEqual(followUp.attachments, [
    { index: 2, document: file, messageId: withFile[0].id },
    { index: 4, document: second, messageId: undefined },
  ]);
  assert.throws(() => buildContext([...prior, ...withFile], "继续".repeat(100), model, { document: second }), ContextLimitError);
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
