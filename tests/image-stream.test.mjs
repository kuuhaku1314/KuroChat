import assert from "node:assert/strict";
import test from "node:test";
import { imageAspects, imageChunkBytes, maxInlineImageBytes } from "@kuroneko/protocol/images";
import { createGeminiImage, defaultGeminiImageModel } from "../apps/gateway/src/gemini-image.ts";
import { imageBackend } from "../apps/gateway/src/image-backend.ts";
import { deliverImage } from "../apps/gateway/src/image-reply.ts";
import { ProviderError } from "../apps/gateway/src/provider.ts";
import { validInlineImage } from "../apps/gateway/src/inline-image.ts";
import { defaultImageModel, generateOpenAIImage } from "../apps/gateway/src/openai-image.ts";
import relay from "../deploy/vercel/api/openai-responses.js";

function jpeg(width, height, marker = 1) {
  const bytes = Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 0, 0, 0, 1, 1, 17, marker, 255, 217]);
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes.toString("base64");
}

const model = { model: defaultImageModel, apiKey: "fixture" };
const options = { aspect: "phone", quality: "medium" };
const sse = data => new Response(data, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
const frame = (type, data = {}) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`;
const partial = (index, data, kind = "image_generation") =>
  frame(kind + ".partial_image", { partial_image_index: index, b64_json: data });
const complete = (data, kind = "image_generation") => frame(kind + ".completed", { b64_json: data });
const preview1 = jpeg(864, 1536, 1);
const preview2 = jpeg(864, 1536, 2);
const final = jpeg(864, 1536, 3);
const encoded = data => Buffer.from(data).toString("base64");

test("OpenAI image errors only identify policy blocks from explicit codes and keep diagnostics private", async () => {
  const secret = "private diagnostic: moderation_blocked";
  for (const [error, code] of [
    [{ code: "moderation_blocked" }, "IMAGE_CONTENT_REJECTED"],
    [{ code: "content_policy_violation", param: "prompt" }, "IMAGE_CONTENT_REJECTED"],
    [{ code: "invalid_value", param: "size" }, "IMAGE_INVALID_REQUEST"],
    [{ param: "model" }, "IMAGE_INVALID_REQUEST"],
    [{ param: "quality" }, "IMAGE_INVALID_REQUEST"],
    [{ param: "prompt" }, "IMAGE_PROMPT_REJECTED"],
    [{ code: "invalid_request_error" }, "IMAGE_PROMPT_REJECTED"],
    [{ code: "unknown_error" }, "IMAGE_PROMPT_REJECTED"],
  ]) {
    const response = Response.json({ error: { ...error, message: secret } }, { status: 400 });
    await assert.rejects(generateOpenAIImage(model, "测试", AbortSignal.timeout(1000), async () => response), failure => {
      assert.equal(failure.code, code);
      assert.equal(failure.retryable, false);
      assert.doesNotMatch(failure.message, /private|moderation_blocked|unknown_error|版权/);
      if (code === "IMAGE_PROMPT_REJECTED") assert.match(failure.message, /未提供具体原因/);
      return true;
    });
  }
  for (const body of [null, "invalid", JSON.stringify({ error: { code: "moderation_blocked", message: "x".repeat(8192) } })]) {
    await assert.rejects(generateOpenAIImage(model, "测试", AbortSignal.timeout(1000),
      async () => new Response(body, { status: 400 })), { code: "IMAGE_PROMPT_REJECTED" });
  }
});

test("streamed errors classify nested and direct diagnostics without promoting a preview or retrying", async () => {
  const original = { type: "webImage", imageUrl: "https://images.example.org/item.jpg" };
  for (const [failure, expected, source] of [
    [frame("error", { code: "moderation_blocked", message: "private" }), "IMAGE_CONTENT_REJECTED"],
    [frame("image_generation.failed", { error: { code: "content_policy_violation" } }), "IMAGE_CONTENT_REJECTED"],
    [frame("image_edit.failed", { error: { code: "moderation_blocked" } }), "IMAGE_CONTENT_REJECTED", original],
    [frame("error", { error: { code: "invalid_image_url" } }), "WEB_IMAGE_UNAVAILABLE", original],
    ['event: error\ndata: {"error":{"code":"invalid_value","param":"quality"}}\n\n', "IMAGE_INVALID_REQUEST"],
    [frame("error", { message: "moderation_blocked" }), "IMAGE_PROVIDER_FAILED"],
  ]) {
    let calls = 0;
    const previews = [];
    await assert.rejects(generateOpenAIImage(model, "测试", AbortSignal.timeout(2000), async () => {
      calls++;
      return sse(partial(0, preview1, source ? "image_edit" : "image_generation") + failure + complete(final));
    }, source, options, async jpeg => previews.push(encoded(jpeg))), error => {
      assert.equal(error.code, expected);
      assert.doesNotMatch(error.message, /private|moderation_blocked/);
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(previews, [preview1]);
  }
});

test("image transport failures stay scoped to the image tool, preserving explicit errors and cancellation", async () => {
  const controller = new AbortController();
  const deliver = cause => deliverImage({
    provider: { async generateImage() { if (cause.name === "AbortError") controller.abort(cause); throw cause; } },
    request: { imageMode: "auto" }, ordered: true, signal: controller.signal, claim: async () => true, emit() {},
  }, { imagePrompt: "测试", data: {} });
  await assert.rejects(deliver(new TypeError("private")), { code: "IMAGE_PROVIDER_FAILED", retryable: true });
  for (const cause of [new ProviderError("IMAGE_CONTENT_REJECTED", "内容受限"), new DOMException("cancel", "AbortError")]) {
    await assert.rejects(deliver(cause), error => error === cause);
  }
});

test("drawing waits for quota and preserves a paid JPEG if the user stops during delivery", async () => {
  const controller = new AbortController();
  const events = [];
  const turn = {
    provider: { async generateImage() { return new Uint8Array(imageChunkBytes + 10); } },
    request: { imageMode: "auto" }, ordered: true, signal: controller.signal,
    emit(event) { events.push(event); if (event.event === "image") controller.abort(); },
  };
  const done = { imagePrompt: "黑猫", imagePlan: { before: "开始画。", after: "完成。" }, data: {} };
  await assert.rejects(deliverImage({ ...turn, claim: async () => false }, done), { code: "DAILY_IMAGE_QUOTA" });
  assert.deepEqual(events, []);
  await deliverImage({ ...turn, claim: async () => true }, done);
  assert.deepEqual(events.map(e => e.event), ["delta", "status", "image", "image", "image_ready"]);
  assert.equal(done.data.followupIncomplete, true);
});

test("preview and final packets preserve every byte without spreading a full packet onto the stack", async ({ mock }) => {
  const bytes = Uint8Array.from({ length: imageChunkBytes * 2 + 5 }, (_, i) => i & 255);
  const events = [];
  const calls = mock.method(String, "fromCharCode");
  await deliverImage({
    provider: { async generateImage(_prompt, _signal, _source, _options, preview) { await preview(bytes); return bytes; } },
    request: { imageMode: "auto" }, ordered: true, signal: AbortSignal.timeout(2000),
    claim: async () => true, emit: event => events.push(event),
  }, { imagePrompt: "测试", data: {} });
  for (const type of ["image_preview", "image"]) {
    const packets = events.filter(({ event }) => event === type).map(({ data }) => data);
    assert.deepEqual(packets.map(packet => packet.index), [0, 1, 2]);
    assert.equal(packets.map(packet => packet.base64).join(""), encoded(bytes));
    if (type === "image_preview") assert.deepEqual(packets.map(packet => packet.last), [false, false, true]);
  }
  assert.ok(calls.mock.calls.every(call => call.arguments.length <= 8192));
});

test("both image services produce all five canvas formats and keep output usable in later edits", async () => {
  const canvases = {
    square: [[1024, 1024], [1024, 1024], "1:1"],
    portrait: [[1024, 1536], [832, 1248], "2:3"],
    landscape: [[1536, 1024], [1248, 832], "3:2"],
    phone: [[864, 1536], [756, 1344], "9:16"],
    wide: [[1536, 864], [1344, 756], "16:9"],
  };
  for (const aspect of imageAspects) {
    const [open, google, ratio] = canvases[aspect];
    const choice = { aspect, quality: "high" };
    const generated = await generateOpenAIImage(model, "几何图案", AbortSignal.timeout(5000), async (_, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.size, open.join("x"));
      assert.equal(body.quality, choice.quality);
      assert.equal(body.complexity, choice.quality);
      assert.equal(body.stream, undefined);
      return Response.json({ data: [{ b64_json: jpeg(...open) }] });
    }, undefined, choice);
    assert.ok(validInlineImage(encoded(generated)));
    const gemini = createGeminiImage("fixture", defaultGeminiImageModel, async (_, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual(body.response_format, { type: "image", mime_type: "image/jpeg", aspect_ratio: ratio, image_size: "1K" });
      assert.equal(body.input[1].data, encoded(generated));
      return Response.json({ steps: [{ type: "model_output",
        content: [{ type: "image", mime_type: "image/jpeg", data: jpeg(...google) }] }] });
    });
    const edited = await gemini("加一个圆", AbortSignal.timeout(5000),
      { type: "inlineImage", mimeType: "image/jpeg", data: encoded(generated) }, choice, assert.fail);
    assert.ok(validInlineImage(encoded(edited)));
  }
});

test("streaming edits travel through the relay and expose previews before the final image is available", async t => {
  const origin = "https://relay.example";
  const token = "a".repeat(40);
  for (const [name, value] of Object.entries({ OPENAI_API_KEY: "fixture", OPENAI_TEXT_RELAY_TOKEN: token })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const first = partial(0, preview1, "image_edit");
  let sink;
  const bytes = new TextEncoder();
  const send = data => sink.enqueue(bytes.encode(data));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).origin === origin) return relay.fetch(new Request(url, init));
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    assert.equal(init.headers.get("Accept"), "text/event-stream");
    const body = JSON.parse(new TextDecoder().decode(init.body));
    assert.equal(body.stream, true);
    assert.equal(body.partial_images, 2);
    assert.equal(body.images[0].image_url, "https://example.org/source.jpg");
    assert.equal(body.size, "864x1536");
    assert.equal(body.quality, "medium");
    return sse(new ReadableStream({ start(controller) {
      sink = controller;
      send(first.slice(0, -3));
      send(first.slice(-3));
    } }));
  });
  const backend = imageBackend({ IMAGE_PROVIDER: "openai", OPENAI_API_KEY: "fixture",
    OPENAI_TEXT_RELAY_ORIGIN: origin, OPENAI_TEXT_RELAY_TOKEN: token }, "gemini", ["gemini", "openai"]);
  const previews = [];
  const result = await backend.generate("换背景", AbortSignal.timeout(5000),
    { type: "webImage", imageUrl: "https://example.org/source.jpg" }, options, async image => {
      previews.push(encoded(image));
      if (previews.length === 1) send(first + partial(1, preview2, "image_edit"));
      else {
        send(partial(2, preview2, "image_edit") + complete(final, "image_edit"));
        sink.close();
      }
    });
  assert.deepEqual(previews, [preview1, preview2]);
  assert.equal(encoded(result), final);
});

test("a failed or missing preview never triggers a second generation or replaces the completed image", async () => {
  for (const response of [sse(complete(final)), sse(partial(0, "invalid") + complete(final)),
    sse(partial(0, preview1) + complete(final)), Response.json({ data: [{ b64_json: final }] })]) {
    let calls = 0;
    const image = await generateOpenAIImage(model, "壁纸", AbortSignal.timeout(5000),
      async () => { calls++; return response; }, undefined, options, async () => { throw new Error("preview failed"); });
    assert.equal(encoded(image), final);
    assert.equal(calls, 1);
  }
});

test("interrupted streams, invalid completions and excessive images never pass as the final result", async () => {
  const large = Buffer.alloc(maxInlineImageBytes + 1);
  Buffer.from(final, "base64").copy(large);
  large.writeUInt16BE(0xffd9, large.length - 2);
  for (const end of ["", "data: [DONE]\n\n", complete(preview1, "image_edit"), complete("not base64"),
    complete(large.toString("base64")), complete(jpeg(1024, 1024)), complete(jpeg(1536, 864)),
    complete(final).replace("event: image_generation.completed", "event: image_generation.partial_image")]) {
    let calls = 0;
    await assert.rejects(generateOpenAIImage(model, "壁纸", AbortSignal.timeout(5000),
      async () => { calls++; return sse(partial(0, preview1) + end); }, undefined, options, async () => {}),
      { code: "IMAGE_INVALID_RESULT" });
    assert.equal(calls, 1);
  }
});

test("cancelling a stream after a preview stops the upstream reader", async () => {
  const abort = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(partial(0, preview1))); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(generateOpenAIImage(model, "壁纸", abort.signal, async () => sse(body),
    undefined, options, async () => abort.abort()), { name: "AbortError" });
  assert.equal(cancelled, true);
});
