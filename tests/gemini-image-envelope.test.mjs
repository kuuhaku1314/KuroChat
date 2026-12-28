import assert from "node:assert/strict";
import test from "node:test";
import { maxInlineBase64Length, maxInlineImageBytes } from "@kuroneko/protocol/images";
import { createGeminiImage, defaultGeminiImageModel } from "../apps/gateway/src/gemini-image.ts";
import { readImageResult } from "../apps/gateway/src/generated-image.ts";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 4, 0, 4, 0, 1, 1, 0x11, 0, 0xff, 0xd9]);
const outputPart = data => ({ type: "model_output", content: [{ type: "image", mime_type: "image/jpeg", data }] });
const edit = response => createGeminiImage("fixture", defaultGeminiImageModel, async () => response)(
  "给桥塔换颜色", AbortSignal.timeout(5000), { type: "webImage", imageUrl: "https://images.example.org/bridge.jpg" });

test("Interactions policy codes are distinct from image download and parameter errors", async () => {
  const create = response => createGeminiImage("fixture", defaultGeminiImageModel, async () => response)(
    "测试", AbortSignal.timeout(2000));
  for (const code of ["safety", "image_safety", "prohibited_content", "image_prohibited_content", "content_blocked",
    "blocklist", "image_recitation", "recitation", "jailbreak", "spii"]) {
    const error = { code, message: "private provider diagnostic" };
    for (const send of [create, edit]) {
      await assert.rejects(send(Response.json({ error }, { status: 400 })), cause => {
        assert.equal(cause.code, "IMAGE_CONTENT_REJECTED");
        assert.equal(cause.retryable, false);
        assert.doesNotMatch(cause.message, /private|版权|safety|recitation|blocklist/);
        return true;
      });
    }
    await assert.rejects(create(Response.json({ status: "failed", errors: [error], steps: [outputPart(jpeg.toString("base64"))] })),
      { code: "IMAGE_CONTENT_REJECTED" });
  }
  for (const code of ["INVALID_ARGUMENT", "image_other", "unknown"]) {
    const response = Response.json({ error: { code, message: "image_safety" } }, { status: 400 });
    await assert.rejects(create(response), { code: "IMAGE_PROMPT_REJECTED", message: /未提供具体原因/ });
  }
  await assert.rejects(edit(new Response(null, { status: 400 })), { code: "WEB_IMAGE_UNAVAILABLE" });
  await assert.rejects(edit(Response.json({ error: { code: "parameter_unknown" } }, { status: 400 })), { code: "IMAGE_INVALID_REQUEST" });
  await assert.rejects(create(Response.json({ error: { code: "invalid_request" } }, { status: 400 })), { code: "IMAGE_INVALID_REQUEST" });
  await assert.rejects(create(Response.json({ status: "completed", steps: [{ type: "model_output",
    content: [{ type: "text", text: "safety" }] }] })), { code: "IMAGE_INVALID_RESULT" });
});

test("Gemini accepts a compact output image in a larger multi-step interaction", async () => {
  const result = { steps: [
    { type: "thought", signature: "x".repeat(maxInlineBase64Length + 65_536) },
    outputPart(jpeg.toString("base64")),
  ] };
  assert.deepEqual(Buffer.from(await edit(Response.json(result))), jpeg);
  await assert.rejects(readImageResult(Response.json(result), () => jpeg.toString("base64")), { code: "IMAGE_INVALID_RESULT" });
});

test("image downloads honor cancellation while awaiting a body and only return a completed final image", async () => {
  const abort = new AbortController();
  let cancelled = false;
  const stalled = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  const receive = readImageResult(stalled, assert.fail, undefined, undefined, abort.signal);
  abort.abort();
  await assert.rejects(receive, { name: "AbortError" });
  assert.ok(cancelled && !stalled.body.locked);
  const steps = [outputPart("earlier-preview"), outputPart(jpeg.toString("base64"))];
  assert.deepEqual(Buffer.from(await edit(Response.json({ status: "completed", steps }))), jpeg);
  await assert.rejects(edit(Response.json({ status: "in_progress", steps })), { code: "IMAGE_INVALID_RESULT" });
  await assert.rejects(edit(Response.json({ status: "failed", errors: [{ code: "invalid_request" }] })),
    { code: "WEB_IMAGE_UNAVAILABLE" });
});

test("larger Gemini envelopes still enforce JPEG dimensions and decoded size and bound the response body", async () => {
  const wrongSize = Buffer.from(jpeg);
  wrongSize.writeUInt16BE(512, 7);
  const tooLarge = Buffer.concat([jpeg.subarray(0, -2), Buffer.alloc(maxInlineImageBytes), jpeg.subarray(-2)]);
  for (const bytes of [wrongSize, tooLarge]) {
    await assert.rejects(edit(Response.json({ steps: [outputPart(bytes.toString("base64"))] })), { code: "IMAGE_INVALID_RESULT" });
  }
  await assert.rejects(edit(new Response("{}", { headers: { "Content-Length": String(16 * 1024 * 1024 + 1) } })), { code: "IMAGE_INVALID_RESULT" });
  const chunked = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(300));
    controller.enqueue(new Uint8Array(300));
    controller.close();
  } }));
  await assert.rejects(readImageResult(chunked, () => jpeg.toString("base64"), 512), { code: "IMAGE_INVALID_RESULT" });
});
