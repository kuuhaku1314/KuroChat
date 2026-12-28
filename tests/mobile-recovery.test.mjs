import assert from "node:assert/strict";
import test from "node:test";
import { canReadReply } from "../apps/mobile/src/copy.ts";
import { ReplyBackoff, reconcileAttempt } from "../apps/mobile/src/reply-recovery.ts";
import { conversationVoices, saveVoice } from "../apps/mobile/src/voice-cache.ts";

test("a stale selection is reconciled with both halves of a rolled back edit", () => {
  const user = { id: "question", text: "原问题", role: "user" };
  const reply = { id: "answer", text: "原回答", role: "assistant", status: "completed" };
  const stale = [{ ...user, text: "未提交的编辑" }, { ...reply, text: "部分回答", status: "interrupted" }];
  const restored = reconcileAttempt(stale, { attemptUser: user, reply });
  assert.deepEqual(restored, [user, reply]);
  assert.equal(stale[0].text, "未提交的编辑");
  assert.ok(canReadReply(reply));
  for (const state of [{ replacing: { user, reply } }, { resumeRequestId: "pending" }, { cancelRequested: true }]) {
    assert.equal(canReadReply({ ...reply, ...state }), false);
  }
});

test("replaying the same job backs off to two minutes and foreground reconnect resets the delay", () => {
  const retry = new ReplyBackoff();
  for (const delay of [5, 10, 20, 40, 80, 120, 120]) {
    retry.defer("request", 100);
    assert.equal(retry.wait(100), delay * 1000);
  }
  retry.defer("another", 100);
  assert.equal(retry.wait(100), 5000);
  retry.reset();
  assert.equal(retry.wait(100), 80);
  retry.defer("another", 100);
  assert.equal(retry.wait(100), 5000);
});

test("voice storage failures reject asynchronously and a closed IndexedDB can be reopened", async t => {
  await assert.rejects(saveVoice({}, new Blob(), new AbortController().signal), /无法保存/);
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else delete globalThis.indexedDB;
  });
  const pending = [];
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open() {
    const request = {};
    pending.push(request);
    return request;
  } } });
  const blocked = conversationVoices("chat");
  pending[0].onblocked();
  await assert.rejects(blocked, /暂时不可用/);
  let closed = 0;
  pending[0].result = { close() { closed++; } };
  pending[0].onsuccess();
  assert.equal(closed, 1);
  for (const index of [1, 2]) {
    const read = conversationVoices("chat");
    const store = {
      objectStore() { return store; },
      index() { return store; },
      getAll() {
        const query = { result: [] };
        queueMicrotask(() => query.onsuccess());
        return query;
      },
    };
    pending[index].result = { transaction: () => store };
    pending[index].onsuccess();
    assert.deepEqual(await read, []);
    pending[index].result.onclose();
  }
});
