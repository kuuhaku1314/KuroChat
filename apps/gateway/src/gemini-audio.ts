import type { SpeechRequest } from "@kuroneko/protocol";
import { voiceBelongsTo, voiceMaxRecordingBytes, voiceMaxWavSpeechBytes, voiceSampleRate } from "@kuroneko/protocol/voice";
import { geminiOrigin } from "./gemini-api.ts";
import { ProviderError } from "./provider.ts";

const readStyle = "Use a warm, naturally brisk conversational voice with clear pronunciation and short pauses. " +
  "Read the supplied text verbatim in its original language. Keep Mandarin and English natural. Do not add introductions, explanations or translations.";
const invalidResult = () => new ProviderError("VOICE_INVALID_RESULT", "Gemini 没有返回可用的语音结果，请重试。", true);

type Interaction = {
  status?: string;
  usage?: { total_output_tokens?: number };
  steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string; mime_type?: string; data?: string }> }>;
};

async function audioRequest(key: string, body: object, limit: number, signal: AbortSignal, fetcher: typeof fetch): Promise<Interaction> {
  signal.throwIfAborted();
  const response = await fetcher(geminiOrigin + "/v1beta/interactions", {
    method: "POST", redirect: "manual", signal,
    headers: { "x-goog-api-key": key, "Content-Type": "application/json", "Api-Revision": "2026-05-20" }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 400) throw new ProviderError("VOICE_INPUT_REJECTED", "Gemini 无法处理这次语音输入。");
    if ([401, 403, 404].includes(response.status)) throw new ProviderError("VOICE_ACCESS_DENIED", "Gemini 项目暂时无法使用所选语音模型。");
    if (response.status === 429) throw new ProviderError("VOICE_RATE_LIMITED", "Gemini 语音额度或请求频率受限，请稍后重试。", true);
    throw invalidResult();
  }
  if (!response.body || !response.headers.get("Content-Type")?.toLowerCase().startsWith("application/json") ||
    Number(response.headers.get("Content-Length")) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidResult();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw invalidResult();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return JSON.parse(chunks.join("")) as Interaction;
  } catch {
    signal.throwIfAborted();
    throw invalidResult();
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function pcmWave(bytes: Uint8Array<ArrayBuffer>, sampleRate: number): boolean {
  if (bytes.byteLength < 44) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(8) !== 0x57415645) return false;
  let format = false;
  let samples = false;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const tag = view.getUint32(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > bytes.byteLength) return false;
    if (tag === 0x666d7420) {
      if (format || size < 16 || view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1 ||
        view.getUint32(start + 4, true) !== sampleRate || view.getUint32(start + 8, true) !== sampleRate * 2 ||
        view.getUint16(start + 12, true) !== 2 || view.getUint16(start + 14, true) !== 16) return false;
      format = true;
    } else if (tag === 0x64617461) {
      if (!format || samples || !size || size % 2) return false;
      samples = true;
    }
  }
  return offset === bytes.byteLength && samples;
}

function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 16_384) parts.push(String.fromCharCode(...bytes.subarray(i, i + 16_384)));
  return btoa(parts.join(""));
}

export async function transcribeGemini(key: string, wav: ArrayBuffer, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const recording = new Uint8Array(wav);
  if (recording.length > voiceMaxRecordingBytes || !pcmWave(recording, voiceSampleRate)) {
    throw new ProviderError("VOICE_INPUT_REJECTED", "录音格式有误，请重新录制。");
  }
  const data = base64(recording);
  const result = await audioRequest(key, {
    model: "gemini-3.5-transcribe", store: false,
    input: [{ type: "audio", mime_type: "audio/wav", data }],
    generation_config: { transcription_config: { mode: { type: "verbatim" } } },
  }, data.length + 65_536, signal, fetcher);
  if (result?.status !== "completed") throw invalidResult();
  // A successful silent recording can have zero output tokens and no model step.
  if (result.usage?.total_output_tokens === 0 && (result.steps === undefined ||
      (Array.isArray(result.steps) && !result.steps.length))) return "";
  if (!Array.isArray(result.steps)) throw invalidResult();
  const parts = result.steps.filter(step => step?.type === "model_output" && Array.isArray(step.content))
    .flatMap(step => step.content ?? []).filter(part => part?.type === "text");
  if (!parts.length || parts.some(part => typeof part.text !== "string")) throw invalidResult();
  const text = parts.map(part => part.text).join("");
  if (text.length > 6000) throw invalidResult();
  return text.trim();
}

export async function speakGemini(key: string, { text, voice }: SpeechRequest, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<Uint8Array<ArrayBuffer>> {
  if (!voiceBelongsTo(voice, "gemini")) throw new ProviderError("INVALID_SPEECH_REQUEST", "所选音色与朗读服务不匹配。");
  const maxBase64 = 4 * Math.ceil(voiceMaxWavSpeechBytes / 3);
  const result = await audioRequest(key, {
    model: "gemini-3.8-flash-lite-tts", store: false,
    input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style: readStyle }] }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice }] },
  }, maxBase64 + 65_536, signal, fetcher);
  if (result?.status !== "completed" || !Array.isArray(result.steps)) throw invalidResult();
  const audio = result.steps.filter(step => step?.type === "model_output" && Array.isArray(step.content))
    .flatMap(step => step.content ?? []).findLast(part => part?.type === "audio");
  if (audio?.mime_type !== "audio/wav" || typeof audio.data !== "string" || !audio.data || audio.data.length > maxBase64) throw invalidResult();
  let raw: string;
  try { raw = atob(audio.data); } catch { throw invalidResult(); }
  if (raw.length > voiceMaxWavSpeechBytes) throw invalidResult();
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  if (!pcmWave(bytes, 24_000)) throw invalidResult();
  return bytes;
}
