import { Capacitor } from "@capacitor/core";
import { Filesystem } from "@capacitor/filesystem";
import { inlineImageMime, jpegDimensions, maxInlineImageSide, maxOriginalImageBytes } from "@kuroneko/protocol/images";
import type { ImageSize, InlineImage } from "@kuroneko/protocol/images";
import { createId } from "./chat-model";
import { generatedMetadata, imageHash } from "./generated-jpeg.ts";
import { blobBase64, filesDirectory as directory, nativeFiles as native, writePrivateFile } from "./private-files";

export type ChatImage = {
  id: string;
  name: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  size: number;
  sha256: string;
  dimensions?: ImageSize;
};

export type PreparedImage = { image: ChatImage; original: File; jpeg: Blob };

const imageDirectory = "chat-images";
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const maxInputPixels = 48_000_000;

export function readImageMetadata(value: string | null): ChatImage | undefined {
  if (!value) return;
  try {
    const image: ChatImage = JSON.parse(value);
    if (image && idPattern.test(image.id) && typeof image.name === "string") return image;
  } catch {
    return;
  }
}

function signatures(bytes: Uint8Array): (ImageSize & { mimeType: ChatImage["mimeType"] }) | undefined {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const size = jpegDimensions(bytes);
    return size && { ...size, mimeType: "image/jpeg" };
  }
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(1, 8) === "PNG\r\n\x1a\n" && ascii(12, 16) === "IHDR") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20), mimeType: "image/png" };
  }
  if (bytes.length < 30 || ascii(0, 4) !== "RIFF" || ascii(8, 12) !== "WEBP") return;
  const format = ascii(12, 16);
  const little24 = (start: number) => bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16);
  if (format === "VP8X") return { width: little24(24) + 1, height: little24(27) + 1, mimeType: "image/webp" };
  if (format === "VP8L" && bytes[20] === 0x2f) {
    const packed = new DataView(bytes.buffer, bytes.byteOffset).getUint32(21, true);
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1, mimeType: "image/webp" };
  }
  if (format === "VP8 " && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff, mimeType: "image/webp" };
  }
}

function resize(source: HTMLImageElement, canvas: HTMLCanvasElement, edge: number) {
  const scale = Math.min(1, edge / Math.max(source.naturalWidth, source.naturalHeight));
  canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("当前设备无法处理这张图片。");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
}

// Leave room for three Base64 JPEGs and the text context in a 4.5 MB request.
const maxChatJpegBytes = 900 * 1024;
const maxChatJpegBase64Length = 4 * Math.ceil(maxChatJpegBytes / 3);

async function encodeImage(file: Blob, mimeType: ChatImage["mimeType"]) {
  const url = URL.createObjectURL(file.slice(0, file.size, mimeType));
  const source = new Image();
  const canvas = document.createElement("canvas");
  try {
    source.src = url;
    await source.decode();
    for (const [edge, quality] of [[maxInlineImageSide, .86], [1280, .74], [960, .64], [768, .58]]) {
      resize(source, canvas, edge);
      const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, inlineImageMime, quality));
      if (jpeg?.type === inlineImageMime && jpeg.size <= maxChatJpegBytes) return jpeg;
    }
  } catch {
    throw new Error("无法读取这张图片，请换一张试试。");
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = 1;
    canvas.height = 1;
  }
  throw new Error("图片压缩后仍过大，请换一张小一点的图片试试。");
}

export async function prepareImage(file: File): Promise<PreparedImage> {
  if (file.size > maxOriginalImageBytes) throw new Error("图片超过 20 MB，请选择小一点的图片。");
  const detected = signatures(new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer()));
  if (!detected?.width || !detected.height) throw new Error("仅支持常见的 JPG、PNG 或 WebP 图片。");
  if (detected.width * detected.height > maxInputPixels) throw new Error("图片像素过高，请稍微缩小后再发。");
  const jpeg = await encodeImage(file, detected.mimeType);
  const sha256 = await imageHash(await file.arrayBuffer());
  const name = Array.from(file.name.replace(/[\u0000-\u001f\u007f]/g, "").trim()).slice(0, 100).join("") || "图片";
  return { image: { id: createId(), name, mimeType: detected.mimeType, size: file.size, sha256 }, original: file, jpeg };
}

function pathFor(id: string, variant: "original" | "jpg") {
  if (!idPattern.test(id)) throw new Error("图片编号有误。");
  return `${imageDirectory}/${id}.${variant}`;
}

async function remove(id: string) {
  await Promise.allSettled([
    Filesystem.deleteFile({ path: pathFor(id, "original"), directory }),
    Filesystem.deleteFile({ path: pathFor(id, "jpg"), directory }),
  ]);
}

export const imageFiles = {
  async put(prepared: PreparedImage) {
    const { id } = prepared.image;
    try {
      await writePrivateFile(pathFor(id, "original"), prepared.original);
      await writePrivateFile(pathFor(id, "jpg"), prepared.jpeg);
    } catch {
      await remove(id);
      throw new Error("图片保存失败，请检查设备存储。");
    }
  },
  async putGenerated(jpeg: Blob): Promise<ChatImage> {
    const id = createId();
    try {
      const { dimensions, sha256 } = await generatedMetadata(jpeg);
      await writePrivateFile(pathFor(id, "jpg"), jpeg);
      return { id, name: "生成的图片", mimeType: inlineImageMime, size: jpeg.size, sha256, dimensions };
    } catch {
      await remove(id);
      throw new Error("图片保存失败，请检查设备存储。");
    }
  },
  async matchesGenerated(image: ChatImage, jpeg: Blob) {
    return image.size === jpeg.size && image.sha256 === (await generatedMetadata(jpeg)).sha256;
  },
  remove,
  async prune(used: Set<string>) {
    const entries = await Filesystem.readdir({ path: imageDirectory, directory }).catch(() => null);
    if (!entries) return;
    await Promise.allSettled(entries.files.map(({ name }) => {
      const dot = name.lastIndexOf(".");
      const id = name.slice(0, dot);
      const variant = name.slice(dot + 1);
      if (!idPattern.test(id) || used.has(id) || (variant !== "original" && variant !== "jpg")) return;
      return Filesystem.deleteFile({ path: pathFor(id, variant), directory });
    }));
  },
  async wire(id: string): Promise<InlineImage> {
    const { data } = await Filesystem.readFile({ path: pathFor(id, "jpg"), directory });
    if (typeof data === "string" && data.length <= maxChatJpegBase64Length) {
      return { type: "inlineImage", mimeType: inlineImageMime, data };
    }
    const jpeg = typeof data === "string"
      ? new Blob([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], { type: inlineImageMime })
      : data;
    const compact = jpeg.size > maxChatJpegBytes ? await encodeImage(jpeg, inlineImageMime) : jpeg;
    return { type: "inlineImage", mimeType: inlineImageMime, data: await blobBase64(compact) };
  },
  async exportBlob(image: ChatImage, original: boolean) {
    const { data } = await Filesystem.readFile({ path: pathFor(image.id, original ? "original" : "jpg"), directory });
    const mimeType = original ? image.mimeType : inlineImageMime;
    if (typeof data !== "string") return data.slice(0, data.size, mimeType);
    return new Blob([Uint8Array.from(atob(data), (character) => character.charCodeAt(0))], { type: mimeType });
  },
  async preview(id: string) {
    const path = pathFor(id, "jpg");
    if (native) {
      const { uri } = await Filesystem.getUri({ path, directory });
      return Capacitor.convertFileSrc(uri);
    }
    const { data } = await Filesystem.readFile({ path, directory });
    return typeof data === "string" ? `data:${inlineImageMime};base64,${data}` : URL.createObjectURL(data);
  },
};
