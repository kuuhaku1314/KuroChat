import { deviceNameSchema, maxSearchSuggestionsHtml, summaryResponseSchema, titleResponseSchema } from "@kuroneko/protocol";
import type { ChatRequest, DeviceUsage, GatewayConfig, GatewayError, PairResponse, SpeechRequest, SummaryRequest, TitleRequest } from "@kuroneko/protocol";
import { readCitations } from "@kuroneko/protocol/citations";
import { readWebImageEdit, readWebImages, type WebImageEditRecipe } from "@kuroneko/protocol/web-images";
import { maxArtifactBytes, readArtifacts } from "@kuroneko/protocol/artifacts";
import type { Artifact } from "@kuroneko/protocol/artifacts";
import { androidReleaseSchema } from "@kuroneko/protocol/android-release";
import { maxDocumentTokens } from "@kuroneko/protocol/documents";
import { imageChunkBytes, maxInlineImageBytes } from "@kuroneko/protocol/images";
import { readEvents } from "@kuroneko/protocol/sse";
import { speechByteLimit } from "@kuroneko/protocol/voice";
import type { ChatDocument } from "./documents";
import { checkedJpeg } from "./generated-jpeg.ts";

declare const __GATEWAY__: string;

import { readReplyUsage } from "./message-details.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly usage?: GatewayError["usage"];
  constructor(message: string, status: number, code?: string, requestId?: string, usage?: GatewayError["usage"]) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.usage = usage;
  }
}
export class ChatConnectionError extends Error {}

type ResponseProgress = {
  expectImage?: boolean;
  onDelta(text: string, partIndex: 0 | 2): void;
  onStatus(phase: string, webImageEdit?: WebImageEditRecipe | null, replaceText?: boolean): void;
  onImagePreview?(frame: Blob): void;
  onImageReady?(image: Blob, edit?: WebImageEditRecipe | null): Promise<void> | void;
};

// A final event can contain citations, escaped search suggestions and file metadata together.
const maxChatEventChars = 256 * 1024;
const bodyHeaders = { "Content-Type": "application/json" };
const authorize = (token: string) => ({ Authorization: `Bearer ${token}` });

// A late HTTP response from an old pairing must not disconnect a new device.
const unauthorized = new Set<(authorization: string) => void>();
export function onDeviceUnauthorized(token: string, disconnect: () => void) {
  const header = authorize(token).Authorization;
  const handle = (authorization: string) => { if (authorization === header) disconnect(); };
  unauthorized.add(handle);
  return () => { unauthorized.delete(handle); };
}

async function request(path: string, init: RequestInit) {
  const response = await fetch(__GATEWAY__ + path, { ...init, cache: "no-store", redirect: "error" });
  if (response.ok) return response;
  if (response.status === 401) {
    const header = new Headers(init.headers).get("Authorization");
    if (header) for (const handle of unauthorized) handle(header);
  }
  const body = await response.json().catch(() => null) as GatewayError | null;
  const fallback = response.status === 401 ? "设备需重新配对。" : `服务暂时不可用（HTTP ${response.status}）。`;
  throw new ApiError(typeof body?.safeMessage === "string" ? body.safeMessage : fallback, response.status, body?.code, body?.requestId);
}

async function timedRequest<T>(
  path: string, init: RequestInit, timeoutMs: number, read: (response: Response) => Promise<T>, timeoutMessage?: string,
) {
  const signal = init.signal;
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await request(path, { ...init, signal: controller.signal });
    return await read(response);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (controller.signal.aborted && timeoutMessage) throw new Error(timeoutMessage);
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

function json<T>(path: string, init: RequestInit) {
  return timedRequest(path, init, 12_000, (response) => response.json() as Promise<T>);
}

export const pairDevice = (code: string) => json<PairResponse>("/v1/pair", {
  method: "POST", headers: bodyHeaders, body: JSON.stringify({ code }),
});
export const fetchConfig = (token: string) => json<GatewayConfig>("/v1/config?grounding=1&artifacts=1", { headers: authorize(token) });
export const fetchUsage = (token: string) => json<DeviceUsage>("/v1/usage", { headers: authorize(token) });
export function fetchSummary(body: SummaryRequest, token: string, signal: AbortSignal) {
  return timedRequest("/v1/chat/summary", {
    method: "POST", headers: { ...bodyHeaders, ...authorize(token) }, body: JSON.stringify(body), signal,
  }, 75_000, async response => {
    const result = summaryResponseSchema.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new Error("没有收到完整的摘要，请稍后重试。");
    return result.data;
  }, "整理摘要超时，原对话已保留。");
}
export function fetchAndroidRelease() {
  return timedRequest("/v1/app-update", {}, 12_000, async (response) =>
    response.status === 204 ? null : androidReleaseSchema.parse(await response.json()));
}
export function fetchArtifact(artifact: Artifact, token: string) {
  return timedRequest("/v1/artifacts/" + artifact.id, { headers: authorize(token) }, 30_000,
    (response) => readArtifact(response, artifact));
}

async function readArtifact(response: Response, artifact: Artifact) {
  const length = response.headers.get("Content-Length");
  if (!response.body || artifact.size > maxArtifactBytes || (length !== null && Number(length) !== artifact.size)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("文件大小与导出记录不一致。");
  }
  const reader = response.body.getReader();
  const contents = new Uint8Array(artifact.size);
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > artifact.size) throw new Error("文件大小与导出记录不一致。");
      contents.set(value, received);
      received += value.byteLength;
    }
    if (received !== artifact.size) throw new Error("文件没有下载完整，请重试。");
    return new Blob([contents], { type: artifact.mimeType });
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export async function updateDeviceName(label: string, token: string) {
  const result = await json<unknown>("/v1/device/name", {
    method: "POST", headers: { ...bodyHeaders, ...authorize(token) }, body: JSON.stringify({ label }),
  });
  return deviceNameSchema.parse(result).label;
}
export async function fetchTitle(body: TitleRequest, token: string) {
  const result = await json<unknown>("/v1/chat/title", {
    method: "POST", headers: { ...bodyHeaders, ...authorize(token) }, body: JSON.stringify(body),
  });
  return titleResponseSchema.parse(result).title;
}

function voiceRequest<T>(path: string, init: RequestInit, signal: AbortSignal, read: (response: Response) => Promise<T>) {
  return timedRequest(path, { ...init, method: "POST", signal }, 65_000, read, "等待语音超时，请重试。");
}

export function transcribe(id: string, recording: Blob, token: string, signal: AbortSignal, modelKey: string) {
  return voiceRequest(`/v1/audio/transcribe?${new URLSearchParams({ id, modelKey })}`, {
    body: recording, headers: { ...authorize(token), "Content-Type": "audio/wav" },
  }, signal, async (response) => {
    const data = await response.json();
    if (typeof data?.text !== "string") throw new Error("无法读取转写结果，请重试。");
    const text = data.text.trim();
    if (!text) throw new Error("没有听清语音，请重新录制。");
    return text;
  });
}

export function synthesize(body: SpeechRequest, token: string, signal: AbortSignal, modelKey: string) {
  return voiceRequest(`/v1/audio/speech?${new URLSearchParams({ modelKey })}`, {
    body: JSON.stringify(body), headers: { ...bodyHeaders, ...authorize(token), Accept: "audio/mpeg, audio/wav" },
  }, signal, async (response) => {
    const mime = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ?? "";
    const limit = speechByteLimit(mime);
    if (!limit || !response.body || Number(response.headers.get("Content-Length")) > limit) {
      await response.body?.cancel();
      throw new Error("朗读音频不可用，请重试。");
    }
    const reader = response.body.getReader();
    const parts: BlobPart[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new Error("朗读音频过大，请缩短回复。");
        }
        parts.push(new Uint8Array(chunk.value));
      }
    } finally { reader.releaseLock(); }
    if (!size) throw new Error("朗读音频为空，请重试。");
    return new Blob(parts, { type: mime });
  });
}

async function documentTokens(response: Response, id: string): Promise<number> {
  const body = await response.json();
  if (body?.attachmentId !== id || !Number.isSafeInteger(body.inputTokens) || body.inputTokens < 0 || body.inputTokens > maxDocumentTokens) {
    throw new Error("无法确认服务器附件，请重试。");
  }
  return body.inputTokens;
}

export async function ensureDocument(file: ChatDocument, modelKey: string, token: string, signal: AbortSignal, blob: () => Promise<Blob>) {
  // The original attachment route defaults to Luna.
  const model = modelKey === "openai" ? "" : `modelKey=${encodeURIComponent(modelKey)}`;
  const read = (response: Response) => documentTokens(response, file.id);
  try {
    return await timedRequest(`/v1/attachments/${file.id}${model ? `?${model}` : ""}`, { headers: authorize(token), signal },
      12_000, read, "检查附件超时，请重试。");
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "ATTACHMENT_UNAVAILABLE") throw error;
  }
  const original = await blob();
  if (original.size !== file.size) throw new Error("文件内容已改变，请重新选择。");
  // Allow for transport and the gateway's 90-second document processing deadline.
  return timedRequest(`/v1/attachments?id=${file.id}${model ? `&${model}` : ""}`, {
    method: "POST", headers: { ...authorize(token), "Content-Type": file.mimeType }, body: original, signal,
  }, 105_000, read, "上传附件超时，请重试。");
}

export async function deleteUploadedDocument(id: string, token: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await request(`/v1/attachments/${id}`, {
      method: "DELETE", headers: authorize(token), signal: controller.signal,
    });
    await response.body?.cancel();
  } finally {
    clearTimeout(timeout);
  }
}

const invalidImage = () => new ApiError("服务返回的图片不可用，请重试。", 502, "IMAGE_INVALID_RESULT");
const invalidStream = (message: string) => new ApiError(message, 502, "INVALID_CHAT_STREAM");

function decodeImageChunk(base64: unknown) {
  if (typeof base64 !== "string" || !base64 || base64.length > imageChunkBytes * 4 / 3) throw invalidImage();
  let binary: string;
  try { binary = atob(base64); } catch { throw invalidImage(); }
  const chunk = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) chunk[index] = binary.charCodeAt(index);
  return chunk;
}

class ImageChunks {
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  size = 0;

  append(index: unknown, base64: unknown) {
    if (index !== this.chunks.length || this.size !== this.chunks.length * imageChunkBytes) throw invalidImage();
    const chunk = decodeImageChunk(base64);
    if (!chunk.length || this.size + chunk.length > maxInlineImageBytes) throw invalidImage();
    this.chunks.push(chunk);
    this.size += chunk.length;
  }

  async verifiedJpeg(preview = false) {
    const bytes = this.chunks.length === 1 ? this.chunks[0] : new Uint8Array(this.size);
    if (this.chunks.length > 1) {
      for (let i = 0; i < this.chunks.length; i++) bytes.set(this.chunks[i], i * imageChunkBytes);
    }
    this.chunks = [];
    const blob = await checkedJpeg(bytes, preview);
    if (!blob) throw invalidImage();
    return blob;
  }
}

export function streamChat(body: ChatRequest, token: string, signal: AbortSignal, progress: ResponseProgress, resumable = false) {
  return receiveChat(body.requestId, body.imageMode, signal, progress, (connection) => request(
    resumable ? "/v1/chat/stream?grounding=1&resume=1&parts=1" : "/v1/chat/stream?grounding=1&replaceText=1&parts=1", {
      method: "POST", headers: { ...bodyHeaders, ...authorize(token), Accept: "text/event-stream" },
      body: JSON.stringify(body), signal: connection,
    }), true);
}

export async function resumeChat(requestId: string, token: string, signal: AbortSignal, progress: ResponseProgress, cancelFirst = false) {
  if (cancelFirst) await cancelChat(requestId, token);
  return receiveChat(requestId, progress.expectImage ? "retry" : "auto", signal, progress, (connection) => request(`/v1/chat/stream/${requestId}`, {
    headers: { ...authorize(token), Accept: "text/event-stream" }, signal: connection,
  }), false);
}

export async function cancelChat(requestId: string, token: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    await request(`/v1/chat/stream/${requestId}`, { method: "DELETE", headers: authorize(token), signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted || error instanceof ApiError && (error.status >= 500 || error.status === 429)) {
      throw new ChatConnectionError("等待网络恢复后重试取消。");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function receiveChat(
  requestId: string, imageMode: ChatRequest["imageMode"], signal: AbortSignal, progress: ResponseProgress,
  open: (signal: AbortSignal) => Promise<Response>, retryOpen: boolean,
) {
  const allowImage = Boolean(imageMode);
  let controller = new AbortController();
  const cancel = () => controller.abort();
  let timedOut = false;
  let connecting = true;
  let retried = false;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, ms);
  };
  const connect = () => {
    arm(25_000);
    return open(controller.signal);
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    let response: Response;
    try {
      response = await connect();
    } catch (error) {
      if (!retryOpen || signal.aborted || (!timedOut && !(error instanceof TypeError))) throw error;
      // The gateway deduplicates the same request ID if the first attempt arrived.
      retried = true;
      timedOut = false;
      controller = new AbortController();
      response = await connect();
    }
    connecting = false;
    if (!response.body || !response.headers.get("Content-Type")?.startsWith("text/event-stream")) {
      await response.body?.cancel().catch(() => undefined);
      throw invalidStream("服务返回的流格式有误。");
    }
    arm(40_000);
    let started = false;
    const image = new ImageChunks();
    let delivered: Blob | undefined;
    let preview: ImageChunks | undefined;
    let frame = -1;
    for await (const { event, data } of readEvents(response.body, () => arm(40_000), maxChatEventChars)) {
      let payload;
      try { payload = JSON.parse(data); }
      catch { throw invalidStream("服务返回了无法读取的流式事件。"); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw invalidStream("回复数据有误。");
      if (event === "error") {
        throw new ApiError(typeof payload?.safeMessage === "string" ? payload.safeMessage : "生成失败。", 502,
          payload.code || "GENERATION_FAILED", payload.requestId, readReplyUsage(payload.usage));
      }
      if (event === "start") {
        if (started || payload.requestId !== requestId) throw invalidStream("回复编号不匹配。");
        started = true;
      } else {
        if (!started) throw invalidStream("未收到回复起始事件。");
        if (event === "status" && typeof payload?.phase === "string") {
          progress.onStatus(payload.phase, allowImage ? readEditState(payload.webImageEdit) : undefined,
            payload.phase === "searching" && payload.replaceText === true);
        }
        if (event === "delta" && typeof payload?.text === "string") {
          const part = delivered ? 2 : 0;
          if (payload.partIndex !== undefined && payload.partIndex !== part) throw invalidImage();
          progress.onDelta(payload.text, part);
        }
        if (event === "image_preview" && allowImage && !image.size && progress.onImagePreview) {
          // Previews are transient. A late subscriber may join in the middle of a frame.
          if (!Number.isSafeInteger(payload?.preview) || payload.preview < 0 || payload.preview < frame) continue;
          if (payload.preview > frame) {
            frame = payload.preview;
            preview = new ImageChunks();
          }
          if (!preview) continue;
          try {
            preview.append(payload.index, payload.base64);
            if (payload.last === true) {
              const jpeg = await preview.verifiedJpeg(true);
              preview = undefined;
              progress.onImagePreview(jpeg);
            }
          } catch { preview = undefined; }
        }
        if (event === "image") {
          preview = undefined;
          if (!allowImage || delivered) throw invalidImage();
          image.append(payload?.index, payload?.base64);
        }
        if (event === "image_ready") {
          if (!allowImage || delivered || !image.size || payload?.partIndex !== 1 || payload.imageBytes !== image.size) throw invalidImage();
          delivered = await image.verifiedJpeg();
          await progress.onImageReady?.(delivered, readEditState(payload.webImageEdit));
        }
        if (event === "done") {
          if ((payload?.imageBytes ?? 0) !== image.size) throw invalidImage();
          // A retry must not replace a saved image with text, a preview or a truncated result.
          if (imageMode === "retry" && !image.size) throw new ApiError("未收到新的图片。", 502, "IMAGE_MISSING");
          if (!delivered && image.size) delivered = await image.verifiedJpeg();
          return {
            finishReason: payload?.finishReason === "length" ? "length" as const : "stop" as const,
            citations: readCitations(payload?.citations),
            usage: readReplyUsage(payload?.usage),
            webImages: readWebImages(payload?.webImages),
            webImageEdit: image.size ? readEditState(payload?.webImageEdit) : undefined,
            artifacts: readArtifacts(payload?.artifacts),
            searchSuggestionsHtml: typeof payload?.searchSuggestionsHtml === "string" &&
              payload.searchSuggestionsHtml.length <= maxSearchSuggestionsHtml ? payload.searchSuggestionsHtml : undefined,
            image: delivered,
            followupIncomplete: delivered && payload?.followupIncomplete === true ? true as const : undefined,
          };
        }
      }
    }
    throw new ChatConnectionError("连接已中断。");
  } catch (error) {
    if (timedOut) throw new ChatConnectionError(connecting
      ? "连接聊天服务超时，请检查网络后重新生成。"
      : "回复传输超时，已收到的内容会保留。");
    if (error && typeof error === "object" && "code" in error && error.code === "INVALID_SSE_ENCODING") {
      throw invalidStream("服务返回的文字编码有误。");
    }
    if (retried && error instanceof ApiError && error.code === "DUPLICATE_REQUEST") {
      throw new Error("原请求已送达，但回复连接中断。可在稍后重新生成。");
    }
    throw error;
  } finally {
    clearTimeout(timer!);
    signal.removeEventListener("abort", cancel);
  }
}

// Only an explicit null identifies a known non-web image. Old or invalid metadata stays unknown.
function readEditState(value: unknown) {
  return value === null ? null : readWebImageEdit(value);
}
