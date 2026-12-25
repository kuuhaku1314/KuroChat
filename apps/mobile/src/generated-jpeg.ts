import { inlineImageMime, jpegDimensions, maxInlineImageSide, type ImageSize } from "@kuroneko/protocol/images";

// The same immutable Blob reaches image storage and replay checks. Keep only
// the digest and dimensions, never a second copy of the JPEG bytes.
type Metadata = { dimensions?: ImageSize; sha256: string };
const verified = new WeakMap<Blob, Metadata>();

export async function imageHash(bytes: BufferSource) {
  // A missing Web Crypto implementation is a device error, not a fetch
  // TypeError that the chat client should keep replaying over the network.
  if (!globalThis.crypto?.subtle) throw new Error("当前环境不支持图片校验。");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function checkedJpeg(bytes: Uint8Array<ArrayBuffer>, preview: boolean) {
  const dimensions = jpegDimensions(bytes);
  if (!dimensions || Math.max(dimensions.width, dimensions.height) > maxInlineImageSide ||
      bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return;
  const blob = new Blob([bytes], { type: inlineImageMime });
  if (!preview) verified.set(blob, { dimensions, sha256: await imageHash(bytes) });
  return blob;
}

export async function generatedMetadata(jpeg: Blob): Promise<Metadata> {
  const known = verified.get(jpeg);
  if (known) return known;
  // Older streams can end without a separate image_ready event.
  const bytes = await jpeg.arrayBuffer();
  return { dimensions: jpegDimensions(new Uint8Array(bytes)), sha256: await imageHash(bytes) };
}
