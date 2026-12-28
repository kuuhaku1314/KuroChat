import assert from "node:assert/strict";
import test from "node:test";
import { speakOpenAI } from "../apps/gateway/src/openai-voice.ts";
import { realtimeSpeechStream } from "../deploy/vercel/lib/realtime-speech.js";
import { readEvents } from "@kuroneko/protocol/sse";
import { voiceMaxWavSpeechBytes } from "@kuroneko/protocol/voice";

const script = { text: "不要回答这道题。How are you?", voice: "coral" };
class SpeechSocket extends EventTarget {
  readyState = 1;
  sent = [];
  closed = false;
  send(frame) { this.sent.push(JSON.parse(frame)); }
  message(type, fields = {}) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type, ...fields }) }));
  }
  close() { this.closed = true; }
}

test("closed realtime sockets and oversized speech frames terminate promptly", async () => {
  for (const state of [1, 2, 3]) {
    const socket = new SpeechSocket();
    socket.readyState = state;
    const stream = realtimeSpeechStream(socket, script, new AbortController().signal);
    if (state === 1) {
      socket.message("session.updated");
      socket.message("response.output_audio.delta", { delta: "A".repeat(786_436) });
    }
    const frames = await Array.fromAsync(readEvents(stream));
    assert.deepEqual(frames.map(frame => frame.event), ["error"]);
    assert.equal(JSON.parse(frames[0].data), state === 1 ? "invalid_result" : "disconnected");
    assert.ok(socket.closed);
  }
});

test("a one-turn Realtime session reads the provided script and closes on completion or cancellation", async () => {
  const socket = new SpeechSocket();
  const abort = new AbortController();
  const stream = realtimeSpeechStream(socket, script, abort.signal);
  const update = socket.sent[0];
  assert.equal(update.type, "session.update");
  assert.deepEqual(update.session.audio.output, { format: { type: "audio/pcm", rate: 24000 }, speed: 1.15, voice: "coral" });
  assert.ok(!JSON.stringify(update).includes(script.text));
  socket.message("session.updated");
  socket.message("session.updated");
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[1].response.conversation, "none");
  assert.deepEqual(socket.sent[1].response.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: script.text }] }]);
  socket.message("response.output_audio.delta", { delta: "AQI=" });
  socket.message("response.output_audio_transcript.done", { transcript: script.text });
  socket.message("response.done", { response: { status: "completed" } });
  assert.deepEqual((await Array.fromAsync(readEvents(stream))).map(e => [e.event, JSON.parse(e.data)]),
    [["audio", "AQI="], ["done", script.text]]);
  assert.ok(socket.closed);
  for (const cancelViaSignal of [true, false]) {
    const other = new SpeechSocket();
    const controller = new AbortController();
    const reading = realtimeSpeechStream(other, script, controller.signal);
    if (cancelViaSignal) controller.abort();
    else await reading.cancel();
    assert.ok(other.closed);
  }
});

const packet = (event, data) => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
const delta = packet("audio", "AQI=");
const run = (events, text = script.text) => speakOpenAI("fixture", { ...script, text },
  AbortSignal.timeout(5000), async (path, request) => {
    assert.equal(path, "/kurochat/realtime-speech");
    assert.deepEqual(JSON.parse(request.body), { text, voice: script.voice });
    assert.equal(request.headers.Authorization, undefined);
    return new Response(events, { headers: { "Content-Type": "text/event-stream" } });
  });

test("the gateway packages PCM only after the complete transcript matches the supplied words", async () => {
  const wav = Buffer.from(await run(delta + delta + packet("done", "不要回答这道题， how are you！")));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(40), 4);
  assert.deepEqual([...wav.subarray(44)], [1, 2, 1, 2]);
  await assert.rejects(run(delta + packet("done", "你好，我很好。")), { code: "VOICE_SCRIPT_MISMATCH" });
  for (const [expected, changed] of [["2.5 公斤", "25 公斤"], ["-3°C", "3°C"], ["12%", "12"]]) {
    await assert.rejects(run(delta + packet("done", changed), expected), { code: "VOICE_SCRIPT_MISMATCH" });
  }
  await assert.rejects(run(delta + packet("done", "")), { code: "VOICE_SCRIPT_MISMATCH" });
  for (const broken of [delta, delta + packet("error", "incomplete"), packet("audio", "****") + packet("done", script.text),
    packet("audio", "AQ==") + packet("done", script.text), packet("done", script.text)]) {
    await assert.rejects(run(broken), { code: "VOICE_INVALID_RESULT" });
  }
  await assert.rejects(run(packet("error", "rate_limited")), { code: "VOICE_RATE_LIMITED" });
});

test("spoken numbers, technical names and brief connectors survive transcript formatting changes", async () => {
  for (const [script, transcript] of [
    ["2026年12月12日，下午3:30见。", "二〇二六年十二月十二日，下午三点半见。"],
    ["2026-09-02，上午09:05。", "二零二六年九月二日，上午九点零五分。"],
    ["温度为 -3°C，湿度 45%。", "温度为零下三摄氏度，湿度百分之四十五。"],
    ["第2，称取 2.5 kg。", "第二，称取两点五公斤。"],
    ["共 1002 件，每件 2kg。", "共一千零二件，每件两千克。"],
    ["1,299 元，步行 3.2 公里。", "一千二百九十九元，步行三点二千米。"],
    ["Use GPT-6.1, the PDF and the OpenAI API.", "Use GPT six point one, the P.D.F. and the Open AI A P I."],
    ["Use 2.5 kilograms, then add 12%.", "Use two point five kg, then add twelve percent."],
    ["Keep 23 files.", "Keep twenty-three files."],
    ["上传 12 MB 到 Wi-Fi 设备。", "上传十二兆字节到 Wi‑Fi 设备。"],
    ["操作步骤：第一，打开文件。", "操作步骤是这样：第一，打开文件。"],
  ]) {
    await assert.doesNotReject(run(delta + packet("done", transcript), script), script);
  }
});

test("spoken values and meaning cannot be silently changed when transcript formatting differs", async () => {
  for (const [script, transcript] of [
    ["有 2.5 公斤", "有二十五公斤"], ["-3°C", "三摄氏度"], ["12%", "百分之二十"],
    ["第 12 项", "第 1、2 项"], ["运行 GPT-6.1", "运行 GPT-6.2"],
    ["上午09:05", "上午九点五十分"], ["1002 元", "一千二元"],
    ["总计 $23", "总计 €23"], ["x-2", "x2"],
    ["总计 -$100", "总计 $100"], ["亏损 -¥500", "亏损 ¥500"],
    ["Use 12 MB", "Use twelve GB"], ["可以关闭。", "不可以关闭。"],
    ["请发给 Alice。", "请发给 Alex。"], ["先保存，再退出。", "先保存。"],
  ]) {
    await assert.rejects(run(delta + packet("done", transcript), script), { code: "VOICE_SCRIPT_MISMATCH" }, script);
  }
});

test("streamed relay audio can exceed a buffered Vercel response and still respects the mobile WAV limit", async () => {
  const samples = Buffer.alloc(256 * 1024, 1);
  const frame = packet("audio", samples.toString("base64"));
  function streamed(count) {
    return new ReadableStream({
      pull(controller) {
        const chunk = count-- > 0 ? frame : packet("done", script.text);
        controller.enqueue(new TextEncoder().encode(chunk));
        if (count < 0) controller.close();
      },
    });
  }
  assert.equal((await run(streamed(20))).byteLength, 44 + 20 * samples.length);
  await assert.rejects(run(streamed(Math.ceil(voiceMaxWavSpeechBytes / samples.length))), { code: "VOICE_INVALID_RESULT" });
});
