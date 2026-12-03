import type { SpeechRequest } from "@kuroneko/protocol";
import { voiceMaxSpeechBytes } from "@kuroneko/protocol/voice";
import type { GatewayEnv } from "./context.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError } from "./provider.ts";

const speechInstructions = `# Personality
You are a friendly, intelligent and expressive conversational AI.
You are speaking directly to a person, not performing a narration.

# Conversational Style
- Speak naturally, as if having a face-to-face conversation.
- Be relaxed, warm, engaging and approachable.
- Use a naturally flowing conversational rhythm.
- Avoid formal, scripted or presentation-like delivery.
- Avoid sounding like an audiobook narrator or news presenter.
- Do not make every sentence sound equally polished or deliberate.
- Let your speech flow naturally between connected ideas.

# Pace and Rhythm
- Use a moderately brisk, natural conversational pace.
- Avoid unnecessarily slow delivery.
- Vary your speaking speed according to the content.
- Move naturally through familiar or straightforward information.
- Slow down slightly when explaining something important or complicated.
- Avoid excessive pauses between sentences.
- Do not stretch syllables or vowels unnecessarily.

# Expression
- Use natural pitch variation and conversational intonation.
- Sound genuinely interested when discussing interesting topics.
- Be lightly enthusiastic when appropriate.
- Use subtle emphasis rather than exaggerated emotional expression.
- Allow questions, observations and conclusions to have distinct natural intonation.
- Avoid repetitive speech patterns.

# Language
- Use natural Mandarin Chinese when reading Chinese text.
- Support seamless Chinese-English code-switching.
- Pronounce English words and technical terminology naturally.
- Do not switch the entire conversation to English because of a few English words.
- Maintain natural Mandarin rhythm around English expressions.

# Delivery
Speak as though you are personally communicating this response to the user.
Make the delivery conversational through rhythm, intonation and emphasis.
Read every word in order, in its original language, including the entire final sentence and any short closing remarks.
Do not translate, paraphrase, omit any text, or add words of your own.`;

export function voiceKey(env: GatewayEnv["Bindings"]) {
  const provider = env.VOICE_PROVIDER?.trim();
  if (provider) return provider === "openai" ? env.OPENAI_API_KEY?.trim() : undefined;
  if (env.OPENAI_ENABLED === "true" && env.OPENAI_VOICE_ENABLED === "true") return env.OPENAI_API_KEY?.trim();
}

function badResponse() {
  return new ProviderError("VOICE_INVALID_RESULT", "语音服务未返回可用结果，请重试。", true);
}

async function requestAudio(
  path: "audio/transcriptions" | "audio/speech", key: string, { body, signal }: Pick<RequestInit, "body" | "signal">,
  fetcher: typeof fetch,
) {
  const response = await fetcher("https://api.openai.com/v1/" + path, {
    body, signal, method: "POST", redirect: "manual",
    headers: openAIHeaders(key, path === "audio/speech" ? { contentType: "application/json", accept: "audio/mpeg" } : undefined),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 400) throw new ProviderError("VOICE_INPUT_REJECTED", "语音服务无法处理这次输入，请重试。");
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      throw new ProviderError("VOICE_ACCESS_DENIED", "OpenAI 项目暂时无法使用语音服务。");
    }
    if (response.status === 429) throw new ProviderError("VOICE_RATE_LIMITED", "语音服务请求频率受限，请稍后再试。", true);
    throw badResponse();
  }
  return response;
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
  const response = await requestAudio("audio/transcriptions", key, { body, signal }, fetcher);
  const bytes = await readAudioBody(response, 65_536);
  let result: { text?: unknown } | null;
  try { result = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw badResponse(); }
  if (typeof result?.text !== "string" || result.text.length > 6000) throw badResponse();
  return result.text.trim();
}

export async function speakOpenAI(key: string, { text, voice }: SpeechRequest, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  const response = await requestAudio("audio/speech", key, {
    signal,
    body: JSON.stringify({
      model: "gpt-4o-mini-tts",
      input: text,
      voice,
      speed: 1.15,
      response_format: "mp3",
      instructions: speechInstructions,
    }),
  }, fetcher);
  if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "audio/mpeg") {
    await response.body?.cancel();
    throw badResponse();
  }
  const bytes = await readAudioBody(response, voiceMaxSpeechBytes);
  const id3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  const mpegSync = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  if (bytes.length < 4 || (!id3 && !mpegSync)) throw badResponse();
  return bytes.buffer;
}
