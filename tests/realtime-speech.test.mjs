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
