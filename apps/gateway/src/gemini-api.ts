import type { Usage } from "@kuroneko/protocol";
import { ProviderError } from "./provider.ts";

export const geminiOrigin = "https://generativelanguage.googleapis.com";

export type GeminiMetadata = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
};

export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function geminiUsage(metadata?: GeminiMetadata): Usage | undefined {
  if (!isCount(metadata?.promptTokenCount)) return;
  const inputTokens = metadata.promptTokenCount + (isCount(metadata.toolUsePromptTokenCount) ? metadata.toolUsePromptTokenCount : 0);
  const outputTokens = isCount(metadata.totalTokenCount) && metadata.totalTokenCount >= inputTokens
    ? metadata.totalTokenCount - inputTokens
    : isCount(metadata.candidatesTokenCount)
      ? metadata.candidatesTokenCount + (isCount(metadata.thoughtsTokenCount) ? metadata.thoughtsTokenCount : 0)
      : undefined;
  if (!isCount(outputTokens) || !isCount(inputTokens + outputTokens)) return;
  const cachedInputTokens = metadata.cachedContentTokenCount;
  return {
    inputTokens, outputTokens,
    ...(isCount(cachedInputTokens) && cachedInputTokens <= inputTokens ? { cachedInputTokens } : {}),
  };
}

export function validateGeminiModelId(id: string) {
  if (!/^gemini-[a-z0-9][a-z0-9.-]{0,79}$/.test(id)) throw new Error("Invalid Gemini model configuration");
  return id;
}

// Reserve room for a short visible answer even on models whose thinking
// tokens share the output cap. Keep older models' native defaults.
export const supportsMinimalThinking = (model: string) =>
  /^gemini-(?:3-flash|3\.1-flash-lite|3\.5-flash-lite|3\.6-flash)(?:-|$)/.test(model);

export function geminiAuxiliaryConfig(model: string) {
  if (!/^gemini-[34][.-]/.test(model)) return { maxOutputTokens: 2048 };
  const minimal = supportsMinimalThinking(model);
  return { maxOutputTokens: minimal ? 2048 : 4096, thinkingConfig: { thinkingLevel: minimal ? "MINIMAL" : "LOW" } };
}

export function geminiFailure(status: number, usage?: Usage) {
  if (status === 401 || status === 403) {
    return new ProviderError("GEMINI_ACCESS_DENIED", "Gemini 暂时拒绝访问，请联系管理员检查 API 权限和地区设置。", false, usage);
  }
  if (status === 402) return new ProviderError("GEMINI_BILLING", "Gemini 账单额度暂不可用，请联系管理员。", false, usage);
  if (status === 429) return new ProviderError("GEMINI_RATE_LIMITED", "Gemini 的请求频率或项目额度受限，请联系管理员检查用量和账单。", true, usage);
  if (status === 400 || status === 404) {
    return new ProviderError("GEMINI_INVALID_REQUEST", "Gemini 无法处理请求，请检查项目是否开通所选模型及其输入能力。", false, usage);
  }
  return new ProviderError("GEMINI_UNAVAILABLE", "Gemini 暂时无法回复，请稍后重试。", status >= 500, status < 500 ? usage : undefined);
}
