import { maxDocumentBytes, maxDocumentTokens } from "@kuroneko/protocol/documents";
import type { DocumentMime } from "@kuroneko/protocol/documents";
import { documentValidator, invalidDocument } from "./document-validation.ts";
import { geminiOrigin, isCount, validateGeminiModelId } from "./gemini-api.ts";
import { ProviderError, readProviderJson } from "./provider.ts";
import type { ProviderFiles } from "./provider.ts";

const filePattern = /^files\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const maxLifetimeMs = 48 * 60 * 60 * 1000;
const uploadFailed = () => new ProviderError("FILE_UPLOAD_FAILED", "Gemini 未能接收这个文件，请稍后重试。", true);
const upstreamMime = (mime: DocumentMime) => mime === "application/pdf" ? mime : "text/plain";
const fileUrl = (id: string) => {
  if (!filePattern.test(id)) throw new Error("Invalid Gemini file ID");
  return geminiOrigin + "/v1beta/" + id;
};

export const geminiFileInput = (id: string, mimeType: DocumentMime) =>
  ({ fileData: { fileUri: fileUrl(id), mimeType: upstreamMime(mimeType) } });

async function validatedBytes(source: ReadableStream<Uint8Array>, mime: DocumentMime, size: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(size) || size < 1 || size > maxDocumentBytes) throw invalidDocument();
  const validator = documentValidator(mime, size);
  const reader = source.getReader();
  const bytes = new Uint8Array(size);
  const abort = () => { void reader.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      validator.append(value);
      bytes.set(value, offset);
      offset += value.byteLength;
    }
    validator.finish();
    return bytes;
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

type UploadedFile = { name?: string; expirationTime?: string; state?: string };

function waitForProcessing(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 500);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function createGeminiFiles(apiKey: string, modelId: string, fetcher: typeof fetch): ProviderFiles {
  validateGeminiModelId(modelId);
  const auth = { "x-goog-api-key": apiKey };
  const jsonHeaders = { ...auth, "Content-Type": "application/json" };
  async function remove(id: string, signal: AbortSignal) {
    const response = await fetcher(fileUrl(id), { method: "DELETE", headers: auth, redirect: "manual", signal });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok && response.status !== 404) throw new ProviderError("FILE_DELETE_FAILED", "暂时无法删除 Gemini 附件。", true);
  }
  return {
    remove,
    async upload(source, mime, size, signal) {
      const bytes = await validatedBytes(source, mime, size, signal);
      const start = await fetcher(geminiOrigin + "/upload/v1beta/files", {
        method: "POST", redirect: "manual", signal,
        headers: {
          ...jsonHeaders, "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start",
          "X-Goog-Upload-Header-Content-Type": upstreamMime(mime), "X-Goog-Upload-Header-Content-Length": String(size),
        },
        body: JSON.stringify({ file: { displayName: "KuroChat attachment" } }),
      });
      await start.body?.cancel().catch(() => undefined);
      const url = URL.parse(start.headers.get("X-Goog-Upload-URL") ?? "");
      if (!start.ok || !url || url.origin !== geminiOrigin || url.username || url.password || url.hash ||
          url.pathname !== "/upload/v1beta/files" || !url.searchParams.get("upload_id")) throw uploadFailed();
      const response = await fetcher(url.href, {
        method: "POST", redirect: "manual", signal, body: bytes,
        headers: { "X-Goog-Upload-Command": "upload, finalize", "X-Goog-Upload-Offset": "0" },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw uploadFailed();
      }
      let { file } = await readProviderJson<{ file?: UploadedFile }>(response, signal);
      const id = file?.name;
      if (typeof id !== "string" || !filePattern.test(id)) throw uploadFailed();
      try {
        for (let poll = 0; file?.state === "PROCESSING" && poll < 8; poll++) {
          await waitForProcessing(signal);
          const status = await fetcher(fileUrl(id), { method: "GET", headers: auth, redirect: "manual", signal });
          if (!status.ok) {
            await status.body?.cancel().catch(() => undefined);
            throw uploadFailed();
          }
          const next = await readProviderJson<UploadedFile>(status, signal);
          if (next?.name !== id || !next.state) throw uploadFailed();
          file = { ...file, ...next };
        }
        if (file?.state === "FAILED") throw new ProviderError("FILE_UNREADABLE", "Gemini 无法处理这个文件，请检查格式。");
        if (file?.state !== undefined && file.state !== "ACTIVE") throw uploadFailed();
        signal.throwIfAborted();
        const count = await fetcher(`${geminiOrigin}/v1beta/models/${modelId}:countTokens`, {
          method: "POST", redirect: "manual", signal, headers: jsonHeaders,
          body: JSON.stringify({ contents: [{ role: "user", parts: [geminiFileInput(id, mime)] }] }),
        });
        if (!count.ok) {
          await count.body?.cancel().catch(() => undefined);
          if (count.status === 400) throw new ProviderError("FILE_UNREADABLE", "Gemini 无法解析这个文件，请检查格式或加密状态。");
          throw uploadFailed();
        }
        const { totalTokens } = await count.json() as { totalTokens?: number };
        if (!isCount(totalTokens)) throw uploadFailed();
        if (totalTokens > maxDocumentTokens) {
          throw new ProviderError("FILE_CONTEXT_LIMIT", "附件内容太长，请拆分后重试。");
        }
        const now = Date.now();
        const remoteExpiry = Date.parse(file?.expirationTime ?? "");
        const expiresAt = Math.min(Number.isFinite(remoteExpiry) ? remoteExpiry : Infinity, now + maxLifetimeMs) - 60_000;
        if (expiresAt <= now) throw uploadFailed();
        return { providerId: id, mimeType: mime, inputTokens: totalTokens, expiresAt };
      } catch (error) {
        await remove(id, AbortSignal.timeout(5000)).catch(() => undefined);
        throw error;
      }
    },
  };
}
