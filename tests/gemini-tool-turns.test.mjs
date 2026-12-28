import assert from "node:assert/strict";
import test from "node:test";
import { createGeminiProvider } from "../apps/gateway/src/gemini.ts";
import { createPageTool } from "../apps/gateway/src/page-reader.ts";

const page = "https://example.org/measures";
const sample = "用户任务";
const turn = (text = sample, options = {}) => ({
  messageId: "turn", inputBytes: 128, orderedParts: true,
  request: { messages: [{ role: "user", parts: [{ type: "text", text }] }], searchMode: "auto", ...options },
});
const resultStream = (parts, finishReason) => new Response("data: " + JSON.stringify({
  candidates: [{ content: { parts }, finishReason }],
  usageMetadata: { promptTokenCount: 7, totalTokenCount: 10 },
}) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
const stream = (...parts) => resultStream(parts, "STOP");
const call = (name, args) => ({ thoughtSignature: name + "_sig", functionCall: { name, args, id: name + "_id" } });
const run = (job, respond, options = {}) => {
  let pass = 0;
  const provider = createGeminiProvider("fixture", "gemini-4-hydrogen", async (_, init) =>
    respond(JSON.parse(init.body), pass++), options);
  return Array.fromAsync(provider.generate(job, AbortSignal.timeout(2000)));
};
const tools = body => body.tools?.[0]?.functionDeclarations ?? [];
const toolNames = body => tools(body).map(({ name }) => name);
const image = async () => assert.fail("the gateway owns image execution");
const plan = { prompt: "橙色小猫", aspect: "phone", quality: "medium", before: "我会留出时钟的位置。", after: "", review: true };

test("Gemini chooses an aspect, quality and optional narration for generation and edits", async () => {
  for (const name of ["generate_image", "edit_image", "edit_web_image"]) {
    const web = name === "edit_web_image";
    const job = turn("制作一张手机壁纸，请检查效果", { imageMode: "auto", editSource: 0,
      webImageReferences: [{ imageUrl: "https://example.org/a.jpg", sourceUrl: page }] });
    job.webImageEditing = true;
    const result = await run(job, body => {
      const schema = tools(body).find(item => item.name === name).parametersJsonSchema;
      assert.ok(schema.required.includes("review") && schema.required.includes("quality"));
      assert.doesNotMatch(body.systemInstruction.parts[0].text, /Let the image be the reply/);
      return stream(call(name, { ...plan, ...(web ? { image_number: 1 } : {}) }));
    }, { image, vision: true });
    const done = result.at(-1);
    assert.equal(done.imagePrompt, plan.prompt);
    assert.equal(done.webEditImageNumber, web ? 1 : undefined);
    assert.equal(Boolean(done.editImage), name !== "generate_image");
    assert.deepEqual(done.imagePlan, { options: { aspect: "phone", quality: "medium" },
      before: plan.before, after: "", review: true });
  }
  const noVision = turn("只要图", { imageMode: "auto" });
  const { review, ...simple } = { ...plan, before: "" };
  const answer = await run(noVision, body => {
    assert.ok(!tools(body).find(t => t.name === "generate_image").parametersJsonSchema.required.includes("review"));
    return stream(call("generate_image", simple));
  }, { image });
  assert.equal(answer.at(-1).imagePlan.review, false);
  assert.equal(answer.at(-1).imagePlan.before, "");
  await assert.rejects(run(noVision, () => stream(call("generate_image", plan)), { image }), { code: "IMAGE_TOOL_INVALID" });
});

test("Gemini image reviews receive the actual pixels, cap output and never offer tools", async () => {
  const job = { ...turn("点评这张图", { imageMode: "auto", fileOutput: true }), reviewingImage: true };
  const options = { image, vision: true, search: true, codeExecution: true };
  await assert.rejects(run(job, assert.fail, options), { code: "VISION_UNSUPPORTED" });
  job.request.messages[0].parts.push({ type: "inlineImage", data: "/9j/2Q==", mimeType: "image/jpeg" });
  const result = await run(job, body => {
    assert.deepEqual(body.contents[0].parts[1].inlineData, { data: "/9j/2Q==", mimeType: "image/jpeg" });
    assert.equal(body.tools, undefined);
    assert.equal(body.generationConfig.maxOutputTokens, 4096);
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "LOW");
    assert.match(body.systemInstruction.parts[0].text, /actual finished image/);
    return stream({ text: "左侧留白。" });
  }, options);
  assert.equal(result.find(e => e.event === "delta").data.text, "左侧留白。");
  await assert.rejects(run(job, () => stream(call("generate_image", plan)), options),
    { code: "IMAGE_REVIEW_INVALID", usage: { inputTokens: 7, outputTokens: 3 } });
});

function pageJob() {
  const job = turn("读取 " + page + " 后执行我要求的任务。", { fileOutput: true, imageMode: "auto", imageSearch: true });
  job.pageTool = createPageTool(job.request, async () => ({
    text: "客流：32、60、76。", usage: { inputTokens: 10, outputTokens: 4 },
  }), async () => 1024, true);
  return job;
}
const readPage = next_step => call("read_web_pages", { question: "客流", page_numbers: [1], next_step });

test("Gemini can read a page, calculate, run Python and export Markdown without replaying unrelated files", async () => {
  const job = pageJob();
  job.request.messages.unshift({ role: "user", parts: [{ type: "text", text: "private history" },
    { type: "inlineImage", data: "private-data", mimeType: "image/jpeg" }] },
  { role: "assistant", parts: [{ type: "text", text: "private reply" }] });
  const events = await run(job, (body, pass) => {
    if (!pass) return stream(readPage("export"));
    if (pass === 1) {
      assert.ok(toolNames(body).includes("request_python") && toolNames(body).includes("save_markdown"));
      assert.ok(!toolNames(body).includes("request_web_search") && !toolNames(body).includes("generate_image"));
      assert.equal(body.contents.at(-2).parts[0].thoughtSignature, "read_web_pages_sig");
      return stream(call("calculate", { expression: "32+60+76" }), call("get_current_time", { timezone: "Asia/Tokyo" }));
    }
    if (pass === 2) {
      assert.equal(body.contents.at(-1).parts[0].functionResponse.name, "calculate");
      assert.equal(body.contents.at(-1).parts[1].functionResponse.name, "get_current_time");
      return stream(call("request_python", { markdown_filename: "客流.md" }));
    }
    assert.equal(pass, 3);
    assert.deepEqual(body.tools, [{ codeExecution: {} }]);
    assert.match(JSON.stringify(body.contents), /客流：32、60、76/);
    const evidence = body.contents[0].parts[1].text;
    assert.match(evidence, /Asia\/Tokyo/);
    assert.match(evidence, /"iso8601":"\d{4}-\d\d-\d\dT/);
    assert.doesNotMatch(JSON.stringify(body.contents), /private/);
    return stream({ codeExecutionResult: { outcome: "OUTCOME_OK", output: "56" } }, { text: "平均客流 56。" });
  }, { vision: true, search: true, image, codeExecution: true });
  const done = events.at(-1);
  assert.equal(done.inlineArtifacts[0].name, "客流.md");
  assert.equal(done.artifactText, "已生成 Markdown 文件。");
  assert.ok(!events.some(e => e.event === "delta"));
  assert.equal(done.data.citations[0].url, page);
  assert.deepEqual(done.data.usage, { inputTokens: 38, outputTokens: 16 });
});

test("Gemini defers Markdown confirmations on either side of the file call and leaves regular answers live", async () => {
  const job = turn("整理成 Markdown", { fileOutput: true });
  const options = { codeExecution: true };
  const markdown = "# 文件原文\n\n[报告](/mnt/data/source.pdf)";
  const save = call("save_markdown", { filename: "文件.md", markdown });
  const reply = { text: "已整理。[下载](/mnt/data/文件.md)" };
  for (const parts of [[save], [reply, save], [save, reply]]) {
    const events = await run(job, () => stream(...parts), options);
    assert.ok(!events.some(e => e.event === "delta"));
    const done = events.at(-1);
    assert.equal(done.artifactText, parts.length === 1 ? "已生成 Markdown 文件。" : "已整理。见下方文件卡片");
    assert.equal(new TextDecoder().decode(done.inlineArtifacts[0].bytes), markdown);
    assert.ok(!("artifactText" in done.data));
  }
  const plain = await run(job, () => stream({ text: "请提供原文。" }), options);
  assert.equal(plain.find(e => e.event === "delta").data.text, "请提供原文。");
  assert.equal(plain.at(-1).artifactText, undefined);

  const invalid = createGeminiProvider("fixture", "gemini-4-hydrogen", async () =>
    stream(reply, call("save_markdown", { filename: "", markdown })), options);
  const received = [];
  await assert.rejects(async () => {
    for await (const event of invalid.generate(job, AbortSignal.timeout(2000))) received.push(event);
  }, { code: "GEMINI_MARKDOWN_INVALID" });
  assert.ok(received.every(event => event.event === "status"));
});

test("Gemini defers chart text and never duplicates a prefix emitted before the file call", async () => {
  const job = turn("绘制趋势图", { fileOutput: true });
  const frames = [[{ text: "我会比较各月的数据。" }], [call("request_python", {})]];
  const planning = frames.map((parts, index) => "data: " + JSON.stringify({
    candidates: [{ content: { parts }, ...(index ? { finishReason: "STOP" } : {}) }],
  }) + "\n\n").join("");
  const events = await run(job, (_, pass) => !pass
    ? new Response(planning, { headers: { "Content-Type": "text/event-stream" } })
    : stream({ codeExecutionResult: { outcome: "OUTCOME_OK" } },
      { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
      { text: "趋势向上。![趋势图](sandbox:/mnt/data/trend.png)" }), { codeExecution: true });
  assert.deepEqual(events.filter(e => e.event === "delta").map(e => e.data.text), ["我会比较各月的数据。"]);
  const done = events.at(-1);
  assert.equal(done.inlineArtifacts[0].name, "图表-1.png");
  assert.equal(done.artifactText, "趋势向上。见下方文件卡片");
});

test("Gemini verifies file names before opening a sandbox and passes previous tool results as data", async () => {
  const job = turn("计算一下并生成 Markdown", { fileOutput: true });
  for (const args of [{ markdown_filename: "report.pdf" }, { markdown_filename: "a\u202e.md" }]) {
    await assert.rejects(run(job, (_, pass) => {
      assert.equal(pass, 0);
      return stream(call("request_python", args));
    }, { codeExecution: true }), { code: "GEMINI_MARKDOWN_INVALID" });
  }
  const events = await run(job, (body, pass) => {
    if (!pass) return stream(call("calculate", { expression: "4*7" }));
    if (pass === 1) return stream(call("request_python", { markdown_filename: "结果.md" }));
    const serialized = JSON.stringify(body.contents);
    assert.doesNotMatch(serialized, /functionCall|functionResponse|thoughtSignature/);
    assert.match(serialized, /28/);
    return stream({ codeExecutionResult: { outcome: "OUTCOME_OK" } }, { text: "结果为28。" });
  }, { codeExecution: true });
  assert.equal(events.at(-1).artifactText, "已生成 Markdown 文件。");
  assert.equal(new TextDecoder().decode(events.at(-1).inlineArtifacts[0].bytes), "结果为28。");
});

test("Gemini does not expose failed Python output or bill another attempt when an execution was reported", async () => {
  const execution = (outcome, output = "private-trace") => ({ codeExecutionResult: { outcome, output } });
  const job = turn("执行代码并解释异常", { fileOutput: true });
  const totals = { inputTokens: 14, outputTokens: 6 };
  for (const [status, code] of [
    ["OUTCOME_FAILED", "PYTHON_EXECUTION_FAILED"],
    ["OUTCOME_DEADLINE_EXCEEDED", "PYTHON_INCOMPLETE"],
    ["OUTCOME_UNSPECIFIED", "PYTHON_INCOMPLETE"],
    ["UNKNOWN", "PYTHON_INCOMPLETE"],
  ]) {
    let calls = 0;
    const provider = createGeminiProvider("fixture", "gemini-4-hydrogen", async () => {
      if (++calls === 1) return stream(call("request_python", { markdown_filename: "result.md" }));
      const earlier = status === "OUTCOME_FAILED" ? [execution("OUTCOME_OK")] : [];
      return stream(...earlier, execution(status), { text: "已成功执行 private-trace" });
    }, { codeExecution: true });
    const events = [];
    await assert.rejects(async () => {
      for await (const event of provider.generate(job, AbortSignal.timeout(2000))) events.push(event);
    }, error => {
      assert.equal(error.code, code);
      assert.deepEqual(error.usage, totals);
      assert.doesNotMatch(error.message, /private-trace/);
      return true;
    });
    assert.equal(calls, 2);
    assert.ok(events.every(e => e.event === "status"));
  }
  const text = "代码捕获并打印 ValueError";
  const result = await run(job, (_, pass) => !pass ? stream(call("request_python", {}))
    : stream(execution("OUTCOME_FAILED"), execution("OUTCOME_OK", text)), { codeExecution: true });
  assert.equal(result.find(e => e.event === "delta").data.text, text);
  assert.deepEqual(result.at(-1).data.usage, totals);
});

test("a page can only lead to the action selected before reading it", async () => {
  const options = { image, vision: true, search: true, codeExecution: true };
  for (const name of ["generate_image", "read_web_pages", "request_web_search", "request_python", "save_markdown"]) {
    await assert.rejects(run(pageJob(), (body, pass) => {
      if (!pass) return stream(readPage("answer"));
      assert.deepEqual(toolNames(body), ["get_current_time", "calculate"]);
      return stream(call(name, {}));
    }, options), { code: "PAGE_ANSWER_INVALID", usage: { inputTokens: 24, outputTokens: 10 } });
  }
  const result = await run(pageJob(), (body, pass) => {
    if (!pass) return stream(readPage("illustrate"));
    assert.ok(toolNames(body).includes("generate_image") && !toolNames(body).includes("request_python"));
    return stream(call("generate_image", plan));
  }, options);
  assert.equal(result.at(-1).data.citations[0].url, page);
  assert.equal(result.at(-1).imagePlan.before, plan.before);
});

test("Gemini page analysis cannot promote itself to file export or open unrelated files", async () => {
  const options = { codeExecution: true };
  const job = { ...pageJob(), readArtifactTexts: assert.fail };
  job.request.artifactReferences = ["old-report"];
  await assert.rejects(run(job, (body, pass) => {
    if (!pass) return stream(readPage("analyze"));
    assert.deepEqual(toolNames(body), ["get_current_time", "calculate", "request_python"]);
    assert.deepEqual(tools(body).at(-1).parametersJsonSchema.properties, {});
    return stream(call("request_python", { markdown_filename: "unwanted.md" }));
  }, options), { code: "FILE_OUTPUT_FORBIDDEN" });
  const events = await run(job, (_, pass) => {
    if (!pass) return stream(readPage("analyze"));
    if (pass === 1) return stream(call("request_python", {}));
    return stream({ codeExecutionResult: { outcome: "OUTCOME_OK", output: "56" } },
      { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }, { text: "平均值为 56。" });
  }, options);
  assert.equal(events.at(-1).inlineArtifacts, undefined);
  assert.equal(events.at(-1).data.citations[0].url, page);
});

test("Gemini retains usage during file preparation but does not guess after an unconfirmed sandbox call", async () => {
  const files = { ...turn("读取旧文件", { fileOutput: true, artifactReferences: ["file"] }),
    readArtifactTexts: async () => { throw new TypeError("read failed"); } };
  const options = { codeExecution: true };
  await assert.rejects(run(files, () => stream(call("read_previous_files", { file_numbers: [1] })), options), {
    code: "ARTIFACT_READ_FAILED", usage: { inputTokens: 7, outputTokens: 3 },
  });
  for (const [status, code, usage] of [
    [400, "GEMINI_INVALID_REQUEST", { inputTokens: 7, outputTokens: 3 }],
    [503, "GEMINI_UNAVAILABLE", undefined],
  ]) {
    await assert.rejects(run(turn("执行计算", { fileOutput: true }),
      (_, pass) => pass === 0 ? stream(call("request_python", {})) : new Response(null, { status }),
      options), { code, usage });
  }
});

test("Gemini rejects mixed delegated search batches in either order before running any tool", async () => {
  const options = { search: false, webSearchService: assert.fail, imageSearchService: assert.fail, codeExecution: true };
  const job = { ...turn("检索资料并计算", { imageSearch: true, fileOutput: true, artifactReferences: ["old"] }),
    readArtifactTexts: assert.fail, refineGoogleSearch: assert.fail };
  const calculate = call("calculate", { expression: "20*3" });
  const read = call("read_previous_files", { file_numbers: [1] });
  const web = call("request_web_search", { query: "资料" });
  const images = call("request_web_image_search", { query: "插图" });
  for (const parts of [[calculate, web], [web, calculate], [calculate, images], [images, web], [read, web]]) {
    await assert.rejects(run(job, (body, pass) => {
      assert.equal(pass, 0, "no native Google Search or other continuation");
      for (const part of parts) assert.ok(toolNames(body).includes(part.functionCall.name), part.functionCall.name);
      return stream(...parts);
    }, options), { code: "GEMINI_TOOL_INVALID", usage: { inputTokens: 7, outputTokens: 3 } });
  }
});

test("a truncated Gemini tool choice never starts a paid search or another model turn", async () => {
  for (const [options, choice] of [
    [{ webSearchService: assert.fail }, call("request_web_search", { query: "天气" })],
    [{ imageSearchService: assert.fail }, call("request_web_image_search", { query: "日出" })],
    [{ search: true }, call("request_web_search", {})],
    [{}, call("calculate", { expression: "1+2" })],
  ]) {
    await assert.rejects(run(turn("查询", { imageSearch: true }), (body, pass) => {
      assert.equal(pass, 0);
      assert.ok(toolNames(body).includes(choice.functionCall.name));
      return resultStream([choice], "MAX_TOKENS");
    }, options), { code: "GEMINI_TOOL_INVALID", usage: { inputTokens: 7, outputTokens: 3 } });
  }
});

test("Gemini can search and inspect selected pixels in one request, preserving the gallery and quota", async () => {
  const urls = ["https://example.org/a.jpg", "https://example.org/b.jpg"];
  const images = urls.map(imageUrl => ({ imageUrl, sourceUrl: page, thumbnailUrl: imageUrl + "?small" }));
  const reservations = [];
  const job = { ...turn("找两张图并看第二张", { imageSearch: true }),
    reserveSearchImageRead: async n => { reservations.push(n); return true; } };
  const request = call("request_web_image_search", { query: "客流图", inspect_numbers: [2] });
  const options = { vision: true, search: true, imageSearchService: async () => ({
    webImages: images, text: "搜索摘要", citations: [{ url: page, title: "图库", range: { start: 1, end: 2 } }],
    finishReason: "stop", usage: { inputTokens: 5, outputTokens: 3 },
  }) };
  const events = await run(job, (body, pass) => {
    if (!pass) return stream(request);
    assert.equal(body.tools, undefined);
    assert.equal(body.contents.at(-2).parts[0].thoughtSignature, "request_web_image_search_sig");
    const reply = body.contents.at(-1).parts[0].functionResponse;
    assert.equal(reply.name, request.functionCall.name);
    assert.equal(reply.id, request.functionCall.id);
    assert.ok(!JSON.stringify(reply).includes(urls[0]));
    assert.equal(reply.parts[0].fileData.fileUri, pass === 1 ? urls[1] : urls[1] + "?small");
    return pass === 1 ? Response.json({ error: { message: "Failed to fetch image" } }, { status: 400 })
      : stream({ text: "第二张的右侧有一根蓝色柱子。" });
  }, options);
  const done = events.at(-1).data;
  assert.deepEqual(done.usage, { inputTokens: 19, outputTokens: 9 });
  assert.deepEqual(reservations, [1]);
  assert.deepEqual(done.webImages, images);
  assert.equal(done.citations[0].range, undefined);
  assert.ok(!events.some(e => e.data.phase === "searching" || e.data.text === "搜索摘要"));
  await assert.rejects(run({ ...job, reserveSearchImageRead: async () => false }, () => stream(request), options),
    { code: "DAILY_QUOTA", usage: { inputTokens: 12, outputTokens: 6 } });
  const partial = await run(job, (body, pass) => {
    if (!pass) return stream(call("request_web_image_search", { query: "客流图", inspect_numbers: [2, 3] }));
    const reply = body.contents.at(-1).parts[0].functionResponse;
    assert.deepEqual(reply.response.unavailable_numbers, [3]);
    assert.equal(reply.parts.length, 1);
    return stream({ text: "只看到了第二张。" });
  }, options);
  assert.equal(partial.at(-1).data.webImages.length, 2);
  assert.deepEqual(reservations, [1, 1]);
});

test("Gemini limits image inspection to the remaining slots and only retries available thumbnails", async () => {
  const pictures = [
    { imageUrl: "https://example.org/1.jpg", sourceUrl: page },
    { imageUrl: "https://example.org/2.jpg", thumbnailUrl: "https://example.org/2-thumb.jpg", sourceUrl: page },
  ];
  const job = { ...turn("查两张图并比较", { imageSearch: true }), reserveSearchImageRead: async () => true };
  const search = call("request_web_image_search", { query: "图片", inspect_numbers: [1, 2] });
  await assert.rejects(run({ ...job, searchImageSlots: 1 }, body => {
    const options = tools(body).find(tool => tool.name === search.functionCall.name).parametersJsonSchema;
    assert.equal(options.properties.inspect_numbers.maxItems, 1);
    return stream(search);
  }, { vision: true, imageSearchService: assert.fail }), { code: "GEMINI_TOOL_INVALID" });
  await run({ ...job, searchImageSlots: 2 }, (body, pass) => {
    if (!pass) return stream(search);
    if (pass === 1) return Response.json({ error: { message: "Failed to fetch image" } }, { status: 400 });
    const reply = body.contents.at(-1).parts[0].functionResponse;
    assert.deepEqual(reply.response.unavailable_numbers, [1]);
    assert.deepEqual(reply.parts.map(p => p.fileData.fileUri), [pictures[1].thumbnailUrl]);
    return stream({ text: "只有第二张可用。" });
  }, { vision: true, imageSearchService: async () => ({ webImages: pictures, citations: [], text: "图片", finishReason: "stop" }) });
});
