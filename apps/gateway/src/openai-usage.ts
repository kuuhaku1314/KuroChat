import type { Usage } from "@kuroneko/protocol";

export type OpenAIUsage = {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
};

export function readOpenAIUsage(usage: OpenAIUsage | null | undefined): Usage | undefined {
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) return;
  if (typeof output !== "number" || !Number.isSafeInteger(output) || output < 0) return;
  if (!Number.isSafeInteger(input + output)) return;
  const result: Usage = { inputTokens: input, outputTokens: output };
  const { cached_tokens: cached, cache_write_tokens: writes } = usage?.input_tokens_details ?? {};
  if (typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0 && cached <= input) result.cachedInputTokens = cached;
  if (typeof writes === "number" && Number.isSafeInteger(writes) && writes >= 0 && writes <= input - (result.cachedInputTokens ?? 0)) {
    result.cacheWriteInputTokens = writes;
  }
  return result;
}
