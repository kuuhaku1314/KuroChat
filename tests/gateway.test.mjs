import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { gatewayFixture, resetDatabase } from "./gateway-fixture.mjs";
import { googleSearchTurnNote } from "@kuroneko/protocol";
import { attachmentContextUnits, defaultTextContextUnits, messageContextUnits } from "@kuroneko/protocol/context-budget";
import { maxDocumentBytes, maxDocumentTokens } from "@kuroneko/protocol/documents";
import { imageChunkBytes, imageContextUnits } from "@kuroneko/protocol/images";
import { readEvents } from "@kuroneko/protocol/sse";
import app from "../apps/gateway/src/app.ts";
import { responseBudgets } from "../apps/gateway/src/provider.ts";
import { reserveReply } from "../apps/gateway/src/chat.ts";
import { generationLimitMs, deliveryLimitMs, generationIdleMs, queueLimitMs, replyLeaseMs, replyWatchdogMs } from "../apps/gateway/src/reply-limits.ts";
import { allowPairAttempt, dailyUsage, extendChatReservation, issuePairCode, reserve, settle } from "../apps/gateway/src/repository.ts";

let platform;
const tasks = new Set();
const execution = {
  waitUntil(task) {
    tasks.add(task);
    task.then(() => tasks.delete(task), () => tasks.delete(task));
  },
  passThroughOnException() {},
};

before(async () => {
  platform = await gatewayFixture();
});

beforeEach(async () => {
  await Promise.all([...tasks]);
  await resetDatabase(platform.env.DB);
});

after(async () => {
  await Promise.all([...tasks]);
  await platform?.dispose();
});

test("pairing shares an IPv6 prefix budget and discards stale windows", async () => {
  const { DB } = platform.env;
  const start = 60_000 * 10;
  for (let n = 1; n <= 8; n++) assert.equal(await allowPairAttempt(DB, "2001:db8:3::" + n, start), 0);
  assert.equal(await allowPairAttempt(DB, "2001:0db8:3:0:1::9", start + 2_000), 58);
  assert.equal(await allowPairAttempt(DB, "2001:db8:3:1::1", start), 0);
  assert.equal(await allowPairAttempt(DB, "2001:db8:3::1", start + 120_000), 0);
  assert.equal(await DB.prepare("SELECT COUNT(*) AS total FROM pair_attempts").first("total"), 1);
});

function call(path, { body, raw, method, token, headers, globalUnits, bindings } = {}) {
  const { DB, GLOBAL_DAILY_UNITS } = platform.env;
  const env = { DB, GLOBAL_DAILY_UNITS, ...bindings };
  if (globalUnits !== undefined) env.GLOBAL_DAILY_UNITS = String(globalUnits);
  return app.request(path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  }, env, execution);
}

async function pair(label = "测试手机", models) {
  const { code } = await issuePairCode(platform.env.DB, label, Date.now(), models);
  const response = await call("/v1/pair", { body: { code } });
  assert.equal(response.status, 201);
  return response.json();
}

test("titles can use a different authorized service without exposing chat models or duplicating charges", async ({ mock }) => {
  const { token } = await pair("Shared title", ["openai", "gemini"]);
  const geminiOnly = await pair("Gemini title only", ["gemini"]);
  const bindings = { OPENAI_API_KEY: "fixture-openai", GEMINI_API_KEY: "fixture-gemini", OPENAI_ENABLED: "true", GEMINI_ENABLED: "true" };
  const calls = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    calls.push({ url, data });
    if (url.includes("generativelanguage.googleapis.com")) {
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"title":"读书计划"}' }] } }],
        usageMetadata: { promptTokenCount: 80, totalTokenCount: 86 } });
    }
    return Response.json({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: '{"title":"读书计划"}' }] }],
      usage: { input_tokens: 50, output_tokens: 6 } });
  });
  const send = (credential, modelKey, mode, conversationId = crypto.randomUUID()) =>
    call("/v1/chat/title", { token: credential, bindings: { ...bindings, TITLE_PROVIDER: mode },
      body: { modelKey, conversationId, question: "帮我制订读书计划" } });
  const key = "gemini-3-1-flash-lite";
  assert.equal((await send(geminiOnly.token, key, "openai")).status, 403);
  assert.equal((await send(geminiOnly.token, "openai", "gemini")).status, 403);
  assert.equal((await send(token, key, "off")).status, 403);
  assert.equal(calls.length, 0);
  const id = crypto.randomUUID();
  assert.deepEqual(await (await send(token, key, "openai", id)).json(), { title: "读书计划" });
  assert.equal((await send(token, key, "openai", id)).status, 409);
  assert.deepEqual(await (await send(token, "openai", "gemini")).json(), { title: "读书计划" });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].data.model, "gpt-6-luna");
  assert.match(calls[1].url, /gemini-3\.1-flash-lite:generateContent$/);
});

const privateClientHeaders = {
  "CF-Connecting-IP": "192.0.2.45",
  "CF-Connecting-IPv6": "2001:db8::45",
  "X-Forwarded-For": "192.0.2.45",
  "X-Real-IP": "192.0.2.45",
  "True-Client-IP": "192.0.2.45",
  "CF-IPCountry": "ZZ",
  "CF-IPCity": "fixture-city",
  "CF-Timezone": "Etc/UTC",
  Forwarded: "for=192.0.2.45",
  "CF-Ray": "client-ray-fixture",
  Cookie: "private=client-fixture",
  "User-Agent": "client-fixture",
  Origin: "https://localhost",
};

test("a device can change its own display name without changing its identity or another device", async () => {
  const owner = await pair("家庭设备 1");
  const other = await pair("家庭设备 2");
  const rename = (body, token = owner.token) => call("/v1/device/name", { body, token });
  const config = async (token) => (await (await call("/v1/config", { token })).json()).device;
  assert.equal((await rename({ label: "访客" }, "unknown")).status, 401);
  for (const body of [{ label: " " }, { label: "行\n分隔" }, { label: "猫".repeat(49) }, { label: "别的设备", id: other.deviceId }]) {
    assert.equal((await rename(body)).status, 400);
  }
  const response = await rename({ label: "  妈妈 🐈  " });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { label: "妈妈 🐈" });
  assert.deepEqual(await config(owner.token), { id: owner.deviceId, label: "妈妈 🐈" });
  assert.deepEqual(await config(other.token), { id: other.deviceId, label: "家庭设备 2" });
  assert.equal((await call("/v1/usage", { token: owner.token })).status, 200);
});

async function seedMediaUsage(deviceId, count, kind) {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  await platform.env.DB.prepare(`
    WITH RECURSIVE quota_samples(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM quota_samples WHERE n < ?)
    INSERT INTO requests (device_id, request_id, model_key, status, day_utc, reserved_units,
                          actual_units, lease_expires_at, created_at, kind, image_day_utc, is_voice)
    SELECT ?, 'quota-fixture-' || n, 'openai', 'completed', ?, 1, 0, 0, ?, ?, ?, ? FROM quota_samples
  `).bind(count, deviceId, day, now, kind === "image" ? "image" : "chat",
    kind === "image" ? day : null, Number(kind === "voice")).run();
}

function question(text = "你好，Kuroneko 🌙") {
  return {
    requestId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    modelKey: "mock",
    messages: [{ role: "user", parts: [{ type: "text", text }] }],
  };
}

async function readChat(response) {
  const chunks = await Array.fromAsync(readEvents(response.body));
  return chunks.map(({ event, data }) => ({ event, data: JSON.parse(data) }));
}

const imageBindings = { OPENAI_ENABLED: "true", OPENAI_IMAGE_ENABLED: "true", OPENAI_API_KEY: "image-fixture-key" };
const imagePath = "/v1/images/generate";
const imagePrompt = "薄荷色背景，黑猫蜷在弯月上。";
const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 4, 0, 4, 0, 1, 1, 0x11, 0, 0xff, 0xd9]);
const imageBody = () => ({ requestId: crypto.randomUUID(), prompt: imagePrompt });

test("image generation requires device access and opt-in, returns JPEG and enforces per-device quota", async ({ mock }) => {
  const { token, deviceId } = await pair("生图设备", ["openai"]);
  const { token: mockOnly } = await pair("普通设备");
  let upstreamCalls = 0;
  mock.method(globalThis, "fetch", async (url, init) => {
    upstreamCalls++;
    assert.equal(url, "https://api.openai.com/v1/images/generations");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), {
      model: "gpt-image-2.6-flare", prompt: imagePrompt, n: 1, size: "1024x1024",
      quality: "low", output_format: "jpeg", output_compression: 85, complexity: "low",
    });
    return Response.json({ data: [{ b64_json: sampleJpeg.toString("base64") }] });
  });
  const body = imageBody();
  const post = (request = imageBody()) => call(imagePath, { body: request, token, bindings: imageBindings });
  const disabled = { ...imageBindings, OPENAI_IMAGE_ENABLED: "false" };
  const config = async (bindings) => (await (await call("/v1/config", { token, bindings })).json()).models[0];
  assert.equal((await config(disabled)).imageGeneration, false);
  assert.equal((await config(imageBindings)).imageGeneration, true);
  assert.equal((await call(imagePath, { body, bindings: imageBindings })).status, 401);
  assert.equal((await call(imagePath, { body, token: mockOnly, bindings: imageBindings })).status, 403);
  assert.equal((await call(imagePath, { body, token, bindings: disabled })).status, 403);
  assert.equal((await post({ ...body, messages: [] })).status, 400);
  assert.equal((await post({ ...body, prompt: "字".repeat(2001) })).status, 400);
  assert.equal(upstreamCalls, 0);

  const result = await post({ ...body, prompt: " " + imagePrompt + " " });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("Content-Type"), "image/jpeg");
  assert.match(result.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), sampleJpeg);
  assert.equal((await post(body)).status, 409);
  await seedMediaUsage(deviceId, 98, "image");
  assert.equal((await post()).status, 200);
  const limited = await post();
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, "DAILY_IMAGE_QUOTA");
  assert.equal(upstreamCalls, 2);
  const usage = await (await call("/v1/usage", { token })).json();
  assert.deepEqual([usage.requestCount, usage.imageRequestCount, usage.dailyImages, usage.usedUnits, usage.pendingUnits], [100, 100, 100, 0, 0]);
});

test("image generation shares the active request lease and counts rejected upstream images toward the global cap", async ({ mock }) => {
  const devices = await Promise.all(Array.from({ length: 4 }, (_, index) => pair(`生图设备 ${index}`, ["openai"])));
  const generate = (token) => call(imagePath, { body: imageBody(), token, bindings: imageBindings });
  let releaseFirst;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  let upstreamStarted;
  const started = new Promise((resolve) => { upstreamStarted = resolve; });
  let upstreamCalls = 0;
  mock.method(globalThis, "fetch", async () => {
    if (++upstreamCalls === 1) {
      upstreamStarted();
      await first;
      return Response.json({ data: [{ b64_json: "not a JPEG" }] });
    }
    return Response.json({ data: [{ b64_json: sampleJpeg.toString("base64") }] });
  });
  const { token } = devices[0];
  const invalidImage = generate(token);
  await started;
  try {
    const busy = await generate(token);
    assert.equal(busy.status, 409);
    assert.equal((await busy.json()).code, "GENERATION_IN_PROGRESS");
  } finally {
    releaseFirst();
  }
  const rejected = await invalidImage;
  assert.equal(rejected.status, 502);
  assert.equal((await rejected.json()).code, "IMAGE_INVALID_RESULT");

  for (const device of devices.slice(0, 3)) await seedMediaUsage(device.deviceId, 99, "image");
  assert.equal((await generate(devices[3].token)).status, 200);
  assert.equal((await generate(devices[3].token)).status, 200);
  assert.equal((await generate(devices[3].token)).status, 429);
  assert.equal(upstreamCalls, 3);
});

test("Luna calls the image tool for a completed request, streams JPEG chunks and shares quota with the direct route", async ({ mock }) => {
  const { token, deviceId } = await pair("聊天生图设备", ["openai"]);
  const textOnly = "请润色提示词「画一只黑猫」，先别出图。";
  const generate = "按刚才的风格画一只黑猫。";
  const ambiguous = "画两张。";
  const jpeg = Buffer.concat([sampleJpeg.subarray(0, -2), Buffer.alloc(imageChunkBytes, 1), sampleJpeg.subarray(-2)]);
  const toolCall = { type: "function_call", name: "generate_image", status: "completed", arguments: JSON.stringify({ prompt: imagePrompt }) };
  let imageCalls = 0;
  mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === "https://api.openai.com/v1/images/generations") {
      assert.equal(body.prompt, imagePrompt);
      imageCalls++;
      return Response.json({ data: [{ b64_json: jpeg.toString("base64") }] });
    }
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(body.tools[0].name, "generate_image");
    assert.equal(body.tools[0].strict, true);
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.input[0].role, "developer");
    assert.match(body.input[0].content, /Keep any exact wording to render/);
    assert.notEqual(body.input[1].content[0].text, "");
    const latest = body.input.at(-1).content[0].text;
    if (latest === generate) assert.match(body.input[1].content[0].text, /薄荷色/);
    const events = latest === textOnly ? [{ type: "response.output_text.delta", delta: "润色后的文字提示词。" }] : [];
    const output = latest === textOnly ? [] : latest === ambiguous ? [toolCall, toolCall] : [toolCall];
    events.push({ type: "response.completed", response: { output, usage: { input_tokens: 32, output_tokens: 12 } } });
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  });

  const post = (text, imageMode = "auto") => call("/v1/chat/stream", {
    token, bindings: imageBindings,
    body: {
      ...question(text), modelKey: "openai", imageMode, messages: [
        { role: "user", parts: [{ type: "text", text: "画面用薄荷色背景。" }] },
        { role: "assistant", parts: [{ type: "text", text: "好的。" }] },
        { role: "user", parts: [{ type: "text", text }] },
      ],
    },
  }).then(readChat);
  const usage = () => call("/v1/usage", { token }).then((response) => response.json());
  assert.equal((await post(textOnly)).find(({ event }) => event === "delta").data.text, "润色后的文字提示词。");
  assert.equal((await post(ambiguous)).at(-1).data.code, "IMAGE_TOOL_INVALID");
  assert.equal((await usage()).imageRequestCount, 0);
  assert.equal(imageCalls, 0);

  const events = await post(generate);
  assert.ok(events.some(({ event, data }) => event === "status" && data.phase === "image"));
  assert.equal(events.find(({ event, data }) => event === "status" && data.phase === "image").data.webImageEdit, null);
  assert.equal(events.at(-1).data.webImageEdit, null);
  const payloads = events.filter(({ event }) => event === "image").map(({ data }) => data);
  assert.deepEqual(payloads.map(({ index }) => index), [0, 1]);
  assert.deepEqual(Buffer.concat(payloads.map(({ base64 }) => Buffer.from(base64, "base64"))), jpeg);
  assert.equal(events.at(-1).data.imageBytes, jpeg.length);
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 32, outputTokens: 12 });
  assert.doesNotMatch(JSON.stringify(events), new RegExp(imagePrompt));
  const afterFirstImage = await usage();
  assert.equal(afterFirstImage.imageRequestCount, 1);
  assert.equal(afterFirstImage.requestCount, 3);

  assert.equal((await post(generate, "retry")).at(-1).data.imageBytes, jpeg.length);
  assert.equal((await call(imagePath, { body: imageBody(), token, bindings: imageBindings })).status, 200);
  await seedMediaUsage(deviceId, 97, "image");
  assert.equal((await post(generate)).at(-1).data.code, "DAILY_IMAGE_QUOTA");
  assert.equal((await call(imagePath, { body: imageBody(), token, bindings: imageBindings })).status, 429);
  assert.equal((await usage()).imageRequestCount, 100);
  assert.equal(imageCalls, 3);
});

test("voice is device-scoped, validates audio before dispatch, returns text and WAV, and enforces shared voice quota", async ({ mock }) => {
  const { token, deviceId } = await pair("语音测试设备", ["openai"]);
  const { token: mockOnly } = await pair("语音未启用设备");
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "audio-fixture-key", OPENAI_VOICE_ENABLED: "true",
    GEMINI_ENABLED: "true", GEMINI_API_KEY: "gemini-fixture" };
  const wav = Buffer.alloc(44 + 8000);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  const pcm = Buffer.from([0x10, 0, 0xf0, 0xff]);
  const script = "第一步，打开 KuroChat。\n第二步，检查 API token 是否有效。";
  let upstreamCalls = 0;
  mock.method(globalThis, "fetch", async (url, init) => {
    upstreamCalls++;
    if (url === "https://api.openai.com/v1/audio/transcriptions") {
      assert.deepEqual(init.headers, { Authorization: `Bearer ${bindings.OPENAI_API_KEY}` });
      assert.equal(init.body.get("model"), "gpt-transcribe");
      const recording = init.body.get("file");
      assert.equal(recording.name, "recording.wav");
      assert.deepEqual(Buffer.from(await recording.arrayBuffer()), wav);
      return Response.json({ text: "月球是地球唯一的天然卫星。" });
    }
    assert.equal(String(url), "https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini");
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)),
      { authorization: `Bearer ${bindings.OPENAI_API_KEY}`, upgrade: "websocket" });
    const socket = new EventTarget();
    const emit = event => queueMicrotask(() => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) })));
    socket.readyState = 1;
    socket.accept = () => {};
    socket.close = () => { socket.readyState = 3; };
    socket.send = data => {
      const event = JSON.parse(data);
      if (event.type === "session.update") {
        assert.equal(event.session.audio.output.voice, "alloy");
        assert.equal(event.session.audio.output.speed, 1.15);
        emit({ type: "session.updated" });
      } else {
        assert.equal(event.type, "response.create");
        assert.ok(JSON.stringify(event.response.input).includes(JSON.stringify(script).slice(1, -1)));
        emit({ type: "response.output_audio.delta", delta: pcm.toString("base64") });
        emit({ type: "response.output_audio_transcript.done", transcript: script });
        emit({ type: "response.done", response: { status: "completed" } });
      }
    };
    return { status: 101, webSocket: socket };
  });
  const transcribe = (id, raw = wav, device = token, flags = bindings) => call("/v1/audio/transcribe?id=" + id, {
    token: device, raw, headers: { ...privateClientHeaders, "Content-Type": "audio/wav" }, bindings: flags,
  });
  const speech = (voice = "alloy", flags = bindings) => call("/v1/audio/speech", {
    token, bindings: flags, headers: privateClientHeaders, body: { requestId: crypto.randomUUID(), text: script, voice },
  });
  assert.equal((await transcribe(crypto.randomUUID(), wav, mockOnly)).status, 403);
  assert.equal((await transcribe(crypto.randomUUID(), Buffer.alloc(100))).status, 400);
  assert.equal((await speech("not-a-voice")).status, 400);
  assert.equal((await speech("alloy", { ...bindings, OPENAI_VOICE_ENABLED: "false" })).status, 403);
  assert.equal(upstreamCalls, 0);
  const id = crypto.randomUUID();
  const transcript = await transcribe(id);
  assert.deepEqual(await transcript.json(), { text: "月球是地球唯一的天然卫星。" });
  assert.equal((await transcribe(id)).status, 409);
  const audio = await speech();
  assert.equal(audio.headers.get("Content-Type"), "audio/wav");
  const bytes = Buffer.from(await audio.arrayBuffer());
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.readUInt32LE(24), 24000);
  assert.deepEqual(bytes.subarray(44), pcm);
  await seedMediaUsage(deviceId, 97, "voice");
  assert.equal((await speech()).status, 200);
  const rejected = await transcribe(crypto.randomUUID());
  assert.equal(rejected.status, 429);
  assert.equal((await rejected.json()).code, "DAILY_VOICE_QUOTA");
  const usage = await (await call("/v1/usage", { token })).json();
  assert.deepEqual([usage.requestCount, usage.voiceRequestCount, usage.dailyVoice, usage.usedUnits], [100, 100, 100, 0]);
  assert.equal(upstreamCalls, 3);

  const { token: geminiOnly } = await pair("Gemini 语音输入", ["gemini"]);
  const { token: both } = await pair("语音与双模型", ["openai", "gemini"]);
  const config = async (device, flags = bindings) => (await (await call("/v1/config", { token: device, bindings: flags })).json()).models;
  const gemini = (models) => models.find(model => model.key.startsWith("gemini-"));
  assert.ok(!gemini(await config(geminiOnly)).voice);
  assert.equal((await transcribe(crypto.randomUUID(), wav, geminiOnly)).status, 403);
  assert.equal(gemini(await config(both)).voice, true);
  const dictation = await transcribe(crypto.randomUUID(), wav, both);
  assert.equal(dictation.status, 200);
  assert.deepEqual(await dictation.json(), { text: "月球是地球唯一的天然卫星。" });
  const denied = await call("/v1/audio/speech", { token: geminiOnly, bindings,
    body: { requestId: crypto.randomUUID(), text: script, voice: "alloy" } });
  assert.equal(denied.status, 403);
  assert.equal((await (await call("/v1/usage", { token: both })).json()).voiceRequestCount, 1);
  const catalog = (openaiVoice, geminiVoice) => ({ ...bindings, MODEL_CATALOG: JSON.stringify({ models: [
    { provider: "openai", key: "openai", id: "gpt-6-luna", label: "OpenAI", capabilities: { voice: openaiVoice } },
    { provider: "gemini", key: "gemini-4-neon", id: "gemini-4-neon", label: "Gemini", capabilities: { voice: geminiVoice } },
  ] }) });
  assert.equal(gemini(await config(both, catalog(true, false))).voice, false);
  const restricted = catalog(false, true);
  assert.ok(!gemini(await config(both, restricted)).voice);
  assert.equal((await transcribe(crypto.randomUUID(), wav, both, restricted)).status, 403);
  const sharedAudio = { ...bindings, OPENAI_ENABLED: "false", OPENAI_VOICE_ENABLED: "false", VOICE_PROVIDER: "openai" };
  const sharedModels = await config(both, sharedAudio);
  assert.ok(sharedModels.length && sharedModels.every(model => model.key.startsWith("gemini-") && model.voice));
  assert.equal((await transcribe(crypto.randomUUID(), wav, both, sharedAudio)).status, 200);
  assert.equal((await transcribe(crypto.randomUUID(), wav, geminiOnly, sharedAudio)).status, 403);
  assert.equal((await transcribe(crypto.randomUUID(), wav, both, { ...bindings, VOICE_PROVIDER: "off" })).status, 403);
  assert.ok(!gemini(await config(both, { ...sharedAudio, OPENAI_API_KEY: "" })).voice);
  assert.equal(upstreamCalls, 5);

  const mixed = { ...bindings, VOICE_PROVIDER: "off", TRANSCRIPTION_PROVIDER: "openai", SPEECH_PROVIDER: "gemini" };
  const speakAs = (device, voice, flags, model) => call("/v1/audio/speech" + (model ? "?modelKey=" + model : ""), {
    token: device, bindings: flags, body: { requestId: crypto.randomUUID(), text: script, voice },
  });
  const split = gemini(await config(both, mixed));
  assert.deepEqual([split.transcriptionProvider, split.speechProvider, split.voice], ["openai", "gemini", false]);
  assert.equal((await speakAs(both, "alloy", mixed)).status, 400);
  assert.equal((await speakAs(both, "Kore", { ...mixed, SPEECH_PROVIDER: "off" })).status, 403);
  assert.equal((await transcribe(crypto.randomUUID(), wav, both, { ...mixed, TRANSCRIPTION_PROVIDER: "off" })).status, 403);
  assert.equal((await transcribe(crypto.randomUUID(), wav, geminiOnly, mixed)).status, 403);
  assert.equal((await speakAs(token, "Kore", mixed)).status, 403);
  assert.equal(upstreamCalls, 5);
  const speechOnly = gemini(await config(geminiOnly, mixed));
  assert.deepEqual([speechOnly.transcriptionProvider, speechOnly.speechProvider, speechOnly.voice], [undefined, "gemini", false]);
  const inputOnly = gemini(await config(both, { ...mixed, SPEECH_PROVIDER: "off" }));
  assert.deepEqual([inputOnly.transcriptionProvider, inputOnly.speechProvider, inputOnly.voice], ["openai", undefined, false]);
  const modelGuards = { ...mixed, MODEL_CATALOG: { models: [
    { provider: "openai", key: "openai", id: "gpt-6-luna", label: "OpenAI" },
    { provider: "gemini", key: "gemini-4-neon", id: "gemini-4-neon", label: "Gemini", capabilities: { speech: false } },
  ] } };
  const guarded = gemini(await config(both, modelGuards));
  assert.equal(guarded.transcriptionProvider, "openai");
  assert.equal(guarded.speechProvider, undefined);
  assert.equal((await speakAs(both, "Kore", modelGuards, "gemini-4-neon")).status, 403);
  assert.equal((await speakAs(both, "Kore", modelGuards, "gemini-unknown")).status, 403);
  assert.equal((await transcribe(crypto.randomUUID(), wav, both, mixed)).status, 200);
  let googleCalls = 0;
  const speechWav = Buffer.from(wav);
  speechWav.writeUInt32LE(24000, 24);
  speechWav.writeUInt32LE(48000, 28);
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.headers["x-goog-api-key"], bindings.GEMINI_API_KEY);
    googleCalls++;
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions");
    const body = JSON.parse(init.body);
    if (body.model === "gemini-3.5-transcribe") {
      assert.deepEqual(body.input, [{ type: "audio", mime_type: "audio/wav", data: wav.toString("base64") }]);
      return Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "语音输入" }] }] });
    }
    assert.equal(body.generation_config.speech_config[0].voice, "Kore");
    return Response.json({ status: "completed", steps: [{ type: "model_output", content: [
      { type: "audio", mime_type: "audio/wav", data: speechWav.toString("base64") },
    ] }] });
  });
  const googleRecording = await speakAs(geminiOnly, "Kore", mixed);
  assert.equal(googleRecording.status, 200);
  assert.equal(googleRecording.headers.get("Content-Type"), "audio/wav");
  assert.deepEqual(Buffer.from(await googleRecording.arrayBuffer()), speechWav);
  const googleInput = await transcribe(crypto.randomUUID(), wav, geminiOnly, { ...mixed, TRANSCRIPTION_PROVIDER: "gemini" });
  assert.deepEqual(await googleInput.json(), { text: "语音输入" });
  assert.equal(googleCalls, 2);
  assert.equal((await (await call("/v1/usage", { token: geminiOnly })).json()).voiceRequestCount, 2);
});

test("a later message can edit its preceding image and uses the same image quota", async ({ mock }) => {
  const { token } = await pair("图片编辑", ["openai"]);
  const bindings = { ...imageBindings, OPENAI_VISION: "true" };
  const data = sampleJpeg.toString("base64");
  // An OpenAI-generated photo can have a large APP11 segment before its dimensions.
  const metadata = Buffer.alloc(24 * 1024 + 4);
  metadata.set([0xff, 0xeb]);
  metadata.writeUInt16BE(metadata.length - 2, 2);
  const generated = Buffer.concat([sampleJpeg.subarray(0, 2), metadata, sampleJpeg.subarray(2)]).toString("base64");
  const expectedSources = [data, generated];
  const seen = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(url);
    if (url.endsWith("/v1/responses")) {
      assert.ok(body.tools.some(({ name }) => name === "edit_image"));
      return new Response("data: " + JSON.stringify({
        type: "response.completed", response: {
          usage: { input_tokens: 30, output_tokens: 12 },
          output: [{ type: "function_call", name: "edit_image", arguments: '{"prompt":"只把背景换成白色"}' }],
        },
      }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    assert.deepEqual(body.images, [{ image_url: "data:image/jpeg;base64," + expectedSources.shift() }]);
    return Response.json({ data: [{ b64_json: data }] });
  });
  const messages = [
    { role: "user", parts: [{ type: "text", text: "先看看这张图" }, { type: "inlineImage", mimeType: "image/jpeg", data }] },
    { role: "assistant", parts: [{ type: "text", text: "看到了" }] },
    { role: "user", parts: [{ type: "text", text: "把上图背景换成白色" }] },
  ];
  const body = { requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), modelKey: "openai", imageMode: "auto", editSource: 0, messages };
  const config = async (suffix) => (await (await call("/v1/config" + suffix, { token, bindings })).json()).models;
  assert.equal((await config("")).find(({ key }) => key === "openai").imageEditing, undefined);
  assert.equal((await config("?artifacts=1")).find(({ key }) => key === "openai").imageEditing, true);
  const precedingGeneratedImage = {
    ...body, requestId: crypto.randomUUID(),
    editSource: { type: "inlineImage", mimeType: "image/jpeg", data: generated },
    messages: [
      { role: "user", parts: [{ type: "text", text: "画一只猫" }] },
      { role: "assistant", parts: [{ type: "text", text: "已生成图片。" }] },
      messages[2],
    ],
  };
  for (const payload of [body, precedingGeneratedImage]) {
    const response = await call("/v1/chat/stream", { token, body: payload, bindings });
    assert.equal(response.status, 200, response.status !== 200 ? await response.clone().text() : undefined);
    const events = await Array.fromAsync(readEvents(response.body));
    assert.equal(JSON.parse(events.at(-1).data).imageBytes, sampleJpeg.length);
  }
  assert.deepEqual(seen, [
    "https://api.openai.com/v1/responses", "https://api.openai.com/v1/images/edits",
    "https://api.openai.com/v1/responses", "https://api.openai.com/v1/images/edits",
  ]);
  assert.equal((await (await call("/v1/usage", { token })).json()).imageRequestCount, 2);
});

test("editing a numbered web result charges one image and preserves the selected source", async ({ mock }) => {
  const { token, deviceId } = await pair("网页修图", ["openai"]);
  const data = sampleJpeg.toString("base64");
  const images = [1, 2].map((n) => ({ imageUrl: `https://images.example.org/original-${n}.jpg`,
    thumbnailUrl: `https://images.example.org/thumb-${n}.jpg`, sourceUrl: `https://pages.example.org/${n}`, caption: "Picture " + n }));
  const bindings = { ...imageBindings, OPENAI_VISION: "true", WEB_SEARCH_PROVIDER: "off" };
  const sources = [];
  const unexpectedUrls = [];
  let tool, rejectEdit = false;
  const turns = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === "https://api.openai.com/v1/responses") {
      turns.push(body);
      const output = tool ? [{ type: "function_call", name: tool.name, status: "completed", arguments: JSON.stringify(tool.args) }] : [];
      return new Response("data: " + JSON.stringify({ type: "response.completed",
        response: { output, usage: { input_tokens: 24, output_tokens: 8 } } }) + "\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    }
    if (url !== "https://api.openai.com/v1/images/edits") {
      unexpectedUrls.push(String(url));
      throw new Error("Unexpected image request");
    }
    assert.equal(init.method, "POST");
    sources.push(body.images);
    return rejectEdit ? new Response(null, { status: 400 }) : Response.json({ data: [{ b64_json: data }] });
  });
  const localSource = { type: "inlineImage", mimeType: "image/jpeg", data };
  const run = async (args = {}, config = {}) => {
    const response = await call("/v1/chat/stream", { token, bindings: { ...bindings, ...config }, body: {
      ...question("把图调成暖色"), modelKey: "openai", imageMode: "auto", webImageReferences: images, ...args,
    } });
    assert.equal(response.status, 200);
    return readChat(response);
  };
  const used = async () => (await (await call("/v1/usage", { token, bindings })).json()).imageRequestCount;
  const showsTool = (name) => turns.at(-1).tools.some((entry) => entry.name === name);
  const webTool = (n) => ({ name: "edit_web_image", args: { image_number: n, prompt: "Use warmer colors." } });

  tool = webTool(2);
  const edited = await run({ editSource: localSource });
  assert.ok(showsTool("edit_web_image") && showsTool("edit_image"));
  assert.ok(edited.some(({ event, data }) => event === "status" && data.phase === "image"));
  const recipe = { image: images[1], prompt: tool.args.prompt };
  assert.deepEqual(edited.find(({ event, data }) => event === "status" && data.phase === "reading_web_images").data.webImageEdit, recipe);
  assert.deepEqual(edited.at(-1).data.webImageEdit, recipe);
  assert.equal(edited.at(-1).data.imageBytes, sampleJpeg.length);
  assert.deepEqual(sources, [[{ image_url: images[1].imageUrl }]]);

  tool = { name: "edit_image", args: { prompt: "Use warmer colors." } };
  const localEdit = await run({ editSource: localSource });
  assert.equal(localEdit.at(-1).data.webImageEdit, null);
  assert.deepEqual(sources.at(-1), [{ image_url: "data:image/jpeg;base64," + data }]);
  assert.equal(await used(), 2);

  const catalogue = (capabilities) => ({ MODEL_CATALOG: { models: [{ provider: "openai", key: "openai",
    id: "gpt-6-luna", label: "Luna", capabilities }] } });
  tool = webTool(1);
  const editOnly = await run({}, catalogue({ vision: false, webImageReading: false }));
  assert.equal(editOnly.at(-1).event, "done");
  assert.ok(showsTool("edit_web_image") && !showsTool("inspect_web_images"));
  assert.ok(JSON.stringify(turns.at(-1).input).includes("Picture 1"));
  assert.deepEqual(sources.at(-1), [{ image_url: images[0].imageUrl }]);

  tool = webTool(3);
  assert.equal((await run({ editSource: localSource })).at(-1).event, "error");
  assert.equal(sources.length, 3);
  assert.equal(await used(), 3);
  tool = undefined;
  for (const [args, config] of [[{}, catalogue({ imageEditing: false })],
    [{ imageMode: undefined }, {}], [{ webImageReferences: undefined }, {}],
    [{ messages: question("x".repeat(defaultTextContextUnits - messageContextUnits)).messages }, {}]]) {
    assert.equal((await run(args, config)).at(-1).event, "done");
    assert.equal(showsTool("edit_web_image"), false);
  }

  tool = webTool(2);
  rejectEdit = true;
  const unavailable = await run({ editSource: localSource });
  assert.equal(unavailable.at(-1).event, "error");
  assert.deepEqual(unavailable.find(({ event, data }) => event === "status" && data.phase === "reading_web_images").data.webImageEdit, recipe);
  assert.ok(!unavailable.some(({ event, data }) => event === "status" && data.phase === "image"));
  assert.deepEqual(sources.at(-1), [{ image_url: images[1].imageUrl }]);
  assert.equal(sources.length, 4);
  assert.equal(await used(), 4);
  await seedMediaUsage(deviceId, 96, "image");
  assert.equal((await run()).at(-1).data.code, "DAILY_IMAGE_QUOTA");
  assert.equal(sources.length, 4);
  assert.deepEqual(unexpectedUrls, []);
});

test("retrying a saved web edit calls only Images Edit with the original URL and exact brief", async ({ mock }) => {
  const { token, deviceId } = await pair("重做网页修图", ["openai"]);
  const recipe = {
    image: { imageUrl: "https://images.example.org/cats.jpg", sourceUrl: "https://pages.example.org/gallery",
      thumbnailUrl: "https://images.example.org/cats-small.jpg", caption: "猫" },
    prompt: "只更改右边猫的表情，保留沙发和遥控器。",
  };
  const bindings = { ...imageBindings, OPENAI_VISION: "true" };
  const config = async (suffix, options = bindings) => (await (await call("/v1/config" + suffix, { token, bindings: options })).json())
    .models.find(({ key }) => key === "openai");
  assert.equal((await config("?artifacts=1")).webImageEditRetry, true);
  assert.equal((await config("")).webImageEditRetry, undefined);
  const noVision = { ...bindings, OPENAI_VISION: "false" };
  assert.equal((await config("?artifacts=1", noVision)).webImageEditRetry, true);
  assert.equal((await config("?artifacts=1", noVision)).webImageReading, undefined);

  const calls = [];
  let expired = false;
  mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(url);
    assert.equal(url, "https://api.openai.com/v1/images/edits");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.images, [{ image_url: recipe.image.imageUrl }]);
    assert.equal(body.prompt, recipe.prompt);
    return expired ? Response.json({ error: { code: "invalid_image_url" } }, { status: 400 })
      : Response.json({ data: [{ b64_json: sampleJpeg.toString("base64") }] });
  });
  const request = () => ({ ...question("照原来的要求再来一版"), modelKey: "openai", imageMode: "retry", webImageEditRetry: recipe });
  const post = (body, options = bindings) => call("/v1/chat/stream", { body, token, bindings: options, globalUnits: 1 });
  const first = request();
  const response = await post(first, noVision);
  assert.equal(response.status, 200);
  const completed = await readChat(response);
  const status = completed.find(({ event }) => event === "status");
  assert.deepEqual(status.data, { phase: "reading_web_images", webImageEdit: recipe });
  assert.deepEqual(completed.at(-1).data.webImageEdit, recipe);
  assert.deepEqual(completed.at(-1).data.usage, { inputTokens: 0, outputTokens: 0 });
  assert.equal(completed.at(-1).data.imageBytes, sampleJpeg.length);
  assert.equal((await post(first)).status, 409);

  expired = true;
  const failed = await readChat(await post(request()));
  assert.equal(failed.at(-1).data.code, "WEB_IMAGE_UNAVAILABLE");
  assert.deepEqual(failed.find(({ data }) => data.webImageEdit).data.webImageEdit, recipe);
  assert.equal(failed.some(({ event }) => event === "image"), false);
  const usage = await (await call("/v1/usage", { token })).json();
  assert.equal(usage.usedUnits, 0);
  assert.equal(usage.requestCount, 2);
  assert.equal(usage.imageRequestCount, 2);
  await seedMediaUsage(deviceId, 98, "image");
  assert.equal((await readChat(await post(request()))).at(-1).data.code, "DAILY_IMAGE_QUOTA");
  assert.deepEqual(calls, Array(2).fill("https://api.openai.com/v1/images/edits"));
});

test("OpenAI output files survive sandbox deletion and can be reused in the originating chat", async ({ mock }) => {
  const { token, deviceId } = await pair("导出设备", ["openai"]);
  const { token: other } = await pair("另一台设备", ["openai"]);
  const bucket = platform.env.ARTIFACTS;
  const bindings = { ARTIFACTS: bucket, OPENAI_FILE_OUTPUT_ENABLED: "true", OPENAI_ENABLED: "true", OPENAI_API_KEY: "artifact-fixture-key" };
  const conversationId = crypto.randomUUID();
  const bytes = new TextEncoder().encode("# 黑猫资料\n\n名字：墨墨\n");
  const fetched = [];
  let nextUsesSource = false;
  let stageCount = 0;
  let sandboxDeleted = 0;
  let failProcessing = false;
  let exportFile = true;
  let reportExecution = true;
  let stalled;
  mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/v1/containers")) {
      assert.equal(init.method, "POST");
      const body = JSON.parse(init.body);
      assert.equal(body.memory_limit, "1g");
      assert.deepEqual(body.network_policy, { type: "disabled" });
      assert.deepEqual(body.expires_after, { anchor: "last_active_at", minutes: 5 });
      assert.deepEqual(body.file_ids, nextUsesSource ? ["file-reused"] : []);
      return Response.json({ id: "cntr_fixture" });
    }
    if (url.endsWith("/v1/containers/cntr_fixture") && init.method === "DELETE") {
      sandboxDeleted++;
      return Response.json({ id: "cntr_fixture", deleted: true });
    }
    if (url.endsWith("/files/cfile_result")) {
      assert.equal(init.method, "GET");
      return Response.json({ container_id: "cntr_fixture", id: "cfile_result", source: "assistant", bytes: null });
    }
    if (url.endsWith("/files/cfile_result/content")) {
      fetched.push(url);
      return new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (url.endsWith("/files/file-reused") && init.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/v1/files")) {
      stageCount++;
      const form = await new Response(init.body, { headers: init.headers }).formData();
      assert.equal(form.get("file").name, "neko.md");
      assert.deepEqual(new Uint8Array(await form.get("file").arrayBuffer()), bytes);
      return Response.json({ id: "file-reused" });
    }
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(init.body);
    const sandbox = body.tools.find(({ type }) => type === "code_interpreter");
    if (sandbox) {
      assert.equal(sandbox.container, "cntr_fixture");
      if (stalled) {
        stalled();
        return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      }
      if (failProcessing) return new Response('data: {"type":"response.failed"}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
      if (!exportFile) assert.match(body.instructions, /Report the actual output or error/);
    } else {
      assert.ok(body.tools.some(({ name }) => name === "request_python"));
      assert.match(body.input[0].content, /run bubble sort on an input list calls for Python execution/);
    }
    const output = sandbox ? [
      ...(reportExecution ? [{ type: "code_interpreter_call", container_id: "cntr_fixture" }] : []),
      { type: "message", content: [{ type: "output_text", text: exportFile ? "已导出" : "4913", annotations: exportFile ? [
        { type: "container_file_citation", container_id: "cntr_other", file_id: "cfile_forged", filename: "bad.md" },
        { type: "container_file_citation", container_id: "cntr_fixture", file_id: "cfile_result", filename: "neko.md" },
      ] : [] }] },
    ] : [{ type: "function_call", name: "request_python", call_id: "fc_1",
      arguments: JSON.stringify({ file_numbers: nextUsesSource ? [1] : [], export_file: exportFile }) }];
    return new Response("data: " + JSON.stringify({
      type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 2 }, output },
    }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const run = async (options = {}) => {
    const request = {
      requestId: crypto.randomUUID(), conversationId, modelKey: "openai", fileOutput: true,
      messages: [{ role: "user", parts: [{ type: "text", text: "生成或修改 Markdown 文件" }] }], ...options,
    };
    const response = await call("/v1/chat/stream", { token, bindings, body: request });
    assert.equal(response.status, 200);
    return (await Array.fromAsync(readEvents(response.body))).at(-1);
  };
  const first = await run();
  assert.equal(first.event, "done", first.data);
  assert.equal(sandboxDeleted, 1);
  const [artifact] = JSON.parse(first.data).artifacts;
  assert.equal(artifact.name, "neko.md");
  assert.equal(artifact.size, bytes.length);
  const path = "/v1/artifacts/" + artifact.id;
  assert.equal((await call(path, { token: other, bindings })).status, 404);
  const download = await call(path, { token, bindings });
  assert.equal(download.status, 200);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  nextUsesSource = true;
  const bad = await run({ conversationId: crypto.randomUUID(), artifactReferences: [artifact.id] });
  assert.equal(bad.event, "error");
  assert.equal(JSON.parse(bad.data).code, "FILE_SELECTION_INVALID");
  assert.equal(stageCount, 0);
  const updated = await run({ artifactReferences: [artifact.id] });
  assert.equal(updated.event, "done", updated.data);
  assert.equal(stageCount, 1);
  assert.equal(fetched.length, 2);
  assert.equal(sandboxDeleted, 2);
  failProcessing = true;
  assert.equal((await run({ artifactReferences: [artifact.id] })).event, "error");
  assert.equal(sandboxDeleted, 3);
  failProcessing = false;
  nextUsesSource = false;
  // Miniflare has live HTTP keep-alive timers. Leave their scheduling and cancellation intact.
  const realSetTimeout = globalThis.setTimeout;
  let expireIdle;
  const clock = mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay === generationIdleMs) expireIdle = () => callback(...args);
    return realSetTimeout(callback, delay, ...args);
  });
  const started = new Promise((resolve) => { stalled = resolve; });
  const timed = run();
  await started;
  clock.mock.restore();
  assert.equal(typeof expireIdle, "function");
  const expiredAt = Date.now() + generationIdleMs;
  const now = mock.method(Date, "now", () => expiredAt);
  expireIdle();
  now.mock.restore();
  const stopped = await timed;
  assert.equal(stopped.event, "error");
  assert.equal(JSON.parse(stopped.data).code, "PYTHON_INCOMPLETE");
  assert.equal(sandboxDeleted, 4);
  stalled = undefined;
  exportFile = false;
  const execution = { messages: [{ role: "user", parts: [{ type: "text", text: "运行 Python: print(17**3)" }] }] };
  const result = await run(execution);
  assert.equal(result.event, "done", result.data);
  assert.equal(JSON.parse(result.data).artifacts, undefined);
  assert.equal(fetched.length, 2);
  assert.equal(sandboxDeleted, 5);
  reportExecution = false;
  const unexecuted = await run(execution);
  assert.equal(unexecuted.event, "error");
  assert.equal(JSON.parse(unexecuted.data).code, "PYTHON_NOT_RUN");
  assert.equal(sandboxDeleted, 6);
  reportExecution = exportFile = true;
  bindings.ARTIFACTS = { put: async () => { throw new Error("private storage details"); } };
  const undelivered = await run();
  assert.equal(undelivered.event, "error");
  const failure = JSON.parse(undelivered.data);
  assert.equal(failure.code, "ARTIFACT_DELIVERY_FAILED");
  assert.deepEqual(failure.usage, { inputTokens: 20, outputTokens: 4 });
  assert.doesNotMatch(undelivered.data, /private storage details/);
  assert.equal(sandboxDeleted, 7);
  await bucket.delete([artifact.id, JSON.parse(updated.data).artifacts[0].id].map((id) => deviceId + "/" + id));
});

test("server catalogue selects entitled models and applies default effort and capabilities in the gateway", async ({ mock }) => {
  const { token } = await pair("Gemini 配置验收", ["gemini"]);
  const { token: other } = await pair("OpenAI 配置验收", ["openai"]);
  const modelKey = "gemini-3-1-flash-lite";
  const catalog = {
    defaultModelKey: modelKey,
    models: [
      { provider: "openai", key: "openai-local-test", id: "gpt-6-luna", label: "服务端提供的 OpenAI 模型" },
      { provider: "gemini", key: modelKey, id: "gemini-3.1-flash-lite", label: "Gemini 家庭测试",
        description: "服务端提供的说明", reasoningEfforts: ["high", "medium", "xhigh"], defaultReasoningEffort: "medium",
        capabilities: { search: false, files: false, imageGeneration: true, voice: true } },
    ],
  };
  const bindings = {
    MODEL_CATALOG: JSON.stringify(catalog), MOCK_ENABLED: "false",
    GEMINI_ENABLED: "true", GEMINI_API_KEY: "gemini-fixture", GEMINI_SEARCH_ENABLED: "true",
    OPENAI_ENABLED: "true", OPENAI_API_KEY: "openai-fixture",
  };
  const request = (path, options = {}) => call(path, { token, bindings, ...options });
  const config = await (await request("/v1/config?grounding=1")).json();
  assert.equal(config.defaultModelKey, modelKey);
  assert.equal(config.models.length, 1);
  const [model] = config.models;
  assert.equal(model.label, "Gemini 家庭测试");
  assert.equal(model.description, "服务端提供的说明");
  assert.deepEqual(model.reasoningEfforts, ["high", "medium"]);
  assert.equal(model.defaultReasoningEffort, "medium");
  assert.deepEqual(model.searchModes, ["off"]);
  assert.equal(model.files, false);
  assert.ok(!model.imageGeneration && !model.voice);
  assert.equal((await (await request("/v1/config", { token: other })).json()).defaultModelKey, "openai-local-test");

  const fetcher = mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(url, /gemini-3\.1-flash-lite:streamGenerateContent/);
    const body = JSON.parse(init.body);
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");
    assert.equal(body.contents.length, 3);
    return new Response("data: " + JSON.stringify({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "默认配置通过" }] } }],
      usageMetadata: { promptTokenCount: 8, totalTokenCount: 10 },
    }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const body = {
    modelKey, requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(),
    messages: [
      { role: "user", reasoningEffort: "low", parts: [{ type: "text", text: "原问题" }] },
      { role: "assistant", parts: [{ type: "text", text: "原回复" }] },
      { role: "user", parts: [{ type: "text", text: "新问题" }] },
    ],
  };
  assert.match(await (await request("/v1/chat/stream", { body })).text(), /默认配置通过/);
  assert.equal((await request("/v1/chat/stream", { body: { ...body, reasoningEffort: "low" } })).status, 400);
  assert.equal((await request("/v1/attachments?modelKey=" + modelKey, { method: "POST" })).status, 403);
  assert.equal(fetcher.mock.callCount(), 1);
});

test("an independent image provider serves both entry points and rechecks device grants before a paid edit", async ({ mock }) => {
  const dual = await pair("图片工具", ["openai", "gemini"]);
  const single = await pair("单供应商", ["openai"]);
  const env = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "openai-fixture", OPENAI_VISION: "true",
    IMAGE_PROVIDER: "gemini", GEMINI_API_KEY: "gemini-fixture" };
  const images = [1, 2].map(i => ({ imageUrl: `https://photos.example.org/${i}.png`, sourceUrl: "https://example.org/gallery" }));
  const recipe = { image: images[1], prompt: "Make only the sky green." };
  const outputs = [];
  let revoke = false;
  let imageNumber = 2;
  mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === "https://generativelanguage.googleapis.com/v1beta/interactions") {
      assert.equal(init.headers["x-goog-api-key"], env.GEMINI_API_KEY);
      outputs.push(body.input);
      return Response.json({ steps: [{ type: "model_output", content: [
        { type: "image", mime_type: "image/jpeg", data: sampleJpeg.toString("base64") },
      ] }] });
    }
    if (url === "https://api.openai.com/v1/images/edits") {
      outputs.push(body.images);
      assert.equal(body.prompt, recipe.prompt);
      return Response.json({ data: [{ b64_json: sampleJpeg.toString("base64") }] });
    }
    assert.match(url, /gemini-3\.1-flash-lite:streamGenerateContent/);
    assert.ok(body.tools[0].functionDeclarations.some(tool => tool.name === "edit_web_image"));
    assert.match(JSON.stringify(body.contents), /photos|example\.org/);
    if (revoke) {
      await platform.env.DB.prepare("UPDATE devices SET models_json = ? WHERE id = ?").bind('["gemini"]', dual.deviceId).run();
    }
    const part = { functionCall: { name: "edit_web_image", args: { image_number: imageNumber, prompt: recipe.prompt } } };
    return new Response("data: " + JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [part] } }],
      usageMetadata: { promptTokenCount: 8, totalTokenCount: 12 } }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const model = async (token, bindings) => (await (await call("/v1/config?artifacts=1", { token, bindings })).json())
    .models.find(m => m.key === "openai");
  assert.equal((await model(dual.token, env)).chatImageGeneration, true);
  assert.equal((await model(single.token, env)).imageGeneration, false);
  assert.equal((await model(dual.token, { ...env, IMAGE_PROVIDER: "off", OPENAI_IMAGE_ENABLED: "true" })).imageGeneration, false);
  assert.equal((await call(imagePath, { token: single.token, bindings: env, body: imageBody() })).status, 403);
  assert.equal((await call("/v1/chat/stream", { token: single.token, bindings: env, body: {
    ...question(), modelKey: "openai", imageMode: "auto",
  } })).status, 403);
  assert.equal((await call(imagePath, { token: dual.token, bindings: env, body: imageBody() })).status, 200);
  const chat = async (bindings, request) => (await readChat(await call("/v1/chat/stream", {
    token: dual.token, bindings, body: { ...question(), ...request }, globalUnits: 10_000_000,
  }))).at(-1);
  const retry = await chat(env, { modelKey: "openai", imageMode: "retry", webImageEditRetry: recipe });
  assert.equal(retry.event, "done");
  assert.deepEqual(outputs, [imagePrompt, [{ type: "text", text: recipe.prompt }, { type: "image", uri: images[1].imageUrl }]]);
  const reverse = { ...env, GEMINI_ENABLED: "true", OPENAI_ENABLED: "false", IMAGE_PROVIDER: "openai" };
  const request = { modelKey: "gemini-3-1-flash-lite", imageMode: "auto", webImageReferences: images };
  const edited = await chat(reverse, request);
  assert.equal(edited.event, "done", JSON.stringify(edited.data));
  assert.deepEqual(edited.data.webImageEdit, recipe);
  assert.deepEqual(outputs[2], [{ image_url: images[1].imageUrl }]);
  imageNumber = 3;
  assert.equal((await chat(reverse, request)).data.code, "WEB_IMAGE_SELECTION_INVALID");
  imageNumber = 2;
  revoke = true;
  assert.equal((await chat(reverse, request)).data.code, "DAILY_IMAGE_QUOTA");
  assert.equal(outputs.length, 3);
  assert.equal((await (await call("/v1/usage", { token: dual.token })).json()).imageRequestCount, 3);
});

test("Gemini-only devices route files, titles and chat images to Gemini under the shared quotas", async ({ mock }) => {
  const { token } = await pair("Gemini 设备", ["gemini"]);
  const { token: other } = await pair("OpenAI 设备", ["openai"]);
  const bindings = {
    GEMINI_ENABLED: "true", GEMINI_API_KEY: "gemini-fixture", GEMINI_MODEL: "gemini-3.1-flash-lite",
    GEMINI_IMAGE_ENABLED: "true", GEMINI_SEARCH_ENABLED: "true",
  };
  const modelKey = "gemini-3-1-flash-lite";
  const attachmentId = crypto.randomUUID();
  const file = Buffer.from("name,value\nBlue,7\n");
  const origin = "https://generativelanguage.googleapis.com";
  const id = "files/csv-fixture";
  const fileUri = origin + "/v1beta/" + id;
  const upload = origin + "/upload/v1beta/files";
  const sequence = [];
  let totalTokens = maxDocumentTokens + 1;
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(url.startsWith(origin + "/"));
    assert.equal(init.redirect, "manual");
    sequence.push([init.method, new URL(url).pathname]);
    if (url === upload) {
      assert.equal(init.headers["X-Goog-Upload-Header-Content-Type"], "text/plain");
      return new Response(null, { headers: { "X-Goog-Upload-URL": upload + "?upload_id=safe-session-fixture" } });
    }
    if (url.startsWith(upload + "?")) {
      assert.deepEqual(Buffer.from(init.body), file);
      assert.equal(init.headers["x-goog-api-key"], undefined);
      return Response.json({ file: { name: id } });
    }
    if (url === fileUri && init.method === "DELETE") return new Response(null, { status: 204 });
    const body = JSON.parse(init.body);
    if (url.endsWith(":countTokens")) {
      assert.deepEqual(body.contents[0].parts, [{ fileData: { fileUri, mimeType: "text/plain" } }]);
      return Response.json({ totalTokens });
    }
    if (url.endsWith(":generateContent")) {
      assert.equal(body.generationConfig.responseMimeType, "application/json");
      return Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"title":"蓝色数据"}' }] } }],
        usageMetadata: { promptTokenCount: 6, totalTokenCount: 10 },
      });
    }
    if (url.endsWith(":streamGenerateContent?alt=sse")) {
      const parts = body.contents[0].parts;
      const hasFile = parts.some(({ fileData }) => fileData?.fileUri === fileUri);
      const result = hasFile ? { text: "Blue 是 7。" } : { functionCall: { name: "generate_image", args: { prompt: imagePrompt } } };
      return new Response("data: " + JSON.stringify({
        candidates: [{ finishReason: "STOP", content: { parts: [result] } }],
        usageMetadata: { promptTokenCount: 8, totalTokenCount: 10 },
      }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    assert.match(url, /\/v1beta\/interactions$/);
    assert.equal(body.response_format.mime_type, "image/jpeg");
    assert.equal(body.store, false);
    return Response.json({ steps: [{ type: "model_output", content: [
      { type: "image", mime_type: "image/jpeg", data: sampleJpeg.toString("base64") },
    ] }] });
  });
  const request = (path, options = {}) => call(path, { token, bindings, ...options });
  const config = await (await request("/v1/config?grounding=1")).json();
  assert.equal(config.defaultModelKey, modelKey);
  assert.equal(config.models[0].files, true);
  assert.equal(config.models[0].voice, undefined);
  assert.deepEqual(config.models[0].searchModes, ["off", "auto"]);
  const legacyModel = (await (await request("/v1/config")).json()).models[0];
  assert.deepEqual(legacyModel.searchModes, ["off"]);
  assert.equal(Boolean(legacyModel.liveSearch), false);
  assert.deepEqual((await (await request("/v1/config?grounding=1", { token: other })).json()).models, []);
  const uploadPath = `/v1/attachments?id=${attachmentId}&modelKey=${modelKey}`;
  const headers = { "Content-Type": "text/csv", "Content-Length": String(file.byteLength) };
  assert.equal((await request(uploadPath, { token: other, raw: file, headers })).status, 403);
  const excessive = await request(uploadPath, { raw: file, headers });
  assert.equal(excessive.status, 413);
  assert.equal((await excessive.json()).code, "FILE_CONTEXT_LIMIT");
  assert.deepEqual(sequence.at(-1), ["DELETE", "/v1beta/" + id]);
  totalTokens = maxDocumentTokens;
  const uploaded = await request(uploadPath, { raw: file, headers });
  assert.equal(uploaded.status, 201);
  assert.equal((await uploaded.json()).inputTokens, maxDocumentTokens);
  const exchange = { modelKey, conversationId: crypto.randomUUID(), question: "表中 Blue 是多少？" };
  assert.deepEqual(await (await request("/v1/chat/title", { body: exchange })).json(), { title: "蓝色数据" });
  assert.equal((await request("/v1/chat/title", { body: exchange })).status, 409);
  const chat = (parts, settings = {}) => ({
    modelKey, requestId: crypto.randomUUID(), conversationId: exchange.conversationId,
    messages: [{ role: "user", parts }], ...settings,
  });
  const contents = [{ type: "text", text: exchange.question }, { type: "document", attachmentId }];
  assert.equal((await request("/v1/chat/stream", { body: chat(contents, { searchMode: "auto" }) })).status, 400);
  const answer = await request("/v1/chat/stream", { body: chat(contents) });
  assert.match(await answer.text(), /Blue 是 7/);
  const image = await request("/v1/chat/stream", { body: chat([{ type: "text", text: imagePrompt }], { imageMode: "auto" }) });
  const generated = await Array.fromAsync(readEvents(image.body));
  assert.ok(generated.some(({ event }) => event === "image"));
  assert.equal(JSON.parse(generated.at(-1).data).imageBytes, sampleJpeg.length);
  // Turning off a model must not strand files already stored with the provider.
  const disabled = { ...bindings, GEMINI_ENABLED: "false" };
  assert.equal((await request(`/v1/attachments/${attachmentId}`, { method: "DELETE", bindings: disabled })).status, 204);
  assert.equal(sequence.filter(([method, path]) => method === "DELETE" && path === "/v1beta/" + id).length, 2);
  const usage = await (await request("/v1/usage")).json();
  assert.equal(usage.imageRequestCount, 1);
  assert.equal(usage.usedUnits, 30);
});

test("Gemini selects native Python as needed, returns charts, and saves Markdown for the current device", async ({ mock }) => {
  const { token } = await pair("Gemini Python", ["gemini"]);
  const { token: other } = await pair("另一台 Gemini 设备", ["gemini"]);
  const modelKey = "gemini-3-1-flash-lite";
  const bindings = {
    ARTIFACTS: platform.env.ARTIFACTS, GEMINI_ENABLED: "true", GEMINI_API_KEY: "gemini-sandbox-fixture",
    GEMINI_CODE_EXECUTION_ENABLED: "true",
  };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXQAAAABJRU5ErkJggg==", "base64");
  let executions = 0;
  let shouldRun = true;
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(url, /gemini-3\.1-flash-lite:streamGenerateContent\?alt=sse$/);
    const body = JSON.parse(init.body);
    const native = body.tools.some((tool) => tool.codeExecution);
    const parts = [];
    if (native) {
      executions++;
      assert.deepEqual(body.tools, [{ codeExecution: {} }]);
      assert.match(body.systemInstruction.parts[0].text, /actually run Python/);
      assert.doesNotMatch(body.systemInstruction.parts[0].text, /generate_image|Use web search/);
      if (shouldRun) {
        parts.push({ codeExecutionResult: { outcome: "OUTCOME_OK", output: "4913" } });
        parts.push({ inlineData: { mimeType: "image/png", data: png.toString("base64") } });
      }
      // A chart can make a native event larger than the ordinary SSE line limit.
      parts.push({ thought: true, text: "x".repeat(70_000) });
      parts.push({ text: "# 计算结果\n\n4913" });
    } else {
      const prompt = body.systemInstruction.parts[0].text;
      assert.match(prompt, /Gemini Python sandbox/);
      assert.doesNotMatch(prompt, /generate_image|Use web search/);
      const tools = body.tools[0].functionDeclarations;
      assert.ok(tools.some(({ name }) => name === "request_python"));
      assert.ok(tools.some(({ name }) => name === "save_markdown"));
      const question = body.contents.at(-1).parts[0].text;
      const previous = body.contents.at(-1).parts[0].functionResponse;
      if (previous?.name === "read_previous_files") {
        assert.deepEqual(previous.response.files, [{ name: "说明.md", text: "# 说明\n\n正文。" }]);
        assert.ok(!tools.some(({ name }) => name === "read_previous_files"));
        parts.push({ functionCall: { name: "save_markdown", args: { filename: "已修改.md", markdown: previous.response.files[0].text + "修订。" } } });
      } else if (question === "修改上一个导出的文件") {
        assert.ok(tools.some(({ name }) => name === "read_previous_files"));
        assert.doesNotMatch(JSON.stringify(body), /正文。/);
        parts.push({ functionCall: { name: "read_previous_files", args: { file_numbers: [1] } } });
      } else if (question === "错误的文件名") {
        parts.push({ functionCall: { name: "save_markdown", args: { filename: "", markdown: "正文" } } });
      } else if (question === "解释 Python") parts.push({ text: "Python 是一种编程语言。" });
      else if (question === "保存说明为 Markdown") parts.push({ functionCall: {
        name: "save_markdown", args: { filename: "说明.md", markdown: "# 说明\n\n正文。" },
      } });
      else parts.push({ functionCall: { name: "request_python", args: { markdown_filename: "结果.md" } } });
    }
    const metadata = native
      ? { promptTokenCount: 19, toolUsePromptTokenCount: 7, totalTokenCount: 34 }
      : { promptTokenCount: 11, totalTokenCount: 14 };
    return new Response("data: " + JSON.stringify({
      candidates: [{ content: { parts }, finishReason: "STOP" }], usageMetadata: metadata,
    }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const session = crypto.randomUUID();
  const run = async (question, settings = {}, caller = token) => {
    const response = await call("/v1/chat/stream", { token: caller, bindings, body: {
      modelKey, requestId: crypto.randomUUID(), conversationId: session, fileOutput: true, ...settings,
      messages: [{ role: "user", parts: [{ type: "text", text: question }] }],
    } });
    assert.equal(response.status, 200);
    return readChat(response);
  };
  const config = (suffix, custom = bindings) => call("/v1/config" + suffix, { token, bindings: custom }).then((reply) => reply.json());
  assert.equal((await config("")).models[0].fileOutput, undefined);
  assert.equal((await config("?artifacts=1")).models[0].fileOutput, true);
  assert.equal((await config("?artifacts=1", { ...bindings, GEMINI_CODE_EXECUTION_ENABLED: "false" })).models[0].fileOutput, undefined);
  assert.equal((await config("?artifacts=1", { ...bindings, GEMINI_MODEL: "gemini-unsupported-fixture" })).models[0].fileOutput, undefined);
  const plain = await run("解释 Python");
  assert.equal(plain.at(-1).data.artifacts, undefined);
  const text = await run("保存说明为 Markdown");
  const [markdown] = text.at(-1).data.artifacts;
  assert.equal(executions, 0);
  assert.equal(await (await call("/v1/artifacts/" + markdown.id, { token, bindings })).text(), "# 说明\n\n正文。");

  const ref = { artifactReferences: [markdown.id] };
  const followUp = await run("修改上一个导出的文件", ref);
  assert.deepEqual(followUp.at(-1).data.usage, { inputTokens: 22, outputTokens: 6 });
  const edited = followUp.at(-1).data.artifacts[0];
  assert.equal(await (await call("/v1/artifacts/" + edited.id, { token, bindings })).text(), "# 说明\n\n正文。修订。");
  assert.equal((await run("修改上一个导出的文件", { ...ref, conversationId: crypto.randomUUID() })).at(-1).data.code, "ARTIFACT_UNAVAILABLE");
  assert.equal((await run("修改上一个导出的文件", ref, other)).at(-1).data.code, "ARTIFACT_UNAVAILABLE");
  const usedUnits = async () => (await (await call("/v1/usage", { token, bindings })).json()).usedUnits;
  const beforeInvalid = await usedUnits();
  assert.equal((await run("错误的文件名")).at(-1).data.code, "GEMINI_MARKDOWN_INVALID");
  assert.equal(await usedUnits() - beforeInvalid, 14);

  const result = await run("运行 Python 并保存 Markdown 和图表");
  assert.ok(result.some(({ event, data }) => event === "status" && data.phase === "processing_file"));
  assert.ok(result.some(({ event, data }) => event === "delta" && data.text === "已生成 Markdown 文件。"));
  assert.ok(!result.some(({ event, data }) => event === "delta" && data.text.includes("4913")));
  const [report, chart] = result.at(-1).data.artifacts;
  assert.deepEqual([report.name, chart.name], ["结果.md", "图表-1.png"]);
  assert.deepEqual(result.at(-1).data.usage, { inputTokens: 37, outputTokens: 11 });
  assert.equal(await (await call("/v1/artifacts/" + report.id, { token, bindings })).text(), "# 计算结果\n\n4913");
  assert.deepEqual(Buffer.from(await (await call("/v1/artifacts/" + chart.id, { token, bindings })).arrayBuffer()), png);
  assert.equal((await call("/v1/artifacts/" + chart.id, { token: other, bindings })).status, 404);
  assert.equal((await run("修改上一个导出的文件", { artifactReferences: [chart.id] })).at(-1).data.code, "ARTIFACT_TYPE_UNSUPPORTED");
  const largeId = crypto.randomUUID();
  const { device } = await (await call("/v1/config", { token, bindings })).json();
  await bindings.ARTIFACTS.put(device.id + "/" + largeId, "a".repeat(attachmentContextUnits), {
    customMetadata: { conversationId: session, name: "长.md", mimeType: "text/markdown", expiresAt: String(Date.now() + 60_000) },
  });
  assert.equal((await run("修改上一个导出的文件", { artifactReferences: [largeId] })).at(-1).data.code, "FILE_CONTEXT_LIMIT");
  assert.equal((await run("解释 Python", { artifactReferences: [largeId] })).at(-1).event, "done");
  const expired = crypto.randomUUID();
  await bindings.ARTIFACTS.put(device.id + "/" + expired, "到期正文", {
    customMetadata: { conversationId: session, name: "原件.md", mimeType: "text/markdown", expiresAt: String(Date.now() - 1000) },
  });
  assert.equal((await run("修改上一个导出的文件", { artifactReferences: [expired] })).at(-1).data.code, "ARTIFACT_UNAVAILABLE");
  assert.equal((await run("解释 Python", { artifactReferences: [expired] })).at(-1).event, "done");
  shouldRun = false;
  assert.equal((await run("运行 Python")).at(-1).data.code, "PYTHON_NOT_RUN");
});

test("web image reading follows model vision independently of search and catalogue overrides", async () => {
  const { token } = await pair("网页看图", ["openai", "gemini"]);
  const env = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "fixture", OPENAI_VISION: "true", WEB_SEARCH_PROVIDER: "off",
    GEMINI_ENABLED: "true", GEMINI_API_KEY: "fixture", MOCK_ENABLED: "false" };
  const models = async (bindings) => (await (await call("/v1/config", { token, bindings })).json()).models;
  const enabled = await models(env);
  assert.equal(enabled.find((model) => model.key === "openai").webImageReading, true);
  assert.equal(enabled.find((model) => model.key === "openai").imageSearch, undefined);
  assert.equal(enabled.find((model) => model.key.startsWith("gemini-")).webImageReading, true);
  assert.equal((await models({ ...env, OPENAI_VISION: "false" }))[0].webImageReading, undefined);
  for (const capabilities of [{ webImageReading: false }, { vision: false, webImageReading: true }]) {
    const limited = await models({ ...env, MODEL_CATALOG: { models: [
      { provider: "openai", key: "openai", id: "gpt-6-luna", label: "Luna", capabilities },
      { provider: "gemini", key: "gemini-4-hydrogen", id: "gemini-4-hydrogen", label: "Hydrogen", capabilities },
    ] } });
    assert.equal(limited[0].webImageReading, undefined);
    assert.equal(limited[1].webImageReading, undefined);
  }
});

test("Gemini budgets selected gallery pixels together with files already opened this turn", async ({ mock }) => {
  const { token, deviceId } = await pair("Gemini 图片与文件", ["gemini"]);
  const bindings = { GEMINI_ENABLED: "true", GEMINI_API_KEY: "fixture", GEMINI_CODE_EXECUTION_ENABLED: "true",
    GEMINI_MODEL: "gemini-4-hydrogen", WEB_SEARCH_PROVIDER: "off", ARTIFACTS: platform.env.ARTIFACTS };
  const conversationId = crypto.randomUUID();
  const images = [1, 2].map(n => ({ imageUrl: `https://media.example.org/${n}.jpg`, sourceUrl: `https://example.org/${n}` }));
  let reads = 0;
  mock.method(globalThis, "fetch", async (_url, init) => {
    const { contents } = JSON.parse(init.body);
    const previous = contents.at(-1).parts[0].functionResponse?.name;
    let part;
    if (previous === "inspect_web_images") {
      reads++;
      assert.ok(!init.body.includes(images[0].imageUrl) && init.body.includes(images[1].imageUrl));
      part = { text: "第二张图与说明相符。" };
    } else {
      assert.ok(!init.body.includes(images[0].imageUrl) && !init.body.includes(images[1].imageUrl));
      part = { functionCall: previous === "read_previous_files"
        ? { name: "inspect_web_images", args: { image_numbers: [2] } }
        : { name: "read_previous_files", args: { file_numbers: [1] } } };
    }
    const chunk = { candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 11, totalTokenCount: 14 } };
    return new Response("data: " + JSON.stringify(chunk) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  for (const size of [50, attachmentContextUnits - imageContextUnits + 1]) {
    const id = crypto.randomUUID();
    await bindings.ARTIFACTS.put(deviceId + "/" + id, "a".repeat(size), {
      customMetadata: { conversationId, name: "说明.md", mimeType: "text/markdown", expiresAt: String(Date.now() + 60_000) },
    });
    const body = { ...question("根据文件检查第二张图"), modelKey: "gemini-4-hydrogen", conversationId,
      webImageReferences: images, artifactReferences: [id], fileOutput: true };
    const response = await call("/v1/chat/stream", { token, body, bindings, globalUnits: 10_000_000 });
    assert.equal(response.status, 200);
    const last = (await readChat(response)).at(-1);
    if (size === 50) {
      assert.equal(last.event, "done", last.data.code);
      assert.equal(last.data.usage.inputTokens, 33);
    } else assert.equal(last.data.code, "WEB_IMAGE_CONTEXT_LIMIT");
    assert.equal(reads, 1);
  }
});

test("reading selected web images extends the current lease once and settles actual usage", async ({ mock }) => {
  const db = platform.env.DB;
  const { token, deviceId } = await pair("网页追问", ["openai"]);
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "fixture", OPENAI_VISION: "true", WEB_SEARCH_PROVIDER: "off" };
  const images = [1, 2, 3].map((n) => ({ imageUrl: `https://media.example.org/${n}.jpg`,
    sourceUrl: `https://page.example.org/${n}`, caption: "Image " + n }));
  let selection;
  let calls = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(init.body);
    calls.push(body);
    const tools = body.tools ?? [];
    const inspect = calls.length === 1 && selection && tools.some((tool) => tool.name === "inspect_web_images");
    const output = inspect ? [{ type: "function_call", name: "inspect_web_images", call_id: "read_once",
      arguments: JSON.stringify({ image_numbers: selection }) }] : [];
    return new Response("data: " + JSON.stringify({ type: "response.completed",
      response: { output, usage: { input_tokens: 13, output_tokens: 2 } } }) + "\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  });
  async function send(numbers, overrides = {}, globalUnits) {
    calls = [];
    selection = numbers;
    const body = { ...question("继续"), modelKey: "openai", searchMode: "off", webImageReferences: images, ...overrides };
    const response = await call("/v1/chat/stream", { body, token, bindings, globalUnits });
    assert.equal(response.status, 200);
    const terminal = (await readChat(response)).at(-1);
    const row = await db.prepare("SELECT reserved_units, actual_units FROM requests WHERE device_id=? AND request_id=?")
      .bind(deviceId, body.requestId).first();
    return { terminal, row, body };
  }
  const noReferences = await send(undefined, { webImageReferences: undefined });
  const plain = await send();
  assert.equal(plain.terminal.event, "done");
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(calls[0]).includes(images[1].imageUrl), false);
  assert.ok(plain.row.reserved_units > noReferences.row.reserved_units);
  assert.ok(plain.row.reserved_units - noReferences.row.reserved_units < imageContextUnits);
  assert.equal(plain.row.actual_units, 15);

  const one = await send([2]);
  assert.equal(one.terminal.event, "done");
  assert.equal(calls.length, 2);
  assert.equal(one.row.actual_units, 30);
  assert.ok(one.row.reserved_units > plain.row.reserved_units + imageContextUnits);
  const two = await send([2, 3]);
  assert.equal(two.terminal.event, "done");
  assert.equal(two.row.reserved_units - one.row.reserved_units, imageContextUnits);
  const duplicate = await call("/v1/chat/stream", { body: two.body, token, bindings });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "DUPLICATE_REQUEST");
  assert.equal(calls.length, 2);

  const spent = await db.prepare("SELECT SUM(actual_units) AS units FROM requests WHERE device_id=?").bind(deviceId).first("units");
  const denied = await send([2], {}, spent + plain.row.reserved_units);
  assert.equal(denied.terminal.data.code, "DAILY_QUOTA");
  assert.equal(calls.length, 1);
  assert.deepEqual(denied.row, plain.row);
  const ordinary = await send(undefined, {}, spent + 15 + plain.row.reserved_units);
  assert.equal(ordinary.terminal.event, "done");
  assert.equal(calls.length, 1);

  const image = { type: "inlineImage", mimeType: "image/jpeg",
    data: Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 16, 0, 16, 1, 1, 0x11, 0, 0xff, 0xd9]).toString("base64") };
  const user = { role: "user", parts: [{ type: "text", text: "这张呢" }, image] };
  const assistant = { role: "assistant", parts: [{ type: "text", text: "已收到。" }] };
  const scarce = await send([1, 2], { messages: [user, assistant, user] });
  assert.equal(scarce.terminal.data.code, "WEB_IMAGE_CONTEXT_LIMIT");
  assert.equal(calls.length, 1);
  assert.equal(scarce.row.actual_units, 15);
  const history = [user, assistant, user, assistant];
  const room = defaultTextContextUnits - (history.length + 1) * messageContextUnits
    - 2 * Buffer.byteLength(user.parts[0].text + assistant.parts[0].text);
  for (const messages of [[...history, user], [...history, ...question("a".repeat(room)).messages]]) {
    const bounded = await send(undefined, { messages });
    assert.equal(bounded.terminal.event, "done");
    assert.equal(calls[0].tools.some((tool) => tool.name === "inspect_web_images"), false);
  }
});

test("a supplementary reservation uses the original UTC day and cannot spend a lease twice", async () => {
  const db = platform.env.DB;
  const devices = await Promise.all([pair("并发甲", ["openai"]), pair("并发乙", ["openai"])]);
  const midnight = Date.UTC(2026, 9, 5);
  const ids = devices.map(() => crypto.randomUUID());
  for (const [index, { deviceId }] of devices.entries()) {
    assert.equal(await reserve(db, { deviceId, requestId: ids[index], modelKey: "openai", units: 80,
      globalUnits: 200, now: midnight - 500 }), "reserved");
  }
  const add = (index, globalUnits, now = midnight + 500) => extendChatReservation(db, devices[index].deviceId,
    ids[index], "openai", 80, 40, globalUnits, now);
  assert.equal(await add(0, 160), false);
  const outcomes = await Promise.all([add(0, 200), add(1, 200)]);
  assert.deepEqual(outcomes.slice().sort(), [false, true]);
  assert.equal(await add(outcomes.indexOf(true), 500), false);
  const other = outcomes.indexOf(false);
  assert.equal(await add(other, 500, midnight + 180_001), false);
  await db.prepare("UPDATE devices SET daily_units=100 WHERE id=?").bind(devices[other].deviceId).run();
  assert.equal(await add(other, 500), false);
  await db.prepare("UPDATE devices SET daily_units=500, status='revoked' WHERE id=?").bind(devices[other].deviceId).run();
  assert.equal(await add(other, 500), false);
  await db.prepare("UPDATE devices SET status='active' WHERE id=?").bind(devices[other].deviceId).run();
  await db.prepare("UPDATE requests SET status='completed', actual_units=10 WHERE request_id=?").bind(ids[other]).run();
  assert.equal(await add(other, 500), false);
});

test("uploaded files are scoped to the device, reused, bounded in chat, re-uploaded after expiry and deleted", async ({ mock }) => {
  const fetcher = globalThis.fetch;
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "file-fixture-key" };
  const raw = Buffer.from("文档验收代号：海燕-42\n");
  const headers = { "Content-Type": "text/markdown", "Content-Length": String(raw.length) };
  const csvRows = Buffer.from("名称,数量\r\n海燕,42\r\n");
  const csv = Buffer.alloc(4 * 1024 * 1024, " ");
  csvRows.copy(csv);
  const csvHeaders = { "Content-Type": "text/csv", "Content-Length": String(csv.length) };
  let uploads = 0;
  let deletes = 0;
  const chatInputs = [];
  let fileTokens = maxDocumentTokens;
  mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://api.openai.com/v1/files") {
      const multipart = new Response(init.body, { headers: init.headers });
      const form = await multipart.formData();
      assert.equal(form.get("purpose"), "user_data");
      assert.equal(form.get("expires_after[seconds]"), "604800");
      const file = form.get("file");
      if (uploads === 1) {
        assert.equal(file.name, "document.csv");
        assert.equal(file.type, "text/csv");
        assert.equal(file.size, csv.length);
        assert.equal(await file.slice(0, csvRows.length).text(), csvRows.toString());
        assert.ok(Number(multipart.headers.get("Content-Length")) < 4_500_000);
      } else {
        assert.equal(file.name, "document.md");
        assert.equal(await file.text(), raw.toString());
      }
      return Response.json({ id: `file-test-${++uploads}`, expires_at: Math.floor(Date.now() / 1_000) + 604_800 });
    }
    if (url === "https://api.openai.com/v1/responses/input_tokens") {
      const body = JSON.parse(init.body);
      assert.equal(body.model, uploads === 4 ? "gpt-6.1-terra" : "gpt-6-luna");
      assert.equal(body.input[0].content[0].file_id, `file-test-${uploads}`);
      return Response.json({ input_tokens: fileTokens });
    }
    if (url === "https://api.openai.com/v1/responses") {
      chatInputs.push(JSON.parse(init.body).input);
      const usage = { input_tokens: fileTokens + 22, output_tokens: 7 };
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: { usage } }) + "\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    }
    if (url === `https://api.openai.com/v1/files/file-test-${uploads}` && init.method === "DELETE") {
      deletes++;
      return Response.json({ deleted: true });
    }
    return fetcher(url, init);
  });
  const { token } = await pair("文件设备", ["openai"]);
  const { token: other } = await pair("另一台设备", ["openai"]);
  const id = crypto.randomUUID();
  const target = `/v1/attachments/${id}`;
  const upload = () => call(`/v1/attachments?id=${id}`, { raw, headers, token, bindings });

  const aboveLimit = await call(`/v1/attachments?id=${id}`, {
    raw, token, bindings, headers: { ...headers, "Content-Length": String(csv.length + 1) },
  });
  assert.equal(maxDocumentBytes, csv.length);
  assert.equal(aboveLimit.status, 413);
  assert.equal((await aboveLimit.json()).code, "DOCUMENT_TOO_LARGE");
  const unsupported = await call(`/v1/attachments?id=${id}`, {
    raw, token, bindings, headers: { ...headers, "Content-Type": "application/zip" },
  });
  assert.equal(unsupported.status, 415);
  assert.equal(uploads, 0);
  const attached = await upload();
  assert.equal(attached.status, 201);
  const receipt = await attached.json();
  assert.equal(receipt.attachmentId, id);
  assert.equal(receipt.inputTokens, maxDocumentTokens);
  assert.equal(JSON.stringify(receipt).includes("file-test"), false);
  assert.equal((await upload()).status, 200);
  assert.equal(uploads, 1);
  const counters = await (await call("/v1/usage", { token, bindings })).json();
  assert.deepEqual([counters.requestCount, counters.usedUnits, counters.pendingUnits], [1, 0, 0]);
  assert.equal((await call(target, { token: other, bindings })).status, 404);
  assert.equal((await call(target, { method: "DELETE", token: other, bindings })).status, 204);
  assert.equal(deletes, 0);

  const body = { ...question(), modelKey: "openai" };
  body.messages[0].parts.push({ type: "document", attachmentId: id });
  assert.equal((await call("/v1/chat/stream", { body, token: other, bindings })).status, 404);
  assert.equal((await call("/v1/chat/stream", { body: { ...body, modelKey: "openai-terra" }, token, bindings })).status, 404);
  const chat = await readChat(await call("/v1/chat/stream", { body: { ...body, searchMode: "auto" }, token, bindings }));
  assert.equal(chat.at(-1).event, "done");
  assert.deepEqual(chatInputs[0][1].content[1], { type: "input_file", file_id: "file-test-1" });

  const secondId = crypto.randomUUID();
  const secondTarget = `/v1/attachments/${secondId}`;
  assert.equal((await call(`/v1/attachments?id=${secondId}`, { raw: csv, headers: csvHeaders, token, bindings })).status, 201);
  const comparison = {
    ...body, requestId: crypto.randomUUID(), searchMode: "auto",
    messages: [...body.messages, { role: "assistant", parts: [{ type: "text", text: "已读。" }] },
      { role: "user", parts: [{ type: "text", text: "比较两份文件。" }, { type: "document", attachmentId: secondId }] }],
  };
  const compared = await readChat(await call("/v1/chat/stream", { body: comparison, token, bindings }));
  assert.equal(compared.at(-1).event, "done");
  assert.deepEqual(chatInputs[1][1], chatInputs[0][1]);
  assert.deepEqual(chatInputs[1][3].content[1], { type: "input_file", file_id: "file-test-2" });

  comparison.requestId = crypto.randomUUID();
  const textBudget = attachmentContextUnits - 2 * maxDocumentTokens - comparison.messages.length * messageContextUnits;
  const priorBytes = Buffer.byteLength(comparison.messages[0].parts[0].text + comparison.messages[1].parts[0].text);
  comparison.messages[2].parts[0].text = "a".repeat(textBudget - priorBytes + 1);
  const long = await call("/v1/chat/stream", { body: comparison, token, bindings });
  assert.equal(long.status, 413);
  assert.equal((await long.json()).code, "FILE_CONTEXT_LIMIT");
  assert.equal(chatInputs.length, 2);
  assert.equal((await call(secondTarget, { method: "DELETE", token, bindings })).status, 204);

  await platform.env.DB.prepare("UPDATE attachments SET expires_at=0 WHERE id=?").bind(id).run();
  assert.equal((await call(target, { token, bindings })).status, 404);
  assert.equal((await upload()).status, 201);
  assert.equal(uploads, 3);
  assert.equal((await call(target, { method: "DELETE", token, bindings })).status, 204);
  assert.equal(deletes, 2);
  assert.equal((await call(target, { token, bindings })).status, 404);
  const terraId = crypto.randomUUID();
  const terraUpload = await call(`/v1/attachments?id=${terraId}&modelKey=openai-terra`, { raw, headers, token, bindings });
  assert.equal(terraUpload.status, 201);
  assert.equal((await call(`/v1/attachments/${terraId}?modelKey=openai-terra`, { token, bindings })).status, 200);
  assert.equal((await call(`/v1/attachments/${terraId}`, { token, bindings })).status, 404);
  assert.equal((await call(`/v1/attachments/${terraId}`, { method: "DELETE", token, bindings })).status, 204);
  assert.equal(deletes, 3);
  fileTokens = maxDocumentTokens + 1;
  const excessive = await upload();
  assert.equal(excessive.status, 413);
  assert.equal((await excessive.json()).code, "FILE_CONTEXT_LIMIT");
  assert.equal(deletes, 4);
});

test("only OpenAI test devices can use Responses and D1 settles the reported token usage", async ({ mock }) => {
  const fetcher = globalThis.fetch;
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "synthetic-openai-key", OPENAI_VISION: "true" };
  let calls = 0;
  mock.method(globalThis, "fetch", async (url, init) => {
    if (url !== "https://api.openai.com/v1/responses") return fetcher(url, init);
    calls += 1;
    assert.deepEqual(init.headers, {
      Authorization: `Bearer ${bindings.OPENAI_API_KEY}`, "Content-Type": "application/json", Accept: "text/event-stream",
    });
    assert.equal(JSON.parse(init.body).model, "gpt-6-luna");
    return new Response(
      'data: {"type":"response.output_text.delta","delta":"测试回复"}\n\n'
      + 'data: {"type":"response.completed","response":{"usage":{"input_tokens":42,"output_tokens":11}}}\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  const testDevice = await pair("OpenAI 测试设备", ["mock", "openai"]);
  const mockDevice = await pair();
  const body = { ...question(), modelKey: "openai" };
  const denied = await call("/v1/chat/stream", { token: mockDevice.token, body, bindings });
  assert.equal(denied.status, 403);
  assert.equal(calls, 0);
  const unaffordable = await call("/v1/chat/stream", {
    token: testDevice.token, body: { ...body, searchMode: "on" }, globalUnits: 5_000, bindings,
  });
  assert.equal(unaffordable.status, 429);
  assert.equal(calls, 0);
  const config = await (await call("/v1/config", { token: testDevice.token, bindings })).json();
  const openai = config.models.find(({ key }) => key === "openai");
  assert.equal(openai?.label, "GPT-6 Luna");
  assert.equal(openai?.vision, true);
  const result = await call("/v1/chat/stream", { token: testDevice.token, body, bindings, headers: privateClientHeaders });
  const events = await readChat(result);
  assert.equal(events.find(({ event }) => event === "delta")?.data.text, "测试回复");
  assert.deepEqual(events.at(-1).data.usage, { inputTokens: 42, outputTokens: 11 });
  assert.equal(calls, 1);
  const usage = await (await call("/v1/usage", { token: testDevice.token })).json();
  assert.equal(usage.usedUnits, 53);
  assert.equal(usage.pendingUnits, 0);
});

test("GPT and Gemini read the selected user page via Google and settle both models without creating a search turn", async ({ mock }) => {
  const { token } = await pair("网页阅读", ["openai", "gemini"]);
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "chat", GEMINI_ENABLED: "true",
    GEMINI_API_KEY: "reader", GEMINI_MODEL: "gemini-4-hydrogen", PAGE_READER_PROVIDER: "gemini",
    WEB_SEARCH_PROVIDER: "shared-gemini", IMAGE_SEARCH_PROVIDER: "off" };
  const page = "https://example.org/second?lang=zh";
  const msg = (role, text) => ({ role, parts: [{ type: "text", text }] });
  const messages = [msg("user", "链接 https://example.org/first 和 " + page + "#sources"),
    msg("assistant", "收到 https://example.org/unrelated"), msg("user", "只看第二个链接，它推荐什么？")];
  const args = { page_numbers: [2], question: "推荐什么？" };
  const text = "推荐薄荷茶。";
  const stream = (...records) => new Response(records.map(r => "data: " + JSON.stringify(r) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } });
  let reads = 0;
  mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    if (url.endsWith(":generateContent")) {
      reads++;
      assert.match(url, /gemini-3\.1-flash-lite:generateContent$/);
      assert.deepEqual(data.tools, [{ urlContext: {} }]);
      assert.deepEqual(JSON.parse(data.contents[0].parts[0].text), { urls: [page], question: args.question });
      return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP",
        urlContextMetadata: { urlMetadata: [{ retrievedUrl: page, urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }] } }],
        usageMetadata: { promptTokenCount: 12, toolUsePromptTokenCount: 100, totalTokenCount: 121 } });
    }
    if (url.includes("openai.com")) {
      const done = output => ({ type: "response.completed", response: { output, usage: { input_tokens: 5, output_tokens: 2 } } });
      if (data.input.at(-1).type !== "function_call_output") {
        assert.ok(data.tools.some(t => t.name === "read_web_pages"));
        return stream(done([{ type: "function_call", name: "read_web_pages", arguments: JSON.stringify(args), call_id: "read" }]));
      }
      assert.equal(data.tool_choice, "none");
      assert.equal(JSON.parse(data.input.at(-1).output).notes, text);
      return stream({ type: "response.output_text.delta", delta: text }, done([]));
    }
    const reply = data.contents.at(-1).parts[0].functionResponse;
    const gemini = part => stream({ candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 5, totalTokenCount: 7 } });
    if (!reply) {
      assert.ok(data.tools[0].functionDeclarations.some(t => t.name === "read_web_pages"));
      return gemini({ thoughtSignature: "signature", functionCall: { id: "read", name: "read_web_pages", args } });
    }
    assert.equal(data.tools, undefined);
    assert.equal(data.contents.at(-2).parts[0].thoughtSignature, "signature");
    assert.equal(reply.id, "read");
    assert.equal(reply.response.notes, text);
    return gemini({ text });
  });
  for (const modelKey of ["openai-terra", "gemini-4-hydrogen"]) {
    const response = await call("/v1/chat/stream?grounding=1&replaceText=1", { token, bindings,
      body: { ...question(), messages, modelKey, searchMode: "auto" } });
    const events = await readChat(response);
    assert.ok(!events.some(e => e.data.phase === "searching"));
    assert.equal(events.find(e => e.event === "delta")?.data.text, text);
    const done = events.at(-1);
    assert.equal(done.event, "done");
    assert.equal(done.data.searchSuggestionsHtml, undefined);
    assert.deepEqual(done.data.citations.map(c => c.url), [page]);
    assert.equal(done.data.usage.inputTokens, 122);
    assert.equal(done.data.usage.outputTokens, 13);
  }
  assert.equal(reads, 2);
  const usage = await (await call("/v1/usage", { token })).json();
  assert.equal(usage.usedUnits, 270);
  assert.equal(usage.pendingUnits, 0);
});

test("page selection enforces the tool grant and daily budget before visiting a link", async ({ mock }) => {
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "chat", GEMINI_API_KEY: "reader",
    PAGE_READER_PROVIDER: "gemini", WEB_SEARCH_PROVIDER: "off", IMAGE_SEARCH_PROVIDER: "off" };
  const { token, deviceId } = await pair("网页工具", ["openai", "gemini"]);
  const ask = () => call("/v1/chat/stream", { token, bindings,
    body: { ...question("总结 https://example.org/article"), modelKey: "openai", searchMode: "auto" } });
  let chats = 0;
  let revoke = false;
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    chats++;
    assert.ok(JSON.parse(init.body).tools.some(t => t.name === "read_web_pages"));
    const db = platform.env.DB;
    if (revoke) await db.prepare("UPDATE devices SET models_json = ? WHERE id = ?").bind('["openai"]', deviceId).run();
    else {
      const reserved = await db.prepare("SELECT reserved_units FROM requests WHERE device_id = ? AND status = 'running'")
        .bind(deviceId).first("reserved_units");
      await db.prepare("UPDATE devices SET daily_units = ? WHERE id = ?").bind(reserved + 1, deviceId).run();
    }
    const output = [{ type: "function_call", name: "read_web_pages", call_id: "page",
      arguments: JSON.stringify({ page_numbers: [1], question: "概括" }) }];
    return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output,
      usage: { input_tokens: 5, output_tokens: 2 } } }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  assert.equal((await readChat(await ask())).at(-1).data.code, "DAILY_QUOTA");
  await platform.env.DB.prepare("UPDATE devices SET daily_units = 10000000 WHERE id = ?").bind(deviceId).run();
  revoke = true;
  assert.equal((await readChat(await ask())).at(-1).data.code, "SEARCH_FORBIDDEN");
  assert.equal((await ask()).status, 400);
  assert.equal(chats, 2);
  assert.equal((await (await call("/v1/usage", { token })).json()).usedUnits, 14);
});

test("cross-provider search checks both grants at admission and again before sending the query", async ({ mock }) => {
  const single = await pair("普通搜索", ["openai"]);
  const dual = await pair("共享搜索", ["openai", "gemini"]);
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "fixture", GEMINI_API_KEY: "fixture",
    WEB_SEARCH_PROVIDER: "shared-gemini", IMAGE_SEARCH_PROVIDER: "off" };
  const upstream = [];
  mock.method(globalThis, "fetch", async url => {
    upstream.push(url);
    assert.equal(url, "https://api.openai.com/v1/responses");
    await platform.env.DB.prepare("UPDATE devices SET models_json = ? WHERE id = ?").bind('["openai"]', dual.deviceId).run();
    const output = [{ type: "function_call", name: "request_web_search", arguments: '{"query":"公共地图"}',
      call_id: "query", status: "completed" }];
    return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output,
      usage: { input_tokens: 5, output_tokens: 2 } } }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const ask = token => call("/v1/chat/stream?grounding=1", { token, bindings, globalUnits: 10_000_000,
    body: { ...question("查找公共地图"), modelKey: "openai", searchMode: "on" } });
  assert.equal((await ask(single.token)).status, 400);
  assert.deepEqual(upstream, []);
  const result = await readChat(await ask(dual.token));
  assert.equal(result.at(-1).data.code, "SEARCH_FORBIDDEN");
  assert.deepEqual(upstream, ["https://api.openai.com/v1/responses"]);
  assert.equal((await (await call("/v1/usage", { token: dual.token })).json()).usedUnits, 7);
});

test("Google follow-ups route only the selected answer to grounding and keep search history out of resumable jobs", async ({ mock }) => {
  const { token } = await pair("搜索追问", ["openai", "gemini"]);
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "fixture", GEMINI_API_KEY: "fixture",
    WEB_SEARCH_PROVIDER: "shared-gemini", IMAGE_SEARCH_PROVIDER: "off" };
  const msg = (role, text) => ({ role, parts: [{ type: "text", text }] });
  const messages = [msg("user", "第一份资料"), msg("assistant", googleSearchTurnNote(1)),
    msg("user", "第二份资料"), msg("assistant", googleSearchTurnNote(2)), msg("user", "核实第二份资料的年份")];
  const history = [{ turn: 1, answer: "只属于第一个结果的内容" }, { turn: 2, answer: "只属于第二个结果的内容" }];
  const query = "核实第二份资料的出版年份";
  const answer = "出版年份是 2020 年。";
  const url = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/test?ref=2";
  const calls = [];
  const send = (providers, googleSearchHistory) => call("/v1/chat/stream?grounding=1&replaceText=1&resume=1",
    { token, bindings: providers, globalUnits: 10_000_000, body: { ...question(), modelKey: "openai", searchMode: "auto", messages, googleSearchHistory } });
  mock.method(globalThis, "fetch", async (endpoint, init) => {
    const body = JSON.parse(init.body);
    assert.ok(!init.body.includes(history[0].answer));
    if (endpoint === "https://api.openai.com/v1/responses") {
      calls.push("router");
      assert.ok(!init.body.includes(history[1].answer));
      assert.ok(init.body.includes("第一份资料") && init.body.includes("第二份资料"));
      assert.ok(body.tools.some(tool => tool.name === "refine_web_search"));
      const output = [{ type: "function_call", name: "refine_web_search", call_id: "follow-up", status: "completed",
        arguments: JSON.stringify({ query, turn: 2 }) }];
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output, usage: { input_tokens: 8, output_tokens: 2 } } }) + "\n\n",
        { headers: { "Content-Type": "text/event-stream" } });
    }
    assert.equal(new URL(endpoint).hostname, "generativelanguage.googleapis.com");
    const foundPrevious = body.contents[0].parts.some(p => p.text === history[1].answer);
    assert.equal(body.contents[0].parts.at(-1).text, query);
    assert.ok(!init.body.includes("第一份资料"));
    calls.push(foundPrevious ? "refine" : "fresh");
    return Response.json({ candidates: [{ content: { parts: [{ text: answer }] }, finishReason: "STOP",
      groundingMetadata: { groundingChunks: [{ web: { uri: url, title: "docs.github.com" } }],
        groundingSupports: [{ segment: { text: answer }, groundingChunkIndices: [0] }],
        searchEntryPoint: { renderedContent: "<div>search suggestions</div>" } } }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4 } });
  });
  const jobs = [];
  const withStorage = { ...bindings, REPLIES: { idFromName: name => name, get: () => ({
    fetch: (_url, init) => { jobs.push(JSON.parse(init.body)); return new Response(); },
  }) } };
  for (const previous of [history, undefined]) {
    const done = (await readChat(await send(withStorage, previous))).at(-1);
    assert.equal(done.event, "done", done.data.code);
    assert.ok(done.data.searchSuggestionsHtml);
    assert.deepEqual(done.data.citations, [{ url, title: "docs.github.com", siteName: "GitHub Docs", range: { start: 0, end: answer.length } }]);
    assert.equal(done.data.usage.inputTokens, 15);
  }
  assert.deepEqual(calls, ["router", "refine", "router", "fresh"]);
  assert.deepEqual(jobs, []);
  assert.equal((await send({ ...withStorage, WEB_SEARCH_PROVIDER: "openai" }, history)).status, 200);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].request.messages, messages);
  assert.ok(!JSON.stringify(jobs).includes("只属于") && !("googleSearchHistory" in jobs[0].request));
});

test("web search streams article titles and full URLs with site names for recognized hosts", async ({ mock }) => {
  const { token } = await pair("资料检索", ["openai"]);
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "search-fixture", WEB_SEARCH_PROVIDER: "openai" };
  const sources = [
    { url: "https://docs.github.com/en/search?version=latest#syntax", title: "Search syntax" },
    { url: "https://notes.example.org/article?id=7#details", title: "Search notes" },
  ];
  const answer = "两篇文章都介绍了搜索语法。";
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.ok(JSON.parse(init.body).tools.some(tool => tool.type === "web_search"));
    const annotations = sources.map(source => ({ type: "url_citation", ...source, start_index: 0, end_index: answer.length }));
    const events = [
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: answer },
      { type: "response.completed", response: { output: [{ type: "web_search_call", status: "completed" }, {
        type: "message", content: [{ type: "output_text", text: answer, annotations }],
      }], usage: { input_tokens: 10, output_tokens: 6 } } },
    ];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const body = { ...question("搜索语法"), modelKey: "openai", searchMode: "on" };
  const response = await call("/v1/chat/stream", { token, body, bindings });
  if (!response.ok) assert.fail(await response.text());
  const last = (await readChat(response)).at(-1);
  assert.equal(last.event, "done");
  const range = { start: 0, end: answer.length };
  assert.deepEqual(last.data.citations, [{ ...sources[0], range, siteName: "GitHub Docs" }, { ...sources[1], range }]);
});

test("an OpenAI access rejection releases its token reservation", async ({ mock }) => {
  const originalFetch = globalThis.fetch;
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "synthetic-openai-key" };
  mock.method(globalThis, "fetch", async (url, init) => url === "https://api.openai.com/v1/responses"
    ? new Response(null, { status: 403 })
    : originalFetch(url, init));
  const { token } = await pair("访问拒绝测试设备", ["openai"]);
  const response = await call("/v1/chat/stream", { token, body: { ...question(), modelKey: "openai" }, bindings });
  const events = await readChat(response);
  assert.equal(events.at(-1).data.code, "OPENAI_ACCESS_DENIED");
  const usage = await (await call("/v1/usage", { token })).json();
  assert.deepEqual([usage.requestCount, usage.usedUnits, usage.pendingUnits], [1, 0, 0]);
});

test("conversation titles use Luna once per conversation without blocking chat or voice", async ({ mock }) => {
  const originalFetch = globalThis.fetch;
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "synthetic-openai-key" };
  const { token, deviceId } = await pair("标题测试设备", ["openai"]);
  const { token: mockOnly } = await pair("仅模拟", ["mock"]);
  const question = "怎样在阳台种薄荷？";
  const reply = "用排水好的花盆，保持散射光。";
  const body = { conversationId: crypto.randomUUID(), question, reply };
  const started = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  let calls = 0;
  mock.method(globalThis, "fetch", async (url, init) => {
    if (url !== "https://api.openai.com/v1/responses") return originalFetch(url, init);
    calls++;
    const request = JSON.parse(init.body);
    assert.equal(request.model, "gpt-6-luna");
    assert.equal(request.reasoning.effort, "none");
    assert.deepEqual(JSON.parse(request.input), { question, reply });
    assert.deepEqual(request.prompt_cache_options, { mode: "explicit" });
    assert.match(request.instructions, /short title for the first exchange/);
    assert.equal(request.text.format.type, "json_schema");
    assert.equal(request.tools, undefined);
    assert.equal(request.store, false);
    started.resolve();
    return upstream.promise;
  });
  const title = (payload = body, device = token) => call("/v1/chat/title", { body: payload, token: device, bindings });
  assert.equal((await call("/v1/chat/title", { body, bindings })).status, 401);
  assert.equal((await title(body, mockOnly)).status, 403);
  assert.equal((await title({ ...body, question: "长".repeat(601) })).status, 400);
  assert.equal(calls, 0);
  const pending = title();
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail("Title did not reach OpenAI"))]);
    const normalReservation = await reserve(platform.env.DB, {
      requestId: crypto.randomUUID(), deviceId, modelKey: "openai", voice: true, units: 1,
      globalUnits: 10_000_000, now: Date.now(),
    });
    assert.equal(normalReservation, "reserved");
    assert.equal((await title()).status, 409);
    assert.equal(calls, 1);
  } finally {
    upstream.resolve(Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: '{"title":"阳台种植薄荷"}' }] }],
      usage: { input_tokens: 175, output_tokens: 8 },
    }));
  }
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: "阳台种植薄荷" });
  const usage = await (await call("/v1/usage", { token })).json();
  assert.deepEqual([usage.requestCount, usage.voiceRequestCount, usage.usedUnits, usage.pendingUnits], [2, 1, 183, 0]);
});

test("a custom OpenAI catalogue can generate a title without exposing Luna in the model list", async ({ mock }) => {
  const { token } = await pair("标题", ["openai"]);
  const key = "openai-chat";
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "fixture",
    MODEL_CATALOG: JSON.stringify({ models: [{ provider: "openai", key, id: "gpt-6.1-terra", label: "Terra" }] }) };
  const upstream = mock.method(globalThis, "fetch", async () => Response.json({
    status: "completed", usage: { input_tokens: 10, output_tokens: 2 },
    output: [{ type: "message", content: [{ type: "output_text", text: '{"title":"雨天散步"}' }] }],
  }));
  const body = { conversationId: crypto.randomUUID(), modelKey: key, question: "雨天散步要带什么？" };
  const response = await call("/v1/chat/title", { token, bindings, body });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { title: "雨天散步" });
  assert.equal(JSON.parse(upstream.mock.calls[0].arguments[1].body).model, "gpt-6-luna");
});

test("gateway accepts a bounded user image and reserves units before streaming", async () => {
  const { token } = await pair();
  const body = question("这张图里有什么？");
  const jpegHeader = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 16, 0, 16, 1, 1, 0x11, 0, 0xff, 0xd9];
  const image = { type: "inlineImage", mimeType: "image/jpeg", data: Buffer.from(jpegHeader).toString("base64") };
  body.messages[0].parts.push(image);

  const overQuota = await call("/v1/chat/stream", { body, token, globalUnits: 1024 });
  assert.equal(overQuota.status, 429);
  const response = await call("/v1/chat/stream", { body, token });
  assert.equal(response.status, 200);
  const events = await readChat(response);
  assert.match(events.find(({ event }) => event === "delta").data.text, /收到图片及问题/);
  assert.equal(events.at(-1).event, "done");
});

test("gateway rejects oversized images, malformed Base64, duplicate images and unavailable vision", async () => {
  const { token } = await pair("图像边界测试", ["mock", "openai"]);
  const jpegHeader = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 16, 0, 16, 1, 1, 0x11, 0, 0xff, 0xd9];
  const image = { type: "inlineImage", mimeType: "image/jpeg", data: Buffer.from(jpegHeader).toString("base64") };
  const oversized = [...jpegHeader];
  oversized[7] = 16;
  const body = question();
  const parts = body.messages[0].parts;
  const bindings = { OPENAI_ENABLED: "true", OPENAI_API_KEY: "synthetic-key" };
  const check = async (code) => {
    const response = await call("/v1/chat/stream", { body, token, bindings });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, code);
  };
  parts.push({ ...image, data: Buffer.from(oversized).toString("base64") });
  await check("INVALID_IMAGE");
  parts[1] = { ...image, data: `!${image.data.slice(1)}` };
  await check("INVALID_IMAGE");
  parts[1] = { ...image, data: "A".repeat(2_796_208) };
  await check("INVALID_CHAT");
  parts[1] = image;
  parts.push(image);
  await check("INVALID_CHAT");
  parts.pop();
  body.modelKey = "openai";
  await check("VISION_UNSUPPORTED");
  assert.equal((await (await call("/v1/usage", { token })).json()).requestCount, 0);
});

test("gateway exposes health and CORS while requiring pairing for app routes", async () => {
  const health = await call("/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).protocolVersion, 1);
  const denied = await call("/v1/config");
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).code, "DEVICE_UNAUTHORIZED");
  const allowed = await call("/v1/chat/stream", {
    method: "OPTIONS", headers: { Origin: "https://localhost", "Access-Control-Request-Method": "POST" },
  });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://localhost");
  const headers = { Origin: "http://127.0.0.1:5179", "Access-Control-Request-Method": "POST" };
  for (const enabled of [true, false]) {
    const response = await call("/v1/chat/stream", {
      method: "OPTIONS", headers, bindings: enabled ? { DEV_WEB_ENABLED: "true" } : {},
    });
    assert.equal(response.headers.get("access-control-allow-origin"), enabled ? headers.Origin : null);
  }
  const foreign = await call("/v1/config", { headers: { Origin: "https://example.test" } });
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
});

test("Android update metadata is published only when its matching APK exists", async () => {
  const bucket = platform.env.APP_RELEASES;
  const mockApk = new Uint8Array([0x50, 0x4b, 3, 4, 7]);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", mockApk)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  const release = { versionCode: 10, versionName: "0.1.9", sha256: hash, size: mockApk.length };
  const manifest = "android/latest.json";
  const file = `android/${hash}.apk`;
  const callRelease = (path) => call(path, { bindings: { APP_RELEASES: bucket } });
  try {
    assert.equal((await call("/v1/app-update")).status, 503);
    assert.equal((await callRelease("/v1/app-update")).status, 204);
    for (const invalid of ["{", "{}", " ".repeat(4097)]) {
      await bucket.put(manifest, invalid);
      assert.equal((await callRelease("/v1/app-update")).status, 503);
    }
    await bucket.put(manifest, JSON.stringify(release));
    assert.equal((await callRelease("/v1/app-update")).status, 503);
    assert.equal((await callRelease("/v1/app-update/" + hash)).status, 503);
    await bucket.put(file, mockApk.subarray(0, 2));
    assert.equal((await callRelease("/v1/app-update")).status, 503);
    assert.equal((await callRelease("/v1/app-update/" + hash)).status, 503);
    await bucket.put(file, mockApk);
    assert.deepEqual(await (await callRelease("/v1/app-update")).json(), release);
    assert.equal((await callRelease("/v1/app-update/" + "b".repeat(64))).status, 404);
    const response = await callRelease("/v1/app-update/" + hash);
    assert.equal(response.headers.get("Content-Type"), "application/vnd.android.package-archive");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), mockApk);
    await bucket.delete(manifest);
    assert.equal((await callRelease("/v1/app-update")).status, 204);
    assert.equal((await callRelease("/v1/app-update/" + hash)).status, 404);
  } finally {
    await bucket.delete([manifest, file]);
  }
});

test("one pairing code wins a race and revoked devices cannot reuse their token", async () => {
  const db = platform.env.DB;
  const { code } = await issuePairCode(db, "家庭测试");
  const responses = await Promise.all([call("/v1/pair", { body: { code } }), call("/v1/pair", { body: { code } })]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 400]);
  const { deviceId, label, token } = await responses.find(({ status }) => status === 201).json();
  assert.equal(label, "家庭测试");
  assert.equal((await call("/v1/config", { token })).status, 200);
  const count = await db.prepare("SELECT COUNT(*) AS count FROM devices").first("count");
  assert.equal(count, 1);
  const hash = await db.prepare("SELECT token_hash FROM devices WHERE id = ?").bind(deviceId).first("token_hash");
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.notEqual(hash, token);
  await db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").bind(deviceId).run();
  assert.equal((await call("/v1/config", { token })).status, 401);
});

test("expired pairing codes are rejected and repeated attempts are rate-limited", async () => {
  const { code } = await issuePairCode(platform.env.DB, "旧配对码", Date.now() - 86_401_000);
  const headers = { "CF-Connecting-IP": "192.0.2.1" };
  const attempt = () => call("/v1/pair", { body: { code }, headers });
  const first = await attempt();
  assert.equal(first.status, 400);
  const attempts = await Promise.all(Array.from({ length: 20 }, attempt));
  const limited = attempts.filter(({ status }) => status === 429);
  assert.ok(limited.length > 0);
  assert.match(limited[0].headers.get("retry-after"), /^\d+$/);
});

test("model allowlists carry over from pairing codes and gate configuration and generation", async () => {
  const bindings = {
    OPENAI_ENABLED: "true",
    OPENAI_API_KEY: "synthetic-openai-key",
    GEMINI_ENABLED: "true",
    GEMINI_MODEL: "gemini-test",
    GEMINI_API_KEY: "synthetic-test-key",
  };
  const ordinary = await pair();
  const scoped = await pair("模型测试", ["openai"]);
  const config = async (token) => (await call("/v1/config", { token, bindings })).json();
  assert.deepEqual((await config(ordinary.token)).models.map(({ key }) => key), ["mock"]);
  const openai = await config(scoped.token);
  assert.deepEqual(openai.models.map(({ key }) => key), ["openai-terra", "openai-sol", "openai"]);
  assert.equal(openai.defaultModelKey, "openai-terra");
  assert.ok(openai.models.every(({ searchModes }) => searchModes.includes("auto")));
  assert.ok(openai.models.every(({ imageSearch }) => imageSearch === true));

  const denied = await call("/v1/chat/stream", {
    token: ordinary.token, body: { ...question(), modelKey: "openai-sol" }, bindings,
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "MODEL_FORBIDDEN");
  const usage = await (await call("/v1/usage", { token: ordinary.token })).json();
  assert.equal(usage.requestCount, 0);
  assert.equal(await reserve(platform.env.DB, {
    deviceId: ordinary.deviceId, requestId: crypto.randomUUID(), modelKey: "openai-sol",
    units: 20, globalUnits: 1000, now: Date.now(),
  }), "forbidden");
  assert.equal(await reserve(platform.env.DB, {
    deviceId: scoped.deviceId, requestId: crypto.randomUUID(), modelKey: "openai-sol",
    units: 20, globalUnits: 1000, now: Date.now(),
  }), "reserved");
});

test("pairing codes last one day and carry configurable limits to a device", async () => {
  const now = Date.now();
  const { token: defaultToken } = await pair();
  const defaultUsage = await (await call("/v1/usage", { token: defaultToken })).json();
  assert.equal(defaultUsage.dailyUnits, 10_000_000);
  assert.equal(defaultUsage.dailyRequests, 1_000);
  const { code, expiresAt } = await issuePairCode(platform.env.DB, "配置额度", now, ["openai"], {
    dailyTokens: 560_000, dailyRequests: 75,
  });
  assert.equal(expiresAt - now, 86_400_000);
  const paired = await call("/v1/pair", { body: { code } });
  assert.equal(paired.status, 201);
  const { token } = await paired.json();
  const usage = await (await call("/v1/usage", { token })).json();
  assert.equal(usage.dailyUnits, 560_000);
  assert.equal(usage.dailyRequests, 75);
  assert.equal((await call("/v1/pair", { body: { code } })).status, 400);
});

test("mock chat streams Unicode incrementally, then settles usage and deduplicates the request ID", async () => {
  const { token } = await pair();
  const body = question();
  const response = await call("/v1/chat/stream", { token, body });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
  const events = await readChat(response);
  assert.deepEqual(events[0], {
    event: "start", data: { requestId: body.requestId, messageId: events[0].data.messageId, modelKey: "mock" },
  });
  const deltas = events.filter(({ event }) => event === "delta");
  assert.ok(deltas.length > 1);
  assert.match(deltas.map(({ data }) => data.text).join(""), /你好！🐈‍⬛.*本地模拟回复/);
  assert.equal(events.at(-1).event, "done");
  const { usage } = events.at(-1).data;
  const daily = await (await call("/v1/usage", { token })).json();
  assert.equal(daily.requestCount, 1);
  assert.equal(daily.usedUnits, usage.inputTokens + usage.outputTokens);
  assert.equal(daily.pendingUnits, 0);
  const duplicate = await call("/v1/chat/stream", { token, body: { ...body, requestId: body.requestId.toUpperCase() } });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "DUPLICATE_REQUEST");
});

test("both providers receive the full previous answer at the UTF-8 limit and reject one extra byte before reservation", async ({ mock }) => {
  const { token } = await pair("长文续写", ["openai", "gemini"]);
  const bindings = {
    OPENAI_ENABLED: "true", OPENAI_API_KEY: "fixture", GEMINI_ENABLED: "true", GEMINI_API_KEY: "fixture",
    GEMINI_MODEL: "gemini-4-hydrogen", WEB_SEARCH_PROVIDER: "off",
  };
  const first = "写一篇文章";
  const next = "请继续";
  const room = defaultTextContextUnits - 3 * messageContextUnits - Buffer.byteLength(first + next);
  const width = Buffer.byteLength("文");
  const answer = "文".repeat(Math.floor(room / width)) + "a".repeat(room % width);
  const calls = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const result = url.endsWith("/responses")
      ? { type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 2 } } }
      : { candidates: [{ content: { parts: [{ text: "续文" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 20, totalTokenCount: 22 } };
    return new Response("data: " + JSON.stringify(result) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  for (const modelKey of ["openai-terra", "gemini-4-hydrogen"]) {
    const send = text => call("/v1/chat/stream", { token, bindings, body: {
      ...question(), modelKey, reasoningEffort: "medium", messages: [
        { role: "user", parts: [{ type: "text", text: first }] },
        { role: "assistant", parts: [{ type: "text", text: answer }] },
        { role: "user", parts: [{ type: "text", text }] },
      ],
    } });
    const accepted = await send(next);
    assert.equal(accepted.status, 200);
    assert.equal((await readChat(accepted)).at(-1).event, "done");
    const sent = calls.at(-1);
    assert.equal(sent.max_output_tokens ?? sent.generationConfig.maxOutputTokens, responseBudgets.medium);
    assert.equal(sent.input?.find(item => item.role === "assistant").content ?? sent.contents[1].parts[0].text, answer);
    const excessive = await send(next + "!");
    assert.equal(excessive.status, 413);
    assert.equal((await excessive.json()).code, "CONTEXT_LIMIT");
  }
  assert.equal(calls.length, 2);
  const usage = await (await call("/v1/usage", { token, bindings })).json();
  assert.deepEqual([usage.requestCount, usage.usedUnits, usage.pendingUnits], [2, 44, 0]);
});

test("invalid messages, excessive context, and incompatible capabilities are rejected before reservation", async () => {
  const { token } = await pair();
  const body = question();
  const unsupported = await call("/v1/chat/stream", { token, body: { ...body, searchMode: "on" } });
  assert.equal((await unsupported.json()).code, "UNSUPPORTED_CAPABILITY");
  const long = "长".repeat(Math.ceil(defaultTextContextUnits / Buffer.byteLength("长")));
  const excessive = await call("/v1/chat/stream", { token, body: question(long) });
  assert.equal(excessive.status, 413);
  assert.equal((await excessive.json()).code, "CONTEXT_LIMIT");
  const foreign = await call("/v1/chat/stream", { token, body: { ...body, providerUrl: "https://example.test" } });
  assert.equal(foreign.status, 400);
  const invalidRoles = await call("/v1/chat/stream", {
    token, body: { ...body, messages: [{ ...body.messages[0], role: "system" }] },
  });
  assert.equal(invalidRoles.status, 400);
  assert.equal((await (await call("/v1/usage", { token })).json()).requestCount, 0);
});

test("cancellation keeps the reservation and frees the generation slot", async () => {
  const { token } = await pair();
  const response = await call("/v1/chat/stream", { token, body: question() });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  const concurrent = await call("/v1/chat/stream", { token, body: question() });
  assert.equal((await concurrent.json()).code, "GENERATION_IN_PROGRESS");
  await reader.cancel();
  await Promise.all([...tasks]);
  const usage = await (await call("/v1/usage", { token })).json();
  assert.ok(usage.pendingUnits > 0);
  assert.equal(usage.usedUnits, usage.pendingUnits);
  const next = await call("/v1/chat/stream", { token, body: question() });
  assert.equal(next.status, 200);
  assert.equal((await readChat(next)).at(-1).event, "done");
});

test("concurrent devices cannot exceed the shared budget and released units can be reused", async () => {
  const first = await pair("甲");
  const second = await pair("乙");
  const globalUnits = 650;
  const devices = [first, second];
  const responses = await Promise.all(devices.map(({ token }) => call("/v1/chat/stream", { token, body: question(), globalUnits })));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 429]);
  const permitted = responses.find(({ status }) => status === 200);
  assert.equal((await readChat(permitted)).at(-1).event, "done");
  const denied = responses.findIndex(({ status }) => status === 429);
  assert.equal((await responses[denied].json()).code, "DAILY_QUOTA");
  const later = await call("/v1/chat/stream", { token: devices[denied].token, body: question(), globalUnits });
  assert.equal(later.status, 200);
  assert.equal((await readChat(later)).at(-1).event, "done");
});

test("the chat lease covers queueing, execution, file delivery and alarm recovery", async () => {
  const { deviceId } = await pair();
  const db = platform.env.DB;
  const request = question();
  assert.equal(await reserveReply(platform.env, { deviceId, request, units: 100 }), undefined);
  const { started, lease } = await db.prepare("SELECT created_at AS started, lease_expires_at AS lease FROM requests WHERE request_id=?")
    .bind(request.requestId).first();
  assert.equal(lease, started + replyLeaseMs);
  assert.ok(replyLeaseMs > queueLimitMs + replyWatchdogMs);
  assert.ok(replyWatchdogMs > generationLimitMs + deliveryLimitMs);
  assert.ok(generationIdleMs < generationLimitMs);
  const options = { deviceId, modelKey: "mock", units: 100, globalUnits: 1000, requestId: crypto.randomUUID() };
  assert.equal(await reserve(db, { ...options, now: started + 181_000 }), "busy");
  assert.equal(await reserve(db, { ...options, now: lease + 1 }), "reserved");
});

test("expired generation leases free the slot while their reserved usage remains accounted", async () => {
  const { token, deviceId } = await pair();
  const db = platform.env.DB;
  const now = new Date().setUTCHours(12, 0, 0, 0);
  const options = { deviceId, modelKey: "mock", now, units: 100, globalUnits: 1000 };
  assert.equal(await reserve(db, { ...options, requestId: crypto.randomUUID(), now: options.now - 181_000 }), "reserved");
  assert.equal(await reserve(db, { ...options, requestId: crypto.randomUUID() }), "reserved");
  const usage = await (await call("/v1/usage", { token })).json();
  assert.equal(usage.requestCount, 2);
  assert.equal(usage.pendingUnits, 200);
  const asOfNoon = await dailyUsage(db, deviceId, now);
  assert.deepEqual([asOfNoon.inFlightUnits, asOfNoon.unconfirmedUnits], [100, 100]);
});

test("unknown reservations and confirmed usage remain distinct after settlement", async () => {
  const { deviceId } = await pair();
  const db = platform.env.DB;
  const now = Date.now();
  for (const usage of [undefined, { inputTokens: 14, cachedInputTokens: 10, outputTokens: 2 }]) {
    const requestId = crypto.randomUUID();
    assert.equal(await reserve(db, { deviceId, modelKey: "mock", requestId, now, units: 100, globalUnits: 2000 }), "reserved");
    await settle(db, deviceId, requestId, usage);
  }
  const daily = await dailyUsage(db, deviceId, now);
  assert.deepEqual([daily.usedUnits, daily.pendingUnits, daily.inFlightUnits, daily.unconfirmedUnits], [116, 100, 0, 100]);
});
