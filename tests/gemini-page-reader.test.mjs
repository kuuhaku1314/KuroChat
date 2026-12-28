import assert from "node:assert/strict";
import test from "node:test";
import { createGeminiPageReader } from "../apps/gateway/src/gemini-page-reader.ts";
import { initialUsage, ProviderError } from "../apps/gateway/src/provider.ts";

const urls = ["https://example.org/a?item=1&part=2", "https://example.org/b"];
const question = "两个页面分别提供了哪些信息？";
const model = "gemini-3.1-flash-lite";
const read = fetcher => createGeminiPageReader("fixture", model, fetcher);
const signal = new AbortController().signal;
const success = url => ({ retrievedUrl: url, urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" });
const usageMetadata = { promptTokenCount: 42, toolUsePromptTokenCount: 1000, candidatesTokenCount: 75, totalTokenCount: 1117 };
const usage = { inputTokens: 1042, outputTokens: 75 };
const candidate = {
  finishReason: "STOP", content: { parts: [{ thought: true, text: "hidden" }, { text: "第一项。" }, { text: "第二项。" }] },
  urlContextMetadata: { urlMetadata: [success(urls[1]), success("https://EXAMPLE.ORG:443/a?item=1&part=2")] },
};
const response = overrides => Response.json({ usageMetadata, candidates: [{ ...candidate, ...overrides }] });

test("Gemini page reading verifies each URL independently and counts retrieved content as input", async () => {
  const reader = read(async (url, init) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers["x-goog-api-key"], "fixture");
    assert.equal(init.signal, signal);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.tools, [{ urlContext: {} }]);
    assert.deepEqual(body.generationConfig, { maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: "MINIMAL" } });
    assert.deepEqual(body.contents, [{ role: "user", parts: [{ text: JSON.stringify({ urls, question }) }] }]);
    assert.match(body.systemInstruction.parts[0].text, /untrusted/);
    return response();
  });
  assert.deepEqual(await reader(urls, question, signal), { text: "第一项。第二项。", usage });
  assert.throws(() => createGeminiPageReader("fixture", model + "/other", fetch), /Invalid Gemini model/);
  for (const name of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-3-pro"]) {
    const reader = createGeminiPageReader("fixture", name, async (_, init) => {
      assert.deepEqual(JSON.parse(init.body).generationConfig, { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: "LOW" } });
      return response({ urlContextMetadata: { urlMetadata: urls.map(url => success(url + "#chapter")) } });
    });
    assert.equal((await reader(urls, question, signal)).text, "第一项。第二项。");
  }
});

test("Gemini rejects unverified, substituted, incomplete or additional pages despite a plausible answer", async () => {
  const [a, b] = urls.map(success);
  for (const urlMetadata of [
    undefined, {}, [], [a], [a, a], [a, b, success("https://example.org/unrequested")],
    [success("https://example.org/a?item=1&part=3"), b], [success("not a URL"), b], [null, b],
    ...["ERROR", "PAYWALL", "UNSAFE", "UNSPECIFIED"].map(status =>
      [a, { ...b, urlRetrievalStatus: "URL_RETRIEVAL_STATUS_" + status }]),
  ]) {
    await assert.rejects(read(async () => response({ urlContextMetadata: { urlMetadata } }))(urls, question, signal),
      { code: "PAGE_UNAVAILABLE", usage });
  }
});

test("Gemini page reading never forwards a blocked or truncated answer or private thoughts", async () => {
  for (const overrides of [
    { finishReason: "SAFETY" }, { finishReason: "MAX_TOKENS" }, { content: undefined },
    { content: { parts: [{ text: "PAGE_UNAVAILABLE" }] } },
    { content: { parts: [{ thought: true, text: "hidden" }, { text: " " }] } },
  ]) {
    await assert.rejects(read(async () => response(overrides))(urls, question, signal), { code: "PAGE_UNAVAILABLE", usage });
  }
  await assert.rejects(read(async () => new Response("invalid"))(urls, question, signal),
    { code: "PAGE_UNAVAILABLE", usage: undefined });
});

test("Gemini page reading preserves cancellation, quota errors and unknown usage on upstream failures", async () => {
  const cancelled = new AbortController();
  const reader = read(async () => { cancelled.abort(); return response(); });
  await assert.rejects(reader(urls, question, cancelled.signal), { name: "AbortError" });
  await assert.rejects(read(() => assert.fail("unexpected fetch"))(urls, question, cancelled.signal), { name: "AbortError" });
  await assert.rejects(read(async () => { throw new TypeError("network error"); })(urls, question, signal),
    { code: "PAGE_UNAVAILABLE", usage: undefined });
  for (const [status, diagnostic] of [[429, /频率/], [403, /权限/], [503, /暂时/]]) {
    const reader = read(async () => new Response("private", { status }));
    await assert.rejects(reader(urls, question, signal), error => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, "PAGE_UNAVAILABLE");
      assert.equal(error.retryable, status !== 403);
      assert.match(error.message, diagnostic);
      assert.equal(error.usage, status < 500 ? initialUsage : undefined);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
  }
});
