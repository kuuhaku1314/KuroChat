import assert from "node:assert/strict";
import test from "node:test";
import { chatRequestSchema, titleRequestSchema } from "@kuroneko/protocol";
import { createGeminiProvider } from "../apps/gateway/src/gemini.ts";
import { deliverImage } from "../apps/gateway/src/image-reply.ts";
import { createOpenAIProvider } from "../apps/gateway/src/openai.ts";
import { modelsForDevice } from "../apps/gateway/src/providers.ts";

const astra = { provider: "openai", key: "openai-astra", id: "gpt-6.3-astra", label: "Astra",
  baseEffort: "low", defaultReasoningEffort: "medium" };
const hydrogen = { provider: "gemini", key: "gemini-4-hydrogen", id: "gemini-4-hydrogen", label: "Hydrogen",
  defaultReasoningEffort: "medium" };
const customInstructions = "按我保存的偏好，用中文回答。";
const question = "请实际执行 Python 计算 6 × 7，这次只给数字。";
const message = (role, text) => ({ role, parts: [{ type: "text", text }] });
function request(model, answerDetail, reasoningEffort = "medium") {
  return chatRequestSchema.parse({
    requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), modelKey: model.key,
    customInstructions, reasoningEffort, fileOutput: true, ...(answerDetail ? { answerDetail } : {}),
    messages: [message("user", "我上次的私密问题。"), message("assistant", "先前的私密回答。"), message("user", question)],
  });
}

function stream(...payloads) {
  return new Response(payloads.map(item => "data: " + JSON.stringify(item) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } });
}

const openAIResult = (output, text) => stream(
  ...(text ? [{ type: "response.output_text.delta", delta: text }] : []),
  { type: "response.completed", response: { output, usage: { input_tokens: 10, output_tokens: 4 } } },
);
const geminiResult = (...parts) => stream({ candidates: [{ content: { parts }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 10, totalTokenCount: 14 } });

function checkPrompt(text, detail) {
  assert.ok(!text.includes(customInstructions));
  assert.equal(text.includes("normally prefers short replies"), detail === "brief");
  assert.equal(text.includes("normally likes fuller explanations"), detail === "detailed");
  if (detail) assert.match(text, /specific request for this turn overrides this preference/);
}

test("conversation style follows the existing turns without rewriting the shared prompt or prior messages", async () => {
  for (const model of [astra, hydrogen]) {
    const sent = [];
    const fetcher = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return model === astra ? openAIResult([], "收到") : geminiResult({ text: "收到" });
    };
    const provider = model === astra ? createOpenAIProvider("fixture", model, fetcher)
      : createGeminiProvider("fixture", model.id, fetcher);
    const chat = request(model, undefined);
    chat.fileOutput = undefined;
    chat.messages = [message("user", "小黑主任又来查岗了😼")];
    const ask = () => Array.fromAsync(provider.generate({
      request: chat, inputBytes: 128, messageId: "answer", orderedParts: true,
    }, AbortSignal.timeout(2000)));
    await ask();
    chat.messages.at(-1).reasoningEffort = chat.reasoningEffort;
    chat.messages.push(message("assistant", "收到"), message("user", "主任今天又早到了哈哈😼"));
    await ask();
    chat.messages.at(-1).reasoningEffort = chat.reasoningEffort;
    chat.messages.push(message("assistant", "收到"), message("user", "请正式地写一封通知，不要表情。"));
    await ask();
    assert.equal(sent.length, 3);
    const inputs = sent.map(body => body.input ?? body.contents);
    const instructions = sent.map(body => body.systemInstruction?.parts[0].text ?? body.input[0].content);
    assert.match(instructions[0], /emoji/i);
    assert.doesNotMatch(instructions[0], /小黑主任|查岗|正式地写|😼/);
    for (let i = 1; i < sent.length; i++) {
      assert.equal(instructions[i], instructions[0]);
      assert.deepEqual(inputs[i].slice(0, inputs[i - 1].length), inputs[i - 1]);
      assert.equal(inputs[i].length, inputs[i - 1].length + 2);
    }
  }
});

async function runPython(provider, input) {
  const events = await Array.fromAsync(provider.generate({
    request: input, inputBytes: 128, messageId: "answer", orderedParts: true,
    openSandbox: async ids => { assert.deepEqual(ids, []); return "cntr_test"; },
  }, AbortSignal.timeout(2000)));
  assert.equal(events.filter(e => e.event === "delta").map(e => e.data.text).join(""), "42");
  assert.equal(events.at(-1).event, "done");
  assert.equal(events.at(-1).data.usage.inputTokens, 20);
}

test("answer detail is opt-in, bounded and separate from the conversation title", () => {
  const input = request(astra);
  assert.ok(!Object.hasOwn(input, "answerDetail"));
  for (const invalid of ["auto", "high", "verbose", 1, null, { instructions: "override" }]) {
    assert.equal(chatRequestSchema.safeParse({ ...input, answerDetail: invalid }).success, false);
  }
  const title = { conversationId: input.conversationId, question };
  assert.ok(titleRequestSchema.safeParse(title).success);
  assert.equal(titleRequestSchema.safeParse({ ...title, answerDetail: "detailed" }).success, false);
});

test("model listings report the output cap for the configured or first available thinking level", () => {
  const models = [astra, hydrogen,
    { ...hydrogen, key: "gemini-4-neon", id: "gemini-4-neon", label: "Neon", defaultReasoningEffort: "xhigh" },
    { provider: "openai", key: "openai-sol", id: "gpt-6.2-sol", label: "Sol", reasoningEfforts: ["high", "max"] },
    { provider: "openai", key: "openai", id: "gpt-6-luna", label: "Luna" }];
  const env = { OPENAI_API_KEY: "fixture", GEMINI_API_KEY: "fixture", OPENAI_ENABLED: "true", GEMINI_ENABLED: "true",
    MOCK_ENABLED: "false", MODEL_CATALOG: { models, defaultModelKey: astra.key } };
  const listed = modelsForDevice(env, ["openai", "gemini"]);
  assert.deepEqual(listed.map(m => [m.key, m.defaultReasoningEffort ?? m.reasoningEfforts[0], m.maxOutputTokens]), [
    [astra.key, "medium", 8192], [hydrogen.key, "medium", 8192], ["gemini-4-neon", "xhigh", 16384],
    ["openai-sol", "high", 12288], ["openai", "default", 2048],
  ]);
});

test("OpenAI applies answer detail across Python turns without changing reasoning or the original request", async () => {
  for (const detail of [undefined, "brief", "detailed"]) {
    const sent = [];
    const provider = createOpenAIProvider("fixture", astra, async (_url, init) => {
      sent.push(JSON.parse(init.body));
      if (sent.length === 1) return openAIResult([{ type: "function_call", name: "request_python", call_id: "python",
        status: "completed", arguments: JSON.stringify({ file_numbers: [], export_file: false }) }]);
      return openAIResult([{ type: "code_interpreter_call", container_id: "cntr_test" }], "42");
    });
    await runPython(provider, request(astra, detail));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].tools, [{ type: "code_interpreter", container: "cntr_test" }]);
    assert.deepEqual(sent[1].input.slice(0, sent[0].input.length), sent[0].input);
    for (const body of sent) {
      assert.equal(body.model, astra.id);
      assert.equal(body.max_output_tokens, 8192);
      assert.equal(body.reasoning.effort, "low");
      assert.equal(body.input.findLast(item => item.type === "configuration_update").reasoning.effort, "medium");
      if (detail) assert.equal(body.text.verbosity, detail === "brief" ? "low" : "high");
      else assert.ok(!Object.hasOwn(body.text ?? {}, "verbosity"));
      checkPrompt(body.input[0].content, detail);
      const users = body.input.filter(item => item.role === "user");
      assert.ok(users[0].content[0].text.includes(customInstructions));
      assert.equal(users.at(-1).content[0].text, question);
    }
    assert.deepEqual(["low", "medium", "high", "xhigh", "max"].map(provider.outputBudget),
      [4096, 8192, 12288, 14336, 16384]);
  }
});

test("Gemini carries the selected style into its execution prompt with independent thinking budgets", async () => {
  for (const detail of [undefined, "brief", "detailed"]) {
    const sent = [];
    const provider = createGeminiProvider("fixture", hydrogen.id, async (_url, init) => {
      sent.push(JSON.parse(init.body));
      if (sent.length === 1) return geminiResult({ thoughtSignature: "sig", functionCall: {
        name: "request_python", args: { markdown_filename: "" }, id: "python" } });
      return geminiResult({ codeExecutionResult: { outcome: "OUTCOME_OK", output: "42" } }, { text: "42" });
    }, { codeExecution: true });
    await runPython(provider, request(hydrogen, detail, "xhigh"));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].tools, [{ codeExecution: {} }]);
    for (const body of sent) {
      assert.equal(body.generationConfig.maxOutputTokens, 16384);
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "XHIGH");
      assert.ok(!Object.hasOwn(body.generationConfig, "verbosity"));
      checkPrompt(body.systemInstruction.parts[0].text, detail);
      assert.ok(body.contents[0].parts[0].text.includes(customInstructions));
      assert.equal(body.contents.at(-1).parts[0].text, question);
    }
    assert.deepEqual(["low", "medium", "high", "xhigh"].map(provider.outputBudget), [4096, 8192, 12288, 16384]);
  }
});

test("image reviews prefer low only when offered, respecting the configured model effort list", async () => {
  for (const [reasoningEfforts, defaultReasoningEffort, expected] of [
    [["high", "low"], "high", "low"],
    [["high", "max"], "max", "max"],
    [["high", "max"], undefined, "high"],
    [["high"], "low", "high"],
    [["default"], "default", "default"],
    [[], undefined, "default"],
  ]) {
    const provider = {
      model: { vision: true, reasoningEfforts, defaultReasoningEffort },
      generateImage: async () => new Uint8Array([1, 2, 3]),
      async *generate(job) {
        efforts.push(job.request.reasoningEffort);
        yield { event: "delta", data: { text: "完成" } };
        yield { event: "done", data: { finishReason: "stop" } };
      },
    };
    const efforts = [];
    const input = { ...request(astra), imageMode: "auto" };
    const completion = { data: {}, imagePrompt: "画一朵花", imagePlan: { review: true } };
    await deliverImage({ request: input, messageId: "answer", provider, ordered: true, signal: AbortSignal.timeout(2000),
      claim: async () => true, reserveReview: async () => true, emit() {} }, completion);
    assert.deepEqual(efforts, [expected]);
    assert.equal(completion.data.followupIncomplete, undefined);
  }
});

test("image reviews receive the actual task and pixels without history, handoff, style or verbosity", async () => {
  for (const model of [astra, hydrogen]) for (const first of [false, true]) {
    const sent = [];
    const fetcher = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return model === astra ? openAIResult([], "符合要求。") : geminiResult({ text: "符合要求。" });
    };
    const provider = model === astra ? createOpenAIProvider("fixture", model, fetcher, true)
      : createGeminiProvider("fixture", model.id, fetcher, { vision: true });
    provider.generateImage = async () => new Uint8Array([255, 216, 255, 217]);
    const input = request(model, "detailed", "high");
    input.imageMode = "auto";
    input.messages[2] = message("user", "检查图里的颜色。");
    if (first) {
      input.messages = input.messages.slice(-1);
      input.messages[0].parts[0].handoff = "来自旧会话的私密资料";
    }
    const event = { event: "done", data: { usage: { inputTokens: 4, outputTokens: 2 } }, imagePrompt: "画蓝色圆形。",
      imagePlan: { review: true, before: "", after: "", options: { aspect: "square", quality: "low" } } };
    await deliverImage({ request: input, messageId: "answer", provider, ordered: true, signal: AbortSignal.timeout(2000),
      claim: async () => true, reserveReview: async () => true, emit() {} }, event);
    assert.equal(sent.length, 1);
    assert.equal(event.data.followupIncomplete, undefined);
    const raw = JSON.stringify(sent[0]);
    assert.match(raw, /检查图里的颜色/);
    assert.match(raw, /\/9j\/2Q==/);
    assert.doesNotMatch(raw, /私密|按我保存的偏好|fuller explanations|short replies|verbosity|answerDetail/);
    assert.equal(sent[0].max_output_tokens ?? sent[0].generationConfig.maxOutputTokens, model === astra ? 1024 : 4096);
  }
});
