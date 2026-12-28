import assert from "node:assert/strict";
import { maxArtifactBytes } from "@kuroneko/protocol/artifacts";
import { geminiCharts } from "../apps/gateway/src/gemini-artifacts.ts";
import test from "node:test";
import { createGeminiProvider } from "../apps/gateway/src/gemini.ts";
import { geminiGrounding, mergeGrounding } from "../apps/gateway/src/gemini-grounding.ts";
import { ProviderError } from "../apps/gateway/src/provider.ts";

const input = {
  inputBytes: 22,
  messageId: "local-message",
  request: {
    messages: [
      { role: "user", parts: [{ type: "text", text: "你好" }] },
      { role: "assistant", parts: [{ type: "text", text: "你好！" }] },
      { role: "user", parts: [{ type: "text", text: "继续 🌙" }] },
    ],
  },
};
const fixtureKey = "synthetic-gemini-key";
const modelId = "gemini-test";
const stream = (...items) => new Response(items.map((item) => `data: ${JSON.stringify(item)}\r\n\r\n`).join(""), {
  headers: { "Content-Type": "text/event-stream" },
});

const webImages = [1, 2].map(number => ({
  imageUrl: `https://images.example.org/${number}.png`, thumbnailUrl: `https://thumb.example.org/${number}.jpg`,
  sourceUrl: "https://example.org/gallery", caption: "图片 " + number,
}));
const webImageRequest = { ...input.request, searchMode: "off", webImageReferences: webImages };
const inspect = (numbers) => ({ thoughtSignature: "keep-the-signature",
  functionCall: { id: "inspect-2", name: "inspect_web_images", args: { image_numbers: numbers } } });
const turn = part => stream({ candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 } });

test("Gemini bounds cumulative SSE data and part counts independently from a single packet", async () => {
  const response = text => ({ candidates: [{ content: { parts: [{ thought: true, text }] } }] });
  for (const packets of [Array(5).fill(response("x".repeat(900_000))),
    [{ candidates: [{ content: { parts: Array(32_769).fill({ text: "a" }) } }] }]]) {
    const provider = createGeminiProvider(fixtureKey, modelId, async () => stream(...packets));
    await assert.rejects(Array.fromAsync(provider.generate(input, AbortSignal.timeout(3000))), { code: "GEMINI_INVALID_STREAM" });
  }
});

test("Gemini source ranges remain stable across thought parts, repeated excerpts and incremental metadata", () => {
  const parts = [{ thought: true, text: "hidden" }, { text: "甲🌙中文" }, { text: "乙🌙中文" }];
  const support = partIndex => ({ segment: { partIndex, text: "中文", startIndex: 7, endIndex: 13 }, groundingChunkIndices: [0] });
  const frame = n => ({ groundingSupports: [support(n)], groundingChunks: [{ web: { uri: "https://example.org/" + n } }] });
  const first = mergeGrounding(undefined, frame(1));
  const metadata = mergeGrounding(mergeGrounding(first, frame(2)), frame(2));
  const { citations } = geminiGrounding(metadata, "甲🌙中文乙🌙中文", 1, parts);
  assert.deepEqual(citations.map(c => [c.url, c.range]), [
    ["https://example.org/1", { start: 4, end: 6 }], ["https://example.org/2", { start: 9, end: 11 }],
  ]);
  const chunks = [...Array(32).fill({ web: { uri: "bad" } }), { web: { uri: "https://example.org/valid" } }];
  assert.equal(geminiGrounding({ groundingChunks: chunks }, "text", 0).citations[0].url, "https://example.org/valid");
});

test("Gemini inspects only the selected web image, preserves signatures and retries one failed URL with its thumbnail", async () => {
  const requests = [];
  const selected = inspect([2, 2]);
  const provider = createGeminiProvider(fixtureKey, "gemini-4-hydrogen", async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    assert.ok(!init.body.includes(webImages[0].imageUrl) && !init.body.includes(webImages[0].thumbnailUrl));
    if (requests.length === 1) {
      assert.ok(body.tools[0].functionDeclarations.some(tool => tool.name === "inspect_web_images"));
      assert.ok(!init.body.includes(webImages[1].imageUrl) && !init.body.includes(webImages[1].thumbnailUrl));
      return turn(selected);
    }
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.contents.at(-2), { role: "model", parts: [selected] });
    const { functionResponse } = body.contents.at(-1).parts[0];
    assert.equal(functionResponse.id, selected.functionCall.id);
    const thumbnail = requests.length === 3;
    assert.deepEqual(functionResponse.response.images, [{ number: 2, thumbnail, image: { $ref: "web-image-2" } }]);
    assert.deepEqual(functionResponse.parts, [{ fileData: { fileUri: thumbnail ? webImages[1].thumbnailUrl : webImages[1].imageUrl, displayName: "web-image-2" } }]);
    if (!thumbnail) return Response.json({ error: { message: "Cannot fetch content from the provided URL." } }, { status: 400 });
    return turn({ text: "缩略图中是一座大桥。" });
  }, { vision: true });
  const reserved = [];
  const events = await Array.fromAsync(provider.generate({ ...input, request: webImageRequest, webImageReadLimit: 2,
    reserveWebImageRead: async count => { reserved.push(count); return true; } }, AbortSignal.timeout(2000)));
  assert.deepEqual(reserved, [1]);
  assert.equal(requests.length, 3);
  assert.ok(events.some(e => e.data.phase === "reading_web_images"));
  assert.equal(events.find(e => e.event === "delta").data.text, "缩略图中是一座大桥。");
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 18, outputTokens: 6 });
  const baseline = provider.additionalReservation(webImageRequest, 512, 0);
  assert.ok(provider.additionalReservation(webImageRequest, 512, 1) > baseline);
  assert.equal(provider.additionalReservation(webImageRequest, 512, 1), provider.additionalReservation(webImageRequest, 512, 2));
});

test("Gemini does not read images during unrelated turns or after invalid selections and denied reservations", async () => {
  let requests = 0;
  let next;
  const provider = createGeminiProvider(fixtureKey, "gemini-4-neon", async (_url, init) => {
    requests++;
    assert.ok(!init.body.includes("images.example.org") && !init.body.includes("thumb.example.org"));
    return turn(next);
  }, { vision: true });
  const run = (reserveWebImageRead, webImageReadLimit = 1) => Array.fromAsync(provider.generate({
    ...input, request: webImageRequest, webImageReadLimit, reserveWebImageRead,
  }, AbortSignal.timeout(2000)));
  const never = () => assert.fail("unexpected reservation");
  next = { text: "普通回答" };
  assert.equal((await run(never)).at(-1).event, "done");
  next = inspect([3]);
  await assert.rejects(run(never), { code: "WEB_IMAGE_SELECTION_INVALID" });
  next = inspect([1, 2]);
  await assert.rejects(run(never), { code: "WEB_IMAGE_CONTEXT_LIMIT" });
  next = inspect([1]);
  await assert.rejects(run(never, 0), { code: "GEMINI_TOOL_INVALID" });
  await assert.rejects(run(async () => false), { code: "DAILY_QUOTA", usage: { inputTokens: 9, outputTokens: 3 } });
  await assert.rejects(run(async () => { throw new ProviderError("WEB_IMAGE_CONTEXT_LIMIT", "空间不足"); }),
    { code: "WEB_IMAGE_CONTEXT_LIMIT", usage: { inputTokens: 9, outputTokens: 3 } });
  assert.equal(requests, 6);
});

test("Gemini fails clearly when neither the original image nor its thumbnail is available", async () => {
  let requests = 0;
  const provider = createGeminiProvider(fixtureKey, "gemini-4-hydrogen", async () => {
    if (++requests === 1) return turn(inspect([1]));
    return Response.json({ error: { message: "Cannot fetch content from the provided URL." } }, { status: 400 });
  }, { vision: true });
  await assert.rejects(Array.fromAsync(provider.generate({ ...input, request: webImageRequest, webImageReadLimit: 2,
    reserveWebImageRead: async () => true }, AbortSignal.timeout(2000))),
  { code: "WEB_IMAGE_UNAVAILABLE", usage: { inputTokens: 9, outputTokens: 3 } });
  assert.equal(requests, 3);
});

test("Gemini maps native parts and token counts into app SSE events", async () => {
  const controller = new AbortController();
  const provider = createGeminiProvider(fixtureKey, modelId, async (url, init) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-test:streamGenerateContent?alt=sse");
    assert.equal(init.headers["x-goog-api-key"], fixtureKey);
    assert.equal(init.signal, controller.signal);
    assert.equal(init.redirect, "manual");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.contents, [
      { role: "user", parts: [{ text: "你好" }] },
      { role: "model", parts: [{ text: "你好！" }] },
      { role: "user", parts: [{ text: "继续 🌙" }] },
    ]);
    assert.equal(body.generationConfig.maxOutputTokens, provider.model.maxOutputTokens);
    return stream(
      { candidates: [{ content: { parts: [{ thought: true, text: "内部内容" }, { text: "好的 🌙" }] } }],
        usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 4, thoughtsTokenCount: 8, totalTokenCount: 26 } },
      { candidates: [{ content: { parts: [{ text: "继续。" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 8, thoughtsTokenCount: 10, totalTokenCount: 32 } },
    );
  });
  const events = await Array.fromAsync(provider.generate(input, controller.signal));
  assert.deepEqual(events.map(({ event }) => event), ["status", "status", "delta", "delta", "done"]);
  assert.equal(events.filter(({ event }) => event === "delta").map(({ data }) => data.text).join(""), "好的 🌙继续。");
  assert.deepEqual(events.at(-1).data, { finishReason: "stop", usage: { inputTokens: 14, outputTokens: 18 } });
});

test("Gemini reports unusable chart output with the already billed model usage", () => {
  const usage = { inputTokens: 19, outputTokens: 7 };
  const chart = (base64) => geminiCharts([{ inlineData: { mimeType: "image/png", data: base64 } }], usage);
  assert.throws(() => chart(Buffer.from("invalid PNG").toString("base64")), { code: "GEMINI_CHART_INVALID", usage });
  assert.throws(() => chart("x".repeat(4 * Math.ceil(maxArtifactBytes / 3) + 4)), { code: "ARTIFACT_TOO_LARGE", usage });
});

test("Gemini preserves an unknown total and refuses incomplete streams", async () => {
  const signal = new AbortController().signal;
  const missingUsage = createGeminiProvider(fixtureKey, modelId, async () => stream({ candidates: [{ finishReason: "MAX_TOKENS" }] }));
  const events = await Array.fromAsync(missingUsage.generate(input, signal));
  assert.deepEqual(events.at(-1).data, { finishReason: "length", usage: undefined });
  const incomplete = createGeminiProvider(fixtureKey, modelId, async () => stream({
    candidates: [{ content: { parts: [{ text: "部分输出" }] } }],
  }));
  await assert.rejects(Array.fromAsync(incomplete.generate(input, signal)), { code: "GEMINI_INCOMPLETE", retryable: true });
});

test("Gemini access and billing failures are safe and nonretryable", async () => {
  for (const [status, code] of [[403, "GEMINI_ACCESS_DENIED"], [402, "GEMINI_BILLING"]]) {
    let calls = 0;
    const provider = createGeminiProvider(fixtureKey, modelId, async () => {
      calls++;
      return new Response("upstream diagnostic", { status });
    });
    await assert.rejects(Array.fromAsync(provider.generate(input, new AbortController().signal)), {
      code, retryable: false,
    });
    assert.equal(calls, 1);
  }
});

test("the standalone Gemini adapter validates model IDs and supports opt-in vision", () => {
  assert.equal(createGeminiProvider(fixtureKey, modelId).model.vision, false);
  assert.equal(createGeminiProvider(fixtureKey, modelId, fetch, { vision: true }).model.vision, true);
  assert.throws(() => createGeminiProvider(fixtureKey, "../other"), /Invalid Gemini model/);
});

test("Gemini forwards the compact JPEG using native inlineData", async () => {
  const image = { type: "inlineImage", mimeType: "image/jpeg", data: "fixture-jpeg-base64" };
  const request = { messages: [{ role: "user", parts: [{ type: "text", text: "描述图片" }, image] }] };
  const provider = createGeminiProvider(fixtureKey, modelId, async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body).contents, [{
      role: "user", parts: [{ text: "描述图片" }, { inlineData: { mimeType: image.mimeType, data: image.data } }],
    }]);
    return stream({ candidates: [{ content: { parts: [{ text: "好的" }] }, finishReason: "STOP" }] });
  }, { vision: true });
  assert.equal((await Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal))).at(-1).event, "done");
});

test("Gemini retains thought signatures across function calls and totals each turn's usage", async () => {
  const call = { thoughtSignature: "signed-thought", functionCall: { id: "call-1", name: "calculate", args: { expression: "2*3" } } };
  const requests = [];
  const provider = createGeminiProvider(fixtureKey, "gemini-3.1-flash-lite", async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) return stream({
      candidates: [{ content: { parts: [call] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 12, totalTokenCount: 16, cachedContentTokenCount: 4 },
    });
    return stream({
      candidates: [{ content: { parts: [{ text: "是 6。" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 23, totalTokenCount: 29 },
    });
  });
  const request = { ...input.request, reasoningEffort: "medium", customInstructions: "请简洁回答" };
  const events = await Array.fromAsync(provider.generate({ ...input, request }, new AbortController().signal));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");
  assert.match(requests[0].systemInstruction.parts[0].text, /You are KuroChat/);
  assert.equal(requests[0].contents[0].parts[0].text, "My saved conversation preferences:\n请简洁回答");
  assert.deepEqual(requests[1].contents.at(-2), { role: "model", parts: [call] });
  const { functionResponse } = requests[1].contents.at(-1).parts[0];
  assert.equal(functionResponse.id, "call-1");
  assert.equal(functionResponse.response.data.value, "6");
  assert.ok(events.some(({ data }) => data.phase === "calculating"));
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 35, outputTokens: 10 });
});

test("a failed Gemini tool continuation cannot recover an unreported earlier usage total", async () => {
  let calls = 0;
  const provider = createGeminiProvider(fixtureKey, modelId, async () => ++calls === 1
    ? stream({ candidates: [{ content: { parts: [{ functionCall: { name: "calculate", args: { expression: "2+2" } } }] }, finishReason: "STOP" }] })
    : stream({ error: { message: "upstream error" }, usageMetadata: { promptTokenCount: 20, totalTokenCount: 25 } }));
  await assert.rejects(Array.fromAsync(provider.generate(input, new AbortController().signal)), {
    code: "GEMINI_STREAM_ERROR", usage: undefined,
  });
  assert.equal(calls, 2);
});

test("Gemini 4 Hydrogen starts at low and offers its own highest thinking level", async () => {
  const levels = [];
  const provider = createGeminiProvider(fixtureKey, "gemini-4-hydrogen", async (_url, init) => {
    levels.push(JSON.parse(init.body).generationConfig.thinkingConfig.thinkingLevel);
    return stream({ candidates: [{ finishReason: "STOP" }] });
  });
  assert.equal(provider.model.key, "gemini-4-hydrogen");
  assert.deepEqual(provider.model.reasoningEfforts, ["low", "medium", "high", "xhigh"]);
  const signal = new AbortController().signal;
  await Array.fromAsync(provider.generate(input, signal));
  await Array.fromAsync(provider.generate({ ...input, request: { ...input.request, reasoningEffort: "xhigh" } }, signal));
  assert.deepEqual(levels, ["LOW", "XHIGH"]);
});

test("Gemini only loads Google Search on demand and maps Unicode source ranges", async () => {
  const requests = [];
  const provider = createGeminiProvider(fixtureKey, modelId, async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) return stream({ candidates: [{ content: { parts: [
      { functionCall: { id: "search", name: "request_web_search", args: {} } },
    ] }, finishReason: "STOP" }] });
    return stream(
      { candidates: [{ content: { parts: [{ text: "🌙 中文" }] } }] },
      {
        candidates: [{ finishReason: "STOP", groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://example.com/moon", title: "月球资料" } }],
          groundingSupports: [{ segment: { startIndex: 5, endIndex: 11, text: "中文" }, groundingChunkIndices: [0] }],
          searchEntryPoint: { renderedContent: '<a href="https://www.google.com/search?q=moon">moon</a>' },
        } }],
      },
    );
  }, { search: true });
  const events = await Array.fromAsync(provider.generate({ ...input, request: { ...input.request, searchMode: "auto" } }, new AbortController().signal));
  assert.ok(requests[0].tools[0].functionDeclarations.some(({ name }) => name === "request_web_search"));
  assert.deepEqual(requests[1].tools, [{ googleSearch: {} }]);
  assert.deepEqual(events.map(({ event }) => event), ["status", "status", "status", "delta", "done"]);
  assert.deepEqual(events.at(-1).data.citations, [{ url: "https://example.com/moon", title: "月球资料", range: { start: 3, end: 5 } }]);
  assert.match(events.at(-1).data.searchSuggestionsHtml, /google\.com/);
});
