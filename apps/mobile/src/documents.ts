import { Capacitor } from "@capacitor/core";
import { Filesystem } from "@capacitor/filesystem";
import { documentRefPattern, documentTypes, isDocumentMime, maxDocumentBytes, maxDocumentMiB, maxDocumentTokens } from "@kuroneko/protocol/documents";
import type { DocumentMime } from "@kuroneko/protocol/documents";
import { createId } from "./chat-model";
import { filesDirectory as directory, nativeFiles, writePrivateFile } from "./private-files";

export type ChatDocument = { id: string; name: string; mimeType: DocumentMime; size: number; inputTokens?: number };
export type PreparedDocument = { document: ChatDocument; original: File };
const folder = "chat-documents";
// Stored references may come from an older app or backup with a larger upload limit.
const maxStoredDocumentBytes = 20 * 1024 * 1024;

export function documentMime(name: string, type = ""): DocumentMime | undefined {
  if (/\.pdf$/i.test(name)) return "application/pdf";
  if (/\.txt$/i.test(name)) return "text/plain";
  if (/\.csv$/i.test(name)) return "text/csv";
  if (/\.(?:md|markdown)$/i.test(name)) return "text/markdown";
  const mime = type.split(";", 1)[0].trim().toLowerCase();
  if (mime === "application/csv") return "text/csv";
  if (isDocumentMime(mime)) return mime;
}

export async function prepareDocument(file: File, mimeType: DocumentMime): Promise<PreparedDocument> {
  if (file.size > maxDocumentBytes) throw new Error(`文件超过 ${maxDocumentMiB} MiB，请选择小一点的文件。`);
  if (!file.size) throw new Error("这个文件是空的，请选择有内容的文件。");
  if (mimeType === "application/pdf" && await file.slice(0, 5).text() !== "%PDF-") {
    throw new Error("无法识别这份 PDF，请确认文件没有损坏。");
  }
  const name = Array.from(file.name.replace(/[\u0000-\u001f\u007f]/g, "").trim()).slice(0, 100).join("");
  return { document: { id: createId(), name, mimeType, size: file.size }, original: file };
}

export function readDocument(value: string | null): ChatDocument | undefined {
  if (!value) return;
  try {
    const file = JSON.parse(value) as ChatDocument;
    if (file && documentRefPattern.test(file.id) && typeof file.name === "string" && isDocumentMime(file.mimeType)
        && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= maxStoredDocumentBytes
        && (file.inputTokens === undefined || (Number.isSafeInteger(file.inputTokens) && file.inputTokens >= 0 && file.inputTokens <= maxDocumentTokens))) {
      return file;
    }
  } catch {
    return;
  }
}

function pathFor(file: ChatDocument) {
  if (!documentRefPattern.test(file.id) || !isDocumentMime(file.mimeType)) throw new Error("文件编号有误。");
  return `${folder}/${file.id}.${documentTypes[file.mimeType]}`;
}

export const documentFiles = {
  put({ document, original }: PreparedDocument) {
    return writePrivateFile(pathFor(document), original);
  },
  async open(file: ChatDocument, signal: AbortSignal) {
    const path = pathFor(file);
    if (nativeFiles) {
      const { uri } = await Filesystem.getUri({ path, directory });
      const response = await fetch(Capacitor.convertFileSrc(uri), { signal });
      if (response.ok) return response.blob();
    } else {
      const { data } = await Filesystem.readFile({ path, directory });
      if (data instanceof Blob) return data;
    }
    throw new Error("手机上找不到这个文件，请重新选择。");
  },
  async remove(file: ChatDocument) {
    await Filesystem.deleteFile({ path: pathFor(file), directory }).catch(() => undefined);
  },
  async prune(used: Set<string>) {
    const entries = await Filesystem.readdir({ path: folder, directory }).catch(() => null);
    if (!entries) return;
    const extensions = Object.values(documentTypes);
    await Promise.allSettled(entries.files.map(({ name }) => {
      const [id, extension, extra] = name.split(".");
      if (!extra && documentRefPattern.test(id) && extensions.some((value) => value === extension) && !used.has(id)) {
        return Filesystem.deleteFile({ path: `${folder}/${name}`, directory });
      }
    }));
  },
};
