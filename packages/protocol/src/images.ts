export const maxOriginalImageBytes = 20 * 1024 * 1024;
export const maxInlineImageBytes = 2 * 1024 * 1024;
export const maxContextImages = 3;
export const maxInlineImageSide = 1536;
export const maxInlineBase64Length = 4 * Math.ceil(maxInlineImageBytes / 3);
export const inlineImageMime = "image/jpeg";
export const generatedImageSide = 1024;
export const imageAspects = ["square", "portrait", "landscape", "phone", "wide"] as const;
export const imageQualities = ["low", "medium", "high"] as const;
export type ImageOptions = {
  aspect: typeof imageAspects[number];
  quality: typeof imageQualities[number];
};
export const maxImagePromptLength = 2_000;
export const imageChunkBytes = 45 * 1024;

export type InlineImage = { type: "inlineImage"; mimeType: typeof inlineImageMime; data: string };
export type ImageSize = { width: number; height: number };

const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export function jpegDimensions(bytes: Uint8Array | string): ImageSize | undefined {
  const byte = typeof bytes === "string" ? (index: number) => bytes.charCodeAt(index) : (index: number) => bytes[index];
  if (byte(0) !== 0xff || byte(1) !== 0xd8) return;
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (byte(offset++) !== 0xff) return;
    while (byte(offset) === 0xff) offset += 1;
    const marker = byte(offset++);
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) return;
    const length = (byte(offset) << 8) | byte(offset + 1);
    if (length < 2 || offset + length > bytes.length) return;
    if (jpegFrames.has(marker)) {
      if (length < 8) return;
      const height = (byte(offset + 3) << 8) | byte(offset + 4);
      const width = (byte(offset + 5) << 8) | byte(offset + 6);
      if (width && height) return { width, height };
      return;
    }
    offset += length;
  }
}
export const imageContextUnits = 4_096;
