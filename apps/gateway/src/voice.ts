import { speechRequestSchema, voiceRequestIdSchema } from "@kuroneko/protocol";
import { voiceBelongsTo, voiceMaxRecordingBytes, voiceMinSamples, voiceSampleRate, voiceWavHeaderBytes, type AudioProvider } from "@kuroneko/protocol/voice";
import { fail } from "./context.ts";
import type { GatewayContext } from "./context.ts";
import { openAIFetch, openAIRelay } from "./openai-relay.ts";
import { speakOpenAI, transcribeOpenAI } from "./openai-voice.ts";
import { speakGemini, transcribeGemini } from "./gemini-audio.ts";
import { ProviderError } from "./provider.ts";
import { modelsForDevice } from "./providers.ts";
import { modelGrant } from "./model-access.ts";
import { reserve, settleMedia } from "./repository.ts";

function validWav(wav: ArrayBuffer) {
  if (wav.byteLength < voiceWavHeaderBytes + voiceMinSamples * 2 ||
      wav.byteLength > voiceMaxRecordingBytes || wav.byteLength % 2) return false;
  const view = new DataView(wav);
  return view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57415645 &&
    view.getUint32(12) === 0x666d7420 && view.getUint32(36) === 0x64617461 &&
    view.getUint32(4, true) === wav.byteLength - 8 && view.getUint32(16, true) === 16 &&
    view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 &&
    view.getUint32(24, true) === voiceSampleRate && view.getUint32(28, true) === voiceSampleRate * 2 &&
    view.getUint16(32, true) === 2 && view.getUint16(34, true) === 16 &&
    view.getUint32(40, true) === wav.byteLength - voiceWavHeaderBytes;
}

async function runVoice(c: GatewayContext, requestId: string, provider: AudioProvider, call: (signal: AbortSignal) => Promise<Response>) {
  const deviceId = c.get("device").id;
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);
  const globalUnits = Number(c.env.GLOBAL_DAILY_UNITS);
  if (!Number.isSafeInteger(globalUnits) || globalUnits < 1) throw new Error("Invalid gateway quota configuration");
  const db = c.env.DB;
  const chatModel = c.req.query("modelKey");
  const result = await reserve(db, { requestId, deviceId, voice: true, modelKey: provider, capabilityGrant: chatModel ? modelGrant(chatModel) : undefined,
    units: 1, globalUnits, now: Date.now() });
  if (result === "revoked") return fail(c, 401, "DEVICE_UNAUTHORIZED", "请重新配对设备。");
  if (result === "forbidden") return fail(c, 403, "VOICE_FORBIDDEN", "这台设备未开通语音。");
  if (result === "duplicate") return fail(c, 409, "DUPLICATE_REQUEST", "该请求已提交。");
  if (result === "busy") return fail(c, 409, "GENERATION_IN_PROGRESS", "另一个请求仍在进行，请稍后再试。", true);
  if (result !== "reserved") return fail(c, 429, "DAILY_VOICE_QUOTA", "今日语音次数或设备使用额度已达上限。");

  const deadline = AbortSignal.timeout(60_000);
  const signal = AbortSignal.any([deadline, c.req.raw.signal]);
  let completed = false;
  try {
    signal.throwIfAborted();
    const response = await call(signal);
    completed = response.ok;
    return response;
  } catch (error) {
    if (deadline.aborted) return fail(c, 502, "VOICE_TIMEOUT", "等待语音超时，请重试。", true);
    if (error instanceof ProviderError) {
      const status = error.code === "VOICE_RATE_LIMITED" ? 429 : error.code === "VOICE_INPUT_REJECTED" ? 400 : 502;
      return fail(c, status, error.code, error.message, error.retryable);
    }
    return fail(c, 502, "VOICE_FAILED", "语音连接中断，请重试。", true);
  } finally {
    const task = settleMedia(db, deviceId, requestId, completed).catch(() => {
      console.error(JSON.stringify({ requestId, code: "VOICE_SETTLEMENT_FAILED" }));
    });
    c.executionCtx.waitUntil(task);
    await task;
  }
}

function audioService(c: GatewayContext, capability: "transcriptionProvider" | "speechProvider") {
  const chatModel = c.req.query("modelKey");
  const provider = modelsForDevice(c.env, c.get("device").modelKeys)
    .find(model => (chatModel === undefined || model.key === chatModel) && model[capability])?.[capability];
  const key = provider === "gemini" ? c.env.GEMINI_API_KEY?.trim() : c.env.OPENAI_API_KEY?.trim();
  if (provider && key) return { provider, key };
}

export async function transcribe(c: GatewayContext) {
  const service = audioService(c, "transcriptionProvider");
  if (!service) return fail(c, 403, "VOICE_FORBIDDEN", "这台设备未开通语音输入。");
  const id = voiceRequestIdSchema.safeParse(c.req.query("id"));
  if (!id.success) return fail(c, 400, "INVALID_VOICE_REQUEST", "录音编号有误，请重试。");
  if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "audio/wav") {
    return fail(c, 415, "INVALID_RECORDING", "录音格式有误，请重新录制。");
  }
  const wav = await c.req.arrayBuffer();
  if (!validWav(wav)) return fail(c, 400, "INVALID_RECORDING", "请录制 45 秒以内的清晰语音。");
  return runVoice(c, id.data, service.provider, async (signal) => {
    const text = service.provider === "gemini" ? await transcribeGemini(service.key, wav, signal)
      : await transcribeOpenAI(service.key, wav, signal, openAIFetch(c.env));
    return c.json({ text });
  });
}

export async function speak(c: GatewayContext) {
  const service = audioService(c, "speechProvider");
  if (!service) return fail(c, 403, "VOICE_FORBIDDEN", "这台设备未开通语音朗读。");
  const parsed = speechRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || !voiceBelongsTo(parsed.data.voice, service.provider)) {
    return fail(c, 400, "INVALID_SPEECH_REQUEST", "请检查朗读文本和当前服务支持的音色。");
  }
  return runVoice(c, parsed.data.requestId, service.provider, async (signal) => {
    if (service.provider === "gemini") return c.body(await speakGemini(service.key, parsed.data, signal), 200, { "Content-Type": "audio/wav" });
    return c.body(await speakOpenAI(service.key, parsed.data, signal, openAIRelay(c.env)), 200, { "Content-Type": "audio/wav" });
  });
}
