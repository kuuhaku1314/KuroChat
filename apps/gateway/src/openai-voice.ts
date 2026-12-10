import type { SpeechRequest } from "@kuroneko/protocol";
import { voiceMaxWavSpeechBytes } from "@kuroneko/protocol/voice";
import { readEvents } from "@kuroneko/protocol/sse";
import { realtimeSpeechStream, realtimeSpeechUrl } from "../../../deploy/vercel/lib/realtime-speech.js";
import type { openAIRelay } from "./openai-relay.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError } from "./provider.ts";

function badResponse() {
  return new ProviderError("VOICE_INVALID_RESULT", "语音服务未返回可用结果，请重试。", true);
}

async function checkAudioStatus(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 400) throw new ProviderError("VOICE_INPUT_REJECTED", "语音服务无法处理这次输入，请重试。");
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new ProviderError("VOICE_ACCESS_DENIED", "OpenAI 项目暂时无法使用语音服务。");
    }
    if (response.status === 429) throw new ProviderError("VOICE_RATE_LIMITED", "语音服务请求频率受限，请稍后再试。", true);
    throw badResponse();
  }
}

async function readAudioBody(response: Response, maxBytes: number) {
  if (!response.body) throw badResponse();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw badResponse();
      chunks.push(value);
    }
  } catch {
    throw badResponse();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function transcribeOpenAI(key: string, wav: ArrayBuffer, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const body = new FormData();
  body.set("model", "gpt-transcribe");
  body.set("file", new Blob([wav], { type: "audio/wav" }), "recording.wav");
  const response = await fetcher("https://api.openai.com/v1/audio/transcriptions", {
    body, signal, method: "POST", redirect: "manual", headers: openAIHeaders(key),
  });
  await checkAudioStatus(response);
  const bytes = await readAudioBody(response, 65_536);
  let result: { text?: unknown } | null;
  try { result = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw badResponse(); }
  if (typeof result?.text !== "string" || result.text.length > 6000) throw badResponse();
  return result.text.trim();
}

function wave(chunks: Uint8Array[], size: number) {
  const bytes = new Uint8Array(44 + size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, 36 + size, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint32(28, 48_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, size, true);
  let offset = 44;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes.buffer;
}

function spokenWords(text: string) {
  // Ignore typographic punctuation and Markdown, retaining signs, decimal
  // points and percentages in quantities so a changed value can't pass.
  return text.normalize("NFKC").toLowerCase().replace(/−/g, "-")
    .match(/[+-]?\d+(?:[.:/-]\d+)*%?|[\p{L}\p{M}]+/gu)?.join("") ?? "";
}

export async function speakOpenAI(key: string, { text, voice }: SpeechRequest, signal: AbortSignal, relay?: ReturnType<typeof openAIRelay>) {
  signal.throwIfAborted();
  let stream: ReadableStream<Uint8Array>;
  if (relay) {
    const response = await relay("/kurochat/realtime-speech", { method: "POST", signal,
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify({ text, voice }) });
    await checkAudioStatus(response);
    if (!response.body || !response.headers.get("Content-Type")?.startsWith("text/event-stream")) {
      await response.body?.cancel();
      throw badResponse();
    }
    stream = response.body;
  } else {
    const url = new URL(realtimeSpeechUrl);
    url.protocol = "https:";
    const upgrade = await fetch(url.href, { headers: { ...openAIHeaders(key), Upgrade: "websocket" }, redirect: "manual", signal });
    if (upgrade.status !== 101 || !upgrade.webSocket) {
      await checkAudioStatus(upgrade);
      await upgrade.body?.cancel();
      throw badResponse();
    }
    upgrade.webSocket.accept();
    stream = realtimeSpeechStream(upgrade.webSocket, { text, voice }, signal);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const { event, data } of readEvents(stream, undefined, 1_048_576)) {
    signal.throwIfAborted();
    const payload: unknown = JSON.parse(data);
    if (typeof payload !== "string") throw badResponse();
    if (event === "done") {
      if (!size || size % 2) throw badResponse();
      if (!payload.trim() || spokenWords(payload) !== spokenWords(text)) {
        throw new ProviderError("VOICE_SCRIPT_MISMATCH", "朗读与回复原文不一致，请重试。", true);
      }
      return wave(chunks, size);
    }
    if (event === "error" && payload === "rate_limited") {
      throw new ProviderError("VOICE_RATE_LIMITED", "语音服务请求频率受限，请稍后再试。", true);
    }
    if (event !== "audio" || !payload) throw badResponse();
    let raw: string;
    try { raw = atob(payload); } catch { throw badResponse(); }
    size += raw.length;
    if (size + 44 > voiceMaxWavSpeechBytes) throw badResponse();
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    chunks.push(bytes);
  }
  throw badResponse();
}
