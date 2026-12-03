import { geminiOrigin, validateGeminiModelId } from "./gemini-api.ts";
import { readImageResult } from "./generated-image.ts";
import { ProviderError, type ProviderImageSource } from "./provider.ts";

type ImageContent = { type: string; mime_type?: string; data?: string };
type ImageInteraction = { steps?: Array<{ type: string; content?: ImageContent[] }> };

// An interaction also carries intermediate steps and signatures. Bound the entire
// JSON response independently of the 2 MiB cap on the single JPEG sent to the app.
const maxImageInteractionBytes = 16 * 1024 * 1024;
export const defaultGeminiImageModel = "gemini-nano-banana-2.1";

export function createGeminiImage(apiKey: string, modelId: string, fetcher: typeof fetch) {
  const model = validateGeminiModelId(modelId);
  return async (prompt: string, signal: AbortSignal, source?: ProviderImageSource) => {
    const reference = source?.type === "webImage"
      ? { type: "image", uri: source.imageUrl }
      : source && { type: "image", mime_type: source.mimeType, data: source.data };
    const response = await fetcher(geminiOrigin + "/v1beta/interactions", {
      method: "POST", signal, redirect: "manual",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json", "Api-Revision": "2026-05-20" },
      body: JSON.stringify({
        model, store: false,
        input: reference ? [{ type: "text", text: prompt }, reference] : prompt,
        response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: "1:1", image_size: "1K" },
      }),
    });
    if (response.ok) {
      return readImageResult<ImageInteraction>(response, ({ steps }) =>
        steps?.flatMap(({ type, content }) => type === "model_output" ? content ?? [] : [])
          .find(({ type, mime_type }) => type === "image" && mime_type === "image/jpeg")?.data, maxImageInteractionBytes);
    }
    await response.body?.cancel();
    if (source?.type === "webImage" && response.status === 400) {
      throw new ProviderError("WEB_IMAGE_UNAVAILABLE", "未能编辑所选网页原图，请从来源页下载原图后上传，或换一张图片。", true);
    }
    if (response.status === 400) throw new ProviderError("IMAGE_PROMPT_REJECTED", "Gemini 无法按这段描述生成图片。");
    if ([401, 403, 404].includes(response.status)) {
      throw new ProviderError("IMAGE_ACCESS_DENIED", "Gemini 项目当前无法使用该生图模型，请检查权限。");
    }
    if (response.status === 429) throw new ProviderError("IMAGE_RATE_LIMITED", "Gemini 生图额度或请求频率受限，请检查账单。", true);
    throw new ProviderError("IMAGE_PROVIDER_FAILED", "Gemini 生图服务暂时不可用，请稍后重试。", true);
  };
}
