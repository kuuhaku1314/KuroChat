import assert from "node:assert/strict";
import { migrate, resetDatabase } from "./gateway-fixture.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { attachmentContextUnits } from "@kuroneko/protocol/context-budget";
import { maxDocumentTokens } from "@kuroneko/protocol/documents";
import { imageChunkBytes, imageContextUnits } from "@kuroneko/protocol/images";
import { readEvents } from "@kuroneko/protocol/sse";
import { issuePairCode, reserve } from "../apps/gateway/src/repository.ts";
import { runReply } from "../apps/gateway/src/chat.ts";
import { mockProvider } from "../apps/gateway/src/provider.ts";

let worker, db, imageUpstream;
before(async () => {
  const entry = fileURLToPath(new URL("../apps/gateway/src/worker.ts", import.meta.url));
  const { outputFiles } = await build({ entryPoints: [entry], bundle: true, write: false, format: "esm", external: ["cloudflare:workers"] });
  worker = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "worker.mjs", contents: outputFiles[0].text }],
    compatibilityDate: "2026-11-27",
    bindings: { GLOBAL_DAILY_UNITS: "10000000", OPENAI_ENABLED: "true", OPENAI_VISION: "true",
      OPENAI_IMAGE_ENABLED: "true", OPENAI_FILE_OUTPUT_ENABLED: "true", OPENAI_API_KEY: "local-test-only" },
    outboundService: (request) => imageUpstream(request),
    durableObjects: { REPLIES: { className: "ReplyJob", useSQLite: true } },
    d1Databases: { DB: "resume-tests-d1" },
    r2Buckets: { ARTIFACTS: "resume-tests-artifacts" },
  }));
  db = await worker.getD1Database("DB");
  await migrate(db);
});
beforeEach(() => resetDatabase(db));
after(async () => { await worker?.dispose(); });

function call(path, token, method = "GET", body) {
  return worker.dispatchFetch("https://gateway.test" + path, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
  });
}

async function pair(label, modelKeys) {
  const { code } = await issuePairCode(db, label, Date.now(), modelKeys);
  const response = await call("/v1/pair", undefined, "POST", { code });
  assert.equal(response.status, 201);
  return response.json();
}

function question() {
  return {
    requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), modelKey: "mock",
    messages: [{ role: "user", parts: [{ type: "text", text: "测试断线续传" }] }],
  };
}

async function events(response) {
  assert.equal(response.status, 200);
  return Array.fromAsync(readEvents(response.body), ({ event, data }) => ({ event, data: JSON.parse(data) }));
}

test("an early stop prevents a delayed submission without starting or billing a generation", async () => {
  const { token } = await pair("取消");
  const input = question();
  const route = "/v1/chat/stream/" + input.requestId;
  assert.equal((await call(route, token, "DELETE")).status, 204);
  const frames = await events(await call("/v1/chat/stream?resume=1", token, "POST", input));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].data.code, "GENERATION_STOPPED");
  assert.equal(await db.prepare("SELECT COUNT(*) AS total FROM requests").first("total"), 0);
});

test("closing the stream leaves the reply running, replays the same output, and settles once", { timeout: 15_000 }, async () => {
  const { token, deviceId } = await pair("接收设备");
  const { token: other } = await pair("其他设备");
  const input = question();
  const route = `/v1/chat/stream/${input.requestId}`;
  const config = await (await call("/v1/config", token)).json();
  assert.equal(config.resumableChat, true);
  const response = await call("/v1/chat/stream?resume=1", token, "POST", input);
  assert.equal(response.status, 200);
  let started, text;
  for await (const { event, data } of readEvents(response.body)) {
    if (event === "start") started = JSON.parse(data);
    if (event === "delta") { text = JSON.parse(data).text; break; }
  }
  assert.ok(text);
  assert.equal((await call(route, other)).status, 404);
  await delay(1_400);
  const resumed = await events(await call(route, token));
  assert.deepEqual(resumed[0].data, started);
  assert.equal(resumed.at(-1).event, "done");
  assert.ok(resumed.filter(({ event }) => event === "delta").map(({ data }) => data.text).join("").startsWith(text));
  assert.deepEqual(await events(await call("/v1/chat/stream?resume=1", token, "POST", input)), resumed);
  for (const changed of [{ conversationId: crypto.randomUUID() }, { messages: [
    { role: "user", parts: [{ type: "text", text: "不同的问题" }] },
  ] }]) {
    const conflict = await call("/v1/chat/stream?resume=1", token, "POST", { ...input, ...changed });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, "REQUEST_ID_CONFLICT");
  }
  assert.deepEqual(await events(await call(route, token)), resumed);
  const row = await db.prepare("SELECT COUNT(*) AS count, SUM(actual_units) AS tokens FROM requests WHERE device_id=? AND request_id=?")
    .bind(deviceId, input.requestId).first();
  assert.equal(row.count, 1);
  assert.ok(row.tokens > 0);
});

test("a manual stop cancels the job and its replay reports the same stop", { timeout: 15_000 }, async () => {
  const { token } = await pair("手动停止设备");
  const input = question();
  const route = `/v1/chat/stream/${input.requestId}`;
  const response = await call("/v1/chat/stream?resume=1", token, "POST", input);
  assert.equal(response.status, 200);
  for await (const { event } of readEvents(response.body)) {
    if (event === "start") break;
  }
  assert.equal((await call(route, token, "DELETE")).status, 204);
  const stopped = await events(await call(route, token));
  assert.equal(stopped.at(-1).data.code, "GENERATION_STOPPED");
  assert.deepEqual(await events(await call("/v1/chat/stream?resume=1", token, "POST", input)), stopped);
});

test("large provider deltas replay in bounded frames without splitting emoji or dropping history", async t => {
  const { token } = await pair("长文补收", ["openai"]);
  const history = "前文".repeat(8_000) + "🍵";
  const text = ("a".repeat(8191) + "🐈").repeat(8);
  const input = { ...question(), modelKey: "openai-terra", reasoningEffort: "high", messages: [
    { role: "user", parts: [{ type: "text", text: "先记住下面的内容" }] },
    { role: "assistant", parts: [{ type: "text", text: history }] },
    ...question().messages,
  ] };
  let calls = 0;
  t.after(() => { imageUpstream = undefined; });
  imageUpstream = async request => {
    calls++;
    const body = await request.json();
    assert.ok(JSON.stringify(body.input).includes(history));
    const frames = [
      { type: "response.output_text.delta", delta: text },
      { type: "response.completed", response: {
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 16_500, output_tokens: 8400 },
      } },
    ];
    return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const first = await events(await call("/v1/chat/stream?resume=1", token, "POST", input));
  assert.equal(first.at(-1).event, "done");
  const parts = first.filter(({ event }) => event === "delta").map(({ data }) => data.text);
  assert.ok(parts.every(part => part.length <= 8192 && part.isWellFormed()));
  assert.equal(parts.join(""), text);
  assert.deepEqual(await events(await call("/v1/chat/stream/" + input.requestId, token)), first);
  assert.equal(calls, 1);
});

test("retrying an ambiguous D1 settlement preserves the complete reply and charges only once", async ({ mock }) => {
  const { deviceId } = await pair("结算重试设备");
  const request = question();
  const usage = { inputTokens: 7, outputTokens: 6 };
  const generate = mock.method(mockProvider, "generate", async function* () {
    yield { event: "done", data: { finishReason: "stop", usage } };
  });
  const reservation = { deviceId, requestId: request.requestId, modelKey: "mock", units: 500, globalUnits: 10_000_000, now: Date.now() };
  assert.equal(await reserve(db, reservation), "reserved");
  let writes = 0;
  const flakyDb = {
    prepare(sql) {
      if (!sql.includes("UPDATE requests SET status")) return db.prepare(sql);
      return { bind: (...args) => ({ run: async () => {
        const result = await db.prepare(sql).bind(...args).run();
        if (++writes === 1) throw new Error("Connection closed after D1 committed");
        assert.equal(result.meta.changes, 0);
        return result;
      } }) };
    },
  };
  const received = [];
  await runReply({ DB: flakyDb }, { deviceId, request, units: 500, documents: [], inputBytes: 18 },
    new AbortController(), event => received.push(event));
  assert.equal(writes, 2);
  assert.equal(generate.mock.callCount(), 1);
  assert.deepEqual(received.map(({ event }) => event), ["start", "done"]);
  assert.deepEqual(received.at(-1).data.usage, usage);
  assert.deepEqual(await db.prepare("SELECT status, actual_units FROM requests WHERE device_id=? AND request_id=?")
    .bind(deviceId, request.requestId).first(), { status: "completed", actual_units: 13 });
});

test("stopping before dispatch releases the token hold, while an unconfirmed call keeps its reservation", async ({ mock }) => {
  const { deviceId } = await pair("停止结算设备");
  const controller = new AbortController();
  const generate = mock.method(mockProvider, "generate", async function* () {
    controller.abort();
    yield { event: "status", data: { phase: "generating" } };
  });
  for (const beforeDispatch of [true, false]) {
    const request = question();
    const cancellation = beforeDispatch ? new AbortController() : controller;
    const reservation = { deviceId, requestId: request.requestId, modelKey: "mock", units: 500, globalUnits: 10_000_000, now: Date.now() };
    assert.equal(await reserve(db, reservation), "reserved");
    const received = [];
    await runReply({ DB: db }, { deviceId, request, units: 500, documents: [], inputBytes: 18 }, cancellation, event => {
      received.push(event);
      if (beforeDispatch && event.event === "start") cancellation.abort();
    });
    assert.equal(received.at(-1).data.code, "GENERATION_STOPPED");
    const row = await db.prepare("SELECT status, COALESCE(actual_units, reserved_units) AS units FROM requests WHERE device_id=? AND request_id=?")
      .bind(deviceId, request.requestId).first();
    assert.deepEqual(row, beforeDispatch ? { status: "completed", units: 0 } : { status: "unknown", units: 500 });
  }
  assert.equal(generate.mock.callCount(), 1);
});

test("a pending PDF export survives disconnect and replays its delivery outcome exactly once", { timeout: 20_000 }, async t => {
  const stream = "/v1/chat/stream?resume=1&parts=1";
  const pdf = Buffer.from("%PDF-1.4\n% test report\n%%EOF\n");
  const analysis = "测试数据分析结果。".repeat(1500);
  const notice = "已整理成 PDF 报告。";
  const container = "/v1/containers/cntr_report";
  const content = container + "/files/cfile_report/content";
  for (const success of [true, false]) {
    await t.test(success ? "downloadable file" : "failed transfer", async subtest => {
      const { token, deviceId } = await pair("文件补收", ["openai"]);
      // The first journal frame boundary falls inside the supplementary character.
      const text = success ? notice.padEnd(8191, "a") + "🐈" : notice;
      const caption = text + "\n\n[点击下载](sandbox:/mnt/data/report.pdf)";
      const input = { ...question(), modelKey: "openai", fileOutput: true, messages: [
        { role: "user", parts: [{ type: "text", text: "请分析这些测试数据" }] },
        { role: "assistant", parts: [{ type: "text", text: analysis }] },
        { role: "user", parts: [{ type: "text", text: "把分析结果整理成 PDF" }] },
      ] };
      const route = "/v1/chat/stream/" + input.requestId;
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const deleted = Promise.withResolvers();
      const calls = [];
      subtest.after(() => { release.resolve(); imageUpstream = undefined; });
      imageUpstream = async request => {
        const path = new URL(request.url).pathname;
        calls.push(request.method + " " + path);
        if (path === "/v1/containers") return Response.json({ id: "cntr_report" });
        if (path === container && request.method === "DELETE") {
          deleted.resolve();
          return new Response(null, { status: 204 });
        }
        if (path === content) {
          started.resolve();
          await release.promise;
          return success ? new Response(pdf) : new Response(null, { status: 404 });
        }
        assert.equal(path, "/v1/responses");
        const body = await request.json();
        const sandbox = body.tools.some(tool => tool.type === "code_interpreter");
        if (!sandbox) assert.ok(JSON.stringify(body.input).includes(analysis));
        const output = sandbox ? [
          { type: "code_interpreter_call", status: "completed", container_id: "cntr_report" },
          { type: "message", content: [{ type: "output_text", text: caption, annotations: [
            { type: "container_file_citation", container_id: "cntr_report", file_id: "cfile_report", filename: "report.pdf" },
          ] }] },
        ] : [{ type: "function_call", name: "request_python", status: "completed", call_id: "call_pdf",
          arguments: JSON.stringify({ file_numbers: [], export_file: true }) }];
        const frames = sandbox ? [{ type: "response.output_text.delta", delta: caption }] : [];
        frames.push({ type: "response.completed", response: { output, usage: { input_tokens: 30, output_tokens: 7 } } });
        return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
          { headers: { "Content-Type": "text/event-stream" } });
      };

      const live = await call(stream, token, "POST", input);
      assert.equal(live.status, 200);
      const visible = [];
      for await (const { event, data } of readEvents(live.body)) {
        assert.ok(event === "start" || event === "status", data);
        visible.push({ event, data: JSON.parse(data) });
        if (visible.at(-1).data.phase === "saving_file") {
          await started.promise;
          break; // Close the subscriber while the provider's file transfer is blocked.
        }
      }
      assert.equal(visible.at(-1).data.phase, "saving_file");
      const reconnect = await call(route, token);
      release.resolve();
      const replay = await events(reconnect);
      await deleted.promise;
      assert.deepEqual(replay.slice(0, visible.length), visible);
      assert.doesNotMatch(JSON.stringify(replay), /artifactText|cntr_report|cfile_report|sandbox:|点击下载/);
      const last = replay.at(-1);
      assert.deepEqual(last.data.usage, { inputTokens: 60, outputTokens: 14 });
      if (success) {
        assert.equal(last.event, "done");
        const deltas = replay.filter(e => e.event === "delta").map(e => e.data.text);
        assert.ok(deltas.length > 1);
        assert.ok(deltas.every(part => part.length <= 8192 && part.isWellFormed()));
        assert.equal(deltas.join(""), text + "\n\n见下方文件卡片");
        assert.equal(last.data.artifacts.length, 1);
        const [artifact] = last.data.artifacts;
        assert.equal(artifact.name, "report.pdf");
        const file = await call("/v1/artifacts/" + artifact.id, token);
        assert.equal(file.status, 200);
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
      } else {
        assert.equal(last.event, "error");
        assert.equal(last.data.code, "ARTIFACT_DELIVERY_FAILED");
        assert.equal(last.data.artifacts, undefined);
        assert.ok(!replay.some(e => e.event === "delta" || e.event === "done"));
        assert.ok(!JSON.stringify(replay).includes(text));
      }
      assert.deepEqual(await events(await call(route, token)), replay);
      assert.deepEqual(await events(await call(stream, token, "POST", input)), replay);
      assert.deepEqual(calls, ["POST /v1/responses", "POST /v1/containers", "POST /v1/responses", "GET " + content, "DELETE " + container]);
      const row = await db.prepare("SELECT COUNT(*) AS jobs, SUM(actual_units) AS tokens FROM requests WHERE device_id=? AND request_id=?")
        .bind(deviceId, input.requestId).first();
      assert.deepEqual(row, { jobs: 1, tokens: 74 });
    });
  }
});

test("an edit survives disconnect and the saved recipe retries the same original exactly once", { timeout: 15_000 }, async (t) => {
  const { token } = await pair("网页修图", ["openai"]);
  const second = { imageUrl: "https://photos.example.org/2.jpg", sourceUrl: "https://example.org/album" };
  const recipe = { image: second, prompt: "给猫画上夸张的眉毛，保留背景。" };
  const releaseEdit = Promise.withResolvers();
  const requests = [];
  const jpeg = Buffer.from([255, 216, 255, 192, 0, 11, 8, 4, 0, 4, 0, 1, 1, 17, 0, 255, 217]);
  t.after(() => { releaseEdit.resolve(); imageUpstream = undefined; });
  imageUpstream = async (request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path === "/v1/responses") {
      const item = { type: "function_call", status: "completed", name: "edit_web_image",
        arguments: JSON.stringify({ image_number: 2, prompt: recipe.prompt }) };
      const data = { type: "response.completed", response: { output: [item], usage: { input_tokens: 24, output_tokens: 8 } } };
      return new Response("data: " + JSON.stringify(data) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    assert.equal(path, "/v1/images/edits");
    const edit = await request.json();
    assert.deepEqual(edit.images, [{ image_url: second.imageUrl }]);
    assert.equal(edit.prompt, recipe.prompt);
    await releaseEdit.promise;
    return Response.json({ data: [{ b64_json: jpeg.toString("base64") }] });
  };
  const input = { ...question(), modelKey: "openai", imageMode: "auto", webImageReferences: [
    { ...second, imageUrl: "https://photos.example.org/1.jpg" }, second] };
  const stream = "/v1/chat/stream?resume=1";
  const first = await call(stream, token, "POST", input);
  assert.equal(first.status, 200);
  let saved;
  try {
    for await (const { event, data } of readEvents(first.body)) {
      if (event === "status" && (saved = JSON.parse(data).webImageEdit)) break;
      if (event === "error") assert.fail(JSON.parse(data).safeMessage);
    }
  } finally { releaseEdit.resolve(); }
  assert.deepEqual(saved, recipe);
  const replay = await events(await call("/v1/chat/stream/" + input.requestId, token));
  assert.deepEqual(replay.at(-1).data.webImageEdit, saved);
  assert.equal(replay.at(-1).data.imageBytes, jpeg.length);
  const retry = { ...question(), modelKey: "openai", conversationId: input.conversationId, imageMode: "retry", webImageEditRetry: saved };
  const result = await events(await call(stream, token, "POST", retry));
  assert.equal(result.at(-1).event, "done");
  assert.deepEqual(result.at(-1).data.webImageEdit, saved);
  assert.deepEqual(await events(await call(stream, token, "POST", retry)), result);
  assert.deepEqual(requests, ["/v1/responses", "/v1/images/edits", "/v1/images/edits"]);
  const usage = await (await call("/v1/usage", token)).json();
  assert.deepEqual([usage.requestCount, usage.imageRequestCount, usage.usedUnits], [2, 2, 32]);
});

test("replayed image rejections expose only confirmed chat usage and preserve settlement", async t => {
  const { token, deviceId } = await pair("图片拒绝与补收", ["openai"]);
  const stream = "/v1/chat/stream?resume=1&parts=1";
  const usage = { input_tokens: 224, output_tokens: 8, input_tokens_details: { cached_tokens: 160, cache_write_tokens: 32 } };
  const expected = { inputTokens: 224, outputTokens: 8, cachedInputTokens: 160, cacheWriteInputTokens: 32 };
  const plan = { prompt: "圆形图案", aspect: "square", quality: "medium", before: "", after: "", review: false };
  const tool = { type: "function_call", name: "generate_image", call_id: "paint", status: "completed", arguments: JSON.stringify(plan) };
  const recipe = { prompt: plan.prompt, image: { imageUrl: "https://example.org/1.jpg", sourceUrl: "https://example.org/album" } };
  t.after(() => { imageUpstream = undefined; });
  for (const [error, code, reported, retry] of [
    [{}, "IMAGE_PROMPT_REJECTED", usage],
    [{ code: "moderation_blocked" }, "IMAGE_CONTENT_REJECTED", usage],
    [{ code: "invalid_value", param: "size" }, "IMAGE_INVALID_REQUEST", usage],
    [{}, "IMAGE_PROMPT_REJECTED", undefined],
    [{}, "IMAGE_PROMPT_REJECTED", undefined, true],
  ]) {
    const input = { ...question(), modelKey: "openai", ...(retry
      ? { imageMode: "retry", webImageEditRetry: recipe } : { imageMode: "auto" }) };
    const calls = [];
    imageUpstream = async request => {
      const path = new URL(request.url).pathname;
      calls.push(path);
      if (path === "/v1/responses") {
        const frame = { type: "response.completed", response: { output: [tool], usage: reported } };
        return new Response("data: " + JSON.stringify(frame) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({ error: { ...error, message: "private diagnostic from upstream" } }, { status: 400 });
    };
    const first = await events(await call(stream, token, "POST", input));
    const terminal = first.at(-1);
    assert.equal(terminal.event, "error");
    assert.equal(terminal.data.code, code);
    if (reported) assert.deepEqual(terminal.data.usage, expected);
    else assert.ok(!("usage" in terminal.data));
    assert.doesNotMatch(JSON.stringify(first), /private diagnostic from upstream/);
    assert.deepEqual(await events(await call("/v1/chat/stream/" + input.requestId, token)), first);
    assert.deepEqual(calls, retry ? ["/v1/images/edits"] : ["/v1/responses", "/v1/images/generations"]);
    const row = await db.prepare("SELECT status,actual_units FROM requests WHERE device_id=? AND request_id=?")
      .bind(deviceId, input.requestId).first();
    assert.deepEqual(row, reported || retry ? { status: "completed", actual_units: retry ? 0 : 232 }
      : { status: "unknown", actual_units: null });
  }
});

test("ordered image replies survive a disconnect during visual review without re-running the tools", { timeout: 20_000 }, async t => {
  const stream = "/v1/chat/stream?resume=1&parts=1";
  const before = "我会用几何图案来表现。";
  const after = "成图中间有一个圆。";
  const plan = { prompt: "画一个蓝色圆形", aspect: "square", quality: "medium", before, after: "", review: true };
  const makeJpeg = value => Buffer.concat([Buffer.from([255, 216, 255, 192, 0, 11, 8, 4, 0, 4, 0, 1, 1, 17, 0]),
    Buffer.alloc(imageChunkBytes, value), Buffer.from([255, 217])]);
  const preview = makeJpeg(1);
  const jpeg = makeJpeg(2);
  const sse = (...frames) => new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } });
  const completed = (output, input_tokens, output_tokens) => ({
    type: "response.completed", response: { output, usage: { input_tokens, output_tokens } },
  });
  for (const outcome of ["completed", "failed", "cancelled"]) {
    await t.test("review " + outcome, async subtest => {
      const { token, deviceId } = await pair("图文补收", ["openai"]);
      const input = { ...question(), modelKey: "openai", imageMode: "auto" };
      const route = "/v1/chat/stream/" + input.requestId;
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const calls = [];
      subtest.after(() => { release.resolve(); imageUpstream = undefined; });
      imageUpstream = async request => {
        const path = new URL(request.url).pathname;
        calls.push({ path, body: await request.json() });
        if (path === "/v1/images/generations") return sse(
          { type: "image_generation.partial_image", partial_image_index: 0, b64_json: preview.toString("base64") },
          { type: "image_generation.completed", b64_json: jpeg.toString("base64") });
        if (calls.length === 1) return sse(completed([{ type: "function_call", name: "generate_image",
          call_id: "paint", status: "completed", arguments: JSON.stringify(plan) }], 24, 8));
        started.resolve();
        await release.promise;
        if (outcome === "failed") return new Response(null, { status: 429 });
        return sse({ type: "response.output_text.delta", delta: after }, completed([], 100, 6));
      };

      const live = await call(stream, token, "POST", input);
      assert.equal(live.status, 200);
      const visible = [];
      for await (const { event, data } of readEvents(live.body)) {
        visible.push({ event, data: JSON.parse(data) });
        if (event === "image_ready") break; // Close the first subscriber before review finishes.
      }
      assert.equal(visible.at(-1).event, "image_ready");
      const previews = visible.filter(e => e.event === "image_preview");
      assert.deepEqual(previews.map(({ data }) => [data.preview, data.index, data.last]), [[0, 0, false], [0, 1, true]]);
      assert.equal(previews.map(e => e.data.base64).join(""), preview.toString("base64"));
      await started.promise;
      if (outcome === "cancelled") assert.equal((await call(route, token, "DELETE")).status, 204);
      release.resolve();

      const replay = await events(await call(route, token));
      assert.ok(!replay.some(e => e.event === "image_preview" || e.event === "error"));
      assert.deepEqual(replay.slice(0, visible.length - previews.length), visible.filter(e => e.event !== "image_preview"));
      const frames = replay.filter(e => e.event !== "status" && e.event !== "start");
      const success = outcome === "completed";
      assert.deepEqual(frames.map(e => e.event), ["delta", "image", "image", "image_ready", ...(success ? ["delta"] : []), "done"]);
      assert.deepEqual(frames.filter(e => e.event === "delta").map(e => [e.data.partIndex, e.data.text]),
        [[0, before], ...(success ? [[2, after]] : [])]);
      assert.equal(frames[1].data.base64 + frames[2].data.base64, jpeg.toString("base64"));
      assert.equal(frames[3].data.partIndex, 1);
      assert.equal(frames[3].data.imageBytes, jpeg.length);
      const done = frames.at(-1).data;
      assert.equal(done.imageBytes, jpeg.length);
      assert.equal(done.followupIncomplete, success ? undefined : true);
      assert.deepEqual(await events(await call(stream, token, "POST", input)), replay);
      assert.deepEqual(await events(await call(route, token)), replay);
      assert.deepEqual(calls.map(c => c.path), ["/v1/responses", "/v1/images/generations", "/v1/responses"]);
      assert.equal(calls[1].body.stream, true);
      assert.equal(calls[1].body.quality, plan.quality);
      const review = calls[2].body;
      assert.ok(!review.tools?.length || review.tool_choice === "none");
      const pixels = review.input.flatMap(item => item.content).find(part => part?.type === "input_image");
      assert.equal(pixels.image_url, "data:image/jpeg;base64," + jpeg.toString("base64"));
      const row = await db.prepare("SELECT COUNT(*) AS jobs, COUNT(image_day_utc) AS images, SUM(actual_units) AS total FROM requests WHERE device_id=? AND request_id=?")
        .bind(deviceId, input.requestId).first();
      assert.equal(row.jobs, 1);
      assert.equal(row.images, 1);
      if (success) {
        assert.equal(row.total, 138);
        assert.deepEqual([done.usage.inputTokens, done.usage.outputTokens], [124, 14]);
      }
    });
  }
});

test("follow-up image inspection is resumable, billed as text and limited by the existing gallery budget", async t => {
  const { token, deviceId } = await pair("成品追问", ["openai"]);
  const image = { type: "inlineImage", mimeType: "image/jpeg",
    data: Buffer.from([255, 216, 255, 192, 0, 11, 8, 4, 0, 4, 0, 1, 1, 17, 0, 255, 217]).toString("base64") };
  const turn = (role, text, attachment) => ({ role, parts: [{ type: "text", text }, ...(attachment ? [attachment] : [])] });
  const route = "/v1/chat/stream?resume=1&parts=1";
  const send = (messages, requestId = crypto.randomUUID()) => call(route, token, "POST",
    { ...question(), requestId, modelKey: "openai", imageMode: "auto", editSource: image, messages });
  const messages = [turn("user", "画一只小猫"), turn("assistant", "已生成图片。"), turn("user", "有几只猫？")];
  const requests = [];
  t.after(() => { imageUpstream = undefined; });
  imageUpstream = async request => {
    assert.equal(new URL(request.url).pathname, "/v1/responses");
    const body = await request.json();
    requests.push(body);
    const inspect = body.input.at(-1).type === "function_call_output";
    const output = inspect ? [] : [{ type: "function_call", name: "inspect_generated_image",
      arguments: "{}", call_id: "visual", status: "completed" }];
    const frames = inspect ? [{ type: "response.output_text.delta", delta: "一只。" }] : [];
    frames.push({ type: "response.completed", response: { output, usage: { input_tokens: 10, output_tokens: 3 } } });
    return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const id = crypto.randomUUID();
  const first = await events(await send(messages, id));
  assert.equal(first.at(-1).event, "done");
  assert.deepEqual(await events(await call("/v1/chat/stream/" + id, token)), first);
  assert.equal(requests.length, 2);
  assert.ok(!JSON.stringify(requests[0]).includes(image.data));
  assert.ok(JSON.stringify(requests[1]).includes(image.data));
  const totals = await db.prepare("SELECT actual_units, image_day_utc FROM requests WHERE device_id=? AND request_id=?")
    .bind(deviceId, id).first();
  assert.deepEqual(totals, { actual_units: 26, image_day_utc: null });
  const pairWithImage = [turn("user", "看图", image), turn("assistant", "图片说明。")];
  const attachmentId = crypto.randomUUID();
  await db.prepare(`INSERT INTO attachments (device_id, id, mime_type, byte_length, provider_id, input_tokens, expires_at)
    VALUES (?, ?, 'application/pdf', 100, 'file-test-1', ?, ?)`)
    .bind(deviceId, attachmentId, maxDocumentTokens, Date.now() + 60_000).run();
  // Two images fit alongside the PDF and text. Inspecting the generated image would exceed the mixed budget.
  const text = "a".repeat(attachmentContextUnits - maxDocumentTokens - 3 * imageContextUnits);
  for (const full of [
    [...pairWithImage, ...pairWithImage, ...pairWithImage, ...messages],
    [...pairWithImage, ...pairWithImage, turn("user", text, { type: "document", attachmentId }), ...messages.slice(1)],
  ]) {
    const limited = await events(await send(full));
    assert.ok(!requests.at(-1).tools.some(tool => tool.name === "inspect_generated_image"));
    assert.equal(limited.at(-1).data.code, "ASSISTANT_TOOL_INVALID");
  }
  assert.equal(requests.length, 4);
});
