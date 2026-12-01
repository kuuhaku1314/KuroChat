import assert from "node:assert/strict";
import test from "node:test";
import { chatRequestSchema } from "@kuroneko/protocol";
import { readWebImageEdit } from "@kuroneko/protocol/web-images";

const recipe = { image: { imageUrl: "https://photos.example.org/2.jpg", sourceUrl: "https://example.org/album" }, prompt: "保留背景" };
const input = { requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), modelKey: "openai-terra",
  imageMode: "retry", webImageEditRetry: recipe, messages: [{ role: "user", parts: [{ type: "text", text: "再来一版" }] }] };

test("a saved image edit accepts exactly one public original and a bounded edit prompt", () => {
  assert.deepEqual(chatRequestSchema.parse(input).webImageEditRetry, recipe);
  assert.deepEqual(readWebImageEdit({ ...recipe, prompt: "  保留背景  " }), recipe);
  for (const invalid of [null, {}, { ...recipe, prompt: " " }, { ...recipe, prompt: "x".repeat(2001) },
    { ...recipe, image: { ...recipe.image, imageUrl: "file:///example" } },
    { ...recipe, image: { ...recipe.image, thumbnailUrl: "http://example.org/a.jpg" } }, { ...recipe, extra: true }]) {
    assert.equal(readWebImageEdit(invalid), undefined);
    assert.equal(chatRequestSchema.safeParse({ ...input, webImageEditRetry: invalid }).success, false);
  }
});

test("a saved edit cannot be combined with a gallery, other tools, or a different generation mode", () => {
  for (const extra of [{ imageMode: "auto" }, { searchMode: "auto" }, { imageSearch: true }, { fileOutput: true },
    { webImageReferences: [recipe.image] }, { artifactReferences: [] },
    { messages: [...input.messages, { role: "assistant", parts: input.messages[0].parts }, ...input.messages] }]) {
    assert.equal(chatRequestSchema.safeParse({ ...input, ...extra }).success, false);
  }
});
