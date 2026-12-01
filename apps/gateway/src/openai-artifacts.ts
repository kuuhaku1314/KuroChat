import { artifactMime, maxArtifactsPerReply } from "@kuroneko/protocol/artifacts";
import { artifactKey, readOutputFile } from "./artifacts.ts";
import type { OutputItem } from "./openai-citations.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError } from "./provider.ts";
import type { OutputFile } from "./provider.ts";

const api = "https://api.openai.com/v1";
const containerId = /^(?:cntr|container)_[A-Za-z0-9_-]{1,120}$/;
const containerFileId = /^cfile_[A-Za-z0-9_-]{1,120}$/;
const uploadedFileId = /^file-[A-Za-z0-9_-]{1,120}$/;
const failed = () => new ProviderError("ARTIFACT_TRANSFER_FAILED", "暂时无法保存或读取导出文件，请重试。", true);

export function outputFiles(items: (OutputItem & { container_id?: string })[]): OutputFile[] {
  const containers = new Set(items.flatMap((item) => item.type === "code_interpreter_call" && item.container_id
    ? [item.container_id] : []));
  const results = new Map<string, OutputFile>();
  for (const item of items) {
    if (item.type !== "message") continue;
    for (const part of item.content ?? []) {
      for (const annotation of part.annotations ?? []) {
        const { type, container_id, file_id, filename } = annotation;
        if (type !== "container_file_citation" || !container_id || !containerId.test(container_id) || !containers.has(container_id) ||
            !file_id || !containerFileId.test(file_id) || typeof filename !== "string") continue;
        const name = filename.split(/[\\/]/).at(-1)?.replace(/\p{Cc}/gu, "").trim();
        if (!name || name.length > 120 || !name.includes(".") || !artifactMime(name)) continue;
        results.set(container_id + "/" + file_id, { containerId: container_id, fileId: file_id, name });
        if (results.size >= maxArtifactsPerReply) return [...results.values()];
      }
    }
  }
  return [...results.values()];
}

export async function retrieveOutputFile(apiKey: string, fetcher: typeof fetch, file: OutputFile, signal: AbortSignal) {
  if (!containerId.test(file.containerId) || !containerFileId.test(file.fileId)) throw failed();
  const response = await fetcher(`${api}/containers/${file.containerId}/files/${file.fileId}/content`, {
    headers: openAIHeaders(apiKey), signal, redirect: "manual",
  });
  if (response.ok) return readOutputFile(response, signal);
  await response.body?.cancel().catch(() => undefined);
  throw failed();
}

export async function createSandbox(apiKey: string, fetcher: typeof fetch, fileIds: string[]) {
  if (!fileIds.every((id) => uploadedFileId.test(id))) throw failed();
  const response = await fetcher(api + "/containers", {
    method: "POST", headers: openAIHeaders(apiKey, { contentType: "application/json" }), redirect: "manual",
    signal: AbortSignal.timeout(12_000),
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
