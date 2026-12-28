import assert from "node:assert/strict";
import test from "node:test";
import { createPageTool } from "../apps/gateway/src/page-reader.ts";
import { ProviderError } from "../apps/gateway/src/provider.ts";
import { availableProviders } from "../apps/gateway/src/providers.ts";
import { searchQuery } from "../apps/gateway/src/search-service.ts";

const user = text => ({ role: "user", parts: [{ type: "text", text }] });
const request = { searchMode: "auto", messages: [user("读 https://example.org/one 和 https://example.org/two")] };
const args = { page_numbers: [2], question: "请总结第二篇。" };
const usage = { inputTokens: 10, outputTokens: 5 };
const signal = new AbortController().signal;

test("reading is configurable separately from search and requires a grant for the selected provider", () => {
  const env = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "chat", GEMINI_ENABLED: "true", GEMINI_API_KEY: "google",
    WEB_SEARCH_PROVIDER: "off", IMAGE_SEARCH_PROVIDER: "off", MOCK_ENABLED: "false", PAGE_READER_PROVIDER: "gemini" };
  const models = (props, grants = ["openai", "gemini"]) => availableProviders({ ...env, ...props }, grants)
    .filter(p => grants.includes(p.model.key.startsWith("gemini") ? "gemini" : "openai"));
  for (const provider of ["gemini", "openai"]) {
    const list = models({ PAGE_READER_PROVIDER: provider });
    assert.ok(list.length >= 2 && list.every(p => p.pageReader && p.model.pageReading && p.model.searchModes.includes("auto")));
  }
  for (const props of [{ PAGE_READER_PROVIDER: "off" }, { PAGE_READER_PROVIDER: "unknown" }, { GEMINI_API_KEY: "" }]) {
    assert.ok(models(props).every(p => !p.pageReader && !p.model.pageReading));
  }
  assert.ok(models({}, ["openai"]).every(p => !p.pageReader));
  const model = { key: "openai", provider: "openai", id: "gpt-6-luna", label: "GPT" };
  for (const [capabilities, enabled] of [[{ search: false }, false], [{ pageReading: false }, false],
    [{ search: false, pageReading: true }, true]]) {
    const [p] = models({ MODEL_CATALOG: { models: [{ ...model, capabilities }] } });
    assert.equal(Boolean(p.pageReader), enabled);
    assert.equal(p.model.searchModes.includes("auto"), enabled);
  }
});

test("no page calls without a valid link, permission or explicit model selection", async () => {
  const reserve = async () => assert.fail("unexpected quota extension");
  for (const overrides of [{ searchMode: "off" }, { imageMode: "retry" }, { messages: [user("要不要去公园？")] },
    { messages: [user("https://example.org/?token=private")] }]) {
    assert.equal(createPageTool({ ...request, ...overrides }, assert.fail, reserve), undefined);
  }
  assert.equal(createPageTool(request, undefined, reserve), undefined);
  assert.equal(searchQuery({ query: "查看 https://example.org/?access_token=private" }), undefined);
  const tool = createPageTool(request, assert.fail, reserve);
  for (const call of [null, {}, { ...args, url: "https://other.example.org" },
    ...[[], [1, 1], [3], [0], ["2"], [1.5]].map(page_numbers => ({ ...args, page_numbers }))]) {
    await assert.rejects(tool.read(call, usage, signal), { code: "PAGE_SELECTION_INVALID", usage });
  }
  await assert.rejects(tool.read(args, usage, AbortSignal.abort()), { name: "AbortError" });
});

test("reading forwards only selected URLs, charges failed attempts and rejects excess evidence", async () => {
  const reader = async (urls, question) => {
    assert.deepEqual(urls, ["https://example.org/two"]);
    assert.equal(question, args.question);
    return { text: "示例资料", usage };
  };
  const tool = createPageTool(request, reader, async count => { assert.equal(count, 1); return 1024; });
  for (const extra of ["https://unrelated.org", "example.org/extra", "file:///extra"]) {
    await assert.rejects(tool.read({ ...args, question: args.question + " " + extra }, usage, signal),
      { code: "PAGE_SELECTION_INVALID", usage });
  }
  const result = await tool.read(args, usage, signal);
  const total = { inputTokens: 20, outputTokens: 10 };
  assert.deepEqual(result.usage, total);
  assert.deepEqual(result.citations.map(c => c.url), ["https://example.org/two"]);
  await assert.rejects(createPageTool(request, reader, async () => 4).read(args, usage, signal),
    { code: "PAGE_CONTEXT_LIMIT", usage: total });
  const fail = async () => { throw new ProviderError("PAGE_UNAVAILABLE", "未读取", true, usage); };
  await assert.rejects(createPageTool(request, fail, async () => 1024).read(args, usage, signal),
    { code: "PAGE_UNAVAILABLE", usage: total });
});
