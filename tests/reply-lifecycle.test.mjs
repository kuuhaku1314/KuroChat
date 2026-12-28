import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { readEvents } from "@kuroneko/protocol/sse";
import { replyEvent } from "../apps/gateway/src/chat.ts";
import { mockProvider } from "../apps/gateway/src/provider.ts";
import { queueLimitMs, replyWatchdogMs } from "../apps/gateway/src/reply-limits.ts";

// Exercise eviction and alarm redelivery deterministically. The HTTP and
// storage integration tests in reply-resume use the real Miniflare runtime.
const hook = registerHooks({
  resolve(name, context, next) {
    if (name !== "cloudflare:workers") return next(name, context);
    const stub = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }";
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
  },
});
const { ReplyJob } = await import("../apps/gateway/src/reply-job.ts");
hook.deregister();

const lifetime = 7 * 86_400_000;
const requestId = "reply";
const request = () => new Request("https://reply.internal/" + requestId);

function fixture(phase, age = 0) {
  const writes = [], alarms = [];
  const kv = new Map();
  kv.put = kv.set;
  kv.list = ({ prefix, reverse, limit }) => {
    const entries = [...kv].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
    return (reverse ? entries.reverse() : entries).slice(0, limit);
  };
  const storage = {
    kv, setAlarm: time => alarms.push(time), deleteAll: () => kv.clear(),
    transactionSync: fn => fn(), transaction: fn => fn({ put: kv.set.bind(kv), setAlarm: storage.setAlarm }),
  };
  const DB = { prepare: () => ({ bind: (...args) => ({
    first: () => ({ models_json: '["mock"]' }), run: () => writes.push(args.slice(0, 2)),
  }) }) };
  let gate = Promise.resolve();
  const ctx = { storage, blockConcurrencyWhile: fn => gate = gate.then(fn) };
  const create = () => new ReplyJob(ctx, { DB });
  const state = { phase, requestId, deviceId: "phone", expiresAt: Date.now() + lifetime - age };
  kv.set("state", state);
  kv.set("in:00000000", JSON.stringify({ deviceId: state.deviceId, documents: [],
    request: { requestId, modelKey: "mock", messages: [], searchMode: "off" } }));
  return { kv, alarms, writes, create, job: create() };
}

async function read(response) {
  assert.equal(response.status, 200);
  return Array.fromAsync(readEvents(response.body), ({ event, data }) => ({ event, data: JSON.parse(data) }));
}

test("reconnect finalizes an evicted job once, preserving delivered images and partial text", async () => {
  for (const image of [false, true]) {
    const { kv, job, writes, alarms, create } = fixture("running");
    const first = { event: "delta", data: { text: "已完成的部分" } };
    kv.set("out:00000000", replyEvent(first));
    if (image) {
      const ready = { partIndex: 1, imageBytes: 42, webImageEdit: null };
      kv.set("out:00000001", replyEvent({ event: "image_ready", data: ready }));
      kv.set("delivered", ready);
    }
    const [one, two] = await Promise.all([job.fetch(request()), job.fetch(request())]);
    assert.equal(kv.get("state").phase, "finished");
    const result = await read(one);
    assert.deepEqual(result[0], first);
    if (image) {
      assert.deepEqual(result.at(-1), { event: "done", data: {
        finishReason: "stop", followupIncomplete: true, imageBytes: 42, webImageEdit: null,
      } });
    } else assert.equal(result.at(-1).data.code, "GENERATION_INTERRUPTED");
    assert.deepEqual(await read(two), result);
    assert.deepEqual(await read(await create().fetch(request())), result);
    assert.deepEqual(writes, [["unknown", null]]);
    assert.deepEqual(alarms, [kv.get("state").expiresAt]);
    assert.equal(kv.has("delivered") || kv.has("in:00000000"), false);
  }
});

test("stale queued replies release their hold on reconnect or alarm and expire after retention", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const alarmFirst of [true, false]) {
    const { job, kv, writes, alarms } = fixture("queued", queueLimitMs + 1);
    if (alarmFirst) await job.alarm();
    const result = await read(await job.fetch(request()));
    assert.equal(result.at(-1).data.code, "GENERATION_INTERRUPTED");
    assert.deepEqual(writes, [["completed", 0]]);
    await job.alarm();
    assert.deepEqual(alarms, [Date.now() + lifetime, Date.now() + lifetime]);
    mock.timers.tick(lifetime);
    assert.equal((await job.fetch(request())).status, 404);
    await job.alarm();
    assert.equal(kv.size, 0);
    assert.equal((await job.fetch(request())).status, 404);
  }
});

test("an overlapping alarm rearms the watchdog without dispatching or settling twice", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { job, kv, writes, alarms } = fixture("queued");
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const generate = mock.method(mockProvider, "generate", async function* () {
    started.resolve();
    await release.promise;
    yield { event: "done", data: { finishReason: "stop", usage: { inputTokens: 3, outputTokens: 2 } } };
  });
  const running = job.alarm();
  await started.promise;
  const follower = await job.fetch(request());
  try {
    assert.equal(kv.get("state").phase, "running");
    assert.equal(alarms[0], Date.now() + replyWatchdogMs);
    await job.alarm();
    assert.equal(alarms.at(-1), Date.now() + 30_000);
    assert.deepEqual(writes, []);
  } finally {
    release.resolve();
    await running;
  }
  assert.deepEqual((await read(follower)).map(e => e.event), ["start", "done"]);
  assert.equal(generate.mock.callCount(), 1);
  assert.deepEqual(writes, [["completed", 5]]);
  assert.equal(alarms.at(-1), Date.now() + lifetime);
});

test("slow followers replay the same frames without blocking the last delta before a tool pause", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { job, kv } = fixture("queued");
  const paused = Promise.withResolvers(), release = Promise.withResolvers();
  mock.method(mockProvider, "generate", async function* () {
    yield { event: "delta", data: { text: "A" } };
    yield { event: "delta", data: { text: "B" } };
    paused.resolve();
    await release.promise;
    yield { event: "done", data: { finishReason: "stop", usage: { inputTokens: 5, outputTokens: 2 } } };
  });
  const running = job.alarm();
  await paused.promise;
  const followers = await Promise.all(Array.from({ length: 6 }, () => job.fetch(request())));
  try {
    assert.equal((await job.fetch(request())).status, 429);
    await followers.pop().body.cancel();
    followers.push(await job.fetch(request()));
    assert.equal(followers.at(-1).status, 200);
    assert.ok(!kv.has("out:00000002"));
    mock.timers.tick(75);
    assert.match(kv.get("out:00000002"), /"text":"B"/);
  } finally {
    release.resolve();
    await running;
  }
  for (const follower of followers) {
    const frames = await read(follower);
    assert.deepEqual(frames.map(e => e.event), ["start", "delta", "delta", "done"]);
    assert.equal(frames.map(e => e.data.text).join(""), "AB");
  }
});
