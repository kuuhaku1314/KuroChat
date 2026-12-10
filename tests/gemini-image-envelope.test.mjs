import assert from "node:assert/strict";
import test from "node:test";
import { maxInlineBase64Length, maxInlineImageBytes } from "@kuroneko/protocol/images";
import { createGeminiImage, defaultGeminiImageModel } from "../apps/gateway/src/gemini-image.ts";
import { readImageResult } from "../apps/gateway/src/generated-image.ts";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 4, 0, 4, 0, 1, 1, 0x11, 0, 0xff, 0xd9]);
const outputPart = data => ({ type: "model_output", content: [{ type: "image", mime_type: "image/jpeg", data }] });
const edit = response => createGeminiImage("fixture", defaultGeminiImageModel, async () => response)(
  "给桥塔换颜色", AbortSignal.timeout(5000), { type: "webImage", imageUrl: "https://images.example.org/bridge.jpg" });

test("Gemini accepts a compact output image in a larger multi-step interaction", async () => {
  const result = { steps: [
    { type: "thought", signature: "x".repeat(maxInlineBase64Length + 65_536) },
    outputPart(jpeg.toString("base64")),
  ] };
  assert.deepEqual(Buffer.from(await edit(Response.json(result))), jpeg);
  await assert.rejects(readImageResult(Response.json(result), () => jpeg.toString("base64")), { code: "IMAGE_INVALID_RESULT" });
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
