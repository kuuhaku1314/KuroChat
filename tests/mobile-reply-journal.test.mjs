import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildContext, replySnapshot, retainedReply } from "../apps/mobile/src/chat-model.ts";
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
    const mocks = {
      "@capacitor/core": "export const Capacitor={isNativePlatform:()=>true}; export const registerPlugin=()=>globalThis.nativeStorage;",
      "@capacitor/filesystem": "export const Directory={Data:'DATA'}; export const Filesystem={readdir:async()=>({files:[]})};",
    };
    if (mocks[specifier]) return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mocks[specifier]) };
    return next(specifier.startsWith("./") && !specifier.endsWith(".ts") ? specifier + ".ts" : specifier, context);
  },
});
const { drafts, storage } = await import("../apps/mobile/src/storage.ts");
bridge.deregister();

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
