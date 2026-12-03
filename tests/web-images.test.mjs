import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { chatRequestSchema } from "@kuroneko/protocol";
import { readCitations } from "@kuroneko/protocol/citations";
import { maxWebImages, readWebImages } from "@kuroneko/protocol/web-images";
import { decodeWebReferences, encodeWebReferences } from "../apps/mobile/src/web-references.ts";

const photo = { imageUrl: "https://photos.example.org/cat.jpg", sourceUrl: "https://example.org/cats", caption: "黑猫" };

test("follow-up requests preserve displayed image numbers and reject invalid or duplicate references", () => {
  const message = { requestId: randomUUID(), conversationId: randomUUID(), modelKey: "openai-terra",
    messages: [{ role: "user", parts: [{ type: "text", text: "解读第二张" }] }] };
  const second = { ...photo, imageUrl: "https://photos.example.org/second.jpg" };
  const parse = (refs) => chatRequestSchema.safeParse({ ...message, webImageReferences: refs });
  assert.deepEqual(parse([photo, second]).data?.webImageReferences, [photo, second]);
  for (const refs of [[photo, photo], [{ ...photo, imageUrl: "file:///a" }, second],
    [photo, { ...second, thumbnailUrl: "http://127.0.0.1/t" }], [photo, second, photo, second]]) {
    assert.equal(parse(refs).success, false);
  }
});

test("image results require a valid source, omit unsafe thumbnails and respect the display limit", () => {
  const invalid = ["http://example.org/cat", "data:image/png;base64,xx", "https://127.0.0.1/a",
    "https://[::1]/a", "https://user:pass@example.org/p", "https://service.local/test", "https://example.org:8443/img"];
  for (const url of invalid) {
    assert.deepEqual(readWebImages([{ ...photo, sourceUrl: url }, { ...photo, imageUrl: url }]), []);
  }
  const photos = readWebImages([{}, { ...photo, thumbnailUrl: "file:///private.png" }, photo,
    ...Array.from({ length: 6 }, (_, i) => ({ ...photo, imageUrl: photo.imageUrl + "?" + i }))]);
  assert.equal(photos.length, maxWebImages);
  assert.deepEqual(photos[0], photo);
  assert.equal(new Set(photos.map(({ imageUrl }) => imageUrl)).size, maxWebImages);
});

test("text citations and online image references survive storage and backup in the same JSON array", () => {
  const citations = [
    { url: "https://example.org/guide", title: "资料", range: { start: 0, end: 2 } },
    { url: "https://example.org/guide/2", title: "续篇", siteName: "例站" },
  ];
  assert.deepEqual(decodeWebReferences(JSON.stringify(citations)), { citations });
  const encoded = encodeWebReferences(citations, [photo]);
  assert.ok(Array.isArray(JSON.parse(encoded)));
  assert.deepEqual(decodeWebReferences(encoded), { citations, webImages: [photo] });
  assert.deepEqual(decodeWebReferences(encodeWebReferences([], [photo])), { webImages: [photo] });
  assert.equal(encodeWebReferences([], []), null);
});

test("citation site names are optional, single-line and bounded without splitting Unicode characters", () => {
  const page = { url: "https://example.org/guide", title: "资料" };
  for (const siteName of [undefined, 3, {}, "\t\u202e\n"]) {
    assert.deepEqual(readCitations([{ ...page, siteName }]), [page]);
  }
  assert.deepEqual(readCitations([{ ...page, siteName: "  Example\r\n\u2066  Guide  " }]), [{ ...page, siteName: "Example Guide" }]);
  const label = "A".repeat(79) + "🌙";
  assert.equal(readCitations([{ ...page, siteName: label + "more" }])[0].siteName, label);
});

test("stored web edits preserve the chosen source without adding search cards", () => {
  const recipe = { image: photo, prompt: "保留背景，让猫吐舌头。" };
  assert.deepEqual(decodeWebReferences(encodeWebReferences(undefined, undefined, recipe)), { webImageEdit: recipe });
  assert.deepEqual(decodeWebReferences(encodeWebReferences(undefined, undefined, null)), { webImageEdit: null });
  const other = { ...photo, imageUrl: "https://photos.example.org/another-cat.jpg" };
  const encoded = encodeWebReferences(undefined, [other], recipe);
  assert.deepEqual(decodeWebReferences(encoded), { webImages: [other], webImageEdit: recipe });
  for (const invalid of [[{ webImageEdit: { image: photo } }], [{ webImageEdit: null }, { webImageEdit: recipe }]]) {
    assert.deepEqual(decodeWebReferences(JSON.stringify([other, ...invalid])), { webImages: [other] });
  }
});
