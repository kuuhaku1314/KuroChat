import { jpegDimensions, maxInlineImageBytes, maxInlineImageSide } from "@kuroneko/protocol/images";

export function validInlineImage(data: string) {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (data.length / 4 * 3 - padding > maxInlineImageBytes) return false;
  // Dimensions may follow a large metadata segment in a JPEG from an earlier reply.
  const jpeg = atob(data);
  if (!jpeg.endsWith("\xff\xd9")) return false;
  const size = jpegDimensions(jpeg);
  return Boolean(size && size.width <= maxInlineImageSide && size.height <= maxInlineImageSide);
}
