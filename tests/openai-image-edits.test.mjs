import assert from "node:assert/strict";
import test from "node:test";
import { generateOpenAIImage } from "../apps/gateway/src/openai-image.ts";
import { openAIFetch } from "../apps/gateway/src/openai-relay.ts";
import vercelRelay from "../deploy/vercel/api/openai-responses.js";

const model = { model: "gpt-image-2.6-flare", apiKey: "test-key" };
const editEndpoint = "https://api.openai.com/v1/images/edits";
const source = { type: "webImage", imageUrl: "https://images.example.org/cat.jpg?size=full" };
const output = Uint8Array.from([255, 216, 255, 192, 0, 11, 8, 4, 0, 4, 0, 1, 1, 17, 0, 255, 217]);
const base64 = Buffer.from(output).toString("base64");

test("web edits send the original URL through the existing relay and return the upstream edited JPEG", async (t) => {
  const origin = "https://relay.example";
  const token = "x".repeat(36);
  for (const [name, value] of Object.entries({ OPENAI_API_KEY: "test-relay-key", OPENAI_TEXT_RELAY_TOKEN: token })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const signal = new AbortController().signal;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(url);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    if (new URL(url).origin === origin) {
      assert.equal(init.signal, signal);
      assert.equal(init.headers.get("Authorization"), "Bearer " + token);
      return vercelRelay.fetch(new Request(url, init));
    }
    assert.equal(url, editEndpoint);
    assert.equal(init.headers.get("Authorization"), "Bearer test-relay-key");
    assert.equal(init.headers.get("Content-Type"), "application/json");
    const body = JSON.parse(new TextDecoder().decode(init.body));
    assert.deepEqual(body.images, [{ image_url: source.imageUrl }]);
    assert.equal(body.prompt, "仅把背景改成白色");
    assert.equal(body.output_format, "jpeg");
    return Response.json({ data: [{ b64_json: base64 }] });
  });
  const transport = openAIFetch({ OPENAI_TEXT_RELAY_ORIGIN: origin, OPENAI_TEXT_RELAY_TOKEN: token });
  const result = await generateOpenAIImage(model, "仅把背景改成白色", signal, transport, source);
  assert.deepEqual(result, output);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0]).searchParams.get("path"), "/v1/images/edits");
  assert.equal(calls[1], editEndpoint);
});

test("invalid original image and policy failures remain distinct without switching to generation", async () => {
  for (const [diagnostic, status, expected] of [
    [{ code: "invalid_image_url", message: "Image not available" }, 400, "WEB_IMAGE_UNAVAILABLE"],
    [{ code: "invalid_value", param: "images[0].image_url" }, 422, "WEB_IMAGE_UNAVAILABLE"],
    [{ message: "Failed to download image" }, 403, "WEB_IMAGE_UNAVAILABLE"],
    [{ code: "moderation_blocked" }, 400, "IMAGE_CONTENT_REJECTED"],
    [{ code: "content_policy_violation", param: "images[0].image_url" }, 400, "IMAGE_CONTENT_REJECTED"],
    [{ code: "invalid_value", param: "size" }, 400, "IMAGE_INVALID_REQUEST"],
    [{ code: "model_not_found", param: "model" }, 404, "IMAGE_ACCESS_DENIED"],
    [{ code: "rate_limit_exceeded" }, 429, "IMAGE_RATE_LIMITED"],
  ]) {
    let attempts = 0;
    await assert.rejects(generateOpenAIImage(model, "编辑", new AbortController().signal, async (url) => {
      attempts++;
      assert.equal(url, editEndpoint);
      return Response.json({ error: diagnostic }, { status });
    }, source), { code: expected, ...(expected === "WEB_IMAGE_UNAVAILABLE" ? { message: /原图/ } : {}) });
    assert.equal(attempts, 1);
  }
});

test("local edits still send the JPEG data URL and text-only generation has no reference", async () => {
  const local = { type: "inlineImage", mimeType: "image/jpeg", data: base64 };
  for (const reference of [local, undefined]) {
    const result = await generateOpenAIImage(model, "一只黑猫", new AbortController().signal, async (url, init) => {
      const body = JSON.parse(init.body);
      if (reference) {
        assert.equal(url, editEndpoint);
        assert.deepEqual(body.images, [{ image_url: "data:image/jpeg;base64," + base64 }]);
      } else {
        assert.equal(url, "https://api.openai.com/v1/images/generations");
        assert.equal(Object.hasOwn(body, "images"), false);
      }
      return Response.json({ data: [{ b64_json: base64 }] });
    }, reference);
    assert.deepEqual(result, output);
  }
});
