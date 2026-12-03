import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAIProvider } from "../apps/gateway/src/openai.ts";
import { ProviderError } from "../apps/gateway/src/provider.ts";

const model = "gpt-6-luna";
const query = "新发布的公共交通图";
const citation = { url: "https://news.example.org/map", title: "地图", range: { start: 0, end: 2 } };
const suggestions = '<div><a href="https://www.google.com/search?q=map">搜索</a></div>';
const result = { text: "地图已更新", citations: [citation], webImages: [], searchSuggestionsHtml: suggestions,
  finishReason: "stop", usage: { inputTokens: 37, outputTokens: 3 } };
const call = (kind, args) => ({ type: "function_call", name: kind, arguments: JSON.stringify(args), call_id: "search-1", status: "completed" });
function response(output, events = []) {
  const completed = { type: "response.completed", response: { output, usage: { input_tokens: 12, output_tokens: 2 } } };
  return new Response([...events, completed].map(item => "data: " + JSON.stringify(item) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}
const job = (searchMode, imageSearch = true) => ({ messageId: "reply", inputBytes: 88,
  request: { searchMode, imageSearch, customInstructions: "这段偏好仅对聊天模型可见", messages: [
    { role: "user", parts: [{ type: "text", text: "请查一下，历史私密片段不能传给第三方。" }] },
  ] } });
const collect = (provider, mode, images, replaceGroundingText = false) => Array.fromAsync(provider.generate({
  ...job(mode, images), replaceGroundingText,
}, AbortSignal.timeout(2000)));

test("OpenAI delegates a short web query in automatic and forced modes without feeding grounded text back", async () => {
  for (const mode of ["auto", "on"]) {
    const chooser = [];
    let calls = 0;
    const provider = createOpenAIProvider("fixture", model, async (_url, init) => {
      chooser.push(JSON.parse(init.body));
      return response([call("request_web_search", { query })],
        [{ type: "response.output_text.delta", delta: "查到了。" }]);
    }, false, { groundedSearch: true, webSearchService: async (...args) => {
      calls++;
      assert.deepEqual(args.slice(0, 2), [query, "web"]);
      assert.ok(args[2] instanceof AbortSignal);
      return result;
    } });
    const events = await collect(provider, mode);
    assert.equal(chooser.length, 1);
    assert.equal(calls, 1);
    assert.ok(!chooser[0].tools.some(tool => tool.type === "web_search"));
    assert.deepEqual(chooser[0].tools.find(tool => tool.name === "request_web_search").parameters.required, ["query"]);
    if (mode === "on") {
      assert.equal(chooser[0].tool_choice.mode, "required");
      assert.deepEqual(chooser[0].tool_choice.tools.map(t => t.name).sort(), ["request_web_image_search", "request_web_search"]);
    }
    const final = events.at(-1).data;
    assert.deepEqual(final.usage, { inputTokens: 49, outputTokens: 5 });
    assert.equal(final.searchSuggestionsHtml, suggestions);
    const prefix = mode === "on" ? "" : "查到了。\n\n**Google 搜索结果**\n\n";
    assert.deepEqual(final.citations, [{ ...citation, range: { start: prefix.length, end: prefix.length + 2 } }]);
    assert.ok(events.some(e => e.event === "status" && e.data.phase === "searching"));
    assert.equal(events.filter(e => e.event === "delta").map(e => e.data.text).join(""), prefix + result.text);
  }
});

test("replacement-capable clients receive an untouched grounded answer anchored at zero", async () => {
  const provider = createOpenAIProvider("fixture", model, async () => response([call("request_web_search", { query })], [
    { type: "response.output_text.delta", delta: "Initial preamble" },
  ]), false, { groundedSearch: true, webSearchService: async () => result });
  const events = await collect(provider, "auto", true, true);
  const clear = events.findIndex(e => e.event === "status" && e.data.replaceText === true);
  assert.ok(clear > events.findIndex(e => e.event === "delta" && e.data.text === "Initial preamble"));
  assert.equal(events[clear].data.phase, "searching");
  assert.equal(events.slice(clear + 1).filter(e => e.event === "delta").map(e => e.data.text).join(""), result.text);
  assert.deepEqual(events.at(-1).data.citations, result.citations);
});

test("mixed shared web and native image search preserves gallery history and never runs ordinary OpenAI web search", async () => {
  const picture = { type: "image_result", image_url: "https://photos.example.com/map.png",
    source_website_url: citation.url, caption: "地图" };
  const sent = [];
  const provider = createOpenAIProvider("fixture", model, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return sent.length === 1 ? response([call("request_web_image_search", {})])
      : response([{ type: "web_search_call", status: "completed", results: [picture] }], [{ type: "response.web_search_call.completed" }]);
  }, false, { webSearchService: () => assert.fail("wrong search backend"), groundedSearch: true });
  const events = await collect(provider, "on");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].tools.find(t => t.type === "web_search").search_content_types, ["image", "text"]);
  assert.equal(events.at(-1).data.webImages[0].imageUrl, picture.image_url);
  assert.ok(!events.some(e => e.event === "status" && e.data.phase === "searching"));
});

test("a separate image-only backend receives no chat history and no query when search is disabled", async () => {
  const sent = [];
  let imageCalls = 0;
  const provider = createOpenAIProvider("fixture", model, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return response(sent.length === 1 ? [] : [call("request_web_image_search", { query })]);
  }, false, { webEnabled: false, imageSearchService: async (subject, kind) => {
    imageCalls++;
    assert.equal(subject, query);
    assert.equal(kind, "images");
    return { text: "暂无图片", citations: [], webImages: [], usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop" };
  } });
  await collect(provider, "off");
  assert.ok(!sent[0].tools.some(t => t.type === "web_search" || t.name?.startsWith("request_web")));
  await collect(provider, "on");
  assert.equal(imageCalls, 1);
  assert.deepEqual(sent[1].tool_choice.tools, [{ type: "function", name: "request_web_image_search" }]);
  assert.ok(!sent[1].tools.some(t => t.name === "request_web_search" || t.type === "web_search"));
});

test("OpenAI force mode rejects bypasses; delegated failures preserve usage and malformed queries never bill", async () => {
  let output = [];
  let calls = 0;
  const provider = createOpenAIProvider("fixture", model, async () => response(output), false, {
    webSearchService: async () => { calls++; throw new ProviderError("SEARCH_UNAVAILABLE", "不可用", true, { inputTokens: 5, outputTokens: 1 }); },
  });
  await assert.rejects(collect(provider, "on"), { code: "SEARCH_INCOMPLETE" });
  output = [call("request_web_search", { query: "", messages: ["extra"] })];
  await assert.rejects(collect(provider, "auto"), { code: "INVALID_SEARCH_QUERY" });
  assert.equal(calls, 0);
  output = [call("request_web_search", { query })];
  await assert.rejects(collect(provider, "auto"), { code: "SEARCH_UNAVAILABLE", usage: { inputTokens: 17, outputTokens: 3 } });
  assert.equal(calls, 1);
});
