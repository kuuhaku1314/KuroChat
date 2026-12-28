import { generatedImageSide, type ImageOptions } from "@kuroneko/protocol/images";
import { geminiOrigin, validateGeminiModelId } from "./gemini-api.ts";
import { imageContentRejected, imageRequestRejected, invalidImageRequest, readImageResult } from "./generated-image.ts";
import { readUpstreamError, type UpstreamError } from "./openai-error.ts";
import { ProviderError, type ProviderImageSource } from "./provider.ts";

type ImageContent = { type: string; mime_type?: string; data?: string };
type ImageInteraction = { status?: string; errors?: UpstreamError[]; steps?: Array<{ type: string; content?: ImageContent[] }> };

// Interactions API codes: https://aistudio.google.com/docs/api-errors#generation-blocked-codes
const contentBlocks = new Set(["safety", "prohibited_content", "blocklist", "jailbreak", "spii", "recitation",
  "image_safety", "image_prohibited_content", "image_recitation", "content_blocked"]);

function imageFailure(errors: UpstreamError[], webImage: boolean) {
  const codes = errors.flatMap(error => typeof error?.code === "string" ? [error.code] : []);
  if (codes.some(code => contentBlocks.has(code))) return imageContentRejected();
  if (webImage && codes.includes("invalid_request")) return new ProviderError("WEB_IMAGE_UNAVAILABLE", "未能编辑所选网页原图，请下载原图后上传。", true);
  if (codes.includes("image_other")) return imageRequestRejected();
  if (codes.includes("language")) return new ProviderError("IMAGE_PROMPT_REJECTED", "图片服务不支持这次请求的语言。");
  if (codes.includes("parameter_unknown") || codes.includes("out_of_range") || !webImage && codes.includes("invalid_request")) {
    return invalidImageRequest();
  }
}

// An interaction also carries intermediate steps and signatures. Bound the entire
// JSON response independently of the 2 MiB cap on the single JPEG sent to the app.
const maxImageInteractionBytes = 16 * 1024 * 1024;
export const defaultGeminiImageModel = "gemini-nano-banana-3";

// Nano Banana exposes resolution and aspect ratio instead of a quality tier.
// 1K keeps every supported canvas within the chat attachment size limits.
function canvas(model: string, aspect: ImageOptions["aspect"]) {
  const older = model.startsWith("gemini-nano-banana-2");
  const [short, long] = older ? [848, 1264] : [832, 1248];
  const [narrow, wide] = older ? [768, 1376] : [756, 1344];
  return {
    square: { ratio: "1:1", width: generatedImageSide, height: generatedImageSide },
    portrait: { ratio: "2:3", width: short, height: long },
    landscape: { ratio: "3:2", width: long, height: short },
    phone: { ratio: "9:16", width: narrow, height: wide },
    wide: { ratio: "16:9", width: wide, height: narrow },
  }[aspect];
}

export function createGeminiImage(apiKey: string, modelId: string, fetcher: typeof fetch) {
  const model = validateGeminiModelId(modelId);
  return async (prompt: string, signal: AbortSignal, source?: ProviderImageSource, options?: ImageOptions) => {
    signal.throwIfAborted();
    const size = canvas(model, options?.aspect ?? "square");
    const reference = source?.type === "webImage"
      ? { type: "image", uri: source.imageUrl }
      : source && { type: "image", mime_type: source.mimeType, data: source.data };
    const response = await fetcher(geminiOrigin + "/v1beta/interactions", {
      method: "POST", signal, redirect: "manual",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json", "Api-Revision": "2026-05-20" },
      body: JSON.stringify({
        model, store: false,
        input: reference ? [{ type: "text", text: prompt }, reference] : prompt,
        response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: size.ratio, image_size: "1K" },
      }),
    });
    if (response.ok) {
      return readImageResult<ImageInteraction>(response, ({ status, errors, steps }) => {
        if (status === "failed") {
          const failure = Array.isArray(errors) && imageFailure(errors, source?.type === "webImage");
          if (failure) throw failure;
          return;
        }
        if (status !== undefined && status !== "completed") return;
        return steps?.flatMap(({ type, content }) => type === "model_output" ? content ?? [] : [])
          .findLast(({ type, mime_type }) => type === "image" && mime_type === "image/jpeg")?.data;
      }, maxImageInteractionBytes, size, signal);
    }
    if (response.status === 400 || response.status === 416) {
      const error = await readUpstreamError(response);
      const failure = error && imageFailure([error], source?.type === "webImage");
      if (failure) throw failure;
      if (source?.type === "webImage" && response.status === 400) {
        throw new ProviderError("WEB_IMAGE_UNAVAILABLE", "未能编辑所选网页原图，请从来源页下载原图后上传，或换一张图片。", true);
      }
      if (response.status === 400) throw imageRequestRejected();
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    if ([401, 403, 404].includes(response.status)) {
      throw new ProviderError("IMAGE_ACCESS_DENIED", "Gemini 项目当前无法使用该生图模型，请检查权限。");
    }
    if (response.status === 429) throw new ProviderError("IMAGE_RATE_LIMITED", "Gemini 生图额度或请求频率受限，请检查账单。", true);
    throw new ProviderError("IMAGE_PROVIDER_FAILED", "Gemini 生图服务暂时不可用，请稍后重试。", true);
  };
}
