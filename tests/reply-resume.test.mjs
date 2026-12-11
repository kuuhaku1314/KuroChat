import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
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
    compatibilityDate: "2026-11-30",
    bindings: { GLOBAL_DAILY_UNITS: "10000000", OPENAI_ENABLED: "true", OPENAI_VISION: "true",
      OPENAI_IMAGE_ENABLED: "true", OPENAI_API_KEY: "local-test-only" },
    outboundService: (request) => imageUpstream(request),
    durableObjects: { REPLIES: { className: "ReplyJob", useSQLite: true } },
    d1Databases: { DB: "resume-tests-d1" },
  }));
  db = await worker.getD1Database("DB");
  const directory = new URL("../apps/gateway/migrations/", import.meta.url);
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(file, directory), "utf8");
    await db.batch(sql.split(";").map((statement) => statement.trim()).filter(Boolean).map((statement) => db.prepare(statement)));
  }
});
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
