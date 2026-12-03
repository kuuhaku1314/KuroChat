import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { messageHitLimit, searchBrowserMessages, searchMessagesSql } from "../apps/mobile/src/history-search.ts";

test("SQLite and browser search literal message text and return the same bounded excerpts and IDs", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE messages (id TEXT, conversation_id TEXT, role TEXT, text TEXT, created_at INTEGER)");
    const insert = db.prepare("INSERT INTO messages VALUES (?,?,?,?,?)");
    const history = { first: [], second: [] };
    for (let index = 0; index < 70; index++) {
      const chat = index % 3 ? "first" : "second";
      const message = { id: String(index).padStart(3, "0"), role: index % 2 ? "assistant" : "user",
        text: "🐈".repeat(25) + (index % 2 ? "ABC%_中文" : "abcXY中文") + "后".repeat(180), createdAt: index };
      history[chat].push(message);
      insert.run(message.id, chat, message.role, message.text, index);
    }
    const term = "abc%_中文";
    const web = searchBrowserMessages(history, term);
    const native = db.prepare(searchMessagesSql).all(term, messageHitLimit).map(row => ({ ...row }));
    assert.deepEqual(native, web);
    assert.equal(web.length, messageHitLimit);
    assert.equal(web[0].messageId, "069");
    assert.equal(web[0].conversationId, "second");
    assert.equal(Array.from(web[0].snippet).length, 102);
    assert.ok(web[0].snippet.includes("ABC%_中文"));
    assert.deepEqual(searchBrowserMessages(history, "  "), []);
    assert.deepEqual(searchBrowserMessages(history, "ABC.*中文"), []);
  } finally {
    db.close();
  }
});
