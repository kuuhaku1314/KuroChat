import { generatedImageSide } from "@kuroneko/protocol/images";
import type { GatewayEnv } from "./context.ts";
import { readImageResult } from "./generated-image.ts";
import { isImageReadError, readUpstreamError } from "./openai-error.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { ProviderError, type ProviderImageSource } from "./provider.ts";

const endpoint = "https://api.openai.com/v1/images/";
export const defaultImageModel = "gpt-image-2.6-flare";

export function imageSettings(env: GatewayEnv["Bindings"]) {
  const apiKey = env.OPENAI_API_KEY?.trim();
  const model = env.OPENAI_IMAGE_MODEL?.trim() || defaultImageModel;
  if (env.OPENAI_ENABLED === "true" && env.OPENAI_IMAGE_ENABLED === "true" && apiKey) return { apiKey, model };
}

export async function generateOpenAIImage(
  { apiKey, model }: NonNullable<ReturnType<typeof imageSettings>>, prompt: string, signal: AbortSignal,
  fetcher: typeof fetch = fetch, source?: ProviderImageSource,
) {
  const imageUrl = source?.type === "inlineImage" ? `data:${source.mimeType};base64,${source.data}` : source?.imageUrl;
  const response = await fetcher(endpoint + (source ? "edits" : "generations"), {
    method: "POST", redirect: "manual", signal,
    headers: openAIHeaders(apiKey, { contentType: "application/json" }),
    body: JSON.stringify({
      model, prompt, n: 1, size: `${generatedImageSide}x${generatedImageSide}`, quality: "low",
      output_format: "jpeg", output_compression: 85,
      ...(source ? { images: [{ image_url: imageUrl }] } : {}),
      ...(model.startsWith("gpt-image-2.6-") ? { complexity: "low" } : {}),
    }),
  });
  if (response.ok) return readImageResult<{ data?: Array<{ b64_json?: string }> }>(response, ({ data }) => data?.[0]?.b64_json);
  if (source?.type === "webImage" && [400, 403, 404, 415, 422].includes(response.status)) {
    const error = await readUpstreamError(response);
    const invalidReference = typeof error?.param === "string" && /^images(?:\[0\]|\.0)\.image_url$/.test(error.param) &&
      (error.code == null || error.code === "invalid_value" || error.code === "invalid_url");
    if (isImageReadError(error) || invalidReference) {
      throw new ProviderError("WEB_IMAGE_UNAVAILABLE", "未能读取所选网页原图，请从来源页下载原图后上传，或换一张图片。", true);
    }
  } else {
    await response.body?.cancel();
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new ProviderError("IMAGE_ACCESS_DENIED", "OpenAI 项目当前无法使用该生图模型，请检查权限。");
  }
  if (response.status === 400) throw new ProviderError("IMAGE_PROMPT_REJECTED", "无法按这段描述生成图片，请调整描述后重试。");
  if (response.status === 429) throw new ProviderError("IMAGE_RATE_LIMITED", "OpenAI 生图额度或请求频率受限，请稍后再试。", true);
  throw new ProviderError("IMAGE_PROVIDER_FAILED", "生图服务暂时不可用，请稍后重试。", true);
}
