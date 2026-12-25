import assert from "node:assert/strict";
import test from "node:test";
import { createGeminiProvider } from "../apps/gateway/src/gemini.ts";
import { createGeminiSearch, googleRefinement } from "../apps/gateway/src/gemini-search-service.ts";
import { googleSearchTurnNote } from "@kuroneko/protocol";
import { initialUsage, ProviderError } from "../apps/gateway/src/provider.ts";
import { createOpenAISearch } from "../apps/gateway/src/search-service.ts";

const url = "https://example.org/results?page=1#map";
const subject = "金门大桥的地图";
const answer = "🌉大桥在旧金山。";
const messageItem = {
  type: "message", content: [{ type: "output_text", text: answer, annotations: [
    { type: "url_citation", url, title: "桥梁资料", start_index: 1, end_index: 3 },
  ] }],
};
const nativeSearch = { type: "web_search_call", status: "completed", action: { sources: [{ type: "url", url }] } };
const imageResult = { type: "image_result", image_url: "https://media.example.org/bridge.jpg", source_website_url: url,
  thumbnail_url: "https://media.example.org/small.jpg", caption: "桥梁地图" };
const success = output => Response.json({ status: "completed", output, usage: { input_tokens: 11, output_tokens: 7 } });
const geminiStream = parts => new Response("data: " + JSON.stringify({
  candidates: [{ content: { parts }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 3, totalTokenCount: 9 },
}) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });

test("delegated search failures keep their tool identity, confirmed usage and cancellation", async () => {
  for (const [create, kind] of [
    [fetcher => createOpenAISearch("fixture", "gpt-6.1-terra", fetcher), "images"],
    [fetcher => createGeminiSearch("fixture", "gemini-3.1-flash-lite", fetcher), "web"],
  ]) {
    const run = (fetcher, signal = AbortSignal.timeout(2000)) => create(fetcher)(subject, kind, signal);
    for (const [status, code] of [[429, "SEARCH_RATE_LIMITED"], [403, "SEARCH_UNAVAILABLE"], [503, "SEARCH_UNAVAILABLE"]]) {
      await assert.rejects(run(async () => new Response("private", { status })), error => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.code, code);
        assert.equal(error.retryable, status !== 403);
        assert.equal(error.usage, status >= 500 ? undefined : initialUsage);
        assert.doesNotMatch(error.message, /private/);
        return true;
      });
    }
    for (const fetcher of [async () => new Response("private"), async () => { throw new TypeError("private"); }]) {
      await assert.rejects(run(fetcher), { code: "SEARCH_UNAVAILABLE", retryable: true, usage: undefined });
    }
    await assert.rejects(run(async () => Response.json(null)), { code: "SEARCH_INCOMPLETE", usage: undefined });
    const malformed = kind === "images" ? success([nativeSearch, null]) : Response.json({
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: answer }] }, groundingMetadata: { groundingChunks: [null] } }],
    });
    await assert.rejects(run(async () => malformed), { code: "SEARCH_INCOMPLETE", usage: { inputTokens: 11, outputTokens: 7 } });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    await assert.rejects(run(async () => {
      controller.abort(reason);
      throw new TypeError("aborted");
    }, controller.signal), error => error === reason);
    await assert.rejects(run(assert.fail, controller.signal), error => error === reason);
  }
});

test("a Google search rejected before generation retains the successful planning turn's usage", async () => {
  const service = createGeminiSearch("fixture", "gemini-3.1-flash-lite", async () => new Response(null, { status: 429 }));
  const provider = createGeminiProvider("fixture", "gemini-4-hydrogen", async () =>
    geminiStream([{ functionCall: { name: "request_web_search", args: { query: subject } } }]), {
    webSearchService: service, groundedSearch: true,
  });
  await assert.rejects(Array.fromAsync(provider.generate({
    request: { messages: [{ role: "user", parts: [{ type: "text", text: subject }] }], searchMode: "auto" },
    messageId: "reply", inputBytes: 60,
  }, AbortSignal.timeout(2000))), { code: "SEARCH_RATE_LIMITED", usage: { inputTokens: 6, outputTokens: 3 } });
});

test("Gemini can refine an earlier grounded result and rejects invalid turn references", async () => {
  const messages = ["第一问", googleSearchTurnNote(1), "第二项呢？"].map((text, index) => ({
    role: index % 2 ? "assistant" : "user", parts: [{ type: "text", text }],
  }));
  const history = [{ turn: 1, answer: "only the grounding service may see this answer" }];
  let calls = 0;
  const refinement = googleRefinement(messages, history, async (query, previous, signal) => {
    calls++;
    assert.equal(query, subject);
    assert.equal(previous, history[0].answer);
    assert.ok(!signal.aborted);
    return { text: answer, citations: [{ url, title: "地图" }], webImages: [], searchSuggestionsHtml: "<div>suggestions</div>", finishReason: "stop" };
  });
  for (const args of [{ turn: 2, query: subject }, { turn: 1, query: " " }, { turn: 1, query: subject, extra: true }]) {
    assert.equal(refinement(args), undefined);
  }
  const provider = createGeminiProvider("fixture", "gemini-4-hydrogen", async (_url, init) => {
    assert.ok(!init.body.includes(history[0].answer));
    assert.ok(JSON.parse(init.body).tools[0].functionDeclarations.some(f => f.name === "refine_web_search"));
    return geminiStream([{ text: "我来核实。" }, { functionCall: { name: "refine_web_search", args: { turn: 1, query: subject } } }]);
  }, { search: true });
  const events = await Array.fromAsync(provider.generate({ request: { messages, searchMode: "auto" }, messageId: "reply",
    inputBytes: 60, replaceGroundingText: true, refineGoogleSearch: refinement }, AbortSignal.timeout(2000)));
  assert.equal(calls, 1);
  const start = events.findIndex(e => e.data.replaceText === true);
  assert.ok(start > 0);
  assert.equal(events.slice(start).filter(e => e.event === "delta").map(e => e.data.text).join(""), answer);
  assert.ok(events.at(-1).data.searchSuggestionsHtml);
});

test("the independent OpenAI search receives only the bounded query and maps code-point citations to app offsets", async () => {
  const signal = AbortSignal.timeout(5000);
  let calls = 0;
  const search = createOpenAISearch("fixture", "gpt-6.1-terra", async (endpoint, options) => {
    calls++;
    assert.equal(endpoint, "https://api.openai.com/v1/responses");
    assert.equal(options.signal, signal);
    const body = JSON.parse(options.body);
    assert.equal(body.input, subject);
    assert.equal(body.model, "gpt-6.1-terra");
    assert.equal(body.store, false);
    assert.equal(body.tools[0].type, "web_search");
    assert.equal(body.tools[0].image_settings, undefined);
    assert.deepEqual(body.tool_choice, { type: "web_search" });
    return success([nativeSearch, messageItem]);
  });
  const result = await search(subject, "web", signal);
  assert.equal(result.text, answer);
  assert.deepEqual(result.citations, [{ url, title: "桥梁资料", range: { start: 2, end: 4 } }]);
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7 });
  assert.equal(result.finishReason, "stop");
  await assert.rejects(search("q".repeat(1000), "web", signal), { code: "INVALID_SEARCH_QUERY" });
  await assert.rejects(search(subject, "web", AbortSignal.abort()), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("Gemini can use shared image search without emitting a transient Google grounding event or sending its private conversation", async () => {
  const signal = AbortSignal.timeout(5000);
  let count = 0;
  const service = createOpenAISearch("fixture", "gpt-6.1-terra", async (_url, options) => {
    count++;
    const body = JSON.parse(options.body);
    assert.equal(body.input, subject + "\n" + "桥塔近景");
    assert.ok(!options.body.includes("private context"));
    assert.ok(body.include.includes("web_search_call.results"));
    assert.deepEqual(body.tools[0].search_content_types, ["image", "text"]);
    return success([{ ...nativeSearch, results: [imageResult, imageResult, { ...imageResult, image_url: "http://unusable.test/" }] }, messageItem]);
  });
  const preamble = "我来看看。";
  const provider = createGeminiProvider("fixture2", "gemini-4-hydrogen", async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.ok(request.contents.some(c => c.parts.some(p => p.text === "private context")));
    const declarations = request.tools[0].functionDeclarations;
    assert.ok(declarations.some(v => v.name === "request_web_search" && !v.parametersJsonSchema.properties.query));
    assert.ok(declarations.some(v => v.name === "request_web_image_search" && v.parametersJsonSchema.properties.query));
    return geminiStream([{ text: preamble }, { functionCall: { name: "request_web_image_search", args: { query: subject } } },
      { functionCall: { name: "request_web_image_search", args: { query: "桥塔近景" } } }]);
  }, { search: true, imageSearchService: service });
  const events = await Array.fromAsync(provider.generate({ messageId: "live", inputBytes: 32,
    request: { searchMode: "auto", imageSearch: true, messages: [
      { role: "user", parts: [{ type: "text", text: "private context" }] },
      { role: "assistant", parts: [{ type: "text", text: "你好" }] },
      { role: "user", parts: [{ type: "text", text: "现在找图片" }] },
    ] } }, signal));
  assert.equal(count, 1);
  assert.equal(provider.model.liveSearch, true);
  assert.equal(provider.model.imageSearch, true);
  assert.ok(!events.some(e => e.event === "status" && e.data.phase === "searching"));
  const done = events.at(-1).data;
  const text = events.filter(e => e.event === "delta").map(e => e.data.text).join("");
  assert.equal(text.slice(done.citations[0].range.start, done.citations[0].range.end), "大桥");
  assert.deepEqual(done.webImages, [{ imageUrl: imageResult.image_url, sourceUrl: url, thumbnailUrl: imageResult.thumbnail_url, caption: imageResult.caption }]);
  assert.equal(done.searchSuggestionsHtml, undefined);
  assert.deepEqual(done.usage, { inputTokens: 17, outputTokens: 10 });
});

test("delegated web search remains resumable and only registers the configured tools when online search is enabled", async () => {
  const job = { inputBytes: 7, messageId: "short", request: { messages: [{ role: "user", parts: [{ type: "text", text: "查询" }] }] } };
  const turns = [];
  let invocations = 0;
  const provider = createGeminiProvider("fixture", "gemini-4-neon", async (_url, options) => {
    const declarations = JSON.parse(options.body).tools[0].functionDeclarations;
    turns.push(declarations.map(tool => tool.name));
    return geminiStream(turns.length === 1 ? [{ text: "你好" }] : [{ functionCall: { name: "request_web_search", args: { query: subject } } }]);
  }, { webSearchService: async (query, kind, signal) => {
    assert.equal(query, subject);
    assert.equal(kind, "web");
    assert.ok(!signal.aborted);
    invocations++;
    return { text: answer, citations: [{ url, title: "地图" }], webImages: [], finishReason: "stop", usage: { inputTokens: 2, outputTokens: 1 } };
  } });
  assert.equal(provider.model.liveSearch, undefined);
  for (const mode of ["off", "auto"]) {
    const events = await Array.fromAsync(provider.generate({ ...job, request: { ...job.request, searchMode: mode } }, AbortSignal.timeout(1000)));
    assert.equal(events.at(-1).event, "done");
    if (mode === "auto") assert.equal(events.at(-1).data.citations[0].url, url);
  }
  assert.equal(invocations, 1);
  assert.ok(!turns[0].includes("request_web_search") && turns[1].includes("request_web_search"));
  assert.ok(!turns[1].includes("request_web_image_search"));
});

test("delegated OpenAI search uses only completed calls for sources and image results", async () => {
  const search = output => createOpenAISearch("fixture", "gpt-6.1-terra", async () => success(output));
  const signal = AbortSignal.timeout(1000);
  const other = "https://example.org/unchecked";
  for (const status of [undefined, "in_progress", "failed"]) {
    const unconfirmed = { ...nativeSearch, status, action: { sources: [{ type: "url", url: other }] }, results: [imageResult] };
    for (const kind of ["web", "images"]) {
      await assert.rejects(search([unconfirmed, messageItem])(subject, kind, signal), {
        code: "SEARCH_INCOMPLETE", usage: { inputTokens: 11, outputTokens: 7 },
      });
    }
    const mixed = await search([unconfirmed, nativeSearch])(subject, "images", signal);
    assert.deepEqual(mixed.webImages, []);
    assert.deepEqual(mixed.citations.map(c => c.url), [url]);
    const markdown = { type: "message", content: [{ type: "output_text", text: "[地图](" + other + ")" }] };
    await assert.rejects(search([nativeSearch, unconfirmed, markdown])(subject, "web", signal), { code: "SEARCH_NO_SOURCES" });
  }
});

test("search failures preserve Gemini usage and empty image results cannot claim an image exists", async () => {
  const unknown = createOpenAISearch("fixture", "gpt-6.1-terra", async () => success([messageItem]));
  await assert.rejects(unknown(subject, "web", AbortSignal.timeout(1000)), { code: "SEARCH_INCOMPLETE" });
  const empty = createOpenAISearch("fixture", "gpt-6.1-terra", async () => success([nativeSearch, messageItem]));
  const result = await empty(subject, "images", AbortSignal.timeout(1000));
  assert.deepEqual(result.webImages, []);
  assert.match(result.text, /没有返回可展示的图片/);
  assert.equal(result.citations[0].range, undefined);
  const pagesOnly = createOpenAISearch("fixture", "gpt-6.1-terra", async () => success([{
    type: "web_search_call", status: "completed", action: { sources: [{ type: "url", url }] },
  }]));
  const pages = await pagesOnly(subject, "images", AbortSignal.timeout(1000));
  assert.equal(pages.citations[0].url, url);
  assert.match(pages.text, /参考来源/);
  const provider = createGeminiProvider("fixture", "gemini-4-neon", async () =>
    geminiStream([{ functionCall: { name: "request_web_search", args: { query: subject } } }]), {
    webSearchService: createOpenAISearch("fixture", "gpt-6.1-terra", async () => new Response(null, { status: 429 })),
  });
  const job = { messageId: "limited", inputBytes: 32, request: { searchMode: "auto", messages: [{ role: "user", parts: [{ type: "text", text: subject }] }] } };
  await assert.rejects(Array.fromAsync(provider.generate(job, AbortSignal.timeout(1000))),
    e => e.code === "SEARCH_RATE_LIMITED" && e.usage.inputTokens === 6 && e.usage.outputTokens === 3);
});

test("Gemini clears the planning preamble before displaying a shared Google grounded reply", async () => {
  const citations = [{ url, title: "地图", range: { start: 2, end: 4 } }];
  const provider = createGeminiProvider("fixture", "gemini-4-neon", async () => geminiStream([
    { text: "先查一下" }, { functionCall: { name: "request_web_search", args: { query: subject } } },
  ]), { groundedSearch: true, webSearchService: async () => ({
    text: answer, citations, webImages: [], searchSuggestionsHtml: "<div>Search</div>", finishReason: "stop",
  }) });
  const events = await Array.fromAsync(provider.generate({ inputBytes: 8, messageId: "reply", replaceGroundingText: true,
    request: { searchMode: "auto", messages: [{ role: "user", parts: [{ type: "text", text: subject }] }] },
  }, AbortSignal.timeout(1000)));
  const reset = events.findIndex(e => e.event === "status" && e.data.replaceText);
  assert.ok(reset > events.findIndex(e => e.event === "delta" && e.data.text === "先查一下"));
  assert.equal(events.slice(reset).find(e => e.event === "delta").data.text, answer);
  assert.deepEqual(events.at(-1).data.citations, citations);
});
