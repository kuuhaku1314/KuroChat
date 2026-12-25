import assert from "node:assert/strict";
import test from "node:test";
import { voiceMaxText } from "@kuroneko/protocol/voice";
import { voiceInput, voiceScript } from "../apps/mobile/src/voice-script.ts";
import { replyMarkdown } from "../apps/mobile/src/reply-parts.ts";
import { quoteSource } from "../apps/mobile/src/reply-quote.ts";

test("text-only image backups keep both paragraphs when copying, quoting and reading aloud", () => {
  const before = "先画一只猫。";
  const link = "([example.org](https://example.org/pic))";
  const text = before + "画好了。" + link;
  const citations = [{ url: "https://example.org/pic", title: "来源", range: { start: text.length - link.length, end: text.length } }];
  const reply = { role: "assistant", status: "completed", text, voiceReply: true, citations };
  assert.deepEqual(voiceInput(reply), { text, citations });
  const restored = { ...reply, details: { imageAt: before.length } };
  const speech = voiceInput(restored);
  assert.equal(replyMarkdown(restored), before + "\n\n画好了。");
  assert.equal(quoteSource(restored), replyMarkdown(restored));
  assert.equal(voiceScript(speech.text, speech.citations).text, before + "\n画好了。");
});

test("narration follows visible Markdown and excludes invisible references before applying the speech budget", () => {
  const url = "https://example.org/details?data=" + "a".repeat(voiceMaxText);
  const markdown = `### 操作步骤

1. 打开 **文件管理**，选中 PDF。
2. 查看[说明文档](${url})。([example.org](${url}))

点击 \`OK\`，然后确认。\uE200cite\uE202turn0search1\uE201`;
  assert.deepEqual(voiceScript(markdown, [{ url, title: "说明文档" }]), {
    text: "操作步骤：\n第1，打开 文件管理，选中 PDF。\n第2，查看说明文档。\n点击 OK，然后确认。",
    truncated: false,
  });
});

test("narration retains code literals, numbers and units and separates adjacent table cells", () => {
  const markdown = "3. 下降了 **2.5%**。\n4. 温度是 -3°C。\n\n| 年份 | 数量 |\n| --- | --- |\n| 2026 | 432 |\n\n```js\nlet x = a * b;\n```";
  assert.equal(voiceScript(markdown).text, "第3，下降了 2.5%。\n第4，温度是 -3°C。\n年份，数量\n2026，432\nlet x = a * b;");
  assert.equal(voiceScript("![封面](https://example.org/image.png)\n\n<!-- 隐藏注释 -->").text, "");
});

test("a truncated voice preview prefers a nearby sentence boundary and never cuts a surrogate pair", () => {
  const first = "词".repeat(voiceMaxText - 21) + "。";
  assert.deepEqual(voiceScript(first + "文".repeat(80)), { text: first, truncated: true });
  const long = "A".repeat(voiceMaxText - 1);
  assert.deepEqual(voiceScript(long + "🌊"), { text: long, truncated: true });
  assert.deepEqual(voiceScript(long + "B"), { text: long + "B", truncated: false });
  const ending = "前".repeat(voiceMaxText - 2);
  for (const suffix of ["12.5%", "59:30", "English"]) {
    assert.deepEqual(voiceScript(ending + suffix), { text: ending, truncated: true });
  }
});
