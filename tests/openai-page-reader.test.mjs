import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAIPageReader } from "../apps/gateway/src/openai-page-reader.ts";
import { initialUsage } from "../apps/gateway/src/provider.ts";

const first = "https://example.org/product?id=12";
const second = "https://example.com/about";
const other = "https://example.org/product?id=34";
const question = "这两份说明有什么区别？";
const model = "gpt-6.1-terra";
const usage = { input_tokens: 300, output_tokens: 60, input_tokens_details: { cached_tokens: 50 } };
const recorded = { inputTokens: 300, outputTokens: 60, cachedInputTokens: 50 };
const page = url => ({ type: "text_result", url, snippet: "Example page" });
const open = (url, ...more) => ({
  type: "web_search_call", status: "completed", action: { type: "open_page", url },
  results: [url, ...more].map(page),
});
const answer = (...urls) => ({
  type: "message", content: [{ type: "output_text", text: "逐页摘录",
    annotations: urls.map(url => ({ type: "url_citation", url })) }],
});
const result = (output, status = "completed") => Response.json({ status, output, usage });

test("OpenAI reads the requested pages in a single bounded request and verifies every result in a batch", async () => {
  const signal = AbortSignal.timeout(5000);
  let calls = 0;
  const reader = createOpenAIPageReader("fixture", model, async (endpoint, init) => {
    calls++;
    assert.equal(endpoint, "https://api.openai.com/v1/responses");
    assert.equal(init.headers.Authorization, "Bearer fixture");
    assert.equal(init.signal, signal);
    assert.equal(init.redirect, "manual");
    const body = JSON.parse(init.body);
    assert.equal(body.model, model);
    assert.equal(body.store, false);
    assert.equal(body.max_tool_calls, 2);
    assert.deepEqual(JSON.parse(body.input), { urls: [first, second], question });
    assert.deepEqual(body.tools[0].filters.allowed_domains, ["example.org", "example.com"]);
    assert.deepEqual(body.tool_choice, { type: "web_search" });
    assert.ok(body.include.includes("web_search_call.results"));
    const preamble = { type: "message", content: [{ type: "output_text", text: "我要去查找网页。" }] };
    return result([preamble, open(first, second), answer(first, second + "#details")]);
  });
  assert.deepEqual(await reader([first, second], question, signal), { text: "逐页摘录", usage: recorded });
  assert.equal(calls, 1);
});

test("OpenAI accepts separate page opens but never substitutes a search, a partial result or another URL", async () => {
  const run = (output, status) => createOpenAIPageReader("fixture", model, async () => result(output, status))(
    [first, second], question, AbortSignal.timeout(5000));
  const both = answer(first, second);
  const opened = open(first, second);
  assert.equal((await run([open(first), open(second), both])).text, "逐页摘录");
  const unavailable = { code: "PAGE_UNAVAILABLE", usage: recorded };
  for (const output of [
    [both], [opened], [opened, answer(first)], [open(first), both], [opened, { ...both, status: "incomplete" }],
    [{ ...opened, action: { type: "search", sources: [{ type: "url", url: first }] } }, both],
    [{ ...opened, status: "failed" }, both], [{ ...opened, results: [] }, both],
    [{ ...opened, results: [page(first), { ...page(second), snippet: " " }] }, both],
    [{ ...opened, action: { type: "open_page", url: other } }, both],
    [open(first, other, second), both], [opened, answer(first, second, other)],
    [open(other, second), answer(other, second)],
    [opened, { ...both, content: [{ ...both.content[0], text: "PAGE_UNAVAILABLE" }] }],
  ]) await assert.rejects(run(output), unavailable);
  await assert.rejects(run([opened, both], "incomplete"), unavailable);
});

test("OpenAI page reading propagates cancellation and accounts for known and unknown failures separately", async () => {
  const run = (fetcher, signal = AbortSignal.timeout(5000)) =>
    createOpenAIPageReader("fixture", model, fetcher)([first], question, signal);
  await assert.rejects(run(async () => new Response(null, { status: 429 })),
    { code: "PAGE_UNAVAILABLE", retryable: true, usage: initialUsage });
  await assert.rejects(run(async () => new Response("invalid")), { code: "PAGE_UNAVAILABLE", usage: undefined });
  await assert.rejects(run(async () => { throw new Error("offline"); }), { code: "PAGE_UNAVAILABLE", usage: undefined });
  await assert.rejects(run(() => assert.fail("unexpected request"), AbortSignal.abort()), { name: "AbortError" });
  const abort = new AbortController();
  await assert.rejects(run(async () => { abort.abort(); return result([open(first), answer(first)]); }, abort.signal),
    { name: "AbortError" });
});
