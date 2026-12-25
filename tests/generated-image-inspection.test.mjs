import assert from "node:assert/strict";
import test from "node:test";
import { createGeminiProvider } from "../apps/gateway/src/gemini.ts";
import { createOpenAIProvider } from "../apps/gateway/src/openai.ts";
import { ProviderError } from "../apps/gateway/src/provider.ts";

const name = "inspect_generated_image";
const source = { type: "inlineImage", mimeType: "image/jpeg", data: "/9j/wAALCAQABAABAQ8A/9k=" };
const message = (role, text) => ({ role, parts: [{ type: "text", text }] });
const request = { imageMode: "auto", editSource: source, searchMode: "auto", messages: [
  message("user", "请画一张几何图案"), message("assistant", "采用白底。\n\n已生成图片。\n\n要换配色吗？"),
  message("user", "刚才的图中有几个圆？"),
] };
const usage = { inputTokens: 8, outputTokens: 2 };
const sse = (...events) => new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""),
  { headers: { "Content-Type": "text/event-stream" } });

function simulate(kind, steps, vision = true) {
  const requests = [];
  const gemini = kind === "gemini";
  const fetcher = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const step = steps.shift();
    assert.ok(step, "unexpected model call");
    const { text, tool, args = {} } = step;
    if (gemini) {
      const part = tool ? { functionCall: { id: "choice", name: tool, args }, thoughtSignature: "signed" } : { text };
      return sse({ candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 8, totalTokenCount: 10 } });
    }
    const output = tool ? [{ type: "function_call", name: tool, call_id: "choice", status: "completed",
      arguments: JSON.stringify(args) }] : [];
    return sse(...(text ? [{ type: "response.output_text.delta", delta: text }] : []),
      { type: "response.completed", response: { output, usage: { input_tokens: 8, output_tokens: 2 } } });
  };
  const provider = gemini
    ? createGeminiProvider("fixture", "gemini-4-hydrogen", fetcher, { image: assert.fail, vision, search: true })
    : createOpenAIProvider("fixture", "gpt-6-luna", fetcher, vision);
  const run = overrides => Array.fromAsync(provider.generate({ request, messageId: "reply", orderedParts: true,
    inputBytes: 150, reserveGeneratedImageRead: assert.fail, ...overrides }, AbortSignal.timeout(2000)));
  return { requests, run, tools: () => gemini ? requests[0].tools[0].functionDeclarations : requests[0].tools };
}

for (const kind of ["openai", "gemini"]) {
  test(kind + " inspects only the latest generated pixels on demand and ends the turn with tools disabled", async () => {
    const { requests, run, tools } = simulate(kind, [{ tool: name }, { text: "一个圆。" }]);
    let reserved = 0;
    const events = await run({ reserveGeneratedImageRead: async () => ++reserved === 1 });
    assert.equal(reserved, 1);
    assert.ok(tools().some(tool => tool.name === name));
    assert.ok(!JSON.stringify(requests[0]).includes(source.data));
    const last = requests[1];
    assert.equal(JSON.stringify(last).split(source.data).length, 2);
    assert.ok(!last.tools?.length);
    if (kind === "openai") {
      assert.equal(last.tool_choice, "none");
      assert.equal(last.input.at(-1).call_id, "choice");
      assert.equal(last.input.at(-1).output[0].image_url, "data:image/jpeg;base64," + source.data);
    } else {
      assert.equal(last.contents.at(-2).parts[0].thoughtSignature, "signed");
      const reply = last.contents.at(-1).parts[0].functionResponse;
      assert.equal(reply.id, "choice");
      assert.equal(reply.parts[0].inlineData.data, source.data);
      assert.equal(reply.parts[0].inlineData.displayName, reply.response.image.$ref);
    }
    assert.ok(events.some(e => e.data.phase === "reading_web_images"));
    assert.equal(events.find(e => e.event === "delta").data.text, "一个圆。");
    assert.deepEqual(events.at(-1).data.usage, { inputTokens: 16, outputTokens: 4 });
    assert.equal(events.at(-1).imagePrompt, undefined);
  });

  test(kind + " never sends a separate image just because it exists or offers stale references", async () => {
    const withImage = { role: "user", parts: [source, { type: "text", text: "换一张" }] };
    const replaced = [...request.messages.slice(0, -1), withImage];
    for (const [enabled, overrides, pixels] of [
      [true, {}, 0], [false, { orderedParts: false }, 0], [false, { reserveGeneratedImageRead: undefined }, 0],
      [false, { request: { ...request, messages: [message("user", "已生成图片。")] } }, 0],
      [false, { request: { ...request, editSource: 2, messages: replaced } }, 1],
      [false, { request: { ...request, messages: replaced } }, 1],
    ]) {
      const { run, requests, tools } = simulate(kind, [{ text: "未查看图片。" }]);
      await run(overrides);
      assert.equal(tools().some(t => t.name === name), enabled);
      assert.equal(requests.length, 1);
      assert.equal(JSON.stringify(requests[0]).split(source.data).length - 1, pixels);
    }
    const unavailable = simulate(kind, [{ text: "你好" }], false);
    await unavailable.run();
    assert.ok(!unavailable.tools().some(t => t.name === name));
    const retry = simulate(kind, [{ tool: "edit_image",
      args: { prompt: "改为蓝色", aspect: "square", quality: "low", before: "", after: "", review: false } }]);
    await retry.run({ request: { ...request, imageMode: "retry" } });
    assert.ok(!retry.tools().some(t => t.name === name));
  });

  test(kind + " cannot inject a URL, exceed a reservation or initiate a second tool from the image", async () => {
    const injected = simulate(kind, [{ tool: name, args: { url: "https://example.org/unrelated" } }]);
    await assert.rejects(injected.run(), { code: "IMAGE_INSPECTION_INVALID", usage });
    assert.equal(injected.requests.length, 1);
    for (const [code, reserve] of [
      ["DAILY_QUOTA", async () => false],
      ["IMAGE_CONTEXT_LIMIT", async () => { throw new ProviderError("IMAGE_CONTEXT_LIMIT", "图片数量超限"); }],
    ]) {
      const { requests, run } = simulate(kind, [{ tool: name }]);
      await assert.rejects(run({ reserveGeneratedImageRead: reserve }), { code, usage });
      assert.equal(requests.length, 1);
    }
    const nested = simulate(kind, [{ tool: name }, { tool: "generate_image" }]);
    await assert.rejects(nested.run({ reserveGeneratedImageRead: async () => true }),
      { code: kind === "openai" ? "IMAGE_INSPECTION_INVALID" : "GEMINI_TOOL_INVALID", usage: { inputTokens: 16, outputTokens: 4 } });
    assert.equal(nested.requests.length, 2);
  });
}
