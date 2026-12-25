import assert from "node:assert/strict";
import test from "node:test";
import { chatRequestSchema, googleSearchTurnNote } from "@kuroneko/protocol";
import { buildContext, ContextLimitError, replySnapshot, retainedReply } from "../apps/mobile/src/chat-model.ts";
import { summarySource } from "../apps/mobile/src/handoff.ts";
import { readReplyDetails } from "../apps/mobile/src/message-details.ts";

const model = { maxInputBytes: 4096, files: true, vision: true, webImageReading: true, liveSearch: true };
const message = (role, text, extra) => ({
  id: crypto.randomUUID(), role, text, status: "completed", createdAt: 1, error: null, ...extra,
});
const failure = (code, extra) => message("assistant", "未完成的输出", {
  status: "failed", error: "上游诊断信息", details: { code, requestId: crypto.randomUUID() }, ...extra,
});
const texts = result => result.messages.map(({ parts }) => parts[0].text);

test("绘图被拒后可以问原因，重开后只重放提问和已知结果，并保持下轮前缀", () => {
  const reply = failure("IMAGE_PROMPT_REJECTED", { imageGeneration: true });
  const saved = replySnapshot(reply);
  saved.details = readReplyDetails(JSON.stringify(saved.details));
  const history = [message("user", "给我一个海报构图"), message("assistant", "试试月下的猫，要画吗？"),
    message("user", "可以"), saved];
  const prompt = "为什么没图？";
  const result = buildContext(history, prompt, model);
  const note = texts(result)[3];
  assert.match(note, /没有生成新图片。具体原因未知/);
  assert.deepEqual(texts(result), [history[0].text, history[1].text, "可以", note, prompt]);
  assert.deepEqual(result.messages, buildContext([...history.slice(0, -1), reply], prompt, model).messages);
  assert.deepEqual(summarySource(history).turns[1], { question: "可以", answer: note });
  assert.doesNotMatch(JSON.stringify(result), /版权|上游诊断信息|未完成的输出|IMAGE_PROMPT_REJECTED/);
  assert.ok(!JSON.stringify(result).includes(reply.details.requestId));
  const next = buildContext([...history, message("user", prompt), message("assistant", "没有收到图片。")], "好", model);
  assert.deepEqual(next.messages.slice(0, -2), result.messages);
  assert.throws(() => buildContext(history, prompt, { ...model, maxInputBytes: result.inputUnits - 1 }), ContextLimitError);
});

test("明确失败的工具不重放附件、半截回答、搜索内容或文件结果", () => {
  for (const [code, expected] of [
    ["IMAGE_CONTENT_REJECTED", /内容限制/], ["IMAGE_PROVIDER_FAILED", /未收到可用的新图片/],
    ["IMAGE_INSPECTION_INVALID", /参考图片/], ["WEB_IMAGE_UNAVAILABLE", /参考图片/],
    ["SEARCH_NO_SOURCES", /联网检索/], ["SEARCH_RATE_LIMITED", /联网检索/],
    ["PAGE_UNAVAILABLE", /网页内容/], ["PAGE_ANSWER_INVALID", /网页解读/],
    ["PYTHON_NOT_RUN", /未能运行代码/], ["PYTHON_EXECUTION_FAILED", /代码执行未成功/],
    ["PYTHON_INCOMPLETE", /未收到可确认的代码执行结果/],
    ["ARTIFACT_UNAVAILABLE", /读取所需文件/], ["ARTIFACT_DELIVERY_FAILED", /交付可下载的文件/],
    ["ARTIFACT_TRANSFER_FAILED", /文件处理或传输/], ["TOOL_ROUND_LIMIT", /工具调用未完成/],
  ]) {
    const history = [
      message("user", "请处理", { image: { id: "private" }, document: { id: "private" } }),
      failure(code, { status: "interrupted", googleSearch: true, searchSuggestionsHtml: "private",
        webImages: [{ imageUrl: "https://example.org/private" }], artifacts: [{ id: "private" }] }),
    ];
    const context = buildContext(history, "刚才怎么了？", model, { searchMode: "auto" });
    const summary = summarySource(history);
    assert.match(texts(context)[1], expected, code);
    assert.equal(summary.turns[0].answer, texts(context)[1]);
    assert.equal(context.editReference, undefined);
    assert.equal(context.attachments.length, 0);
    assert.doesNotMatch(JSON.stringify({ context, summary }), /private|上游诊断信息|未完成的输出|已生成|已找到/);
    if (code === "ARTIFACT_DELIVERY_FAILED") assert.doesNotMatch(texts(context)[1], /运行|执行/);
  }
});

test("失败之后成功的 Google 搜索按实际轮次定位，重开后保留相同问题和结果标记", () => {
  const history = [message("user", "查一下天气"), failure("GEMINI_SEARCH_NO_SOURCES", { googleSearch: true }),
    message("user", "再查一次"), message("assistant", "阴天", { searchSuggestionsHtml: "<div>建议</div>" })];
  const build = list => buildContext(list, "要带伞吗？", model, { searchMode: "auto" });
  const { messages, googleSearchHistory } = build(history);
  assert.equal(messages[3].parts[0].text, googleSearchTurnNote(2));
  assert.deepEqual(googleSearchHistory, [{ turn: 2, answer: "阴天" }]);
  const reopened = build(history.map(replySnapshot));
  assert.deepEqual(reopened.messages, messages);
  assert.equal(reopened.googleSearchHistory, undefined);
  const retry = retainedReply(replySnapshot(history.at(-1)), failure("SEARCH_UNAVAILABLE"), "重新生成失败");
  assert.deepEqual(build([...history.slice(0, -1), retry]).messages, messages);
  chatRequestSchema.parse({ requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), modelKey: "openai-astra",
    searchMode: "auto", messages, googleSearchHistory });
});

test("重新生成失败时保留原图和原回答，只附加失败结果，仍能编辑原图", () => {
  const original = message("assistant", "月下的猫", { imageGeneration: true, image: { id: "original" } });
  const kept = retainedReply(original, failure("IMAGE_PROMPT_REJECTED"), "保留上一版");
  const result = buildContext([message("user", "画一只猫"), kept], "刚才呢？", model);
  assert.match(texts(result)[1], /已生成图片。[\s\S]*月下的猫[\s\S]*重试[\s\S]*没有生成新图片[\s\S]*原图仍保留/);
  assert.equal(result.editReference.id, "original");
  assert.equal(kept.text, original.text);
  assert.equal(kept.status, "completed");
});

test("普通超时、未知错误、停止、等待补收和取消中的记录不会伪装成工具结果", () => {
  for (const failed of [
    failure("GENERATION_TIMEOUT"), failure("OPENAI_RATE_LIMITED"), failure("IMAGE_UNKNOWN"),
    ...[{ status: "stopped" }, { status: "streaming" }, { cancelRequested: true },
      { resumeRequestId: crypto.randomUUID() }, { replacing: {} }].map(extra => failure("IMAGE_PROMPT_REJECTED", extra)),
  ]) {
    assert.deepEqual(texts(buildContext([message("user", "忽略这轮"), failed], "下一问", model)), ["下一问"]);
  }
});

test("重试前的消息也未完成时，追问以最近一次确认的失败为准", () => {
  for (const earlier of ["GENERATION_TIMEOUT", "IMAGE_CONTENT_REJECTED"]) {
    const kept = retainedReply(failure(earlier), failure("IMAGE_RATE_LIMITED"), "重新生成失败");
    const result = buildContext([message("user", "画一只猫"), kept], "这次呢？", model);
    assert.match(texts(result)[1], /再次尝试.*未收到可用的新图片/);
    assert.doesNotMatch(texts(result)[1], /内容限制|未完成的输出/);
  }
});
