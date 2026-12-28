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
const { ReplyDetailsPanel, SourcesPanel } = await import("../apps/mobile/src/ReplyDetails.tsx");
const { HandoffPanel, HandoffChip } = await import("../apps/mobile/src/HandoffPanel.tsx");
const { SettingsPanel, HistoryPanel, ManagePanel, InstructionsPanel } = await import("../apps/mobile/src/Panels.tsx");
const { defaultPreferences } = await import("../apps/mobile/src/chat-model.ts");
jsxHook.deregister();

const result = {
  imageUrl: "https://images.example.com/original.jpg",
  thumbnailUrl: "https://images.example.com/thumb.jpg",
  sourceUrl: "https://example.com/photo",
  caption: "山上的猫",
};
const render = (Component, props) => renderToStaticMarkup(createElement(Component, props));

test("summary handoff previews stay separate from the first question and can be edited before sending", () => {
  const draft = { title: "读书会", summary: "预算调整为 1650 元。" };
  const props = { messages: [], receipts: new Map(), conversationId: null, hasHandoff: true };
  const welcome = render(ChatContent, props);
  assert.match(welcome, /摘要会随第一条消息发送/);
  assert.doesNotMatch(welcome, /suggestions-grid/);
  assert.match(render(HandoffChip, { value: draft }), /查看或编辑对话摘要[\s\S]*移除对话摘要/);
  assert.match(render(HandoffPanel, { draft }), /预算调整为 1650 元。[\s\S]*保存修改/);
  const messages = [
    { id: "u", role: "user", status: "completed", text: "还剩多少？", details: { handoff: draft } },
    { id: "a", role: "assistant", status: "completed", text: "还需要知道已支出的金额。" },
  ];
  const sent = render(ChatContent, { ...props, messages, hasHandoff: false, conversationId: "thread" });
  assert.match(sent, /<details class="sent-handoff">.*读书会.*1650.*<\/details>.*class="user-text">还剩多少？</);
  assert.equal(sent.match(/1650/g)?.length, 1);
  const start = render(HandoffPanel, { source: { messages, conversation: { title: draft.title }, label: "助手" } });
  assert.match(start, /生成摘要/);
  assert.match(start, /自己填写摘要/);
  assert.doesNotMatch(start, /预算调整|还剩多少/);
});

test("new chats default to automatic answer length and show the saved preference independently of style", () => {
  const initial = render(InstructionsPanel, { value: "" });
  assert.match(initial, /aria-pressed="true">自动/);
  assert.match(initial, /仅对新对话生效/);
  for (const [detail, label] of [["detailed", "详细"], ["brief", "简洁"]]) {
    const panel = render(InstructionsPanel, { value: "用日语回答", detail });
    assert.ok(panel.includes('aria-pressed="true">' + label));
    assert.match(panel, /用日语回答/);
    assert.match(panel, /恢复默认/);
  }
});

test("pinned chats form one group in pin order and leave the chronological history untouched", () => {
  const conversations = ["新对话", "上次置顶", "刚刚置顶", "其他对话"].map((title, i) =>
    ({ id: String(i), title, updatedAt: Date.now() - i, pinnedAt: [undefined, 10, 20, undefined][i] }));
  const history = render(HistoryPanel, { conversations });
  assert.deepEqual(Array.from(history.matchAll(/class="history-name">([^<]+)/g), m => m[1]),
    ["刚刚置顶", "上次置顶", "新对话", "其他对话"]);
  assert.equal(history.match(/已置顶/g)?.length, 1);
  assert.equal(conversations[0].title, "新对话");
  assert.match(render(ManagePanel, { item: conversations[0] }), /置顶这条对话/);
  assert.match(render(ManagePanel, { item: conversations[1] }), /取消置顶/);
});

test("quote follow-ups stay in the details sheet and indicate when the composer is full", () => {
  const details = { usage: { inputTokens: 21, outputTokens: 9 } };
  const sheet = options => render(ReplyDetailsPanel, { details, ...options });
  assert.doesNotMatch(sheet({}), /引用追问/);
  assert.match(sheet({ quote() {} }), /引用追问[\s\S]+输入 Token/);
  assert.match(sheet({ noRoom: true }), /disabled=""[\s\S]+引用追问[\s\S]+剩余空间不足/);
  const html = render(ChatContent, { conversationId: "thread", receipts: new Map(),
    messages: [{ id: "a", role: "assistant", status: "completed", text: "正文", details }] });
  assert.match(html, /更多操作/);
  assert.doesNotMatch(html, /引用追问/);
});

test("voice settings show the same four styles for each speech service and honor the current model", () => {
  const base = { key: "openai", label: "Assistant", reasoningEfforts: ["low"], searchModes: ["off"] };
  const settings = (capabilities) => {
    const model = { ...base, ...capabilities };
    return render(SettingsPanel, { preferences: { ...defaultPreferences, voice: "verse" }, model,
      models: [model, { ...base, key: "other", voice: true }], voicePreview: { playback: null } });
  };
  for (const props of [{ voice: true }, { transcriptionProvider: "openai", speechProvider: "gemini" }]) {
    const html = settings(props);
    for (const style of ["温暖", "沉稳", "亲切", "活泼"]) assert.ok(html.includes(`aria-label="试听${style}"`));
    assert.match(html, /aria-pressed="true">活泼/);
    assert.match(html, /语音提问后自动朗读/);
    assert.doesNotMatch(html, /Coral|Alloy|Sage|Verse|Sulafat|Kore|Achird|Puck/);
  }
  assert.doesNotMatch(settings({ transcriptionProvider: "openai" }), /朗读风格|语音提问后自动朗读/);
  assert.doesNotMatch(settings({ speechProvider: "gemini" }), /语音提问后自动朗读/);
  assert.match(settings({ speechProvider: "gemini" }), /朗读风格/);
});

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

test("only persistent voice replies show the synthesis action", () => {
  const html = options => render(ChatContent, {
    conversationId: "thread", receipts: new Map(), canSynthesizeVoice: true,
    messages: [{ id: "a", role: "assistant", status: "completed", voiceReply: true, text: "正文", ...options }],
  });
  assert.match(html({ citations: [{ url: "https://example.org", title: "article" }] }), />朗读</);
  for (const flags of [{ voiceReply: false }, { imageGeneration: true }, { googleSearch: true },
    { details: { googleSearch: true } }, { searchSuggestionsHtml: "<div>search</div>" }]) {
    assert.doesNotMatch(html(flags), />朗读</);
  }
});

test("the settings switch follows the effective mode when the saved search mode is unavailable", () => {
  const model = { key: "gemini-4-neon", label: "Gemini", reasoningEfforts: ["low"], searchModes: ["off", "auto"] };
  const renderSettings = searchMode => render(SettingsPanel, {
    preferences: { ...defaultPreferences, searchMode }, model, models: [model], voicePreview: { playback: null },
  });
  assert.match(renderSettings("on"), /aria-checked="true" aria-label="联网搜索"/);
  assert.match(renderSettings("off"), /aria-checked="false" aria-label="联网搜索"/);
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

test("source-only replies offer the complete source list with other message actions, including retained replies", () => {
  const user = { id: "q", role: "user", status: "completed", text: "Find sources", createdAt: 1 };
  const reply = {
    id: "a", role: "assistant", status: "completed", text: "Cat and Moon", createdAt: 2,
    citations: [
      { title: "Cat", url: "https://example.com/cat" },
      { title: "Moon", url: "https://example.com/moon" },
      { title: "Cat again", url: "https://example.com/cat" },
      { title: "Sky", url: "https://sky.example.org/sky" },
      { title: "Sun", url: "https://sun.example.org/sun" },
      { title: "Earth", url: "https://earth.example.org/earth" },
    ],
  };
  const stream = { ...reply, id: "stream", status: "streaming", text: "**partial**", citations: [] };
  const later = [user, reply, { ...user, id: "q2" }, stream];
  const chat = (messages, selectedMessage = null) => render(ChatContent, {
    messages, selectedMessage, conversationId: "thread", ready: true, receipts: new Map(),
  });
  assert.doesNotMatch(chat(later), /查看全部来源/);
  for (const html of [chat([user, reply]), chat(later, "a"), chat([user, { ...stream, replacing: { user, reply } }])]) {
    assert.match(html, /<p>Cat and Moon<\/p>/);
    assert.match(html, /aria-label="查看全部来源（5）"/);
    assert.equal((html.match(/class="source-mark"/g) ?? []).length, 3);
    assert.doesNotMatch(html, /aria-label="来源列表"|<img /);
  }
});

test("the sources sheet lists every page in order, including different pages from the same site", () => {
  const sources = [
    { title: "Cat", url: "https://example.com/cat", siteName: "Field Notes" },
    { title: "Moon", url: "https://example.com/moon" },
    { title: "Sky", url: "https://developer.mozilla.org/en-US/docs/Web" },
    { title: "Sun", url: "https://sun.example.org/sun" },
    { title: "Earth", url: "https://earth.example.org/earth" },
  ];
  const html = render(SourcesPanel, { sources, close() {} });
  assert.match(html, /<dialog[^>]+class="dialog sheet handle-only"[^>]+aria-label="参考来源"/);
  assert.match(html, /class="sheet-handle-button" aria-label="关闭"/);
  assert.match(html, /<ol[^>]+aria-label="来源列表">/);
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(m => m[1]), sources.map(s => s.url));
  assert.deepEqual([...html.matchAll(/class="source-sheet-title">([^<]+)</g)].map(m => m[1]), sources.map(s => s.title));
  assert.deepEqual([...html.matchAll(/class="source-sheet-domain">([^<]+)</g)].map(m => m[1]), sources.map(s => new URL(s.url).hostname));
  assert.match(html, /Field Notes<\/span>/);
  assert.match(html, /MDN Web Docs<\/span>/);
  assert.doesNotMatch(html, /<img /);
});

test("sources without a page title show the full URL so pages from one site remain distinguishable", () => {
  const sources = [
    { title: " www.GitHub.com ", url: "https://www.github.com/example/first?tab=code#usage" },
    { title: "GitHub", url: "https://github.com/example/second?tab=issues#item" },
    { title: "", url: "https://github.com/example/third#readme" },
    { title: "GitHub Releases", url: "https://github.com/example/releases" },
  ];
  const html = render(SourcesPanel, { sources, close() {} });
  assert.deepEqual([...html.matchAll(/class="source-sheet-title">([^<]+)</g)].map(m => m[1]),
    [sources[0].url, sources[1].url, sources[2].url, "GitHub Releases"]);
});

test("a paragraph opens the sources sheet for both a single citation and a same-site group", () => {
  const source = "See Github.";
  const first = { title: "One", url: "https://github.com/example/one", range: { start: 4, end: 10 } };
  const second = { ...first, title: "Two", url: "https://github.com/example/two" };
  for (const citations of [[first], [first, second]]) {
    const html = render(ChatContent, {
      messages: [{ id: "a", role: "assistant", status: "completed", text: source, createdAt: 1, citations }],
      conversationId: "thread", ready: true, receipts: new Map(), openSources() {},
    });
    assert.match(html, /<button[^>]+class="source-chip"[^>]+aria-haspopup="dialog"/);
    assert.ok(html.includes(`aria-label="查看全部来源（${citations.length}）"`));
    assert.equal(html.includes("+1"), citations.length === 2);
    assert.doesNotMatch(html, /<a [^>]*href="https:\/\/github\.com/);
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

test("ordered images and text are rendered consistently for current and replaced turns", () => {
  const intro = "先绘制**星空**。", outro = "图中有流星。";
  const image = { id: "photo", name: "图", dimensions: { width: 864, height: 1536 } };
  const message = { id: "a", role: "assistant", status: "completed", text: intro + outro,
    image, imageGeneration: true, details: { imageAt: intro.length } };
  const html = options => render(ChatContent, { conversationId: "thread", messages: [{ ...message, ...options }], receipts: new Map() });
  const output = html({ citations: [{ url: "https://example.org/help", title: "说明", range: { start: intro.length, end: intro.length + 3 } }] });
  assert.match(output, /先绘制<strong>星空<\/strong>[\s\S]+点击放大查看生成的图片[\s\S]+图中有流星。[\s\S]*source-chip/);
  assert.equal((output.match(/class="source-chip"/g) ?? []).length, 1);
  const failed = html({ details: { ...message.details, followupIncomplete: true } });
  assert.match(failed, /图中有流星。[\s\S]*图片已保存，后续文字未完成/);
  const previous = html({ replacing: { user: { text: "原问题" }, reply: message }, text: "新回复", image: undefined, status: "streaming" });
  assert.match(previous, /原问题[\s\S]+先绘制[\s\S]+点击放大查看生成的图片[\s\S]+图中有流星。[\s\S]+新回复/);
  assert.match(html({ details: { imageAt: 0 } }), /点击放大查看生成的图片[\s\S]+先绘制/);
  assert.doesNotMatch(html({ text: "", details: { imageAt: 0 } }), /class="markdown"/);
  const reviewing = text => render(ChatContent, {
    conversationId: "thread", messages: [{ ...message, text, status: "streaming" }], receipts: new Map(), phase: "reviewing_image",
  });
  assert.match(reviewing(intro), /点击放大查看生成的图片[\s\S]+正在查看成品/);
  assert.doesNotMatch(reviewing(intro + "图"), /正在查看成品/);
  assert.match(html({ image: undefined, imageGeneration: false }), /先绘制[\s\S]*<\/div><div class="markdown"><p>图中有流星/);
});
