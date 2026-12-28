import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildContext, replySnapshot, retainedReply } from "../apps/mobile/src/chat-model.ts";
import { draftKey } from "../apps/mobile/src/drafts.ts";
import { googleSearchTurnNote } from "@kuroneko/protocol";
import { replyDiagnostics } from "../apps/mobile/src/message-details.ts";
import { onVoiceCacheClearing } from "../apps/mobile/src/voice-cache.ts";

// Run the storage API against SQLite, with the two methods exposed by the Android bridge.
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys=ON");
const schema = readFileSync(new URL("../apps/mobile/android/app/src/main/java/party/kuroneko/chat/LocalDatabase.java", import.meta.url), "utf8");
for (const [, fragments] of schema.matchAll(/db\.execSQL\(("CREATE [^;]+?)\);/g)) {
  db.exec([...fragments.matchAll(/"[^"]*"/g)].map(([literal]) => JSON.parse(literal)).join(""));
}
globalThis.nativeStorage = {
  query: ({ sql, params = [] }) => ({ rows: db.prepare(sql).all(...params) }),
  transaction({ statements }) {
    db.exec("BEGIN");
    try {
      for (const { sql, params = [] } of statements) db.prepare(sql).run(...params);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  },
};
const bridge = registerHooks({
  resolve(specifier, context, next) {
    const native = !context.parentURL || !new URL(context.parentURL).searchParams.has("browser");
    const mocks = {
      "@capacitor/core": `export const Capacitor={isNativePlatform:()=>${native}}; export const registerPlugin=()=>globalThis.nativeStorage;`,
      "@capacitor/filesystem": "export const Directory={Data:'DATA'}; export const Filesystem={readdir:async()=>({files:[]})};",
    };
    if (mocks[specifier]) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mocks[specifier]) };
    return next(specifier.startsWith("./") && !specifier.endsWith(".ts") ? specifier + ".ts" : specifier, context);
  },
});
const { drafts, storage, queueReplyCheckpoint } = await import("../apps/mobile/src/storage.ts");
const { imageFiles } = await import("../apps/mobile/src/images.ts");
const { drafts: webDrafts, storage: webStorage } = await import(new URL("../apps/mobile/src/storage.ts?browser", import.meta.url));
const { drafts: restartedNative } = await import(new URL("../apps/mobile/src/storage.ts?restarted", import.meta.url));
const { drafts: restartedWeb } = await import(new URL("../apps/mobile/src/storage.ts?browser&restarted", import.meta.url));
bridge.deregister();

test("SQLite keeps a terminal tool failure and its usage separate from the next prompt after restart", async () => {
  const conversation = { id: crypto.randomUUID(), modelKey: "mock", title: "画图", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const user = { id: crypto.randomUUID(), role: "user", text: "画张画", status: "completed", createdAt: 1, error: null };
  const requestId = crypto.randomUUID();
  const usage = { inputTokens: 820, outputTokens: 126 };
  const assistant = { id: crypto.randomUUID(), role: "assistant", text: "预告", imageGeneration: true,
    status: "streaming", createdAt: 2, error: null, resumeRequestId: requestId };
  await storage.begin(conversation, user, assistant, false, new Map());
  const details = replyDiagnostics(requestId, undefined, { usage, code: "IMAGE_PROMPT_REJECTED" });
  await storage.checkpoint({ ...assistant, resumeRequestId: undefined, status: "failed", error: "拒绝", details });
  await storage.open();
  const history = await storage.messages(conversation.id);
  assert.deepEqual(history[1].details, { requestId, code: "IMAGE_PROMPT_REJECTED", usage });
  assert.equal(history[1].status, "failed");
  assert.equal(history[1].text, "预告");
  const { messages } = buildContext(history, "为什么？", { maxInputBytes: 4096 });
  assert.match(messages[1].parts[0].text, /没有生成新图片/);
  assert.doesNotMatch(JSON.stringify(messages), /拒绝|预告|820|IMAGE_PROMPT_REJECTED/);
});

test("a restarted replacement keeps the original question, citations, files and usage until an atomic commit", async () => {
  const conversation = { id: "chat", modelKey: "mock", title: "report", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const question = { id: "q", role: "user", text: "旧问题", status: "completed", createdAt: 1, error: null };
  const file = { id: crypto.randomUUID(), name: "report.csv", mimeType: "text/csv", size: 14, expiresAt: Date.now() + 3600000 };
  const usage = { inputTokens: 88, outputTokens: 5 };
  const original = { id: "a", role: "assistant", text: "旧版回复", status: "completed", createdAt: 2, error: null,
    details: { requestId: crypto.randomUUID(), usage }, finishReason: "length", voiceReply: true,
    citations: [{ title: "资料", url: "https://example.com/report" }], artifacts: [file] };
  await storage.begin(conversation, question, original, false, new Map());
  await storage.checkpoint(original);
  const edited = { ...question, text: "编辑后的问题" };
  const req = crypto.randomUUID();
  const candidate = { ...original, text: "部分新答案", voiceReply: false, artifacts: undefined, citations: undefined, finishReason: undefined,
    status: "streaming", resumeRequestId: req, details: { requestId: req }, replacing: { user: question, reply: original } };
  await storage.begin(conversation, edited, candidate, true, new Map());
  await storage.checkpoint({ ...candidate, cancelRequested: true }, edited);
  await storage.open();
  const [newQuestion, saved] = await storage.messages(conversation.id);
  assert.equal(newQuestion.text, edited.text);
  assert.equal(saved.resumeRequestId, req);
  assert.equal(saved.cancelRequested, true);
  assert.equal(saved.voiceReply, false);
  assert.equal(saved.replacing.reply.voiceReply, true);
  assert.equal(saved.replacing.user.text, question.text);
  assert.equal(saved.replacing.reply.text, original.text);
  assert.deepEqual(saved.replacing.reply.citations, original.citations);
  assert.deepEqual(saved.replacing.reply.artifacts, [file]);
  assert.deepEqual(saved.replacing.reply.details.usage, usage);
  assert.equal((await storage.pendingReplies())[0].id, original.id);

  const failed = { ...saved, details: { requestId: req, code: "GENERATION_STOPPED" } };
  await storage.checkpoint(retainedReply(saved.replacing.reply, failed, "已停止重新发送。"), saved.replacing.user);
  const [restoredQuestion, restored] = await storage.messages(conversation.id);
  assert.equal(restoredQuestion.text, question.text);
  assert.equal(restored.finishReason, "length");
  assert.equal(restored.voiceReply, true);
  assert.deepEqual(restored.details, { ...original.details, failedAttempt: failed.details });
  assert.deepEqual(restored.artifacts, [file]);
  assert.deepEqual(await storage.pendingReplies(), []);

  const localOnly = { ...candidate, resumeRequestId: undefined };
  await storage.begin(conversation, edited, localOnly, true, new Map());
  await storage.checkpoint(localOnly, edited);
  await storage.open();
  const afterExit = await storage.messages(conversation.id);
  assert.deepEqual(afterExit.map(m => m.text), [question.text, original.text]);
  assert.deepEqual(afterExit[1].details, { ...original.details, failedAttempt: candidate.details });
  assert.deepEqual(afterExit[1].artifacts, [file]);

  await storage.begin(conversation, edited, candidate, true, new Map());
  await storage.checkpoint({ ...candidate, replacing: undefined, resumeRequestId: undefined,
    text: "新的完整答案", finishReason: "stop", status: "completed" }, edited);
  const final = await storage.messages(conversation.id);
  assert.deepEqual(final.map(m => m.text), [edited.text, "新的完整答案"]);
  assert.equal(final[1].artifacts, undefined);
  assert.equal(final[1].finishReason, "stop");
  assert.equal(final[1].voiceReply, false);
  assert.deepEqual(await storage.pendingReplies(), []);
});

test("replayed continuations survive SQLite reload without persisting partial Google results", async () => {
  const conversation = { id: "chain", modelKey: "openai", title: "资料", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const question = { id: "source-q", role: "user", text: "昨天公布的名单", status: "completed", createdAt: 1, error: null };
  const partial = { ...question, id: "source-a", role: "assistant", status: "interrupted", text: "不可持久化的搜索正文",
    googleSearch: true, details: replyDiagnostics(crypto.randomUUID()) };
  await storage.begin(conversation, question, replySnapshot(partial), false, new Map());
  const next = { ...question, id: "continue-q", text: "请继续" };
  const id = crypto.randomUUID();
  const attempt = { ...next, id: "continue-a", role: "assistant", status: "streaming", text: "", resumeRequestId: id,
    details: replyDiagnostics(id, undefined, undefined, true) };
  await storage.begin(conversation, next, attempt, false, new Map());
  await storage.open();
  const pending = (await storage.messages(conversation.id)).at(-1);
  assert.equal(pending.details.continued, true);
  await storage.checkpoint({ ...pending, text: "整理完毕", status: "completed", resumeRequestId: undefined,
    details: replyDiagnostics(id, { inputTokens: 60, outputTokens: 8 }, undefined, pending.details.continued) });
  await storage.open();
  const restored = await storage.messages(conversation.id);
  assert.equal(JSON.stringify(restored).includes(partial.text), false);
  const context = buildContext(restored, "第一句是什么？", { maxInputBytes: 500, liveSearch: true }, { searchMode: "auto" });
  assert.deepEqual(context.messages.map(m => m.parts[0].text), [question.text, googleSearchTurnNote(1), next.text, "整理完毕", "第一句是什么？"]);
  assert.equal(context.googleSearchHistory, undefined);
});

test("chat deletion retains drafts on database failure and reports voice-cache cleanup separately", async () => {
  const conversation = { id: "delete-chat", modelKey: "mock", title: "delete", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const question = { id: "delete-q", role: "user", text: "提问", status: "completed", createdAt: 1, error: null };
  const reply = { ...question, id: "delete-a", role: "assistant", text: "回复" };
  const key = "composer:" + conversation.id;
  const cleanup = [];
  const unsubscribe = onVoiceCacheClearing(id => cleanup.push(["cancel", id]));
  await storage.begin(conversation, question, reply, false, new Map());
  await drafts.set(key, { text: "未发送文字", fromVoice: false });
  db.exec("CREATE TRIGGER prevent_delete BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  try {
    await assert.rejects(storage.remove(conversation.id), /test failure/);
    assert.equal(JSON.parse(db.prepare("SELECT value FROM settings WHERE key=?").get(key).value).text, "未发送文字");
    assert.deepEqual((await storage.messages(conversation.id)).map(item => item.text), ["提问", "回复"]);
    assert.deepEqual(cleanup, []);
  } finally {
    db.exec("DROP TRIGGER prevent_delete");
  }
  // An unavailable WebView IndexedDB must not leave a deleted chat visible as a failed deletion.
  const idb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open() {
    cleanup.push(["clear"]);
    throw Error("cache unavailable");
  } } });
  try {
    assert.deepEqual(await storage.remove(conversation.id), { documents: [], voiceCacheCleared: false });
    assert.deepEqual(cleanup, [["cancel", conversation.id], ["clear"]]);
    assert.deepEqual(await storage.messages(conversation.id), []);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key=?").get(key), undefined);
    await storage.clear();
    assert.deepEqual(cleanup.slice(2), [["cancel", undefined], ["clear"]]);
  } finally {
    unsubscribe();
    if (idb) Object.defineProperty(globalThis, "indexedDB", idb);
    else delete globalThis.indexedDB;
  }
});

test("replacement images commit before cleanup, even after failed checkpoints and an interrupted review", async t => {
  const chat = { id: "image-commit", modelKey: "openai", title: "图文", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const user = { id: "image-q", role: "user", text: "原问题", status: "completed", createdAt: 1, error: null };
  const original = { ...user, role: "assistant", id: "image-a", text: "原回复", image: { id: crypto.randomUUID(), name: "原图" } };
  const edited = { ...user, text: "新问题" };
  const replacing = { user, reply: original };
  const reply = { ...original, image: undefined, replacing, status: "streaming", text: "新回复", resumeRequestId: crypto.randomUUID() };
  const run = { reply, attemptUser: edited, writes: Promise.resolve() };
  const committed = [];
  const save = () => queueReplyCheckpoint(run, () => committed.push("committed"));
  const deleted = [];
  t.mock.method(imageFiles, "remove", async id => { deleted.push(["image", id]); });
  const idb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  let connection;
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open() {
    connection = { close() {}, transaction() {
      const tx = { objectStore: name => ({ delete: id => deleted.push([name, id]) }) };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    } };
    const req = { result: connection };
    queueMicrotask(() => req.onsuccess());
    return req;
  } } });
  t.after(() => {
    connection?.onversionchange?.();
    if (idb) Object.defineProperty(globalThis, "indexedDB", idb);
    else delete globalThis.indexedDB;
  });
  await storage.begin(chat, user, original, false, new Map());
  await storage.begin(chat, edited, reply, true, new Map());
  await save();
  const held = () => db.prepare("SELECT COUNT(*) AS count FROM reply_attempts WHERE reply_id=?").get(reply.id).count;
  assert.equal(held(), 1);
  Object.assign(reply, { image: { id: crypto.randomUUID(), name: "新图" }, imageGeneration: true, details: { imageAt: 3 } });

  // Abort the last statement of the transaction, after the update of the user
  // and removal of the pending journal entry. Both must roll back.
  db.exec("CREATE TRIGGER fail_picture BEFORE UPDATE ON messages WHEN NEW.id='image-a' BEGIN SELECT RAISE(ABORT, 'no space'); END");
  try {
    await assert.rejects(save(), /no space/);
    await assert.rejects(save(), /no space/);
    assert.equal(held(), 1);
    assert.equal(reply.replacing, replacing);
    assert.equal(db.prepare("SELECT text FROM messages WHERE id=?").get(user.id).text, user.text);
    assert.equal((await storage.messages(chat.id))[1].replacing.reply.image.id, original.image.id);
    assert.deepEqual([deleted, committed], [[], []]);
  } finally { db.exec("DROP TRIGGER fail_picture"); }

  const first = save();
  reply.cancelRequested = true;
  const stop = save();
  assert.equal(reply.replacing, replacing);
  await Promise.all([first, stop]);
  assert.equal(held(), 0);
  assert.equal(reply.replacing, undefined);
  assert.deepEqual(committed, ["committed"]);
  assert.deepEqual(deleted, [["image", original.image.id], ["receipts", reply.id], ["audio", reply.id]]);
  // Closing the app before the optional image review still leaves the new image,
  // question and cancellation intent together. Do not retire the old media twice.
  await storage.open();
  const [question, pending] = await storage.messages(chat.id);
  assert.equal(question.text, edited.text);
  assert.equal(pending.image.id, reply.image.id);
  assert.equal(pending.cancelRequested, true);
  assert.equal(pending.resumeRequestId, reply.resumeRequestId);
  assert.equal(pending.replacing, undefined);
  Object.assign(reply, { status: "completed", resumeRequestId: undefined, cancelRequested: undefined });
  await save();
  assert.equal(deleted.length, 3);
  assert.equal(committed.length, 1);
  assert.deepEqual(await storage.pendingReplies(), []);
});

test("image position upgrades roll back as a unit and completed images survive pending replay", async () => {
  db.prepare("DELETE FROM settings WHERE key=?").run("image-offsets-v1");
  const conversation = { id: "pictures", modelKey: "openai", title: "图文", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const image = { id: crypto.randomUUID(), name: "图片" };
  const prior = { id: crypto.randomUUID(), role: "user", text: "原问题", createdAt: 1, status: "completed", error: null };
  const generated = { id: crypto.randomUUID(), role: "assistant", text: "原文保留", createdAt: 2, status: "completed", error: null,
    image, imageGeneration: true, details: { requestId: crypto.randomUUID(), usage: { inputTokens: 120, outputTokens: 8 } } };
  await storage.begin(conversation, prior, generated, false, new Map());
  db.exec("CREATE TRIGGER block_migration BEFORE INSERT ON settings WHEN NEW.key='image-offsets-v1' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  try {
    await storage.open();
    const original = (await storage.messages(conversation.id))[1];
    assert.deepEqual(original.details, generated.details);
    assert.equal(original.text, generated.text);
  } finally { db.exec("DROP TRIGGER block_migration"); }
  await storage.open();
  const base = (await storage.messages(conversation.id))[1];
  assert.deepEqual(base.details, { ...generated.details, imageAt: 0 });
  assert.equal(base.text, generated.text);
  const pending = { ...base, resumeRequestId: crypto.randomUUID(), image: { ...image, id: crypto.randomUUID() },
    text: "图前说明正在点评", status: "streaming", details: { imageAt: 4 } };
  await storage.checkpoint(pending);
  await storage.open();
  const replay = (await storage.messages(conversation.id))[1];
  assert.equal(replay.details.imageAt, 4);
  assert.equal(replay.image.id, pending.image.id);
  assert.equal(replay.status, "interrupted");
  assert.equal(replay.resumeRequestId, pending.resumeRequestId);
  await storage.checkpoint({ ...replay, status: "completed", resumeRequestId: undefined,
    details: { imageAt: 4, followupIncomplete: true } });
  const saved = await storage.messages(conversation.id);
  const result = buildContext(saved, "下一轮", { maxInputBytes: 700, vision: true });
  assert.equal(saved[1].text, pending.text);
  assert.equal(result.messages[1].parts[0].text, "图前说明\n\n已生成图片。\n\n正在点评\n\n（工具状态：图片已交付，后续说明未完成。）");
  assert.equal(result.editReference.id, replay.image.id);
});

test("a live image edit that cannot commit at delivery or finish keeps the original through restart", async t => {
  const chat = { id: "no-space", modelKey: "openai", title: "原对话", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const user = { id: "live-q", role: "user", text: "原提问", status: "completed", createdAt: 1, error: null };
  const old = { ...user, id: "live-a", role: "assistant", text: "原回复", voiceReply: true,
    image: { id: crypto.randomUUID(), name: "旧图" }, imageGeneration: true, details: { imageAt: 0 } };
  const edited = { ...user, text: "新提问" };
  const reply = { ...old, text: "新的文字", status: "streaming", image: undefined, details: undefined, replacing: { user, reply: old } };
  const run = { reply, attemptUser: edited, writes: Promise.resolve() };
  const deleted = t.mock.method(imageFiles, "remove", async () => {});
  const committed = t.mock.fn();
  await storage.begin(chat, user, old, false, new Map());
  await storage.begin(chat, edited, reply, true, new Map());
  Object.assign(reply, { image: { id: crypto.randomUUID(), name: "新图" }, details: { imageAt: 4 } });
  db.exec("CREATE TRIGGER block_live BEFORE UPDATE ON messages WHEN NEW.id='live-a' BEGIN SELECT RAISE(ABORT, 'no space'); END");
  try {
    await assert.rejects(queueReplyCheckpoint(run, committed), /no space/);
    reply.status = "completed";
    await assert.rejects(queueReplyCheckpoint(run, committed), /no space/);
    assert.equal(reply.replacing.reply, old);
    assert.equal(deleted.mock.callCount(), 0);
    assert.equal(committed.mock.callCount(), 0);
  } finally { db.exec("DROP TRIGGER block_live"); }
  await storage.open();
  const [restored, previous] = await storage.messages(chat.id);
  assert.equal(restored.text, user.text);
  assert.equal(previous.text, old.text);
  assert.equal(previous.voiceReply, true);
  assert.equal(previous.image.id, old.image.id);
  assert.equal(previous.replacing, undefined);
});

function mockLocalStorage(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const items = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    removeItem: key => items.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
}

test("corrupt preferences or an unreadable replacement journal leave the original SQLite messages available", async () => {
  const chat = { id: crypto.randomUUID(), modelKey: "mock", title: "会话", customInstructions: "", createdAt: 1, updatedAt: 2 };
  const user = { id: crypto.randomUUID(), role: "user", text: "原问题", status: "completed", createdAt: 1, error: null };
  const reply = { ...user, id: crypto.randomUUID(), role: "assistant", text: "原回答" };
  await storage.begin(chat, user, reply, false, new Map());
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('preferences',?)").run("{");
  for (const request of [null, crypto.randomUUID()]) {
    db.prepare("INSERT OR REPLACE INTO reply_attempts(reply_id,request_id,data) VALUES (?,?,?)").run(reply.id, request, "{");
    await storage.open();
    assert.equal((await storage.preferences()).theme, "system");
    assert.deepEqual((await storage.messages(chat.id)).map(m => m.text), ["原问题", "原回答"]);
    assert.ok(!(await storage.pendingReplies()).some(({ id }) => id === reply.id));
  }
  db.prepare("DELETE FROM settings WHERE key='preferences'").run();
});

test("the browser preserves an unreadable snapshot before recovering its history store", async t => {
  mockLocalStorage(t);
  localStorage.setItem("kuroneko-chat-local-v1", "{");
  await webStorage.open();
  assert.equal(localStorage.getItem("kuroneko-chat-local-v1:unreadable"), "{");
  assert.deepEqual(await webStorage.conversations(), []);
});

for (const [platform, store, book, restarted] of [
  ["SQLite", storage, drafts, restartedNative], ["browser", webStorage, webDrafts, restartedWeb],
]) {
  async function turn(conversation) {
    const message = { text: "消息", status: "completed", createdAt: 1, error: null };
    await store.begin(conversation, { ...message, id: crypto.randomUUID(), role: "user" },
      { ...message, id: crypto.randomUUID(), role: "assistant" }, false, new Map());
  }

  test(`${platform} keeps answer detail per conversation after preference changes`, async t => {
    if (store === webStorage) mockLocalStorage(t);
    const base = { id: "auto", title: "详略", modelKey: "mock", customInstructions: "原样", createdAt: 1, updatedAt: 2 };
    const defaults = await store.preferences();
    assert.equal(defaults.answerDetail, undefined);
    await turn(base);
    await turn({ ...base, id: "brief", answerDetail: "brief" });
    await store.savePreferences({ ...defaults, answerDetail: "detailed", customInstructions: "新设定" });
    await turn({ ...base, answerDetail: "detailed" });
    await turn({ ...base, id: "brief", answerDetail: "detailed" });
    await store.open();
    const list = await store.conversations();
    assert.equal(list.find(item => item.id === "auto").answerDetail, undefined);
    assert.equal(list.find(item => item.id === "brief").answerDetail, "brief");
    assert.equal(list.find(item => item.id === "brief").customInstructions, "原样");
    const current = await store.preferences();
    assert.equal(current.answerDetail, "detailed");
    assert.equal(current.customInstructions, "新设定");
    await store.savePreferences({ ...current, answerDetail: "unknown" });
    assert.equal((await store.preferences()).answerDetail, undefined);
    await store.savePreferences(defaults);
    assert.equal((await store.preferences()).answerDetail, undefined);
  });

  test(`${platform} preserves pins across title changes and sends without changing recency on pin or unpin`, async t => {
    if (store === webStorage) mockLocalStorage(t);
    const chat = { id: "pin", title: "原名", modelKey: "mock", customInstructions: "", createdAt: 1, updatedAt: 2 };
    const read = async () => (await store.conversations()).find(item => item.id === chat.id);
    await turn(chat);
    assert.equal((await read()).pinnedAt, undefined);
    const pinnedAt = await store.setPinned(chat.id, true);
    assert.ok(pinnedAt > 0);
    assert.equal((await read()).updatedAt, 2);
    await store.rename(chat.id, "改名");
    await turn({ ...chat, updatedAt: 5 });
    await store.open();
    const pinned = await read();
    assert.equal(pinned.title, "改名");
    assert.equal(pinned.pinnedAt, pinnedAt);
    assert.equal(pinned.updatedAt, 5);
    await store.setPinned(chat.id, false);
    await store.open();
    assert.equal((await read()).pinnedAt, undefined);
    assert.equal((await read()).updatedAt, 5);
  });

  test(`${platform} persists a summary-only draft and keeps the first question's handoff through edits`, async t => {
    if (store === webStorage) mockLocalStorage(t);
    const key = draftKey(null);
    const raw = () => store === webStorage ? localStorage.getItem(key)
      : db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value ?? null;
    const handoff = { title: "旧会话", summary: "约好周一出发。" };
    await book.stageHandoff(handoff, "gemini-4-hydrogen");
    await restarted.load(key);
    assert.deepEqual(restarted.get(key).draft, { text: "", fromVoice: false, handoff, handoffModelKey: "gemini-4-hydrogen" });
    await book.selectHandoffModel("openai-astra");
    assert.equal(JSON.parse(raw()).handoffModelKey, "openai-astra");
    await book.addSharedText(key, "shared", "还有别的路线吗？");
    assert.equal(book.get(key).draft.handoffModelKey, "openai-astra");
    assert.deepEqual(book.get(key).draft.handoff, handoff);
    const chat = { id: "handoff", title: "旅行", modelKey: "mock", customInstructions: "", createdAt: 1, updatedAt: 2 };
    const user = { id: crypto.randomUUID(), role: "user", text: "还有别的路线吗？", status: "completed", createdAt: 1,
      error: null, details: { handoff } };
    const answer = { id: crypto.randomUUID(), role: "assistant", text: "换个路线", status: "completed", createdAt: 2, error: null };
    const value = book.get(key).draft;
    await store.begin(chat, user, answer, false, new Map(), { key, value });
    assert.equal(raw(), null);
    await book.accepted(key, value, draftKey(chat.id));
    const edited = { ...user, text: "能换成周三吗？", details: undefined };
    const candidate = { ...answer, status: "streaming", resumeRequestId: crypto.randomUUID(), replacing: { user, reply: answer } };
    await store.begin(chat, edited, candidate, true, new Map());
    assert.deepEqual((await store.messages(chat.id))[0].details, { handoff });
    await store.checkpoint(answer, edited);
    await turn(chat);
    await store.open();
    const saved = await store.messages(chat.id);
    assert.equal(saved[0].text, edited.text);
    assert.deepEqual(saved[0].details, { handoff });
    assert.equal(saved.slice(1).some(message => message.details?.handoff), false);

    await book.stageHandoff(handoff, "openai-astra", { text: "原提问", fromVoice: false });
    const first = book.get(key).draft;
    await book.set(key, { ...first, text: "发送时开始写的下一句" });
    await store.begin({ ...chat, id: "another" }, { ...user, id: crypto.randomUUID(), text: first.text },
      { ...answer, id: crypto.randomUUID() }, false, new Map(), { key, value: first });
    assert.deepEqual(JSON.parse(raw()), { text: "发送时开始写的下一句", fromVoice: false });
    await book.accepted(key, first, draftKey("another"));
    assert.equal(raw(), null);
    assert.deepEqual(book.get(draftKey("another")).draft, { text: "发送时开始写的下一句", fromVoice: false });
  });
}
