import { artifactMime, maxArtifactsPerReply } from "@kuroneko/protocol/artifacts";
import { artifactKey, readOutputFile } from "./artifacts.ts";
import type { OutputItem } from "./openai-citations.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError } from "./provider.ts";
import type { OutputFile } from "./provider.ts";
import { idleTimer, transferIdleMs } from "./reply-limits.ts";

const api = "https://api.openai.com/v1";
const containerId = /^(?:cntr|container)_[A-Za-z0-9_-]{1,120}$/;
const containerFileId = /^cfile_[A-Za-z0-9_-]{1,120}$/;
const uploadedFileId = /^file-[A-Za-z0-9_-]{1,120}$/;
export const maxSandboxInputs = 4;
const failed = () => new ProviderError("ARTIFACT_TRANSFER_FAILED", "暂时无法保存或读取导出文件，请重试。", true);

export function outputFiles(items: OutputItem[], sandboxId: string): OutputFile[] {
  const results = new Map<string, OutputFile>();
  for (const item of items) {
    if (item.type !== "message") continue;
    for (const part of item.content ?? []) {
      for (const annotation of part.annotations ?? []) {
        const { type, container_id, file_id, filename } = annotation;
        if (type !== "container_file_citation" || container_id !== sandboxId || !containerId.test(container_id) ||
            !file_id || !containerFileId.test(file_id) || typeof filename !== "string") continue;
        const name = filename.split(/[\\/]/).at(-1)?.replace(/\p{Cc}/gu, "").trim();
        if (!name || name.length > 120 || !name.includes(".") || !artifactMime(name)) continue;
        results.set(file_id, { containerId: container_id, fileId: file_id, name });
        // Input citations are removed after checking their source. They must
        // not consume the three slots reserved for deliverable files.
        if (results.size >= maxArtifactsPerReply + maxSandboxInputs) return [...results.values()];
      }
    }
  }
  return [...results.values()];
}

// Re-read only immutable, already generated files. Never retry a model call,
// sandbox creation or execution. Leave room for saving the result to storage.
async function readContainerFile<T>(apiKey: string, fetcher: typeof fetch, url: string, signal: AbortSignal,
  read: (response: Response, attempt: AbortSignal, onProgress: () => void) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const timeout = new AbortController();
    const idle = idleTimer(transferIdleMs, () => timeout.abort());
    const connection = AbortSignal.any([signal, timeout.signal]);
    try {
      const response = await fetcher(url, { method: "GET", headers: openAIHeaders(apiKey), signal: connection, redirect: "manual" });
      if (response.ok) {
        idle.progress();
        return await read(response, connection, idle.progress);
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status < 500 && response.status !== 408) throw failed();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProviderError) throw error;
    } finally {
      idle.stop();
    }
  }
  throw failed();
}

export async function retrieveOutputFile(apiKey: string, fetcher: typeof fetch, file: OutputFile, signal: AbortSignal,
  hasInputs: boolean) {
  if (!containerId.test(file.containerId) || !containerFileId.test(file.fileId)) throw failed();
  const url = `${api}/containers/${file.containerId}/files/${file.fileId}`;
  if (hasInputs) {
    // A citation can point back to the unmodified upload. Filenames and
    // reported sizes alone cannot distinguish that file from the new report.
    const metadata = await readContainerFile(apiKey, fetcher, url, signal,
      response => response.json<{ id?: string; container_id?: string; source?: string }>());
    if (metadata?.container_id !== file.containerId || metadata.id !== file.fileId) throw failed();
    if (metadata.source === "user") return;
    if (metadata.source !== "assistant") throw failed();
  }
  return readContainerFile(apiKey, fetcher, url + "/content", signal, readOutputFile);
}

export async function createSandbox(apiKey: string, fetcher: typeof fetch, fileIds: string[], signal: AbortSignal) {
  if (!fileIds.every((id) => uploadedFileId.test(id))) throw failed();
  const response = await fetcher(api + "/containers", {
    method: "POST", headers: openAIHeaders(apiKey, { contentType: "application/json" }), redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    body: JSON.stringify({
      name: "KuroChat file processing", memory_limit: "1g", file_ids: fileIds,
      network_policy: { type: "disabled" }, expires_after: { anchor: "last_active_at", minutes: 5 },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderError("FILE_SANDBOX_UNAVAILABLE", "暂时无法启动文件处理沙箱，请稍后重试。", true);
  }
  const { id } = await response.json<{ id?: string }>();
  if (!id || !containerId.test(id)) throw failed();
  return id;
}

export async function deleteSandbox(apiKey: string, fetcher: typeof fetch, id: string) {
  if (!containerId.test(id)) throw failed();
  const response = await fetcher(api + "/containers/" + id, {
    method: "DELETE", headers: openAIHeaders(apiKey), signal: AbortSignal.timeout(5_000), redirect: "manual",
  });
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok && response.status !== 404) throw failed();
}

export async function stageArtifact(
  apiKey: string, fetcher: typeof fetch, bucket: R2Bucket, deviceId: string, id: string, signal: AbortSignal,
) {
  const object = await bucket.get(artifactKey(deviceId, id));
  const name = object?.customMetadata?.name;
  if (!object || !name || !(Number(object.customMetadata?.expiresAt) > Date.now())) {
    await object?.body.cancel().catch(() => undefined);
    throw failed();
  }
  const form = new FormData();
  form.set("purpose", "user_data");
  form.set("expires_after[anchor]", "created_at");
  form.set("expires_after[seconds]", "3600");
  form.set("file", new Blob([await object.arrayBuffer()], { type: artifactMime(name) }), name);
  const endpoint = api + "/files";
  const encoded = new Request(endpoint, { method: "POST", body: form, headers: openAIHeaders(apiKey) });
  const response = await fetcher(endpoint, { method: "POST", headers: encoded.headers, body: encoded.body, duplex: "half", signal, redirect: "manual" } as RequestInit);
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw failed();
  }
  const result = await response.json<{ id?: string }>();
  if (result.id && uploadedFileId.test(result.id)) return result.id;
  throw failed();
}
