import { geminiFailure, geminiOrigin, geminiUsage, validateGeminiModelId, type GeminiMetadata } from "./gemini-api.ts";
import { geminiGrounding, type GroundingMetadata } from "./gemini-grounding.ts";
import { ProviderError } from "./provider.ts";
import type { SearchService } from "./search-service.ts";

// Return Google's answer directly to the requesting user, with its grounding
// links and search entry point. The calling chat model never receives it.
export function createGeminiSearch(key: string, model: string, fetcher: typeof fetch): SearchService {
  const endpoint = geminiOrigin + "/v1beta/models/" + validateGeminiModelId(model) + ":generateContent";
  return async (query, kind, signal) => {
    if (kind !== "web") throw new ProviderError("SEARCH_UNAVAILABLE", "当前服务只支持网页搜索。");
    const response = await fetcher(endpoint, {
      method: "POST", signal, redirect: "manual",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: query }] }],
        systemInstruction: { parts: [{ text: "Use Google Search to verify the requested facts and answer concisely in the language of the query." }] },
        tools: [{ googleSearch: {} }], generationConfig: { maxOutputTokens: 2048 } }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw geminiFailure(response.status);
    }
    const result = await response.json() as { usageMetadata?: GeminiMetadata; candidates?: {
      content?: { parts?: { text?: string; thought?: boolean }[] }; groundingMetadata?: GroundingMetadata; finishReason?: string;
    }[] };
    signal.throwIfAborted();
    const usage = geminiUsage(result.usageMetadata);
    const candidate = result.candidates?.[0];
    const text = candidate?.content?.parts?.filter(p => !p.thought).map(p => p.text ?? "").join("") ?? "";
    const { citations, searchSuggestionsHtml } = geminiGrounding(candidate?.groundingMetadata, text, 0);
    if (!text || !citations.length || !searchSuggestionsHtml || !["STOP", "MAX_TOKENS"].includes(candidate?.finishReason ?? "")) {
      throw new ProviderError("GEMINI_SEARCH_NO_SOURCES", "Gemini 未返回完整的联网回复和来源，请重试。", true, usage);
    }
    return { text, citations, searchSuggestionsHtml, webImages: [], usage, finishReason: candidate?.finishReason === "MAX_TOKENS" ? "length" : "stop" };
  };
}
