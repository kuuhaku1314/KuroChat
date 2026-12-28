import assert from "node:assert/strict";
import test from "node:test";
import { deliverArtifacts } from "../apps/gateway/src/artifact-delivery.ts";
import { outputFiles } from "../apps/gateway/src/openai-artifacts.ts";
import { runReply } from "../apps/gateway/src/chat.ts";
import { mockProvider } from "../apps/gateway/src/provider.ts";
import { generationLimitMs, generationIdleMs, deliveryLimitMs, transferIdleMs } from "../apps/gateway/src/reply-limits.ts";

const file = (id, name = "report.pdf") => ({ fileId: "cfile_" + id, containerId: "cntr_test", name });
const pdf = new TextEncoder().encode("%PDF-1.4\n");
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const attachment = { name: "plot.png", bytes: png };

function delivery(overrides = {}) {
  const stored = new Map();
  const bucket = {
    async put(path, bytes) { stored.set(path, bytes); },
    async delete(path) { stored.delete(path); },
  };
  return {
    bucket, stored, deviceId: "phone", conversationId: "test", key: "test",
    hasSandboxInputs: false, signal: new AbortController().signal, ...overrides,
  };
}

test("original uploads do not consume export slots or become download cards", async () => {
  const references = [
    ...Array.from({ length: 4 }, (_, i) => file(i, "cfile_" + i + ".pdf")),
    file("chart", "cfile_123.png"), file("result"),
  ];
  const annotations = references.map(f => ({
    type: "container_file_citation", container_id: f.containerId, file_id: f.fileId, filename: f.name,
  }));
  const outputs = outputFiles([{ type: "message", content: [{ annotations }] }], "cntr_test");
  const downloaded = [];
  const options = delivery({ hasSandboxInputs: true, fetcher: async url => {
    const id = url.match(/files\/(cfile_\w+)/)[1];
    if (url.endsWith("/content")) {
      downloaded.push(id);
      return new Response(id === "cfile_result" ? pdf : png);
    }
    return Response.json({ id, container_id: "cntr_test", source: /^cfile_\d/.test(id) ? "user" : "assistant", bytes: null });
  } });
  const cards = await deliverArtifacts(options, { outputFiles: outputs });
  assert.deepEqual(downloaded.sort(), ["cfile_chart", "cfile_result"]);
  assert.deepEqual(cards.map(x => x.mimeType), ["image/png", "application/pdf"]);
  assert.doesNotMatch(cards[0].name, /cfile_/);
  assert.equal(cards[1].name, "report.pdf");
  assert.equal(options.stored.size, 2);
});

test("unverified file origins fail closed, and a cited original alone is not a new export", async () => {
  for (const source of ["user", "unknown", undefined]) {
    const options = delivery({ hasSandboxInputs: true, fetcher: async url => {
      assert.ok(!url.endsWith("/content"));
      return Response.json({ id: "cfile_1", container_id: "cntr_test", source });
    } });
    await assert.rejects(deliverArtifacts(options, { outputFiles: [file(1)] }),
      { code: source === "user" ? "ARTIFACT_NOT_CREATED" : "ARTIFACT_DELIVERY_FAILED" });
    assert.equal(options.stored.size, 0);
  }
});

test("merge byte-identical aliases but keep different reports of the same size", async () => {
  const options = delivery();
  const cards = await deliverArtifacts(options, { inlineArtifacts: [
    { name: "cfile_a.pdf", bytes: pdf }, { name: "report.pdf", bytes: pdf.slice() },
    { name: "revised.pdf", bytes: new TextEncoder().encode("%PDF-1.5\n") },
  ] });
  assert.deepEqual(cards.map(x => x.name), ["report.pdf", "revised.pdf"]);
});

test("a transient transfer retries just the same GET, permanent failures and cancellation do not", async () => {
  for (const first of ["connection", "stream", 502, 404, 403, 429, "cancel"]) {
    const controller = new AbortController();
    const calls = [];
    const options = delivery({ signal: controller.signal, fetcher: async (url, init) => {
      calls.push([init.method ?? "GET", url]);
      if (calls.length === 2) return new Response(pdf);
      if (first === "cancel") { controller.abort(); throw controller.signal.reason; }
      if (first === "connection") throw new TypeError("network");
      if (first === "stream") return new Response(new ReadableStream({ start(c) { c.error(new TypeError("interrupted")); } }));
      return new Response(null, { status: first });
    } });
    const task = deliverArtifacts(options, { outputFiles: [file(1)] });
    if (["connection", "stream", 502].includes(first)) {
      assert.equal((await task)[0].size, pdf.length);
      assert.deepEqual(calls, [calls[0], calls[0]]);
      assert.equal(calls[0][0], "GET");
    } else {
      await assert.rejects(task, first === "cancel" ? { name: "AbortError" } : { code: "ARTIFACT_DELIVERY_FAILED" });
      assert.equal(calls.length, 1);
      assert.equal(options.stored.size, 0);
    }
  }
});

test("an abort during the final R2 write rolls back the entire export", async () => {
  const controller = new AbortController();
  const options = delivery({ signal: controller.signal });
  const put = options.bucket.put;
  options.bucket.put = async (...args) => {
    await put(...args);
    if (options.stored.size === 2) controller.abort();
  };
  await assert.rejects(deliverArtifacts(options, { inlineArtifacts: [attachment, { name: "report.pdf", bytes: pdf }] }),
    { name: "AbortError" });
  assert.equal(options.stored.size, 0);
});

test("file delivery gets a fresh clock and a timeout cannot emit a successful caption", async ({ mock }) => {
  const options = delivery();
  const clocks = new Map();
  mock.method(globalThis, "setTimeout", (fn, ms) => {
    const handle = Symbol();
    clocks.set(handle, { fn, ms });
    return handle;
  });
  mock.method(globalThis, "clearTimeout", handle => clocks.delete(handle));
  const observed = [];
  const controller = new AbortController();
  const DB = { prepare: () => ({ bind: () => ({ first: () => ({ models_json: '["mock"]' }), run() {} }) }) };
  const usage = { inputTokens: 52_000, outputTokens: 3300 };
  mock.property(mockProvider, "model", { ...mockProvider.model, fileOutput: true });
  mock.method(mockProvider, "generate", async function* () {
    yield { event: "done", data: { finishReason: "stop", usage }, inlineArtifacts: [attachment], artifactText: "做好了" };
  });
  const put = options.bucket.put;
  let active;
  options.bucket.put = async (...args) => {
    active = Array.from(clocks.values(), timer => timer.ms);
    for (const timer of clocks.values()) if (timer.ms === deliveryLimitMs) timer.fn();
    await put(...args);
  };
  await runReply({ DB, MOCK_ENABLED: "true", ARTIFACTS: options.bucket },
    { ...options, request: { requestId: crypto.randomUUID(), modelKey: "mock", fileOutput: true, searchMode: "off", messages: [] },
      documents: [], units: 1 }, controller, (e, finalText) => observed.push({ ...e, finalText }));
  assert.deepEqual(active, [deliveryLimitMs]);
  assert.ok(generationLimitMs > generationIdleMs && generationIdleMs > 120_000);
  assert.deepEqual(observed.map(e => e.event), ["start", "status", "error"]);
  assert.equal(observed[1].data.phase, "saving_file");
  assert.equal(observed[2].data.code, "ARTIFACT_DELIVERY_FAILED");
  assert.deepEqual(observed[2].data.usage, usage);
  assert.ok(!observed.some(e => e.finalText));
  assert.equal(options.stored.size, 0);
  assert.equal(clocks.size, 0);
});

test("buffered tool progress renews inactivity but cannot extend the hard job limit", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const DB = { prepare: () => ({ bind: () => ({ first: () => ({ models_json: '["mock"]' }), run() {} }) }) };
  let limit;
  mock.method(mockProvider, "generate", async function* ({ onProgress }, signal) {
    onProgress("python");
    mock.timers.tick(generationIdleMs - 1);
    onProgress();
    mock.timers.tick(2);
    assert.equal(signal.aborted, false);
    if (limit === "active") {
      yield { event: "done", data: { finishReason: "stop" } };
      return;
    }
    if (limit === "idle") {
      mock.timers.tick(generationIdleMs - 3);
    } else {
      mock.timers.tick(generationIdleMs - 3);
      onProgress();
      mock.timers.tick(generationLimitMs - (generationIdleMs * 2 - 2) - 1);
    }
    assert.equal(signal.aborted, false);
    mock.timers.tick(1);
    signal.throwIfAborted();
  });
  for (limit of ["active", "idle", "hard"]) {
    const observed = [];
    await runReply({ DB, MOCK_ENABLED: "true" },
      { deviceId: "phone", request: { requestId: crypto.randomUUID(), modelKey: "mock", searchMode: "off", messages: [] },
        documents: [], units: 1 }, new AbortController(), event => observed.push(event));
    assert.equal(observed.at(-1).event, limit === "active" ? "done" : "error", limit);
    if (limit !== "active") assert.equal(observed.at(-1).data.code, "PYTHON_INCOMPLETE", limit);
  }
});

test("a transfer with active byte flow can run beyond one connection idle window", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let reads = 0;
  let stream;
  const options = delivery({ fetcher: async (_, init) => {
    reads++;
    return new Response(new ReadableStream({ start(controller) {
      stream = controller;
      init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
    } }));
  } });
  const saved = deliverArtifacts(options, { outputFiles: [file(1)] });
  for (let i = 0; i < 3; i++) {
    await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(transferIdleMs - 1);
    stream.enqueue(pdf);
  }
  stream.close();
  assert.equal((await saved)[0].size, 3 * pdf.byteLength);
  assert.equal(reads, 1);
});
