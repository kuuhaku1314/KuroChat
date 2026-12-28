import { artifactMime, containerFileName, exportName, maxArtifactsPerReply, type Artifact } from "@kuroneko/protocol/artifacts";
import { artifactKey, saveArtifact } from "./artifacts.ts";
import { retrieveOutputFile } from "./openai-artifacts.ts";
import { ProviderError, type InlineArtifact, type OutputFile } from "./provider.ts";

type Delivery = {
  bucket: R2Bucket;
  deviceId: string;
  conversationId: string;
  signal: AbortSignal;
  key?: string;
  fetcher: typeof fetch;
  hasSandboxInputs: boolean;
};

function distinctFiles(files: InlineArtifact[]) {
  const outputs: InlineArtifact[] = [];
  for (const file of files) {
    const existing = outputs.find(other => artifactMime(other.name) === artifactMime(file.name) &&
      other.bytes.length === file.bytes.length && file.bytes.every((byte, i) => byte === other.bytes[i]));
    if (!existing) outputs.push({ ...file });
    else if (containerFileName.test(existing.name) && !containerFileName.test(file.name)) existing.name = file.name;
  }
  return outputs;
}

export async function deliverArtifacts({ bucket, deviceId, conversationId, signal, key, fetcher, hasSandboxInputs }: Delivery,
  { outputFiles = [], inlineArtifacts = [] }: { outputFiles?: OutputFile[]; inlineArtifacts?: InlineArtifact[] }) {
  const saved: Artifact[] = [];
  const reads = new AbortController();
  const readSignal = AbortSignal.any([signal, reads.signal]);
  try {
    signal.throwIfAborted();
    // The provider bounds the file count. Finish the reads before creating
    // download cards, so a failed transfer can't leave a partial set.
    let outputs = distinctFiles(inlineArtifacts).slice(0, maxArtifactsPerReply);
    for (let i = 0; i < outputFiles.length && outputs.length < maxArtifactsPerReply;) {
      if (!key) throw new ProviderError("ARTIFACT_DELIVERY_FAILED", "未能读取导出文件。", true);
      const batch = outputFiles.slice(i, i + maxArtifactsPerReply - outputs.length);
      const files = await Promise.all(batch.map(async file => {
        const bytes = await retrieveOutputFile(key, fetcher, file, readSignal, hasSandboxInputs);
        return bytes ? [{ name: file.name, bytes }] : [];
      }));
      outputs = distinctFiles([...outputs, ...files.flat()]);
      i += batch.length;
    }
    if (!outputs.length) throw new ProviderError("ARTIFACT_NOT_CREATED", "未生成新文件，原件未作为结果返回。请重新生成。", true);
    for (const file of outputs) {
      signal.throwIfAborted();
      const name = exportName(file.name, saved.length + 1);
      saved.push(await saveArtifact(bucket, deviceId, conversationId, name, file.bytes));
      // R2 puts are not cancellable. Include the last write in rollback.
      signal.throwIfAborted();
    }
    return saved;
  } catch (error) {
    reads.abort();
    await Promise.allSettled(saved.map(({ id }) => bucket.delete(artifactKey(deviceId, id))));
    signal.throwIfAborted();
    if (error instanceof ProviderError && error.code !== "ARTIFACT_TRANSFER_FAILED") throw error;
    throw new ProviderError("ARTIFACT_DELIVERY_FAILED", "未能保存导出文件，暂时无法下载。请稍后重试。", true);
  }
}
