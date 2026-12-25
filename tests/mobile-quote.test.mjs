import assert from "node:assert/strict";
import test from "node:test";
import { maxTextPartLength } from "@kuroneko/protocol/context-budget";
import { canQuoteReply, quoteDraft, quoteSource } from "../apps/mobile/src/reply-quote.ts";
import { composerBudget } from "../apps/mobile/src/chat-model.ts";
import { emptyDraft } from "../apps/mobile/src/drafts.ts";

const reply = { role: "assistant", status: "completed", text: "请提取正文。", error: null };

test("a follow-up quotes visible content in order without signed links, media, sources or hidden syntax", () => {
  const lead = "## 关键点\n\n看**正文**和[说明](https://example.com/secret?token=private)。([example.org](https://example.org/reference))";
  const tail = "再单击 `确定`。\n\n![示意图](https://example.org/poster)\n<!-- hidden -->\n\n\uE200cite\uE202turn1search2\uE201";
  const source = quoteSource({ ...reply, text: lead + tail, imageGeneration: true, image: { id: "generated" },
    details: { imageAt: lead.length, usage: { inputTokens: 45 } }, artifacts: [{ name: "private.pdf" }],
    citations: [{ url: "https://example.org/reference", title: "参考来源" }] });
  assert.equal(source, "关键点\n看正文和说明。\n\n再单击 确定。");
  assert.equal(quoteSource({ ...reply, text: "<!-- hidden -->\n\n![图](https://example.org/pic)" }), "");
  assert.equal(quoteSource({ ...reply, text: "https://example.org/private?token=hidden" }), "");
});

test("temporary, failed or incomplete replies cannot enter a draft", () => {
  for (const flags of [{ role: "user" }, { status: "interrupted" }, { status: "streaming" }, { status: "failed" },
    { googleSearch: true }, { searchSuggestionsHtml: "<div>result</div>" }, { details: { googleSearch: true } },
    { resumeRequestId: "unconfirmed" }, { cancelRequested: true }, { replacing: {} }, { text: " " }]) {
    assert.equal(canQuoteReply({ ...reply, ...flags }), false);
    assert.equal(quoteSource({ ...reply, ...flags }), "");
  }
});

test("a follow-up keeps existing drafts, marks excerpts, preserves emoji and leaves room for typing", () => {
  const previous = { text: "已有草稿\n仍要保留", fromVoice: true, shareId: "draft-share" };
  assert.deepEqual(quoteDraft("上文\n第二行", previous, 500), { ...previous, text: "> 上文\n> 第二行\n\n" + previous.text });
  const family = "👩‍👩‍👧‍👦";
  const long = quoteDraft("答".repeat(239) + family + "结尾", emptyDraft, 4096);
  assert.equal(long.text, "> " + "答".repeat(239) + family + "…（节选）\n\n");
  const short = quoteDraft("一段话\n".repeat(100), previous, 180);
  assert.ok(short.text.includes("…（节选）"));
  assert.ok(short.text.endsWith(previous.text));
  assert.equal(composerBudget({ available: 180, limit: 12288 }, short.text + "接下来呢？").blocked, false);
  assert.equal(quoteDraft("正文", previous, 20), undefined);
  assert.equal(quoteDraft("正文", { text: "a".repeat(maxTextPartLength - 1), fromVoice: false }, 100000), undefined);
  assert.equal(quoteDraft("", previous, 300), undefined);
});
