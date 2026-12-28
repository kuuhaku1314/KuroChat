import { documentTypes, maxDocumentTokens } from "@kuroneko/protocol/documents";
import type { DocumentMime } from "@kuroneko/protocol/documents";
import { documentValidator, invalidDocument } from "./document-validation.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError } from "./provider.ts";
import type { ProviderFiles } from "./provider.ts";

const endpoint = "https://api.openai.com/v1/files";
const expirySeconds = 7 * 24 * 60 * 60;
const encoder = new TextEncoder();
const idPattern = /^file-[a-zA-Z0-9_-]{1,120}$/;

export function openAIFileInput(providerId: string, mimeType: DocumentMime) {
  return { type: "input_file", file_id: providerId, ...(mimeType === "application/pdf" ? { detail: "low" } : {}) };
}

function multipart(source: ReadableStream<Uint8Array>, mimeType: DocumentMime, size: number) {
  const boundary = `kuroneko-${crypto.randomUUID()}`;
  const field = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const head = encoder.encode(
    field("purpose", "user_data") + field("expires_after[anchor]", "created_at") + field("expires_after[seconds]", String(expirySeconds))
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="document.${documentTypes[mimeType]}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const reader = source.getReader();
  const validator = documentValidator(mimeType, size);
  let invalid = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(head); },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          validator.finish();
          controller.enqueue(tail);
          controller.close();
          reader.releaseLock();
          return;
        }
        validator.append(value);
        controller.enqueue(value);
      } catch (error) {
        invalid = error instanceof ProviderError && error.code === "INVALID_DOCUMENT";
        controller.error(error);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  });
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
    contentLength: head.length + size + tail.length,
    invalid: () => invalid,
    invalidDocument,
  };
}

export function createOpenAIFiles(apiKey: string, modelId: string, fetcher: typeof fetch): ProviderFiles {
  async function remove(id: string, signal: AbortSignal) {
    if (!idPattern.test(id)) throw new Error("Invalid upstream file ID");
    const response = await fetcher(`${endpoint}/${id}`, { method: "DELETE", headers: openAIHeaders(apiKey), redirect: "manual", signal });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok && response.status !== 404) throw new ProviderError("FILE_DELETE_FAILED", "暂时无法删除服务器上的附件。", true);
  }
  return {
    remove,
    async upload(source, mimeType, size, signal) {
      const form = multipart(source, mimeType, size);
      let response;
      try {
        const headers = openAIHeaders(apiKey, { contentType: form.contentType, contentLength: form.contentLength });
        const options = { method: "POST", headers, body: form.body, duplex: "half" } as const;
        response = await fetcher(endpoint, { ...options, redirect: "manual", signal });
      } catch (error) {
        if (form.invalid()) throw form.invalidDocument();
        throw error;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (form.invalid()) throw form.invalidDocument();
        throw new ProviderError("FILE_UPLOAD_FAILED", "OpenAI 未能接收这个文件，请稍后重试。", true);
      }
      const uploaded = await response.json() as { id?: string; expires_at?: number };
      const { id } = uploaded;
      if (!id || !idPattern.test(id)) throw new ProviderError("FILE_UPLOAD_FAILED", "OpenAI 未返回可用的附件。", true);
      try {
        const count = await fetcher("https://api.openai.com/v1/responses/input_tokens", {
          method: "POST", headers: openAIHeaders(apiKey, { contentType: "application/json" }), redirect: "manual", signal,
          body: JSON.stringify({ model: modelId, input: [{ role: "user", content: [openAIFileInput(id, mimeType)] }] }),
        });
        if (!count.ok) {
          await count.body?.cancel().catch(() => undefined);
          if (count.status === 400 || count.status === 422) {
            throw new ProviderError("FILE_UNREADABLE", "OpenAI 无法解析这个文件，请检查格式或加密状态。");
          }
          throw new ProviderError("FILE_UPLOAD_FAILED", "暂时无法确认附件用量，请稍后重试。", true);
        }
        const { input_tokens: inputTokens } = await count.json() as { input_tokens?: number };
        if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens < 0) {
          throw new ProviderError("FILE_UPLOAD_FAILED", "无法确认附件用量，请稍后重试。", true);
        }
        if (inputTokens > maxDocumentTokens) throw new ProviderError("FILE_CONTEXT_LIMIT", "文件内容太长，请拆成较短的文件后再试。");
        const now = Date.now();
        const expiresAt = Math.min((uploaded.expires_at ?? Infinity) * 1_000, now + expirySeconds * 1_000) - 60_000;
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new ProviderError("FILE_UPLOAD_FAILED", "附件有效期异常，请稍后重试。", true);
        return { providerId: id, mimeType, inputTokens, expiresAt };
      } catch (error) {
        await remove(id, AbortSignal.timeout(5_000)).catch(() => undefined);
        throw error;
      }
    },
  };
}
