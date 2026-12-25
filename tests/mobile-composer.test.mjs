import assert from "node:assert/strict";
import test from "node:test";
import { buildContext, attachmentPrompt, composerBudget, composerCapacity } from "../apps/mobile/src/chat-model.ts";
import { DraftBook, draftKey, emptyDraft, handoffConflict, modelForDraft } from "../apps/mobile/src/drafts.ts";
import { diagnosticText, readReplyDetails, replyDiagnostics } from "../apps/mobile/src/message-details.ts";

const model = { maxInputBytes: 12288, files: true, vision: true };

test("preflight and save protect unrelated drafts for handwritten and generated summaries", () => {
  const pending = { title: "读书会", summary: "周末见。" };
  for (const incoming of [undefined, pending]) {
    assert.match(handoffConflict({ ...emptyDraft, text: "不相关的草稿" }, "接着聊", incoming), /其他草稿/);
    assert.match(handoffConflict({ ...emptyDraft, handoff: { ...pending, summary: "另一场活动" } }, "", incoming), /另一份摘要/);
    assert.equal(handoffConflict(emptyDraft, "接着聊", incoming), undefined);
  }
  assert.equal(handoffConflict({ ...emptyDraft, handoff: pending }, "", pending), undefined);
});
test("composer and request builder agree at UTF-8 limits with history, instructions and files", () => {
  const history = [
    { role: "user", text: "上周的问题", status: "completed" },
    { role: "assistant", text: "这里是回答", status: "completed" },
  ];
  for (const options of [{}, { customInstructions: "中文回复", document: { inputTokens: 17500 } }, { image: {} }]) {
    for (const previous of [[], history]) {
      const capacity = composerCapacity(previous, model, options);
      for (const text of ["短", "汉".repeat(4090), "汉".repeat(4091), "海🌊".repeat(2500)]) {
        const budget = composerBudget(capacity, text);
        if (budget.blocked) assert.throws(() => buildContext(previous, text, model, options));
        else assert.doesNotThrow(() => buildContext(previous, text, model, options));
      }
    }
  }
  assert.match(composerBudget(composerCapacity([], model, {}), "汉".repeat(4090)).hint, /2 字节/);
  assert.match(composerBudget(composerCapacity([], model, { document: {} }), "").hint, /上传后/);
  assert.equal(attachmentPrompt("", false, true), "请概括这份文件的主要内容。");
});

test("per-chat and unsent voice drafts survive restart and accepted sends preserve later edits", async () => {
  const disk = new Map();
  const persistence = { read: async key => disk.get(key) ?? emptyDraft,
    write: async (key, value) => { if (value.text) disk.set(key, value); else disk.delete(key); } };
  let book = new DraftBook(persistence);
  const blank = draftKey(null), chat = draftKey("chat-one"), other = draftKey("chat-two");
  await book.set(blank, { text: "待发送的转写", fromVoice: true });
  await book.set(other, { text: "另一段草稿", fromVoice: false });
  book = new DraftBook(persistence);
  await Promise.all([book.load(blank), book.load(other)]);
  const sent = book.get(blank).draft;
  assert.equal(sent.fromVoice, true);
  await book.set(blank, { text: "上传时输入的下一句", fromVoice: false });
  await book.accepted(blank, sent, chat);
  assert.equal(disk.has(blank), false);
  assert.equal(disk.get(chat).text, "上传时输入的下一句");
  await book.accepted(chat, book.get(chat).draft, chat);
  assert.equal(disk.has(chat), false);
  assert.equal(disk.get(other).text, "另一段草稿");
});

test("a stale draft read cannot overwrite user input and storage failures retain the draft", async () => {
  let resolveRead;
  const book = new DraftBook({ read: () => new Promise(resolve => { resolveRead = resolve; }),
    write: async () => { throw Error("disk full"); } });
  const key = draftKey("example");
  const pending = book.load(key);
  await book.set(key, { text: "保留内容", fromVoice: false });
  resolveRead(emptyDraft);
  await pending;
  assert.equal(book.get(key).draft.text, "保留内容");
  assert.equal(book.get(key).problem, true);
});

test("moving a newer draft keeps the original on disk until the destination is saved", async () => {
  const disk = new Map();
  const blank = draftKey(null), chat = draftKey("new-thread");
  const started = Promise.withResolvers(), transfer = Promise.withResolvers();
  const book = new DraftBook({ read: async key => disk.get(key) ?? emptyDraft,
    write: async (key, value) => {
      if (key === chat) { started.resolve(); await transfer.promise; }
      if (value.text) disk.set(key, value); else disk.delete(key);
    } });
  const sent = { text: "first", fromVoice: false };
  const next = { text: "next", fromVoice: true };
  await book.set(blank, sent);
  await book.set(blank, next);
  const moving = book.accepted(blank, sent, chat);
  await started.promise;
  assert.deepEqual(disk.get(blank), next);
  transfer.reject(Error("disk full"));
  await moving;
  assert.deepEqual(disk.get(blank), next);
  assert.equal(book.get(chat).problem, true);
});

test("finishing a draft transfer leaves subsequent edits to the blank composer intact", async () => {
  const disk = new Map(), transfer = Promise.withResolvers();
  const blank = draftKey(null), chat = draftKey("new-thread");
  const book = new DraftBook({ read: async key => disk.get(key) ?? emptyDraft,
    write: async (key, value) => {
      if (key === chat) await transfer.promise;
      if (value.text) disk.set(key, value); else disk.delete(key);
    } });
  const sent = { text: "first", fromVoice: false };
  const next = { text: "second", fromVoice: false };
  const newQuestion = { text: "separate new conversation", fromVoice: false };
  await book.set(blank, next);
  const moving = book.accepted(blank, sent, chat);
  await book.set(blank, newQuestion);
  transfer.resolve();
  await moving;
  assert.deepEqual(disk.get(blank), newQuestion);
  assert.deepEqual(disk.get(chat), next);
});

test("failed share imports remain retryable and a replay after saving cannot append text twice", async () => {
  const disk = new Map();
  let full = false;
  const persistence = { read: async key => disk.get(key) ?? emptyDraft, write: async (key, draft) => {
    if (full) throw new Error("disk full");
    disk.set(key, draft);
  } };
  const key = draftKey(null), id = "a-share";
  const first = new DraftBook(persistence);
  await first.set(key, { text: "原文", fromVoice: false });
  full = true;
  await assert.rejects(first.addSharedText(key, id, "分享的文字"), /草稿保存失败/);
  assert.equal(disk.get(key).text, "原文");
  full = false;
  await first.addSharedText(key, id, "分享的文字");
  const restarted = new DraftBook(persistence);
  await restarted.load(key);
  await restarted.addSharedText(key, id, "分享的文字");
  assert.equal(disk.get(key).text, "原文\n分享的文字");
});

test("staging a handoff respects other drafts, allows retries and rolls back a failed save", async () => {
  const key = draftKey(null), source = draftKey("source");
  const handoff = { title: "上次旅行", summary: "约好周一出发。" };
  const unsent = { text: "还有哪里没逛？", fromVoice: true };
  const disk = new Map([[source, unsent], [key, { text: "别的问题", fromVoice: false }]]);
  let full = false;
  const book = new DraftBook({ read: async key => disk.get(key) ?? emptyDraft, write: async (key, draft) => {
    if (full) throw Error("disk full");
    disk.set(key, draft);
  } });
  const keyForModel = "gemini-4-hydrogen";
  await assert.rejects(book.stageHandoff(handoff, keyForModel, unsent), /其他草稿/);
  await assert.rejects(book.stageHandoff(handoff, keyForModel), /其他草稿/);
  assert.equal(book.get(key).draft.text, "别的问题");
  await book.set(key, unsent);
  full = true;
  await assert.rejects(book.stageHandoff(handoff, keyForModel, unsent), /摘要保存失败/);
  assert.equal(book.get(key).draft, unsent);
  assert.equal(book.get(key).problem, false);
  full = false;
  await book.stageHandoff(handoff, keyForModel, unsent);
  await book.stageHandoff({ ...handoff }, keyForModel, unsent);
  await assert.rejects(book.stageHandoff({ ...handoff, summary: "另一份" }, keyForModel, unsent), /另一份摘要/);
  assert.deepEqual(disk.get(key), { ...unsent, handoff, handoffModelKey: keyForModel });
  assert.deepEqual(disk.get(source), unsent);
  full = true;
  await assert.rejects(book.selectHandoffModel("openai-astra"), /无法保存/);
  assert.equal(book.get(key).draft.handoffModelKey, keyForModel);
});

test("a handoff keeps the source voice and model and never silently switches to a different provider", async () => {
  const key = draftKey(null);
  const summary = { title: "旅行", summary: "杭州三天行程" };
  const gpt = { key: "openai-astra" }, gemini = { key: "gemini-4-hydrogen" };
  const models = [gpt, gemini];
  const voice = { text: "第一天去哪儿？", fromVoice: true };
  const disk = new Map();
  const load = async () => {
    const book = new DraftBook({ read: async k => disk.get(k) ?? emptyDraft, write: async (k,draft) => { disk.set(k, draft); } });
    await book.load(key);
    return book;
  };
  const initial = await load();
  await initial.stageHandoff(summary, gemini.key, voice);
  const reopened = await load();
  const draft = reopened.get(key).draft;
  assert.equal(draft.fromVoice, true);
  assert.equal(modelForDraft(draft, models, gpt.key, gpt), gemini);
  assert.equal(modelForDraft(draft, [gpt], "", gpt), undefined);
  assert.equal(modelForDraft({ ...voice, handoff: summary }, models, "", gpt), undefined);
  await reopened.selectHandoffModel(gpt.key);
  const changed = (await load()).get(key).draft;
  assert.equal(modelForDraft(changed, models, "", gemini), gpt);
  assert.equal(changed.fromVoice, true);
  assert.deepEqual(changed.handoff, summary);
  assert.equal(modelForDraft(voice, models, "", gpt), gpt);
  assert.equal(modelForDraft(voice, models, gemini.key, gpt), gemini);
});

test("only the sent handoff is consumed when switching, transferring or editing the next draft", async () => {
  const key = draftKey(null), chat = draftKey("new-chat");
  const handoff = { title: "上次旅行", summary: "约好周一出发。" };
  const sent = { text: "推荐下路线", fromVoice: false, handoff, handoffModelKey: "openai-astra" };
  const next = { text: "下一句", fromVoice: false };
  const disk = new Map();
  const book = new DraftBook({ read: async key => disk.get(key) ?? emptyDraft, write: async (key, draft) => {
    if (draft.text || draft.handoff) disk.set(key, draft);
    else disk.delete(key);
  } });
  await book.set(key, { ...next, handoff: { ...handoff }, handoffModelKey: sent.handoffModelKey });
  await book.accepted(key, sent, chat);
  assert.deepEqual(disk.get(chat), next);
  assert.equal(disk.has(key), false);
  await book.set(key, { ...next, handoff });
  await book.accepted(key, sent, key);
  assert.deepEqual(disk.get(key), next);
  const different = { ...next, handoff: { ...handoff, summary: "改成周三。" } };
  await book.set(key, different);
  await book.accepted(key, sent, chat);
  assert.deepEqual(disk.get(key), different);
  assert.deepEqual(disk.get(chat), next);
  await book.set(key, { ...emptyDraft, handoff });
  await book.accepted(key, sent, chat);
  assert.equal(disk.has(key), false);
});

test("reply details retain reported zero usage and copy only allowed diagnostic fields", () => {
  const id = "ee113c12-5abc-4fd8-8888-f682187dca9b";
  const details = replyDiagnostics(id, { inputTokens: 100, outputTokens: 0, cachedInputTokens: 80 },
    { code: "GENERATION_TIMEOUT", transcript: "private", token: "private" });
  assert.deepEqual(readReplyDetails(JSON.stringify(details)), details);
  assert.equal(diagnosticText(details, "0.1.16"), `KuroChat 0.1.16\n请求编号 ${id}\n错误码 GENERATION_TIMEOUT`);
  assert.deepEqual(readReplyDetails({ requestId: id, usage: { inputTokens: 9 }, code: "private text" }), { requestId: id });
  assert.equal(readReplyDetails({ code: "not a code", requestId: "secret" }), undefined);
});
