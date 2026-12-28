import { artifactIdPattern, artifactLifetimeMs, artifactMime, maxArtifactBytes, readArtifacts, validArtifactName } from "@kuroneko/protocol/artifacts";
import type { Artifact } from "@kuroneko/protocol/artifacts";
import type { GatewayContext } from "./context.ts";
import { fail } from "./context.ts";
import { ProviderError } from "./provider.ts";

export const artifactKey = (deviceId: string, id: string) => `${deviceId}/${id}`;

export async function artifactMetadata(bucket: R2Bucket, deviceId: string, id: string, conversationId?: string) {
  return readMetadata(await bucket.head(artifactKey(deviceId, id)), id, conversationId);
}

function readMetadata(object: R2Object | null, id: string, conversationId?: string) {
  const meta = object?.customMetadata;
  if (!object || !meta || (conversationId && meta.conversationId !== conversationId)) return;
  const [artifact] = readArtifacts([{ id, name: meta.name, mimeType: meta.mimeType, expiresAt: Number(meta.expiresAt), size: object.size }]);
  if (artifact && artifact.expiresAt > Date.now()) return artifact;
}

export function isTextArtifact({ mimeType }: Artifact) {
  return mimeType.startsWith("text/") || mimeType === "application/json";
}

export async function readArtifactTexts(bucket: R2Bucket, deviceId: string, conversationId: string,
  selected: (Artifact | undefined)[], byteBudget: number, signal: AbortSignal) {
  const files: { name: string; text: string }[] = [];
  const unavailable = () => new ProviderError("ARTIFACT_UNAVAILABLE", "此前导出的文件已过期或不可用，请重新上传。");
  for (const file of selected) {
    signal.throwIfAborted();
    if (!file || file.expiresAt <= Date.now()) throw unavailable();
    if (!isTextArtifact(file)) throw new ProviderError("ARTIFACT_TYPE_UNSUPPORTED", "Gemini 目前可复用此前导出的文本文件。要使用这张图或其他文件，请重新作为附件发送。");
    if (file.size > byteBudget) throw new ProviderError("FILE_CONTEXT_LIMIT", "此前导出的文件与当前对话合计超出上下文上限，请拆小文件或在新对话中上传。");
    const object = await bucket.get(artifactKey(deviceId, file.id));
    if (!object || object.size !== file.size || object.customMetadata?.conversationId !== conversationId ||
        Number(object.customMetadata?.expiresAt) !== file.expiresAt) {
      await object?.body.cancel().catch(() => undefined);
      throw unavailable();
    }
    const bytes = await object.arrayBuffer();
    signal.throwIfAborted();
    try {
      files.push({ name: file.name, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes) });
    } catch {
      throw new ProviderError("FILE_UNREADABLE", "无法按 UTF-8 读取此前导出的文件，请重新作为附件发送。");
    }
    byteBudget -= bytes.byteLength;
  }
  return files;
}

export async function readOutputFile(response: Response, signal: AbortSignal, onProgress?: () => void): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new ProviderError("ARTIFACT_TOO_LARGE", "导出的文件超过 4 MiB，请缩小输出范围后重试。");
  if (Number(response.headers.get("Content-Length")) > maxArtifactBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) throw new ProviderError("ARTIFACT_EMPTY", "服务没有返回可保存的文件。", true);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength) onProgress?.();
      size += value.byteLength;
      if (size > maxArtifactBytes) throw tooLarge();
      chunks.push(value);
    }
    if (!size) throw new ProviderError("ARTIFACT_EMPTY", "服务没有返回可保存的文件。", true);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function saveArtifact(bucket: R2Bucket, deviceId: string, conversationId: string, name: string, bytes: Uint8Array) {
  const mimeType = artifactMime(name);
  if (!mimeType || !validArtifactName(name)) throw new ProviderError("ARTIFACT_TYPE_UNSUPPORTED", "文件名或导出格式无效。");
  if (!bytes.length) throw new ProviderError("ARTIFACT_EMPTY", "服务没有返回可保存的文件。", true);
  if (bytes.length > maxArtifactBytes) throw new ProviderError("ARTIFACT_TOO_LARGE", "导出的文件超过 4 MiB。");
  const id = crypto.randomUUID();
  const expiresAt = Date.now() + artifactLifetimeMs;
  await bucket.put(artifactKey(deviceId, id), bytes, {
    customMetadata: { name, mimeType, conversationId, expiresAt: String(expiresAt) },
  });
  return { id, name, mimeType, expiresAt, size: bytes.byteLength } satisfies Artifact;
}

export async function downloadArtifact(c: GatewayContext) {
  const id = c.req.param("id") ?? "";
  const { id: deviceId } = c.get("device");
  const bucket = c.env.ARTIFACTS;
  if (!bucket || !artifactIdPattern.test(id)) return fail(c, 404, "ARTIFACT_UNAVAILABLE", "文件已过期或不可用。");
  const object = await bucket.get(artifactKey(deviceId, id));
  const artifact = readMetadata(object, id);
  if (!artifact || !object) {
    await object?.body.cancel().catch(() => undefined);
    return fail(c, 404, "ARTIFACT_UNAVAILABLE", "文件已过期或不可用。");
  }
  const filename = encodeURIComponent(artifact.name).replace(/['()*]/g, (value) => "%" + value.charCodeAt(0).toString(16).toUpperCase());
  return c.body(object.body, 200, {
    "Content-Type": "application/octet-stream", "Content-Length": String(artifact.size),
    "Content-Disposition": "attachment; filename*=UTF-8''" + filename,
  });
}
