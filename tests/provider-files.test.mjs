import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAIFiles } from "../apps/gateway/src/openai-files.ts";
import { createGeminiFiles } from "../apps/gateway/src/gemini-files.ts";

const source = () => new Response("hello").body;
const upload = (files, signal = AbortSignal.timeout(4000)) => files.upload(source(), "text/plain", 5, signal);

test("only file-specific token-count rejections mark an OpenAI document unreadable", async () => {
  for (const status of [400, 422, 429, 502, 503]) {
    const calls = [];
    const files = createOpenAIFiles("fixture", "gpt-6-luna", async (url, init) => {
      calls.push(init.method);
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (url.endsWith("/input_tokens")) return new Response(null, { status });
      await new Response(init.body).arrayBuffer();
      return Response.json({ id: "file-example" });
    });
    await assert.rejects(upload(files), [400, 422].includes(status) ?
      { code: "FILE_UNREADABLE" } : { code: "FILE_UPLOAD_FAILED", retryable: true });
    assert.deepEqual(calls, ["POST", "POST", "DELETE"]);
  }
});

function geminiFiles(states) {
  const calls = [];
  const file = () => ({ name: "files/example", state: states.shift() });
  const files = createGeminiFiles("fixture", "gemini-4-hydrogen", async (url, init) => {
    calls.push(init.method);
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (init.method === "GET") return Response.json(file());
    if (url.endsWith(":countTokens")) return Response.json({ totalTokens: 5 });
    if (url.includes("?upload_id")) return Response.json({ file: file() });
    return new Response(null, { headers: { "X-Goog-Upload-URL": url + "?upload_id=test" } });
  });
  return { files, calls };
}

test("Gemini waits for ACTIVE before counting tokens and deletes failed or cancelled uploads", async () => {
  const active = geminiFiles(["PROCESSING", "ACTIVE"]);
  assert.equal((await upload(active.files)).inputTokens, 5);
  assert.deepEqual(active.calls, ["POST", "POST", "GET", "POST"]);
  const failed = geminiFiles(["FAILED"]);
  await assert.rejects(upload(failed.files), { code: "FILE_UNREADABLE" });
  assert.deepEqual(failed.calls, ["POST", "POST", "DELETE"]);
  const pending = geminiFiles(["PROCESSING"]);
  const controller = new AbortController();
  const task = upload(pending.files, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(task, { name: "AbortError" });
  assert.deepEqual(pending.calls, ["POST", "POST", "DELETE"]);
  assert.throws(() => createGeminiFiles("fixture", "invalid model", assert.fail));
});
