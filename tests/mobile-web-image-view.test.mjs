import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { transformSync } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Load the real React components with the same automatic JSX runtime used by Vite.
const jsxHook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("./") && context.parentURL?.includes("/apps/mobile/src/") && !/\.\w+$/.test(specifier)) {
      for (const ext of [".ts", ".tsx"]) {
        const url = new URL(specifier + ext, context.parentURL);
        if (existsSync(url)) return { shortCircuit: true, url: url.href };
      }
    }
    return next(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const source = readFileSync(new URL(url), "utf8");
    return { format: "module", shortCircuit: true, source: transformSync(source, { loader: "tsx", jsx: "automatic" }).code };
  },
});
const { WebImageResults, WebImageCard } = await import("../apps/mobile/src/WebImageResults.tsx");
const { ChatContent } = await import("../apps/mobile/src/ChatContent.tsx");
jsxHook.deregister();

const result = {
  imageUrl: "https://images.example.com/original.jpg",
  thumbnailUrl: "https://images.example.com/thumb.jpg",
  sourceUrl: "https://example.com/photo",
  caption: "山上的猫",
};
const render = (Component, props) => renderToStaticMarkup(createElement(Component, props));

test("the streaming reply renders Markdown as its syntax arrives", () => {
  function preview(text) {
    const message = { id: "a", role: "assistant", status: "streaming", text };
    return render(ChatContent, { messages: [message], conversationId: "thread", receipts: new Map() });
  }
  const source = "## 步骤\n\n1. **准备**\n2. 倒水\n\n";
  const code = preview(source + "```js\nconst n = 3;");
  assert.match(code, /<h2>步骤<\/h2>/);
  assert.match(code, /<ol>[\s\S]*<li><strong>准备<\/strong><\/li>/);
  assert.match(code, /<pre><code class="language-js">const n = 3;/);
  assert.doesNotMatch(preview("| 水 | 粉 |"), /<table>/);
  assert.match(preview("| 水 | 粉 |\n| --- | --- |\n| 16 | 1 |"), /<table>[\s\S]*<td>16<\/td>/);
  assert.doesNotMatch(preview("$$\n\\frac{1}"), /class="katex|katex-error/);
  assert.match(preview("$$\n\\frac{1}{2}\n$$"), /class="katex"/);
  assert.doesNotMatch(preview("<script>alert(1)</script>\n\n![remote](https://example.com/a.png)"), /<script>|<img /);
});

test("only the latest reply and the selected message show contextual actions, including past image search replies", () => {
  const messages = ["user", "assistant", "user", "assistant"].map((role, index) => ({
    id: String(index), role, status: "completed", text: "消息" + index, createdAt: new Date(2025, 2, 1, index, 5).getTime(),
    ...(role === "assistant" ? { details: { usage: { inputTokens: 9, outputTokens: 4 } } } : {}),
  }));
  messages[1].webImages = [result];
  const actions = selectedMessage => {
    const html = render(ChatContent, { messages, conversationId: "thread", selectedMessage, receipts: new Map(), ready: true });
    const visibleTimes = [...html.matchAll(/<time\b[^>]*>(\d{2}:\d{2})<\/time>/g)].map(match => match[1]);
    assert.deepEqual(visibleTimes, selectedMessage === null ? [] : [`0${selectedMessage}:05`]);
    return ["复制这条消息", "编辑最后一条提问", "复制回复", "更多操作", "重新生成"].map(label =>
      html.split(`aria-label="${label}"`).length - 1);
  };
  assert.deepEqual(actions(null), [0, 0, 1, 1, 1]);
  assert.deepEqual(actions("0"), [1, 0, 1, 1, 1]);
  assert.deepEqual(actions("1"), [0, 0, 2, 2, 1]);
  assert.deepEqual(actions("2"), [1, 1, 1, 1, 1]);
  assert.deepEqual(actions("3"), [0, 0, 1, 1, 1]);
});

test("completed and retained replies number their deduplicated citations only in the sources list", () => {
  const user = { id: "q", role: "user", status: "completed", text: "Find sources", createdAt: 1 };
  const reply = {
    id: "a", role: "assistant", status: "completed", text: "Cat Moon Cat", createdAt: 2,
    citations: [
      { title: "Cat", url: "https://example.com/cat", range: { start: 0, end: 3 } },
      { title: "Moon", url: "https://example.com/moon", range: { start: 4, end: 8 } },
      { title: "Cat", url: "https://example.com/cat", range: { start: 9, end: 12 } },
    ],
  };
  const stream = { ...reply, id: "stream", status: "streaming", text: "**partial**", citations: [] };
  for (const messages of [[user, reply, { ...user, id: "q2" }, stream], [user, { ...stream, replacing: { user, reply } }]]) {
    const html = render(ChatContent, { messages, conversationId: "thread", ready: true, receipts: new Map() });
    assert.match(html, /<p><a [^>]*>Cat<\/a> <a [^>]*>Moon<\/a> <a [^>]*>Cat<\/a><\/p>/);
    assert.doesNotMatch(html, /class="citation-link"/);
    const sources = html.split('aria-label="参考来源"')[1].split("</section>")[0];
    assert.deepEqual([...sources.matchAll(/href="([^"]+)"/g)].map(m => m[1]), ["https://example.com/cat", "https://example.com/moon"]);
    assert.deepEqual([...sources.matchAll(/class="source-number">(\d+)<\/span>/g)].map(m => m[1]), ["1", "2"]);
  }
});

test("search results start expanded with up to three validated, lazily loaded images", () => {
  const images = [0, 1, 2, 3].map((index) => ({
    ...result, imageUrl: result.imageUrl + "?id=" + index, sourceUrl: result.sourceUrl + index,
  }));
  images.unshift({ ...result, imageUrl: "http://127.0.0.1/private" });
  const html = render(WebImageResults, { images });
  assert.match(html, /收起图片（3）/);
  assert.match(html, /aria-expanded="true"/);
  assert.equal((html.match(/<img /g) ?? []).length, 3);
  assert.equal((html.match(/<a /g) ?? []).length, 6);
  assert.match(html, /href="https:\/\/example.com\/photo0"/);
  assert.doesNotMatch(html, /<link |127\.0\.0\.1|\/photo3/);
  assert.deepEqual([...html.matchAll(/图 ([1-3]) · 山上的猫/g)].map((match) => match[1]), ["1", "2", "3"]);
  const withoutCaptions = render(WebImageResults, { images: images.slice(1, 3).map(({ caption, ...item }) => item) });
  assert.match(withoutCaptions, /<strong>图 2<\/strong>/);
  assert.equal(render(WebImageResults, { images: [] }), "");
});

test("expanded cards use lazy no-referrer thumbnails and keep original and source URLs clickable", () => {
  const html = render(WebImageCard, { image: result, expanded: true });
  assert.match(html, /<img [^>]*src="https:\/\/images.example.com\/thumb.jpg"/);
  assert.match(html, /loading="lazy"/);
  assert.match(html, /referrerPolicy="no-referrer"/i);
  assert.match(html, /href="https:\/\/images.example.com\/original.jpg"/);
  assert.match(html, /href="https:\/\/example.com\/photo"/);
  const { thumbnailUrl, ...originalOnly } = result;
  assert.match(render(WebImageCard, { image: originalOnly, expanded: true }), /src="https:\/\/images.example.com\/original.jpg"/);
  const collapsed = render(WebImageCard, { image: result, expanded: false });
  assert.doesNotMatch(collapsed, /<img /);
  assert.match(collapsed, /href="https:\/\/example.com\/photo"/);
});
