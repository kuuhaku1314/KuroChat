import { generatedImageSide, jpegDimensions, maxInlineBase64Length, maxInlineImageBytes } from "@kuroneko/protocol/images";
import { ProviderError } from "./provider.ts";

export const invalidGeneratedImage = () => new ProviderError("IMAGE_INVALID_RESULT", "服务返回的图片不可用，请重试。", true);

export async function readImageResult<T>(response: Response, getBase64: (payload: T) => string | undefined,
  maxResponseBytes = maxInlineBase64Length + 65_536) {
  if (!response.body || Number(response.headers.get("Content-Length")) > maxResponseBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidGeneratedImage();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponseBytes) throw invalidGeneratedImage();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    const data = getBase64(JSON.parse(chunks.join("")) as T);
    if (typeof data !== "string" || data.length > maxInlineBase64Length) throw invalidGeneratedImage();
    const binary = atob(data);
    if (binary.length > maxInlineImageBytes || !binary.endsWith("\xff\xd9")) throw invalidGeneratedImage();
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const size = jpegDimensions(bytes);
    if (size?.width !== generatedImageSide || size?.height !== generatedImageSide) {
      throw invalidGeneratedImage();
    }
    return bytes;
  } catch {
    throw invalidGeneratedImage();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
