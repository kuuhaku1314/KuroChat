import assert from "node:assert/strict";
import test from "node:test";
import { assistantPrompt, assistantPromptFor } from "../apps/gateway/src/assistant-prompt.ts";
import { assistantTools } from "../apps/gateway/src/assistant-tools.ts";
import { createOpenAIProvider } from "../apps/gateway/src/openai.ts";
import { openAIFetch } from "../apps/gateway/src/openai-relay.ts";
import { availableProviders } from "../apps/gateway/src/providers.ts";
import vercelRelay from "../deploy/vercel/api/openai-responses.js";

const fixtureKey = "synthetic-openai-key";
const modelId = "gpt-6-luna";
const input = {
  inputBytes: 42,
  messageId: "test-message",
  request: {
    messages: [
      { role: "user", parts: [{ type: "text", text: "你好" }] },
      { role: "assistant", parts: [{ type: "text", text: "你好！" }] },
      { role: "user", parts: [
        { type: "text", text: "请描述图片 🌙" },
        { type: "inlineImage", mimeType: "image/jpeg", data: "fixture-image-data" },
      ] },
    ],
  },
};

function fixtureStream(...payloads) {
  return new Response(payloads.map((payload) => `event: ${payload.type}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`).join(""), {
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

test("OpenAI accepts a completed search event larger than a text delta", async () => {
  const sources = Array.from({ length: 40 }, (_, index) => ({
    type: "url", url: "https://example.org/" + index + "/" + "q".repeat(1800),
  }));
  const provider = createOpenAIProvider(fixtureKey, modelId, async () => fixtureStream({
    type: "response.completed", response: {
      output: [{ type: "web_search_call", status: "completed", action: { sources } }], usage: { input_tokens: 20, output_tokens: 3 },
    },
  }));
  const job = { ...input, request: { ...input.request, searchMode: "on" } };
  const events = await Array.fromAsync(provider.generate(job, new AbortController().signal));
  assert.equal(events.at(-1).event, "done");
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 20, outputTokens: 3 });
});

test("Vercel streams Responses and forwards files, audio, and images with separate credentials", { timeout: 3_000 }, async (t) => {
  const { mock } = t;
  const token = "synthetic-relay-token".padEnd(43, "_");
  const origin = "https://relay.example.test";
  const relayUrl = `${origin}/api/openai-responses`;
  for (const [name, value] of Object.entries({ OPENAI_API_KEY: fixtureKey, OPENAI_TEXT_RELAY_TOKEN: token })) {
    const saved = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
  }

  const relay = openAIFetch({ OPENAI_TEXT_RELAY_ORIGIN: origin, OPENAI_TEXT_RELAY_TOKEN: token });
  const abort = new AbortController();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const completed = { type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 3 } } };
  let upstreamSignal;
  const upstreamPaths = [];
  const requests = mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(relayUrl)) {
      assert.equal(init.headers.get("Authorization"), `Bearer ${token}`);
      const request = new Request(url, init.method === "DELETE" ? { ...init, body: new Uint8Array(0) } : init);
      request.headers.set("CF-Connecting-IP", "192.0.2.1");
      request.headers.set("Cookie", "synthetic-device-cookie=1");
      return vercelRelay.fetch(request);
    }
    const upstream = new URL(url);
    assert.equal(upstream.origin, "https://api.openai.com");
    upstreamPaths.push(upstream.pathname);
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.get("Authorization"), `Bearer ${fixtureKey}`);
    assert.equal(init.headers.has("CF-Connecting-IP"), false);
    assert.equal(init.headers.has("Cookie"), false);
    if (upstream.pathname !== "/v1/responses") {
      if (init.method === "DELETE") assert.equal(init.body, undefined);
      return Response.json({ method: init.method });
    }
    assert.equal(init.headers.get("Accept"), "text/event-stream");
    const content = JSON.parse(new TextDecoder().decode(init.body)).input.at(-1).content;
    if (content.some(({ type }) => type === "input_image")) return fixtureStream(completed);
    assert.equal(content[0].text, "你好");
    upstreamSignal = init.signal;
    return new Response(readable, { headers: { "Content-Type": "text/event-stream", "X-Request-Id": "req_fixture" } });
  });

  const unauthorized = await vercelRelay.fetch(new Request(relayUrl, { method: "POST", body: "{}" }));
  assert.equal(unauthorized.status, 401);
  const large = await vercelRelay.fetch(new Request(relayUrl + "?path=/kurochat/realtime-speech", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: new Response("字".repeat(6000)).body, duplex: "half",
  }));
  assert.equal(large.status, 413);
  assert.equal(requests.mock.callCount(), 0);
  const provider = createOpenAIProvider(fixtureKey, modelId, relay, true);
  const textInput = { ...input, request: { ...input.request, messages: input.request.messages.slice(0, 1) } };
  const events = provider.generate(textInput, abort.signal);
  assert.equal((await events.next()).value.event, "status");
  const firstText = fixtureStream({ type: "response.output_text.delta", delta: "你好！" });
  const firstWrite = writer.write(new Uint8Array(await firstText.arrayBuffer()));
  assert.equal((await events.next()).value.event, "status");
  assert.equal((await events.next()).value.data.text, "你好！");
  await firstWrite;
  const lastWrite = writer.write(new Uint8Array(await fixtureStream(completed).arrayBuffer()));
  const closing = writer.close();
  assert.equal((await events.next()).value.event, "done");
  await Promise.all([lastWrite, closing]);
  assert.equal((await events.next()).done, true);
  abort.abort();
  assert.equal(upstreamSignal.aborted, true);

  await Array.fromAsync(provider.generate(input, new AbortController().signal));
  for (const path of ["/v1/files", "/v1/audio/transcriptions", "/v1/audio/speech", "/v1/images/generations", "/v1/responses/input_tokens", "/v1/files/file-fixture"]) {
    const method = path.endsWith("file-fixture") ? "DELETE" : "POST";
    const body = method === "DELETE" ? undefined : path === "/v1/files" || path.endsWith("transcriptions") ? new FormData() : "{}";
    const response = await relay(`https://api.openai.com${path}`, {
      method, body, headers: typeof body === "string" ? { "Content-Type": "application/json" } : undefined,
    });
    assert.equal(response.headers.get("X-KuroChat-Upstream"), "openai");
    assert.deepEqual(await response.json(), { method });
  }
  assert.deepEqual(upstreamPaths, ["/v1/responses", "/v1/responses", "/v1/files", "/v1/audio/transcriptions",
    "/v1/audio/speech", "/v1/images/generations", "/v1/responses/input_tokens", "/v1/files/file-fixture"]);
  const oversized = await relay("https://api.openai.com/v1/responses", { method: "POST", body: "语".repeat(1_500_001) });
  assert.equal(oversized.status, 413);
  assert.equal(requests.mock.callCount(), 16);
  const disallowed = await vercelRelay.fetch(new Request(`${relayUrl}?path=/v1/models`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
  }));
  assert.equal(disallowed.status, 404);
  assert.equal(requests.mock.callCount(), 16);
  for (const [method, path] of [
    ["POST", "/v1/images/edits"], ["POST", "/v1/containers"],
    ["GET", "/v1/containers/cntr_fixture/files/cfile_fixture"],
    ["GET", "/v1/containers/cntr_fixture/files/cfile_fixture/content"], ["DELETE", "/v1/containers/cntr_fixture"],
  ]) {
    const response = await relay(`https://api.openai.com${path}`, {
      method, ...(method === "POST" ? { body: "{}", headers: { "Content-Type": "application/json" } } : {}),
    });
    assert.deepEqual(await response.json(), { method });
  }
  assert.equal((await vercelRelay.fetch(new Request(`${relayUrl}?path=/v1/containers`, {
    headers: { Authorization: `Bearer ${token}` },
  }))).status, 404);
});

test("an OpenAI denial through Vercel logs only safe diagnostics and does not retry directly", async ({ mock }) => {
  const log = mock.method(console, "warn", () => {});
  const relay = mock.fn(async () => Response.json({ error: { code: "unsupported_country_region_territory", message: "private error details" } }, {
    status: 403,
    headers: { "X-Request-Id": "req_fixture", "X-KuroChat-Upstream": "openai" },
  }));
  const provider = createOpenAIProvider(fixtureKey, modelId, relay);
  const request = { ...input.request, requestId: "test-request", messages: input.request.messages.slice(0, 1) };
  await assert.rejects(Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal)), { code: "OPENAI_ACCESS_DENIED" });
  assert.equal(relay.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
    requestId: "test-request", status: 403, upstream: "vercel", upstreamRequestId: "req_fixture", upstreamCode: "unsupported_country_region_territory",
  });
});

test("OpenAI sends official stateless Responses requests and streams only visible output", async () => {
  const { signal } = new AbortController();
  const provider = createOpenAIProvider(fixtureKey, modelId, async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(init.headers.Authorization, `Bearer ${fixtureKey}`);
    assert.equal(init.signal, signal);
    assert.equal(init.redirect, "manual");
    assert.deepEqual(JSON.parse(init.body), {
      model: modelId,
      reasoning: { effort: "none" },
      tools: assistantTools,
      tool_choice: "auto",
      parallel_tool_calls: false,
      include: ["reasoning.encrypted_content"],
      input: [
        { role: "developer", content: assistantPrompt },
        { role: "user", content: [{ type: "input_text", text: "你好" }] },
        { role: "assistant", content: "你好！" },
        { role: "user", content: [
          { type: "input_text", text: "请描述图片 🌙" },
          { type: "input_image", detail: "auto", image_url: "data:image/jpeg;base64,fixture-image-data" },
        ] },
      ],
      store: false,
      stream: true,
      max_output_tokens: provider.model.maxOutputTokens,
    });
    return fixtureStream(
      { type: "response.created" },
      { type: "response.reasoning_summary_text.delta", delta: "内部状态" },
      { type: "response.output_text.delta", delta: "这是" },
      { type: "response.output_text.delta", delta: "一张图片 🌙" },
      { type: "response.output_text.done", text: "这是一张图片 🌙" },
      { type: "response.completed", response: { usage: {
        input_tokens: 1437, output_tokens: 11, input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 256 },
      } } },
    );
  }, true);
  const events = await Array.fromAsync(provider.generate(input, signal));
  assert.equal(provider.model.vision, true);
  assert.deepEqual(events.map(({ event }) => event), ["status", "status", "delta", "delta", "done"]);
  assert.equal(events.filter(({ event }) => event === "delta").map(({ data }) => data.text).join(""), "这是一张图片 🌙");
  assert.deepEqual(events.at(-1).data, { finishReason: "stop", usage: {
    inputTokens: 1437, outputTokens: 11, cachedInputTokens: 1024, cacheWriteInputTokens: 256,
  } });
});

test("OpenAI accounts for output limits and treats a cut stream as incomplete", async () => {
  const { signal } = new AbortController();
  const capped = createOpenAIProvider(fixtureKey, modelId, async () => fixtureStream({
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 22, output_tokens: 1024 } },
  }));
  const events = await Array.fromAsync(capped.generate(input, signal));
  assert.deepEqual(events.at(-1).data, { finishReason: "length", usage: { inputTokens: 22, outputTokens: 1024 } });
  const cut = createOpenAIProvider(fixtureKey, modelId, async () => fixtureStream({ type: "response.output_text.delta", delta: "部分文字" }));
  const stream = cut.generate(input, signal)[Symbol.asyncIterator]();
  await stream.next();
  await stream.next();
  assert.equal((await stream.next()).value.data.text, "部分文字");
  await assert.rejects(stream.next(), { code: "OPENAI_INCOMPLETE" });
});

test("Luna requires search when enabled and maps final citations across output parts and emoji", async () => {
  const lunar = "🌙月球锁定。";
  const source = "中文来源。";
  const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.tools, [{ type: "web_search", search_context_size: "low" }, ...assistantTools]);
    assert.equal(body.tool_choice, "required");
    assert.equal(body.max_tool_calls, 1);
    return fixtureStream(
      { type: "response.web_search_call.in_progress", output_index: 0 },
      { type: "response.web_search_call.searching", output_index: 0 },
      { type: "response.web_search_call.completed", output_index: 0 },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: lunar },
      { type: "response.output_text.delta", output_index: 1, content_index: 1, delta: source },
      { type: "response.completed", response: { output: [
        { type: "web_search_call", status: "completed" },
        { type: "message", content: [
          { type: "output_text", text: lunar, annotations: [
            { type: "url_citation", url: "https://science.nasa.gov/moon/", title: "月球", start_index: 1, end_index: 5 },
            { type: "url_citation", url: "javascript:alert(1)", title: "不安全链接", start_index: 1, end_index: 5 },
          ] },
          { type: "output_text", text: source, annotations: [
            { type: "url_citation", url: "https://www.esa.int/", title: "中文来源", start_index: 0, end_index: 4 },
          ] },
        ] },
      ] } },
    );
  });
  assert.deepEqual(provider.model.searchModes, ["off", "auto", "on"]);
  const request = { ...input.request, searchMode: "on" };
  const events = await Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal));
  assert.deepEqual(events.filter(({ event }) => event === "status").map(({ data }) => data.phase),
    ["thinking", "searching", "generating"]);
  const citations = events.at(-1).data.citations;
  assert.deepEqual(citations, [
    { url: "https://science.nasa.gov/moon/", title: "月球", range: { start: 2, end: 6 } },
    { url: "https://www.esa.int/", title: "中文来源", range: { start: 7, end: 11 } },
  ]);
  const answer = lunar + source;
  assert.deepEqual(citations.map(({ range }) => answer.slice(range.start, range.end)), ["月球锁定", "中文来源"]);
});

test("Luna optional search allows an answer without a tool call or citations", async () => {
  const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.tool_choice, "auto");
    assert.equal(body.tools.some(({ type }) => type === "web_search"), false);
    assert.equal(body.tools[0].name, "request_web_search");
    assert.equal(body.max_tool_calls, undefined);
    return fixtureStream(
      { type: "response.output_text.delta", delta: "你好" },
      { type: "response.completed" },
    );
  });
  const request = { ...input.request, searchMode: "auto" };
  const events = await Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal));
  assert.deepEqual(events.filter(({ event }) => event === "status").map(({ data }) => data.phase), ["thinking", "generating"]);
  assert.equal(events.at(-1).data.citations, undefined);
});

test("the automatic search request loads web search once and preserves native citations", async () => {
  const sent = [];
  const usage = { input_tokens: 100, output_tokens: 10 };
  const requestSearch = { type: "function_call", name: "request_web_search", call_id: "call_search",
    arguments: "{}", status: "completed" };
  const URL = "https://science.nasa.gov/moon/";
  const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return fixtureStream(
      { type: "response.completed", response: { output: [requestSearch], usage } },
    );
    assert.equal(sent.length, 2);
    return fixtureStream(
      { type: "response.web_search_call.completed", output_index: 0 },
      { type: "response.output_text.delta", output_index: 1, delta: "月球资料" },
      { type: "response.completed", response: { output: [
        { type: "web_search_call", status: "completed" },
        { type: "message", content: [{ type: "output_text", text: "月球资料",
          annotations: [{ type: "url_citation", url: URL, title: "NASA", start_index: 0, end_index: 4 }] }] },
      ], usage } },
    );
  });
  const request = { ...input.request, searchMode: "auto" };
  const events = await Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal));
  assert.deepEqual(sent[1].input.slice(0, -2), sent[0].input);
  assert.deepEqual(sent[1].input.at(-2), requestSearch);
  assert.deepEqual(sent[1].input.at(-1), {
    type: "function_call_output", call_id: "call_search", output: '{"webSearchAvailable":true}',
  });
  assert.deepEqual(sent[1].tools.map(tool => tool.type), ["web_search"]);
  assert.deepEqual(sent[1].tool_choice, { type: "web_search" });
  assert.equal(sent[1].max_tool_calls, 1);
  assert.deepEqual(events.filter(({ event }) => event === "status").map(({ data }) => data.phase),
    ["thinking", "searching", "generating"]);
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 200, outputTokens: 20 });
  assert.deepEqual(events.at(-1).data.citations, [{ url: URL, title: "NASA", range: { start: 0, end: 4 } }]);
});

const chooseWebImages = { type: "function_call", name: "request_web_image_search", call_id: "call_photos", arguments: "{}", status: "completed" };
const finishSearch = (output) => fixtureStream({ type: "response.completed", response: { output, usage: { input_tokens: 7, output_tokens: 2 } } });
const photoJob = (searchMode, settings = {}) => ({ ...input, request: {
  ...input.request, searchMode, imageSearch: true,
  messages: [{ role: "user", parts: [{ type: "text", text: "找几张金门大桥的真实照片。" }] }], ...settings,
} });

test("auto and required search only enable OpenAI's native image results after the model asks for photos", async () => {
  for (const mode of ["auto", "on"]) {
    const sourceUrl = "https://parks.example.org/bridge";
    const photo = { type: "image_result", image_url: "https://photos.example.org/bridge.jpg", source_website_url: sourceUrl,
      thumbnail_url: "https://photos.example.org/thumb.jpg", caption: "Golden Gate Bridge" };
    let calls = 0;
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      const body = JSON.parse(init.body);
      if (++calls === 1) {
        assert.ok(body.tools.some(({ name }) => name === chooseWebImages.name));
        assert.equal(body.tools.some(({ type }) => type === "web_search"), mode === "on");
        assert.ok(!body.include.includes("web_search_call.results"));
        return finishSearch([chooseWebImages]);
      }
      assert.equal(calls, 2);
      assert.equal(body.tools.filter(({ type }) => type === "web_search").length, 1);
      const tool = body.tools.find(({ type }) => type === "web_search");
      assert.deepEqual(tool.search_content_types, ["image", "text"]);
      assert.deepEqual(tool.image_settings, { max_results: 3, caption: true });
      assert.equal(body.include.includes("web_search_call.results"), true);
      assert.deepEqual(body.tool_choice, { type: "web_search" });
      return fixtureStream(
        { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "金门大桥" },
        { type: "response.completed", response: { usage: { input_tokens: 7, output_tokens: 2 }, output: [
          { type: "web_search_call", status: "completed", results: [null, {}, { ...photo, image_url: "file:///photo" }, photo, photo] },
          { type: "message", content: [{ type: "output_text", text: "金门大桥", annotations: [
            { type: "url_citation", url: sourceUrl, title: "Park", start_index: 0, end_index: 4 },
          ] }] },
        ] } },
      );
    });
    const events = await Array.fromAsync(provider.generate(photoJob(mode), new AbortController().signal));
    const done = events.at(-1).data;
    assert.deepEqual(done.webImages, [{ imageUrl: photo.image_url, sourceUrl, thumbnailUrl: photo.thumbnail_url, caption: photo.caption }]);
    assert.equal(done.citations[0].url, sourceUrl);
    assert.deepEqual(done.usage, { inputTokens: 14, outputTokens: 4 });
    assert.equal(done.imageBytes, undefined);
    assert.equal(events.at(-1).imagePrompt, undefined);
  }
});

test("old clients and search-off requests get no image search tool; ordinary web searches keep text-only results", async () => {
  for (const job of [photoJob("off"), photoJob("auto", { imageSearch: undefined }), photoJob("on", { imageSearch: undefined }), photoJob("on"), photoJob("auto")]) {
    let calls = 0;
    const wantsWeb = job.request.imageSearch && job.request.searchMode === "auto";
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      const body = JSON.parse(init.body);
      const acceptsImages = job.request.searchMode !== "off" && job.request.imageSearch === true;
      assert.equal(body.tools.some(({ name }) => name === chooseWebImages.name), acceptsImages && calls === 0);
      assert.ok(!body.include.includes("web_search_call.results"));
      assert.ok(!body.tools.some(({ search_content_types }) => search_content_types));
      if (++calls === 1 && wantsWeb) return finishSearch([{ ...chooseWebImages, name: "request_web_search" }]);
      return finishSearch([{ type: "web_search_call", status: "completed", results: [{ type: "image_result",
        image_url: "https://photos.example.org/unasked.jpg", source_website_url: "https://photos.example.org/page" }] }]);
    });
    const events = await Array.fromAsync(provider.generate(job, new AbortController().signal));
    assert.equal(events.at(-1).data.webImages, undefined);
    assert.equal(calls, wantsWeb ? 2 : 1);
  }
});

test("a model rejecting image options falls back once to source pages; missing previews keep the actual sources", async () => {
  for (const rejectsOptions of [false, true]) {
    const calls = [];
    const source = "https://parks.example.org/bridge-photos";
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (calls.length === 1) return finishSearch([chooseWebImages]);
      if (rejectsOptions && calls.length === 2) return Response.json({
        error: { code: "unsupported_parameter", param: "tools[0].image_settings", message: "Unsupported parameter for this model" },
      }, { status: 400 });
      assert.equal(calls.length, rejectsOptions ? 3 : 2);
      assert.equal(body.include.includes("web_search_call.results"), !rejectsOptions);
      return finishSearch([{ type: "web_search_call", status: "completed", action: { sources: [{ type: "url", url: source }] }, results: [] }]);
    });
    const events = await Array.fromAsync(provider.generate(photoJob("auto"), new AbortController().signal));
    assert.equal(events.at(-1).data.citations[0].url, source);
    assert.equal(events.at(-1).data.webImages, undefined);
    assert.deepEqual(events.at(-1).data.usage, { inputTokens: 14, outputTokens: 4 });
    assert.match(events.find(({ event }) => event === "delta").data.text, rejectsOptions ? /未开放图片预览/ : /没有返回可展示的图片/);
  }
});

test("a general upstream error while searching for photos is reported without a duplicate search", async () => {
  let calls = 0;
  const provider = createOpenAIProvider(fixtureKey, modelId, async () => {
    if (++calls === 1) return finishSearch([chooseWebImages]);
    return Response.json({ error: { code: "invalid_request_error", message: "Image search request rejected by moderation" } }, { status: 400 });
  });
  await assert.rejects(Array.fromAsync(provider.generate(photoJob("auto"), new AbortController().signal)), {
    code: "OPENAI_INVALID_REQUEST", usage: { inputTokens: 7, outputTokens: 2 },
  });
  assert.equal(calls, 2);
});

const webImageRefs = ["one", "two", "three"].map((name) => ({
  imageUrl: "https://photos.example.org/" + name + ".jpg", sourceUrl: "https://gallery.example.org/" + name,
  thumbnailUrl: "https://thumbs.example.org/" + name + ".jpg", caption: "Result " + name,
}));
const priorInspectionUsage = { inputTokens: 7, outputTokens: 2 };
const inspectCall = (numbers) => ({ type: "function_call", name: "inspect_web_images", call_id: "call_view",
  arguments: JSON.stringify({ image_numbers: numbers }), status: "completed" });
const inspectionJob = (searchMode, overrides = {}) => ({ ...input, webImageReadLimit: 3, reserveWebImageRead: async () => true,
  request: { ...input.request, searchMode, webImageReferences: webImageRefs,
    messages: [{ role: "user", parts: [{ type: "text", text: "第二张里是什么？" }] }] }, ...overrides });

const editWebCall = (args) => ({ type: "function_call", name: "edit_web_image", call_id: "call_edit_web",
  arguments: JSON.stringify(args), status: "completed" });
const webEditPrompt = "保留主体，把背景改成白色。";

function webEditJob(imageMode = "auto", overrides = {}) {
  return { ...input, webImageEditing: true, webImageReadLimit: 0, request: {
    ...input.request, searchMode: "off", imageMode, webImageReferences: webImageRefs,
    messages: [{ role: "user", parts: [{ type: "text", text: "把搜到的第二张图片背景改成白色。" }] }], ...overrides,
  } };
}

test("OpenAI can edit a numbered web original with reading disabled, including when local edits and required search are enabled", async () => {
  for (const searchMode of ["off", "auto", "on"]) {
    let calls = 0;
    const job = webEditJob("auto", { searchMode, editSource: 0 });
    job.request.messages[0].parts.push(input.request.messages.at(-1).parts[1]);
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      calls++;
      const body = JSON.parse(init.body);
      const tools = body.tools.map(({ name }) => name);
      assert.ok(tools.includes("edit_web_image") && tools.includes("edit_image") && tools.includes("generate_image"));
      assert.ok(!tools.includes("inspect_web_images"));
      assert.match(body.input[0].content, /call edit_web_image with its displayed number/);
      assert.match(body.input[0].content, /Ask which picture/);
      assert.match(body.input.at(-1).content.at(-1).text, /Result two/);
      assert.doesNotMatch(init.body, /photos\.example|thumbs\.example/);
      if (searchMode === "on") {
        assert.equal(body.tool_choice, "required");
        assert.match(body.instructions, /edit_web_image alone/);
      }
      return finishSearch([editWebCall({ image_number: 2, prompt: webEditPrompt })]);
    }, true);
    const done = (await Array.fromAsync(provider.generate(job, new AbortController().signal))).at(-1);
    assert.deepEqual([done.imagePrompt, done.editImage, done.webEditImageNumber], [webEditPrompt, true, 2]);
    assert.deepEqual(done.data.usage, priorInspectionUsage);
    assert.equal(calls, 1);
  }
});

test("local edits, new image generation and a source clarification stay distinct when web originals are available", async () => {
  for (const [tool, expected] of [
    ["edit_image", { imagePrompt: webEditPrompt, editImage: true }],
    ["generate_image", { imagePrompt: webEditPrompt }],
    [null, {}],
  ]) {
    const provider = createOpenAIProvider(fixtureKey, modelId, async () => tool
      ? finishSearch([{ type: "function_call", name: tool, arguments: JSON.stringify({ prompt: webEditPrompt }) }])
      : fixtureStream({ type: "response.output_text.delta", delta: "你要改上传的原图还是搜索结果里的哪一张？" },
        { type: "response.completed", response: { output: [], usage: { input_tokens: 7, output_tokens: 2 } } }), true);
    const job = webEditJob("auto", { editSource: 0 });
    job.request.messages[0].parts.push(input.request.messages.at(-1).parts[1]);
    const events = await Array.fromAsync(provider.generate(job, new AbortController().signal));
    const { data, event, ...selection } = events.at(-1);
    assert.equal(event, "done");
    assert.deepEqual(selection, expected);
    if (!tool) assert.match(events.find(({ event }) => event === "delta").data.text, /哪一张/);
  }
});

test("web editing is opt-in and does not change old prompts, retries, or read-only vision", async () => {
  const legacy = webEditJob("auto", { webImageReferences: undefined });
  for (const [job, canRead] of [
    [legacy, false],
    [webEditJob("retry"), false],
    [{ ...webEditJob(), webImageEditing: undefined, webImageReadLimit: 2 }, true],
    [{ ...webEditJob(), request: { ...webEditJob().request, imageMode: undefined }, webImageReadLimit: 2 }, true],
  ]) {
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.ok(!body.tools.some(({ name }) => name === "edit_web_image"));
      assert.equal(body.tools.some(({ name }) => name === "inspect_web_images"), canRead);
      assert.doesNotMatch(body.input[0].content, /edit_web_image/);
      if (job === legacy) assert.equal(body.input[0].content, assistantPromptFor({ image: true }));
      if (job.request.imageMode === "retry") {
        assert.deepEqual(body.tool_choice, { type: "function", name: "generate_image" });
        return finishSearch([{ type: "function_call", name: "generate_image", arguments: JSON.stringify({ prompt: "画一只猫" }) }]);
      }
      return finishSearch([]);
    }, true);
    await Array.fromAsync(provider.generate(job, new AbortController().signal));
  }
});

test("OpenAI image retries require a completed image tool and never replace the original with a refusal", async () => {
  const usage = { input_tokens: 7, output_tokens: 2 };
  const args = { prompt: webEditPrompt, aspect: "portrait", quality: "medium", before: "", after: "", review: false };
  const edit = { type: "function_call", name: "edit_image", status: "completed", arguments: JSON.stringify(args) };
  const rejected = { type: "message", content: [{ type: "refusal", refusal: "无法修改。" }] };
  const job = { ...input, orderedParts: true, request: { ...input.request, imageMode: "retry", editSource: 2 } };
  const retry = response => Array.fromAsync(createOpenAIProvider(fixtureKey, modelId, async () => response, true)
    .generate(job, new AbortController().signal));
  for (const response of [
    finishSearch([]), finishSearch([rejected]), finishSearch([rejected, edit]),
    fixtureStream({ type: "response.refusal.delta", delta: "无法修改。" }, { type: "response.completed", response: { output: [edit], usage } }),
    fixtureStream({ type: "response.output_text.delta", delta: "稍等。" }, { type: "response.completed", response: { output: [], usage } }),
    fixtureStream({ type: "response.incomplete", response: { output: [edit], incomplete_details: { reason: "max_output_tokens" }, usage } }),
    finishSearch([{ ...edit, status: "incomplete" }]),
  ]) {
    await assert.rejects(retry(response), { code: "IMAGE_TOOL_INVALID", usage: priorInspectionUsage });
  }
  const success = (await retry(finishSearch([edit]))).at(-1);
  assert.equal(success.editImage, true);
  assert.equal(success.imagePrompt, args.prompt);
  assert.equal(success.imagePlan.options.aspect, "portrait");
});

test("invalid web edit numbers, arbitrary URLs and parallel image edits never select a billable source", async () => {
  const validArgs = { image_number: 2, prompt: webEditPrompt };
  for (const args of [
    { prompt: webEditPrompt }, { ...validArgs, image_number: 0 }, { ...validArgs, image_number: 4 },
    { ...validArgs, image_number: "2" }, { ...validArgs, image_number: 1.5 }, { ...validArgs, url: "https://other.example/image.jpg" },
  ]) {
    const provider = createOpenAIProvider(fixtureKey, modelId, async () => finishSearch([editWebCall(args)]));
    await assert.rejects(Array.fromAsync(provider.generate(webEditJob(), new AbortController().signal)),
      { code: "WEB_IMAGE_SELECTION_INVALID", usage: priorInspectionUsage });
  }
  for (const output of [[editWebCall({ ...validArgs, prompt: " " })], [editWebCall(validArgs), editWebCall(validArgs)]]) {
    const provider = createOpenAIProvider(fixtureKey, modelId, async () => finishSearch(output));
    await assert.rejects(Array.fromAsync(provider.generate(webEditJob(), new AbortController().signal)),
      { code: "IMAGE_TOOL_INVALID", usage: priorInspectionUsage });
  }
});

test("OpenAI inspects only numbered prior images once, including with search off or required", async () => {
  for (const mode of ["off", "auto", "on"]) {
    const bodies = [];
    const reservations = [];
    const provider = createOpenAIProvider(fixtureKey, modelId, async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (bodies.length === 1) {
        assert.ok(body.tools.some(({ name }) => name === "inspect_web_images"));
        assert.match(body.input.at(-1).content.at(-1).text, /Result two/);
        assert.doesNotMatch(init.body, /photos\.example|thumbs\.example|input_image/);
        return finishSearch([inspectCall([2, 2])]);
      }
      assert.deepEqual(body.input.slice(0, -2), bodies[0].input);
      assert.equal(body.tool_choice, "none");
      assert.deepEqual(body.input.at(-1), { type: "function_call_output", call_id: "call_view", output: [
        { type: "input_text", text: "Web image 2, original:" },
        { type: "input_image", image_url: webImageRefs[1].imageUrl, detail: "high" },
      ] });
      return finishSearch([]);
    }, true);
    const events = await Array.fromAsync(provider.generate(inspectionJob(mode, {
      reserveWebImageRead: async (count) => { reservations.push(count); return true; },
    }), new AbortController().signal));
    assert.deepEqual(reservations, [1]);
    assert.deepEqual(events.filter(({ event }) => event === "status").map(({ data }) => data.phase), ["thinking", "reading_web_images"]);
    assert.deepEqual(events.at(-1).data.usage, { inputTokens: 14, outputTokens: 4 });
    assert.equal(bodies.length, 2);
  }
});

test("unrelated questions keep only metadata and zero-budget or text-only models cannot inspect pixels", async () => {
  for (const [vision, limit] of [[true, 3], [true, 0], [false, 3]]) {
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      const body = JSON.parse(init.body);
      const canRead = vision && limit > 0;
      assert.equal(body.tools.some(({ name }) => name === "inspect_web_images"), canRead);
      assert.doesNotMatch(init.body, /photos\.example|thumbs\.example|input_image/);
      if (!canRead) assert.match(body.input.at(-1).content.at(-1).text, /pixels are unavailable/);
      return finishSearch([]);
    }, vision);
    const events = await Array.fromAsync(provider.generate(inspectionJob("off", {
      webImageReadLimit: limit, reserveWebImageRead: () => assert.fail("unrequested image read"),
    }), new AbortController().signal));
    assert.equal(events.at(-1).data.usage.inputTokens, 7);
  }
});

test("ambiguous, invalid or oversized web image selections and insufficient quota stop before sending pixels", async () => {
  for (const [numbers, code, expectedReserved] of [
    [[], "WEB_IMAGE_SELECTION_INVALID", []], [[0], "WEB_IMAGE_SELECTION_INVALID", []],
    [[4], "WEB_IMAGE_SELECTION_INVALID", []], [["2"], "WEB_IMAGE_SELECTION_INVALID", []],
    [[1, 2], "WEB_IMAGE_CONTEXT_LIMIT", []], [[2], "DAILY_QUOTA", [1]],
  ]) {
    let requests = 0;
    const reserved = [];
    const provider = createOpenAIProvider(fixtureKey, modelId, async () => { requests++; return finishSearch([inspectCall(numbers)]); }, true);
    await assert.rejects(Array.fromAsync(provider.generate(inspectionJob("off", {
      webImageReadLimit: 1, reserveWebImageRead: async (count) => { reserved.push(count); return false; },
    }), new AbortController().signal)), { code, usage: priorInspectionUsage });
    assert.equal(requests, 1);
    assert.deepEqual(reserved, expectedReserved);
  }
});

test("a rejected original retries only its corresponding thumbnail and keeps the other selected originals", async () => {
  let requests = 0;
  let reservations = 0;
  const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
    const body = JSON.parse(init.body);
    if (++requests === 1) return finishSearch([inspectCall([3, 1])]);
    const parts = body.input.at(-1).output;
    if (requests === 2) {
      assert.deepEqual(parts.filter(({ type }) => type === "input_image").map(p => p.image_url), [webImageRefs[2].imageUrl, webImageRefs[0].imageUrl]);
      return Response.json({ error: { code: "invalid_image_url", param: "input[" + (body.input.length - 1) + "].output[3].image_url" } }, { status: 400 });
    }
    assert.deepEqual(parts.filter(({ type }) => type === "input_image").map(p => p.image_url), [webImageRefs[2].imageUrl, webImageRefs[0].thumbnailUrl]);
    assert.match(parts[2].text, /1, lower-resolution thumbnail/);
    return finishSearch([]);
  }, true);
  const events = await Array.fromAsync(provider.generate(inspectionJob("off", {
    reserveWebImageRead: async (count) => { reservations++; assert.equal(count, 2); return true; },
  }), new AbortController().signal));
  assert.equal(reservations, 1);
  assert.equal(requests, 3);
  assert.equal(events.at(-1).data.usage.inputTokens, 14);
});

test("a streaming image-download failure retries once and preserves missing usage through the final round", async () => {
  for (const failedUsage of [{ input_tokens: 2, output_tokens: 0 }, undefined]) {
    let requests = 0;
    const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
      if (++requests === 1) return finishSearch([inspectCall([1])]);
      if (requests === 2) return fixtureStream({ type: "response.failed", response: {
        error: { code: "invalid_image_url", message: "Could not download the image" }, usage: failedUsage,
      } });
      assert.equal(JSON.parse(init.body).input.at(-1).output[1].image_url, webImageRefs[0].thumbnailUrl);
      return finishSearch([]);
    }, true);
    const events = await Array.fromAsync(provider.generate(inspectionJob("off"), new AbortController().signal));
    assert.equal(requests, 3);
    assert.deepEqual(events.at(-1).data.usage, failedUsage ? { inputTokens: 16, outputTokens: 4 } : undefined);
  }
});

test("a temporary reservation failure is retryable and preserves the first model turn", async () => {
  let requests = 0;
  const provider = createOpenAIProvider(fixtureKey, modelId, async () => { requests++; return finishSearch([inspectCall([1])]); }, true);
  await assert.rejects(Array.fromAsync(provider.generate(inspectionJob("off", {
    reserveWebImageRead: async () => { throw new Error("internal"); },
  }), new AbortController().signal)), { code: "WEB_IMAGE_RESERVATION_FAILED", retryable: true, usage: priorInspectionUsage });
  assert.equal(requests, 1);
});

test("unreadable images and general upstream rejections preserve confirmed usage without repeated attempts", async () => {
  for (const [error, status, expectedCode, expectedCalls] of [
    [{ code: "invalid_image_url" }, 400, "WEB_IMAGE_UNAVAILABLE", 3],
    [{ code: "invalid_request_error", message: "General request failure" }, 400, "OPENAI_INVALID_REQUEST", 2],
    [{ code: "rate_limit_exceeded" }, 429, "OPENAI_RATE_LIMITED", 2],
  ]) {
    let requests = 0;
    const provider = createOpenAIProvider(fixtureKey, modelId, async () => ++requests === 1
      ? finishSearch([inspectCall([2])]) : Response.json({ error }, { status }), true);
    await assert.rejects(Array.fromAsync(provider.generate(inspectionJob("auto"), new AbortController().signal)),
      { code: expectedCode, usage: priorInspectionUsage });
    assert.equal(requests, expectedCalls);
  }
});

test("tool continuation keeps Responses items and call IDs in order, combines usage, and limits search and tool rounds", async () => {
  const sent = [];
  const usage = { input_tokens: 130, output_tokens: 24, input_tokens_details: { cached_tokens: 16 } };
  const reasoning = { type: "reasoning", id: "rs_fixture", encrypted_content: "encrypted-fixture", summary: [] };
  const searchCall = { type: "web_search_call", id: "ws_fixture", status: "completed", action: {
    sources: [{ type: "url", url: "https://science.nasa.gov/moon/" }, { type: "url", url: "https://www.esa.int/" }],
  } };
  const calculateCall = { type: "function_call", name: "calculate", status: "completed", call_id: "call_math",
    arguments: JSON.stringify({ expression: "0.1+0.2" }) };
  const timeCall = { type: "function_call", name: "get_current_time", status: "completed", call_id: "call_time",
    arguments: JSON.stringify({ timezone: null }) };
  const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return fixtureStream(
      { type: "response.function_call_arguments.delta", delta: "{}" },
      { type: "response.completed", response: { output: [reasoning, searchCall, calculateCall], usage } },
    );
    if (sent.length === 2) return fixtureStream({ type: "response.completed", response: { output: [timeCall], usage } });
    assert.equal(sent.length, 3);
    return fixtureStream(
      { type: "response.output_text.delta", delta: "结果为 0.3\uE200cite" },
      { type: "response.output_text.delta", delta: "\uE202turn0search0\uE201。 [月球数据](https://science.nasa.gov/moon/)" },
      { type: "response.completed", response: { usage } },
    );
  });
  const request = { ...input.request, searchMode: "on", timezone: "Asia/Shanghai",
    customInstructions: "用讲解员语气。"};
  const events = await Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal));
  assert.deepEqual(sent[0].input[0], { role: "developer", content: assistantPromptFor({ search: true }) });
  assert.deepEqual(sent[0].input[1], { role: "user", content: [{ type: "input_text", text: "My saved conversation preferences:\n用讲解员语气。" }] });
  assert.deepEqual(sent[1].input.slice(0, sent[0].input.length), sent[0].input);
  assert.deepEqual(sent[1].input.slice(-4, -1), [reasoning, searchCall, calculateCall]);
  const mathResult = sent[1].input.at(-1);
  assert.deepEqual(mathResult, { type: "function_call_output", call_id: "call_math", output: '{"ok":true,"data":{"value":"0.3","exact":true}}' });
  assert.deepEqual(sent[1].tools, sent[0].tools);
  assert.equal(sent[1].tool_choice.type, "allowed_tools");
  assert.equal(sent[1].tool_choice.tools.some(({ type }) => type === "web_search"), false);
  assert.match(sent[1].instructions, /https:\/\/science\.nasa\.gov\/moon\//);
  assert.equal(sent[2].tool_choice, "none");
  assert.equal(sent[2].input.at(-1).call_id, "call_time");
  assert.equal(JSON.parse(sent[2].input.at(-1).output).data.source, "device");
  assert.deepEqual(events.filter(({ event }) => event === "status").map(({ data }) => data.phase),
    ["thinking", "calculating", "checking_time", "generating"]);
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 390, outputTokens: 72, cachedInputTokens: 48 });
  assert.deepEqual(events.at(-1).data.citations, [{ url: "https://science.nasa.gov/moon/", title: "月球数据" }]);
  assert.doesNotMatch(JSON.stringify(events), /turn0search0|esa\.int/);
  assert.doesNotMatch(JSON.stringify(events), /encrypted-fixture|call_math|call_time/);
});

test("aborting at a tool call prevents sending a continuation", async () => {
  const controller = new AbortController();
  let requests = 0;
  const provider = createOpenAIProvider(fixtureKey, modelId, async () => {
    requests++;
    return fixtureStream({ type: "response.completed", response: { output: [
      { type: "function_call", name: "calculate", call_id: "call_math", arguments: '{"expression":"1+2"}' },
    ] } });
  });
  const iter = provider.generate(input, controller.signal)[Symbol.asyncIterator]();
  await iter.next();
  assert.equal((await iter.next()).value.data.phase, "calculating");
  controller.abort();
  await assert.rejects(iter.next(), { name: "AbortError" });
  assert.equal(requests, 1);
});

test("Luna replays reasoning changes in order and keeps request-level effort stable for cache reuse", async () => {
  const sent = [];
  const provider = createOpenAIProvider(fixtureKey, modelId, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return fixtureStream({ type: "response.completed" });
  });
  const user = (text, reasoningEffort) => ({ role: "user", parts: [{ type: "text", text }], reasoningEffort });
  const assistant = { role: "assistant", parts: [{ type: "text", text: "收到。" }] };
  const signal = new AbortController().signal;
  const prior = [user("第一问")];
  await Array.fromAsync(provider.generate({ ...input, request: { messages: prior, reasoningEffort: "default" } }, signal));
  const next = [...prior, assistant, user("第二问", "high")];
  await Array.fromAsync(provider.generate({ ...input, request: { messages: next, reasoningEffort: "high" } }, signal));
  await Array.fromAsync(provider.generate({ ...input, request: { messages: [...next, assistant, user("第三问")], reasoningEffort: "default" } }, signal));
  assert.deepEqual(provider.model.reasoningEfforts, ["default", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(sent.map(({ reasoning }) => reasoning.effort), ["none", "none", "none"]);
  assert.deepEqual(sent[1].input.slice(0, sent[0].input.length), sent[0].input);
  assert.deepEqual(sent[2].input.slice(0, sent[1].input.length), sent[1].input);
  assert.deepEqual(sent[1].input[3], { type: "configuration_update", reasoning: { effort: "high" } });
  assert.deepEqual(sent[2].input[6], { type: "configuration_update", reasoning: { effort: "none" } });
  assert.equal(sent[1].max_output_tokens, provider.outputBudget("high"));
  assert.ok(sent[1].max_output_tokens > sent[0].max_output_tokens);
});

test("Sol uses its low base effort and preserves the previous user prefix when switching effort", async () => {
  const sent = [];
  const provider = createOpenAIProvider(fixtureKey, "gpt-6.2-sol", async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return fixtureStream({ type: "response.completed" });
  });
  const first = { role: "user", parts: [{ type: "text", text: "第一问" }], reasoningEffort: "low" };
  const assistant = { role: "assistant", parts: [{ type: "text", text: "收到。" }] };
  const latest = { role: "user", parts: [{ type: "text", text: "第二问" }] };
  const signal = new AbortController().signal;
  await Array.fromAsync(provider.generate({ ...input, request: { messages: [first], reasoningEffort: "low" } }, signal));
  await Array.fromAsync(provider.generate({ ...input, request: { messages: [first, assistant, latest], reasoningEffort: "medium" } }, signal));
  assert.deepEqual(provider.model.reasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(sent.map(({ reasoning }) => reasoning.effort), ["low", "low"]);
  assert.deepEqual(sent[1].input.slice(0, sent[0].input.length), sent[0].input);
  assert.deepEqual(sent[1].input[3], { type: "configuration_update", reasoning: { effort: "medium" } });
});

test("OpenAI access and quota errors do not expose upstream details or trigger a retry", async () => {
  for (const [status, code] of [[401, "OPENAI_ACCESS_DENIED"], [429, "OPENAI_RATE_LIMITED"]]) {
    let calls = 0;
    const provider = createOpenAIProvider(fixtureKey, modelId, async () => {
      calls += 1;
      return new Response(fixtureKey, { status });
    });
    await assert.rejects(Array.fromAsync(provider.generate(input, new AbortController().signal)), (error) => {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.message, /synthetic-openai-key/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("The catalogue requires enablement and keys for each provider", () => {
  const keys = (env) => availableProviders(env).map(({ model }) => model.key);
  assert.deepEqual(keys({ OPENAI_API_KEY: fixtureKey }), ["mock"]);
  assert.deepEqual(keys({ OPENAI_ENABLED: "true", OPENAI_API_KEY: " " }), ["mock"]);
  assert.deepEqual(keys({ GEMINI_API_KEY: fixtureKey }), ["mock"]);
  assert.deepEqual(keys({
    OPENAI_ENABLED: "true", OPENAI_API_KEY: fixtureKey,
    GEMINI_ENABLED: "true", GEMINI_API_KEY: "fixture", GEMINI_MODEL: "gemini-test",
  }), ["mock", "openai-terra", "openai-sol", "openai", "gemini-test"]);
});

test("the production Gateway can disable its local simulation provider", () => {
  const disabled = { MOCK_ENABLED: "false" };
  assert.deepEqual(availableProviders(disabled), []);
  assert.deepEqual(availableProviders({ ...disabled, OPENAI_ENABLED: "true", OPENAI_API_KEY: fixtureKey })
    .map(({ model }) => model.key), ["openai-terra", "openai-sol", "openai"]);
});

test("the web search selector enables grounding only in the selected provider's conversations", () => {
  const env = {
    OPENAI_ENABLED: "true", OPENAI_API_KEY: fixtureKey,
    GEMINI_ENABLED: "true", GEMINI_API_KEY: "fixture", GEMINI_SEARCH_ENABLED: "true",
  };
  for (const [selector, openai, gemini] of [
    ["openai", true, false],
    ["gemini", false, true],
    ["native", true, true],
    ["off", false, false],
    [undefined, true, true],
  ]) {
    const models = availableProviders({ ...env, WEB_SEARCH_PROVIDER: selector }).map(({ model }) => model);
    assert.equal(models.find(({ key }) => key === "openai").searchModes.includes("auto"), openai);
    const google = models.find(({ key }) => key === "gemini-3-1-flash-lite");
    assert.equal(google.searchModes.includes("auto"), gemini);
    assert.equal(Boolean(google.liveSearch), gemini);
  }
  const [restricted] = availableProviders({
    ...env, MOCK_ENABLED: "false", WEB_SEARCH_PROVIDER: "native",
    MODEL_CATALOG: { models: [{ provider: "gemini", key: "gemini-3-1-flash-lite", id: "gemini-3.1-flash-lite",
      label: "Gemini", capabilities: { search: false } }] },
  });
  assert.deepEqual(restricted.model.searchModes, ["off"]);
  assert.equal(Boolean(restricted.model.liveSearch), false);
});
