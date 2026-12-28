import { generatedImageSide, jpegDimensions, maxInlineBase64Length, maxInlineImageBytes, maxInlineImageSide, type ImageSize } from "@kuroneko/protocol/images";
import { ProviderError, readProviderJson } from "./provider.ts";

export const invalidGeneratedImage = () => new ProviderError("IMAGE_INVALID_RESULT", "服务返回的图片不可用，请重试。", true);
export const imageContentRejected = () => new ProviderError("IMAGE_CONTENT_REJECTED", "图片服务的内容审核未通过，未能生成图片。");
export const imageRequestRejected = () => new ProviderError("IMAGE_PROMPT_REJECTED", "图片服务未接受这次请求，未提供具体原因。");
export const invalidImageRequest = () => new ProviderError("IMAGE_INVALID_REQUEST", "图片服务不支持这次请求的参数，请检查生图配置。");
export const maxImagePayload = maxInlineBase64Length + 65_536;
const square = { width: generatedImageSide, height: generatedImageSide };

export function decodeGeneratedImage(data: unknown, expected: ImageSize = square) {
  if (typeof data !== "string" || data.length > maxInlineBase64Length) throw invalidGeneratedImage();
  let binary: string;
  try { binary = atob(data); } catch { throw invalidGeneratedImage(); }
  if (binary.length > maxInlineImageBytes || !binary.endsWith("\xff\xd9")) throw invalidGeneratedImage();
  const size = jpegDimensions(binary);
  if (!size || size.width !== expected.width || size.height !== expected.height ||
      size.width > maxInlineImageSide || size.height > maxInlineImageSide) throw invalidGeneratedImage();
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function readImageResult<T>(response: Response, getBase64: (payload: T) => string | undefined,
  maxResponseBytes = maxImagePayload, expected: ImageSize = square, signal = new AbortController().signal) {
  try {
    const payload = await readProviderJson<T>(response, signal, maxResponseBytes);
    signal.throwIfAborted();
    return decodeGeneratedImage(getBase64(payload), expected);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProviderError) throw error;
    throw invalidGeneratedImage();
  }
}
