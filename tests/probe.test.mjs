import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { sample } from "../apps/probe/public/protocol.js";
import { readEvents } from "@kuroneko/protocol/sse";
import worker from "../apps/probe/src/worker.ts";

const local = { PROBE_LOCAL_MODE: "true" };
const origin = "http://127.0.0.1:8787";
const contentType = { "Content-Type": "application/json" };

function request(path, init, env = local, base = origin) {
  return worker.fetch(new Request(new URL(path, base), init), env);
}

function chunks(...values) {
  return new ReadableStream({
    start(controller) {
      for (const value of values) controller.enqueue(value);
      controller.close();
    },
  });
}

test("health reports a version without requiring the probe secret", async () => {
  const response = await request("/health", undefined, {}, "https://probe.example.com");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.match(body.requestId, /^[\da-f-]{36}$/);
  assert.match(body.version, /^\d+\.\d+\.\d+$/);
  assert.ok(Number.isFinite(Date.parse(body.timestamp)));
});

test("remote tests fail closed and cannot bypass authorization through local mode", async () => {
  const base = "https://probe.example.com";
  assert.equal((await request("/probe/stream", undefined, local, base)).status, 503);
  assert.equal((await request("/probe/stream", undefined, { PROBE_ACCESS_TOKEN: "T".repeat(64) }, base)).status, 401);
  assert.equal((await request("/probe/stream", undefined, { PROBE_ACCESS_TOKEN: "short" }, base)).status, 503);
});

test("POST checks the fixed UTF-8 sample and returns its digest", async () => {
  const body = Buffer.from(JSON.stringify({ sample }));
  const response = await request("/probe/echo", {
    method: "POST", headers: contentType, duplex: "half", body: chunks(body.subarray(0, 12), body.subarray(12)),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.bytes, Buffer.byteLength(sample));
  assert.equal(result.sha256, createHash("sha256").update(sample).digest("hex"));
});

test("POST rejects foreign data, incorrect media types and oversized chunked bodies", async () => {
  const unexpected = await request("/probe/echo", {
    method: "POST", headers: contentType, body: JSON.stringify({ sample, url: "https://example.test" }),
  });
  assert.equal(unexpected.status, 400);
  const nonJSON = await request("/probe/echo", { method: "POST", body: JSON.stringify({ sample }) });
  assert.equal(nonJSON.status, 415);
  const large = await request("/probe/echo", {
    method: "POST", headers: contentType, duplex: "half", body: chunks(new Uint8Array(300), new Uint8Array(300)),
  });
  assert.equal(large.status, 413);
});

test("the stream accepts only the intended durations and opens with an SSE comment", async () => {
  for (const query of ["?seconds=60", "?seconds=120&seconds=300", "?seconds="]) {
    assert.equal((await request(`/probe/stream${query}`)).status, 400);
  }
  assert.equal((await request("/probe/stream", { method: "POST" })).status, 405);
  assert.equal((await request("/external")).status, 404);

  const response = await request("/probe/stream?seconds=300");
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /^: connected [\da-f-]{36}\n\n$/);
  await reader.cancel();
});

test("SSE parser handles split Unicode and CRLF, comments, multiple data lines and events", async () => {
  const text = ": hi\r\n\r\nevent: tick\r\ndata: 你好🌙\r\ndata: 第二行\r\n\r\nevent: done\ndata: {}\n\n";
  const bytes = Buffer.from(text);
  const stream = chunks(...Array.from(bytes, (byte) => Uint8Array.of(byte)));
  const events = await Array.fromAsync(readEvents(stream));
  assert.deepEqual(events, [
    { event: "tick", data: "你好🌙\n第二行" },
    { event: "done", data: "{}" },
  ]);
  assert.deepEqual(await Array.fromAsync(readEvents(chunks(bytes))), events);
});

test("SSE limits still apply to lines and events split across chunks", async () => {
  const parts = (...items) => chunks(...items.map((item) => Buffer.from(item)));
  assert.deepEqual(await Array.fromAsync(readEvents(parts("data", ": ", "ab", "\r", "\n\r", "\n"), undefined, 8)),
    [{ event: "message", data: "ab" }]);
  await assert.rejects(Array.fromAsync(readEvents(parts("data: ", "abc", "\n\n"), undefined, 8)), /单行/);
  await assert.rejects(Array.fromAsync(readEvents(parts("data: ab\n".repeat(3), "\n"), undefined, 8)), /事件/);
});

test("SSE parser discards an incomplete frame and rejects invalid UTF-8", async () => {
  assert.deepEqual(await Array.fromAsync(readEvents(chunks(Buffer.from("data: incomplete\n")))), []);
  await assert.rejects(Array.fromAsync(readEvents(chunks(Uint8Array.of(0xff)))), TypeError);
});
