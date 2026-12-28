import { generatedImageSide, type ImageOptions, type ImageSize } from "@kuroneko/protocol/images";
import { readEvents } from "@kuroneko/protocol/sse";
import { decodeGeneratedImage, imageContentRejected, imageRequestRejected, invalidGeneratedImage, invalidImageRequest,
  maxImagePayload, readImageResult } from "./generated-image.ts";
import { isImageReadError, readUpstreamError, type UpstreamError } from "./openai-error.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError, type ProviderImageSource } from "./provider.ts";

const endpoint = "https://api.openai.com/v1/images/";
export const defaultImageModel = "gpt-image-2.6-flare";
const partialImages = 2;
const maxStreamSize = (partialImages + 1) * maxImagePayload;
type Preview = (jpeg: Uint8Array<ArrayBuffer>) => Promise<void>;
type ImageFrame = UpstreamError & { type?: string; error?: UpstreamError; b64_json?: string; partial_image_index?: number };
const imageParameters = new Set(["model", "size", "quality", "complexity", "output_format", "output_compression",
  "n", "partial_images", "stream", "background", "response_format"]);

// Do not forward diagnostics or infer a moderation decision from free-form text.
function imageFailure(error: UpstreamError | undefined, webImage: boolean, status?: number) {
  if (!error) return;
  const { code, param } = error;
  if (code === "rate_limit_exceeded") return new ProviderError("IMAGE_RATE_LIMITED", "生图请求过于频繁，请稍后重试。", true);
  if (code === "moderation_blocked" || code === "content_policy_violation") return imageContentRejected();
  if (webImage) {
    const invalidReference = typeof param === "string" && /^images(?:\[0\]|\.0)\.image_url$/.test(param) &&
      (code == null || code === "invalid_value" || code === "invalid_url");
    if (isImageReadError(error) || invalidReference) {
      return new ProviderError("WEB_IMAGE_UNAVAILABLE", "未能读取所选网页原图，请从来源页下载原图后上传，或换一张图片。", true);
    }
  }
  if (status === 403 || status === 404) return;
  if (typeof param === "string" && imageParameters.has(param) ||
      code === "unsupported_parameter" || code === "unknown_parameter" || code === "invalid_size" || code === "invalid_quality") {
    return invalidImageRequest();
  }
  if (param === "prompt") return imageRequestRejected();
}

function canvas(model: string, aspect: ImageOptions["aspect"]) {
  // Older GPT Image models only accept the standard square, portrait and landscape sizes.
  const narrow = model.startsWith("gpt-image-2") ? 864 : 1024;
  return {
    square: { width: generatedImageSide, height: generatedImageSide },
    portrait: { width: 1024, height: 1536 },
    landscape: { width: 1536, height: 1024 },
    phone: { width: narrow, height: 1536 },
    wide: { width: 1536, height: narrow },
  }[aspect];
}

async function readImageStream(response: Response, kind: "image_generation" | "image_edit", size: ImageSize,
  signal: AbortSignal, webImage: boolean, preview?: Preview) {
  if (!response.body || Number(response.headers.get("Content-Length")) > maxStreamSize) {
    await response.body?.cancel().catch(() => undefined);
    throw invalidGeneratedImage();
  }
  let lastPreview = -1;
  let received = 0;
  try {
    for await (const { event, data } of readEvents(response.body, undefined, maxImagePayload)) {
      signal.throwIfAborted();
      received += data.length + 1;
      if (received > maxStreamSize) throw invalidGeneratedImage();
      if (data === "[DONE]") break;
      const frame = JSON.parse(data) as ImageFrame;
      if (event === "error" || event === kind + ".failed" || frame.type === "error" || frame.type === kind + ".failed" ||
          (!frame.type && event === "message" && frame.error)) {
        throw imageFailure(frame.error ?? frame, webImage) ??
          new ProviderError("IMAGE_PROVIDER_FAILED", "生图服务暂时不可用，请稍后重试。", true);
      }
      if (event !== "message" && event !== frame.type) throw invalidGeneratedImage();
      if (frame.type === kind + ".completed") return decodeGeneratedImage(frame.b64_json, size);
      if (frame.type !== kind + ".partial_image" || !preview) continue;
      const index = frame.partial_image_index;
      if (index === undefined || !Number.isInteger(index) || index <= lastPreview || index >= partialImages) continue;
      lastPreview = index;
      // A malformed or undeliverable preview must not lose an already paid-for final image.
      let jpeg;
      try { jpeg = decodeGeneratedImage(frame.b64_json, size); } catch { continue; }
      try { await preview(jpeg); } catch { preview = undefined; }
      signal.throwIfAborted();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProviderError) throw error;
    throw invalidGeneratedImage();
  }
  // A truncated stream can end with a perfectly valid JPEG preview.
  throw invalidGeneratedImage();
}

export async function generateOpenAIImage(
  { apiKey, model }: { apiKey: string; model: string }, prompt: string, signal: AbortSignal,
  fetcher: typeof fetch = fetch, source?: ProviderImageSource, options?: ImageOptions, preview?: Preview,
) {
  signal.throwIfAborted();
  const size = canvas(model, options?.aspect ?? "square");
  const quality = options?.quality ?? "low";
  const stream = Boolean(preview && model.startsWith("gpt-image-"));
  const imageUrl = source?.type === "inlineImage" ? `data:${source.mimeType};base64,${source.data}` : source?.imageUrl;
  const response = await fetcher(endpoint + (source ? "edits" : "generations"), {
    method: "POST", redirect: "manual", signal,
    headers: openAIHeaders(apiKey, { contentType: "application/json", accept: stream ? "text/event-stream" : undefined }),
    body: JSON.stringify({
      model, prompt, n: 1, size: `${size.width}x${size.height}`, quality,
      output_format: "jpeg", output_compression: 85,
      ...(stream ? { stream: true, partial_images: partialImages } : {}),
      ...(source ? { images: [{ image_url: imageUrl }] } : {}),
      ...(model.startsWith("gpt-image-2.6-") ? { complexity: quality } : {}),
    }),
  });
  if (response.ok) {
    if (response.headers.get("Content-Type")?.toLowerCase().startsWith("text/event-stream")) {
      return readImageStream(response, source ? "image_edit" : "image_generation", size, signal, source?.type === "webImage", preview);
    }
    return readImageResult<{ data?: Array<{ b64_json?: string }> }>(response, ({ data }) => data?.[0]?.b64_json, maxImagePayload, size, signal);
  }
  if ([400, 403, 415, 422].includes(response.status) || source?.type === "webImage" && response.status === 404) {
    const error = await readUpstreamError(response);
    const failure = imageFailure(error, source?.type === "webImage", response.status);
    if (failure) throw failure;
  } else {
    await response.body?.cancel().catch(() => undefined);
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new ProviderError("IMAGE_ACCESS_DENIED", "OpenAI 项目当前无法使用该生图模型，请检查权限。");
  }
  if (response.status === 400) throw imageRequestRejected();
  if (response.status === 429) throw new ProviderError("IMAGE_RATE_LIMITED", "OpenAI 生图额度或请求频率受限，请稍后再试。", true);
  throw new ProviderError("IMAGE_PROVIDER_FAILED", "生图服务暂时不可用，请稍后重试。", true);
}
