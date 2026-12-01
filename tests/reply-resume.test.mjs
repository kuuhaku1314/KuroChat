import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { readEvents } from "@kuroneko/protocol/sse";
import { issuePairCode } from "../apps/gateway/src/repository.ts";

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
