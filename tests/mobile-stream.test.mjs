import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { imageChunkBytes } from "@kuroneko/protocol/images";
import { ensureDocument, fetchAndroidRelease, fetchArtifact, fetchUsage, onDeviceUnauthorized, resumeChat, streamChat, transcribe } from "../apps/mobile/src/api.ts";
import { generatedMetadata } from "../apps/mobile/src/generated-jpeg.ts";
import { readReplyDetails, replyDiagnostics } from "../apps/mobile/src/message-details.ts";

globalThis.__GATEWAY__ = "";
const body = { requestId: "same-request-id" };

test("an image retry cannot replace the original with a text-only completion or a broken JPEG, even on replay", async ({ mock }) => {
  const signal = new AbortController().signal;
  let packets;
  mock.method(globalThis, "fetch", async () => withEvents(...packets));
  const progress = { expectImage: true, onDelta() {} };
  for (const start of [
    () => streamChat({ ...body, imageMode: "retry" }, "token", signal, progress),
    () => resumeChat(body.requestId, "token", signal, progress),
  ]) {
    packets = [["delta", { text: "未能绘制。" }], ["done", { finishReason: "length" }]];
    await assert.rejects(start(), { code: "IMAGE_MISSING" });
    packets = [["image", { index: 0, base64: "/9j/2Q==" }], ["done", { imageBytes: 4 }]];
    await assert.rejects(start(), { code: "IMAGE_INVALID_RESULT" });
    packets = [["image", imagePacket], ["done", { imageBytes: imageFixture.length }]];
    assert.equal((await start()).image.size, imageFixture.length);
  }
});

function reply() {
  const start = JSON.stringify({ requestId: body.requestId });
  return new Response(`event: start\ndata: ${start}\n\nevent: done\ndata: {}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("chat retries once with the same request ID when opening the stream times out", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  mock.method(globalThis, "fetch", async (_url, init) => {
    sent.push(init.body);
    if (sent.length === 2) return reply();
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  });

  const result = streamChat(body, "device-token", new AbortController().signal, {});
  mock.timers.tick(25_000);
  assert.deepEqual((await result).citations, []);
  assert.deepEqual(sent, [JSON.stringify(body), JSON.stringify(body)]);
});

test("chat receives long citations and search suggestions together", async ({ mock }) => {
  const citations = Array.from({ length: 24 }, (_, index) => ({
    title: "source " + index, url: "https://example.org/" + index + "/" + "a".repeat(1950),
  }));
  const searchSuggestionsHtml = "<div>" + "s".repeat(21000) + "</div>";
  const webImages = [{ imageUrl: "https://photos.example.org/cat.jpg", sourceUrl: "https://example.org/cats" }];
  const done = JSON.stringify({ citations, searchSuggestionsHtml, webImages });
  assert.ok(done.length > 65_536);
  mock.method(globalThis, "fetch", async () => new Response(
    `event: start\ndata: ${JSON.stringify(body)}\n\nevent: done\ndata: ${done}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  ));
  const result = await streamChat(body, "device-token", new AbortController().signal, {});
  assert.deepEqual(result.citations, citations);
  assert.deepEqual(result.webImages, webImages);
  assert.equal(result.searchSuggestionsHtml, searchSuggestionsHtml);
});

test("a negotiated grounded answer replaces the streamed search preamble before its citations arrive", async ({ mock }) => {
  const event = (name, data) => "event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n";
  const citations = [{ title: "来源", url: "https://example.org/page", range: { start: 0, end: 2 } }];
  mock.method(globalThis, "fetch", async url => {
    assert.ok(url.includes("replaceText=1"));
    return new Response(event("start", body) + event("delta", { text: "前导文字。" }) +
      event("status", { phase: "searching", replaceText: true }) + event("delta", { text: "结果。" }) +
      event("done", { citations }), { headers: { "Content-Type": "text/event-stream" } });
  });
  let text = "";
  const done = await streamChat(body, "token", AbortSignal.timeout(1000), {
    onDelta(delta) { text += delta; }, onStatus(phase, _edit, replace) {
      assert.equal(phase, "searching");
      if (replace) text = "";
    },
  });
  assert.equal(text, "结果。");
  const { start, end } = done.citations[0].range;
  assert.equal(text.slice(start, end), "结果");
});

test("chat does not retry after the reply stream has opened", async ({ mock }) => {
  const fetcher = mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError("network interrupted")); },
  }), { headers: { "Content-Type": "text/event-stream" } }));

  await assert.rejects(streamChat(body, "device-token", new AbortController().signal, {}), /network interrupted/);
  assert.equal(fetcher.mock.callCount(), 1);
});

test("a cancel confirmation replays the same job even when completion beat the stop request", async ({ mock }) => {
  const methods = [];
  let outcome = "network";
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "/v1/chat/stream/" + body.requestId);
    methods.push(init.method ?? "GET");
    if (init.method === "DELETE") {
      if (outcome === "network") throw new TypeError("offline");
      return new Response(null, { status: 204 });
    }
    const event = outcome === "stopped" ? 'event: error\ndata: {"code":"GENERATION_STOPPED"}' :
      'event: done\ndata: {"finishReason":"length"}';
    return new Response(`event: start\ndata: ${JSON.stringify(body)}\n\n${event}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const recover = () => resumeChat(body.requestId, "token", new AbortController().signal, {}, true);
  await assert.rejects(recover(), TypeError);
  outcome = "completed";
  assert.equal((await recover()).finishReason, "length");
  outcome = "stopped";
  await assert.rejects(recover(), { code: "GENERATION_STOPPED" });
  assert.deepEqual(methods, ["DELETE", "DELETE", "GET", "DELETE", "GET"]);
});

test("live and resumed image edits retain the exact source before completion and on replay", async ({ mock }) => {
  const image = { imageUrl: "https://photos.example.org/second.jpg", sourceUrl: "https://example.org/gallery" };
  const recipe = { image, prompt: "让第二张里两只猫都吐舌头。" };
  let metadata = recipe;
  let failure = false;
  const calls = [];
  const event = (kind, data) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
  mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init.method || "GET"]);
    const end = failure ? event("error", { code: "WEB_IMAGE_UNAVAILABLE", safeMessage: "原图不可用" }) :
      event("image", imagePacket) + event("done", { imageBytes: imageFixture.length, webImageEdit: metadata });
    return new Response(event("start", body) + event("status", { phase: "image", webImageEdit: metadata }) + end,
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const signal = new AbortController().signal;
  const phases = [];
  const progress = { onStatus: (_phase, edit) => phases.push(edit) };
  const first = await streamChat({ ...body, imageMode: "auto" }, "token", signal, progress);
  const replay = await resumeChat(body.requestId, "token", signal, progress);
  assert.deepEqual([first.webImageEdit, replay.webImageEdit, ...phases], Array(4).fill(recipe));
  assert.deepEqual(calls, [["/v1/chat/stream?grounding=1&replaceText=1&parts=1", "POST"], ["/v1/chat/stream/" + body.requestId, "GET"]]);
  failure = true;
  await assert.rejects(resumeChat(body.requestId, "token", signal, progress), { code: "WEB_IMAGE_UNAVAILABLE" });
  assert.deepEqual(phases.at(-1), recipe);
  failure = false;
  for (const [value, expected] of [[null, null], [undefined, undefined],
    [{ ...recipe, image: { ...image, imageUrl: "http://localhost/private" } }, undefined]]) {
    metadata = value;
    const result = await resumeChat(body.requestId, "token", signal, progress);
    assert.equal(result.webImageEdit, expected);
    assert.equal(phases.at(-1), expected);
  }
});

test("update checks and artifact downloads work without AbortSignal.timeout", async ({ mock }) => {
  mock.method(AbortSignal, "timeout", () => assert.fail("unavailable in WebView 83"));
  mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  const release = { versionCode: 2, versionName: "0.2", sha256: "a".repeat(64), size: 128 };
  mock.method(globalThis, "fetch", async (url, { signal }) => {
    signals.push(signal);
    return url === "/v1/app-update" ? Response.json(release) : new Response("abc");
  });

  assert.deepEqual(await fetchAndroidRelease(), release);
  const artifact = { id: "file", size: 3, mimeType: "text/plain" };
  assert.equal(await (await fetchArtifact(artifact, "token")).text(), "abc");
  mock.timers.tick(30_000);
  assert.deepEqual(signals.map((signal) => signal.aborted), [false, false]);
});

test("only an explicit empty release clears a required mobile update", async ({ mock }) => {
  let status = 204;
  mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  assert.equal(await fetchAndroidRelease(), null);
  for (status of [404, 503]) {
    await assert.rejects(fetchAndroidRelease(), (error) => error.status === status);
  }
});

test("artifact download times out when headers arrive but the file body stalls", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  mock.method(globalThis, "fetch", async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")), { once: true });
    },
  })));
  const download = fetchArtifact({ id: "file", size: 3, mimeType: "text/plain" }, "token");
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(30_000);
  await assert.rejects(download, { name: "AbortError" });
});

test("a stalled document check or upload cannot block the composer after response headers arrive", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const file = { id: crypto.randomUUID(), mimeType: "text/plain", size: 3 };
  let stage = "check";
  const methods = [];
  const outer = new AbortController();
  const stalled = signal => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
  }));
  const ensure = () => ensureDocument(file, "openai-terra", "token", outer.signal, async () => new Blob(["abc"]));
  mock.method(globalThis, "fetch", async (_url, init) => {
    methods.push(init.method ?? "GET");
    if (stage === "retry") return Response.json({ attachmentId: file.id, inputTokens: 8 });
    if (stage === "upload" && !init.method) return Response.json({ code: "ATTACHMENT_UNAVAILABLE" }, { status: 404 });
    return stalled(init.signal);
  });
  const checked = ensure();
  await new Promise(resolve => setImmediate(resolve));
  mock.timers.tick(12_000);
  await assert.rejects(checked, /检查附件超时/);
  stage = "upload";
  const uploaded = ensure();
  await new Promise(resolve => setImmediate(resolve));
  mock.timers.tick(105_000);
  await assert.rejects(uploaded, /上传附件超时/);
  assert.equal(outer.signal.aborted, false);
  stage = "retry";
  assert.equal(await ensure(), 8);
  assert.deepEqual(methods, ["GET", "GET", "POST", "GET"]);
});

test("attachment and voice requests respect user cancellation before and during transmission", async ({ mock }) => {
  const file = { id: crypto.randomUUID(), mimeType: "text/plain", size: 3 };
  const audio = new Blob(["wav"]);
  const reason = new DOMException("Stopped", "AbortError");
  const fetcher = mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith("/v1/attachments/")) return Response.json({ code: "ATTACHMENT_UNAVAILABLE" }, { status: 404 });
    return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  });
  for (const start of [
    signal => ensureDocument(file, "openai", "token", signal, async () => new Blob(["abc"])),
    signal => transcribe(crypto.randomUUID(), audio, "token", signal, "openai"),
  ]) {
    const source = new AbortController();
    const sending = start(source.signal);
    await new Promise(resolve => setImmediate(resolve));
    source.abort(reason);
    await assert.rejects(sending, error => error === reason);
    await assert.rejects(start(source.signal), error => error === reason);
  }
  assert.equal(fetcher.mock.callCount(), 3);
});

const imageFixture = Buffer.from([255, 216, 255, 192, 0, 11, 8, 6, 0, 3, 96, 1, 1, 17, 0, 255, 217]);
const imagePacket = { index: 0, base64: imageFixture.toString("base64") };
const imageReady = { partIndex: 1, imageBytes: imageFixture.length, webImageEdit: null };
function withEvents(...packets) {
  const frames = [["start", body], ...packets].map(([event, data]) => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
  return new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
}

test("automatic images without image_ready must still pass JPEG validation on both delivery paths", async ({ mock }) => {
  let bytes;
  const signal = new AbortController().signal;
  mock.method(globalThis, "fetch", async () => withEvents(
    ["image", { index: 0, base64: bytes.toString("base64") }], ["done", { imageBytes: bytes.length }]));
  for (const send of [
    () => streamChat({ ...body, imageMode: "auto" }, "token", signal, {}),
    () => resumeChat(body.requestId, "token", signal, {}),
  ]) {
    const oversized = Buffer.from(imageFixture);
    oversized.writeUInt16BE(2048, 7);
    for (const invalid of [oversized, imageFixture.slice(0, -2), Buffer.of(1, 2, 3)]) {
      bytes = invalid;
      await assert.rejects(send(), { code: "IMAGE_INVALID_RESULT" });
    }
    bytes = imageFixture;
    const jpeg = (await send()).image;
    assert.deepEqual((await generatedMetadata(jpeg)).dimensions, { width: 864, height: 1536 });
  }
});

test("corrupt SSE frames do not look like a retryable transport failure", async ({ mock }) => {
  const signal = new AbortController().signal;
  let payload;
  mock.method(globalThis, "fetch", async () => new Response(payload,
    { headers: { "Content-Type": "text/event-stream" } }));
  for (const malformed of [
    'event: start\ndata: {"requestId":"different"}\n\n', "data: invalid\n\n",
    "event: done\ndata: {}\n\n", Uint8Array.of(255),
  ]) {
    payload = malformed;
    await assert.rejects(resumeChat(body.requestId, "token", signal, {}), { code: "INVALID_CHAT_STREAM" });
  }
});

test("an old request returning 401 cannot invalidate the new pairing", async ({ mock }) => {
  mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  let revoked = 0;
  const stop = onDeviceUnauthorized("current", () => revoked++);
  try {
    await assert.rejects(fetchUsage("old"), { status: 401 });
    assert.equal(revoked, 0);
    await assert.rejects(resumeChat(body.requestId, "current", new AbortController().signal, {}), { status: 401 });
    assert.equal(revoked, 1);
  } finally { stop(); }
  await assert.rejects(fetchUsage("current"), { status: 401 });
  assert.equal(revoked, 1);
});

test("工具失败时直连和补收都保留已知用量，缺失或无效的值不补零", async ({ mock }) => {
  const requestId = crypto.randomUUID();
  const usage = { inputTokens: 1729, outputTokens: 65, cachedInputTokens: 1024 };
  const signal = new AbortController().signal;
  const error = { code: "IMAGE_PROMPT_REJECTED", requestId, safeMessage: "未生成图片。" };
  mock.method(globalThis, "fetch", async () => withEvents(["error", error]));
  for (const send of [() => streamChat(body, "key", signal, {}), () => resumeChat(body.requestId, "key", signal, {})]) {
    for (const raw of [{ ...usage, hidden: "private" }, undefined, { inputTokens: -3, outputTokens: 3 }]) {
      error.usage = raw;
      await assert.rejects(send(), cause => {
        const details = replyDiagnostics(undefined, undefined, cause);
        assert.deepEqual(readReplyDetails(JSON.stringify(details)), {
          code: error.code, requestId, ...(raw?.hidden ? { usage } : {}),
        });
        return true;
      });
    }
  }
});

test("multi-packet JPEG delivery reuses verified dimensions and digest without rereading the Blob", async ({ mock }) => {
  const jpeg = Buffer.concat([imageFixture.subarray(0, -2), Buffer.alloc(imageChunkBytes, 193), imageFixture.subarray(-2)]);
  const meta = { dimensions: { width: 864, height: 1536 }, sha256: createHash("sha256").update(jpeg).digest("hex") };
  const ready = { ...imageReady, imageBytes: jpeg.length };
  mock.method(globalThis, "fetch", async () => withEvents(
    ["image_preview", { ...imagePacket, preview: 0, last: true }],
    ["image", { index: 0, base64: jpeg.subarray(0, imageChunkBytes).toString("base64") }],
    ["image", { index: 1, base64: jpeg.subarray(imageChunkBytes).toString("base64") }],
    ["image_ready", ready], ["done", ready]));
  const reads = mock.method(Blob.prototype, "arrayBuffer");
  const hashes = mock.method(crypto.subtle, "digest");
  let readyImage;
  const result = await streamChat({ ...body, imageMode: "auto" }, "token", AbortSignal.timeout(2000), {
    onImagePreview() {},
    async onImageReady(blob) {
      readyImage = blob;
      assert.deepEqual(await generatedMetadata(blob), meta);
    },
  });
  assert.equal(result.image, readyImage);
  assert.deepEqual(await generatedMetadata(result.image), meta);
  assert.equal(hashes.mock.callCount(), 1);
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(await generatedMetadata(new Blob([jpeg])), meta);
  assert.equal(reads.mock.callCount(), 1);
});

test("text, preview and delivered image have stable boundaries across live events and replay", async ({ mock }) => {
  const log = [];
  const progress = {
    onDelta(text, part) { log.push([text, part]); },
    onImagePreview(frame) { log.push(["preview", frame.size]); },
    async onImageReady(image, edit) {
      assert.equal(edit, null);
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), imageFixture);
      log.push(["ready", image.size]);
    },
  };
  mock.method(globalThis, "fetch", async url => {
    const resume = !url.includes("?");
    if (!resume) assert.match(url, /resume=1&parts=1/);
    return withEvents(["delta", { partIndex: 0, text: "说明" }],
      ...resume ? [] : [
        ["image_preview", { ...imagePacket, preview: 0, index: 2, last: true }],
        ["image_preview", { ...imagePacket, preview: 1, base64: "____", last: true }],
        ["image_preview", { ...imagePacket, preview: 2, last: true }],
      ],
      ["image", imagePacket], ["image_ready", imageReady], ["delta", { partIndex: 2, text: "点评" }],
      ["done", { ...imageReady, followupIncomplete: true }]);
  });
  const signal = AbortSignal.timeout(2000);
  const live = await streamChat({ ...body, imageMode: "auto" }, "token", signal, progress, true);
  assert.equal(live.followupIncomplete, true);
  assert.equal(live.image.size, imageFixture.length);
  assert.deepEqual(log, [["说明", 0], ["preview", imageFixture.length], ["ready", imageFixture.length], ["点评", 2]]);
  log.length = 0;
  await resumeChat(body.requestId, "token", signal, progress);
  assert.deepEqual(log, [["说明", 0], ["ready", imageFixture.length], ["点评", 2]]);
});

test("invalid or repeated deliveries never replace a completed image, even if a later part fails", async ({ mock }) => {
  let packets;
  let deliveries = 0;
  const responses = mock.method(globalThis, "fetch", async () => withEvents(...packets));
  const progress = { onImageReady() { deliveries++; }, onDelta() {} };
  const run = () => streamChat({ ...body, imageMode: "auto" }, "token", AbortSignal.timeout(2000), progress);
  for (packets of [
    [["image_ready", imageReady]], [["delta", { partIndex: 2, text: "后文" }]],
    [["image", imagePacket], ["image_ready", { ...imageReady, imageBytes: 1 }]],
    [["image", { index: 0, base64: "/9j/2Q==" }], ["image_ready", { ...imageReady, imageBytes: 4 }]],
  ]) await assert.rejects(run(), { code: "IMAGE_INVALID_RESULT" });
  assert.equal(deliveries, 0);
  packets = [["image", imagePacket], ["image_ready", imageReady], ["image_ready", imageReady]];
  await assert.rejects(run(), { code: "IMAGE_INVALID_RESULT" });
  assert.equal(deliveries, 1);
  packets = [["image", imagePacket], ["image_ready", imageReady], ["error", { code: "GENERATION_TIMEOUT" }]];
  await assert.rejects(run(), { code: "GENERATION_TIMEOUT" });
  assert.equal(deliveries, 2);
  assert.equal(responses.mock.callCount(), 6);
});
