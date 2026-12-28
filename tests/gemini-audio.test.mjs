import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { geminiVoices, voiceMaxWavSpeechBytes } from "@kuroneko/protocol/voice";
import { speakGemini, transcribeGemini } from "../apps/gateway/src/gemini-audio.ts";

function wave(rate, samples = 4000) {
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}
const asBuffer = bytes => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const playback = { requestId: "playback", voice: "Puck", text: "今天我在读 API 文档。" };
const audioResult = (data, mime = "audio/wav", status = "completed") => Response.json({
  status, steps: [{ type: "model_output", content: [{ type: "audio", mime_type: mime, data }] }],
});

test("Gemini transcription sends the supplied PCM recording and extracts only the transcript", async () => {
  const bytes = wave(16000);
  const signal = AbortSignal.timeout(5000);
  const transcript = await transcribeGemini("fixture", asBuffer(bytes), signal, async (url, request) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions");
    assert.equal(request.signal, signal);
    assert.equal(request.headers["x-goog-api-key"], "fixture");
    const body = JSON.parse(request.body);
    assert.equal(request.headers["Api-Revision"], "2026-05-20");
    assert.deepEqual(body, {
      model: "gemini-3.5-transcribe", store: false,
      input: [{ type: "audio", mime_type: "audio/wav", data: bytes.toString("base64") }],
      generation_config: { transcription_config: { mode: { type: "verbatim" } } },
    });
    return Response.json({ status: "completed", steps: [
      { type: "user_input", content: [{ type: "text", text: "ignored" }] },
      { type: "model_output", content: [{ type: "text", text: " 请查 " }, { type: "text", text: "API 文档。 " }] },
    ] });
  });
  assert.equal(transcript, "请查 API 文档。");
  const silent = await transcribeGemini("fixture", asBuffer(bytes), signal, async () =>
    Response.json({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "" }] }] }));
  assert.equal(silent, "");
  for (const steps of [undefined, [], [{ type: "user_input" }]]) {
    assert.equal(await transcribeGemini("fixture", asBuffer(bytes), signal, async () =>
      Response.json({ status: "completed", steps, usage: { total_output_tokens: 0 } })), "");
  }
  await assert.rejects(transcribeGemini("fixture", asBuffer(wave(16000, 0)), signal, () => assert.fail("empty WAV must not be sent")), { code: "VOICE_INPUT_REJECTED" });
  for (const result of [
    { status: "failed", steps: [{ type: "model_output", content: [{ type: "text", text: "partial" }] }] },
    { status: "completed" },
    { status: "completed", usage: { total_output_tokens: 1 } },
    { status: "completed", steps: {}, usage: { total_output_tokens: 0 } },
    { status: "completed", steps: [{ type: "user_input", content: [{ type: "text", text: "input" }] }] },
    { status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: 123 }] }] },
    { status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "x".repeat(6001) }] }] },
  ]) await assert.rejects(transcribeGemini("fixture", asBuffer(bytes), signal, async () => Response.json(result)), { code: "VOICE_INVALID_RESULT" });
});

test("Flash-Lite speech generation keeps the requested text separate from the style and verifies the WAV", async () => {
  const pcm = wave(24000);
  const signal = AbortSignal.timeout(1000);
  const result = await speakGemini("fixture", playback, signal, async (url, request) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/interactions");
    assert.equal(request.signal, signal);
    const body = JSON.parse(request.body);
    assert.equal(body.store, false);
    assert.equal(body.model, "gemini-3.8-flash-lite-tts");
    assert.deepEqual(body.response_format, { type: "audio" });
    assert.deepEqual(body.generation_config.speech_config, [{ voice: "Puck" }]);
    const [part] = body.input[0].content;
    assert.equal(part.text, playback.text);
    assert.equal(part.annotations[0].type, "speech_metadata");
    assert.match(part.annotations[0].style, /verbatim/);
    return audioResult(pcm.toString("base64"));
  });
  assert.deepEqual(Buffer.from(result), pcm);
  assert.equal(result.byteLength, pcm.byteLength);
  await assert.rejects(speakGemini("fixture", { ...playback, voice: "sage" }, signal, () => assert.fail("OpenAI voice must not be sent")), { code: "INVALID_SPEECH_REQUEST" });
});

test("Gemini audio rejects bad formats, incomplete responses, oversized bodies and upstream errors", async () => {
  const truncated = wave(24000).subarray(0, 250);
  const cases = [
    () => audioResult(""),
    () => audioResult("invalid%%%"),
    () => audioResult(wave(24000, 0).toString("base64")),
    () => audioResult(wave(16000).toString("base64")),
    () => audioResult(truncated.toString("base64")),
    () => audioResult(wave(24000).toString("base64"), "audio/mpeg"),
    () => audioResult(wave(24000).toString("base64"), "audio/wav", "failed"),
    () => new Response("{}", { headers: { "Content-Type": "application/json", "Content-Length": String(voiceMaxWavSpeechBytes * 2) } }),
    () => new Response("not JSON", { headers: { "Content-Type": "application/json" } }),
    () => Response.json(null),
    () => Response.json({ status: "completed", steps: {} }),
  ];
  for (const response of cases) await assert.rejects(speakGemini("fixture", playback, AbortSignal.timeout(1000), response), { code: "VOICE_INVALID_RESULT" });
  for (const [status, code] of [[400, "VOICE_INPUT_REJECTED"], [403, "VOICE_ACCESS_DENIED"], [429, "VOICE_RATE_LIMITED"]]) {
    await assert.rejects(speakGemini("fixture", playback, AbortSignal.timeout(1000), () => new Response(null, { status })), { code });
  }
  const controller = new AbortController();
  const pending = speakGemini("fixture", playback, controller.signal, async () => new Response(new ReadableStream({}), { headers: { "Content-Type": "application/json" } }));
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, { name: "AbortError" });
});

test("all four bundled Gemini voice previews are playable and distinct", () => {
  const samples = geminiVoices.map(voice => {
    const bytes = readFileSync(new URL("../apps/mobile/public/voice-previews/gemini/" + voice + ".wav", import.meta.url));
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
    assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
    assert.equal(bytes.readUInt32LE(24), 24000);
    assert.ok(bytes.length > 24000 && bytes.length < 250_000);
    return bytes.toString("base64");
  });
  assert.equal(new Set(samples).size, geminiVoices.length);
});
