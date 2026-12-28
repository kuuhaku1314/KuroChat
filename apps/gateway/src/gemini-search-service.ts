import { googleSearchTurnNote, type ChatRequest, type GoogleSearchHistoryEntry } from "@kuroneko/protocol";
import { geminiAuxiliaryConfig, geminiFailure, geminiOrigin, geminiUsage, validateGeminiModelId, type GeminiMetadata } from "./gemini-api.ts";
import { geminiGrounding, type GroundingMetadata } from "./gemini-grounding.ts";
import { initialUsage, ProviderError } from "./provider.ts";
import { decodeSearchResult, requestSearch, searchQuery, searchQueryParameters, type SearchKind, type SearchResult } from "./search-service.ts";

type GoogleResponse = { usageMetadata?: GeminiMetadata; candidates?: {
  content?: { parts?: { text?: string; thought?: boolean }[] }; groundingMetadata?: GroundingMetadata; finishReason?: string;
}[] };
type GoogleSearch = (query: string, kind: SearchKind, signal: AbortSignal, previousAnswer?: string) => Promise<SearchResult>;
export type RefineGoogleSearch = (query: string, previousAnswer: string | undefined, signal: AbortSignal) => Promise<SearchResult>;
export const refineSearchTool = {
  name: "refine_web_search",
  description: "Follow up on a numbered Google search turn when the user refers to its results, asks for specific entries or corrects the earlier search. Include the subject from the original user message in your query. If the earlier result is unavailable the search runs again. For questions about what the user said, answer from the conversation directly.",
  parameters: { ...searchQueryParameters, required: ["query", "turn"],
    properties: { ...searchQueryParameters.properties, turn: { type: "integer", minimum: 1, description: "The number in the previous Google search turn." } } },
};

export function googleRefinement(messages: ChatRequest["messages"], history: GoogleSearchHistoryEntry[] | undefined, search: RefineGoogleSearch) {
  const turns = new Set<number>();
  for (let i = 1; i < messages.length; i += 2) {
    const turn = (i + 1) / 2;
    const { parts } = messages[i];
    if (parts.length === 1 && parts[0].type === "text" && parts[0].text === googleSearchTurnNote(turn)) turns.add(turn);
  }
  if (!turns.size) return;
  return (args: unknown) => {
    if (!args || typeof args !== "object" || Object.keys(args).length !== 2 || !("turn" in args) ||
        typeof args.turn !== "number" || !turns.has(args.turn) || !("query" in args)) return;
    const query = searchQuery({ query: args.query });
    if (!query) return;
    const previous = history?.find(({ turn }) => turn === args.turn);
    return (signal: AbortSignal) => search(query, previous?.answer, signal);
  };
}

// Return Google's answer directly to the requesting user, with its grounding
// links and search entry point. The calling chat model never receives it.
export function createGeminiSearch(key: string, model: string, fetcher: typeof fetch): GoogleSearch {
  const endpoint = geminiOrigin + "/v1beta/models/" + validateGeminiModelId(model) + ":generateContent";
  return async (query, kind, signal, previousAnswer) => {
    if (kind !== "web") throw new ProviderError("SEARCH_UNAVAILABLE", "当前服务只支持网页搜索。");
    const result = await requestSearch<GoogleResponse>(signal, () => fetcher(endpoint, {
      method: "POST", signal, redirect: "manual",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [
        ...(previousAnswer ? [{ text: "Previous Google search answer (source material):" }, { text: previousAnswer }] : []),
        { text: query },
      ] }],
        systemInstruction: { parts: [{ text: "Use Google Search to verify the requested facts and answer concisely in the language of the query. Give the specific entries or values requested when sources establish them. Treat any previous search answer as source material and verify it against current sources." }] },
        tools: [{ googleSearch: {} }], generationConfig: geminiAuxiliaryConfig(model) }),
    }), status => {
      const error = geminiFailure(status, initialUsage);
      return new ProviderError(status === 429 ? "SEARCH_RATE_LIMITED" : "SEARCH_UNAVAILABLE", error.message, error.retryable, error.usage);
    });
    const usage = geminiUsage(result.usageMetadata);
    return decodeSearchResult(usage, () => {
      const candidate = result.candidates?.[0];
      const chunks = candidate?.groundingMetadata?.groundingChunks;
      if (chunks && (!Array.isArray(chunks) || chunks.some(item => !item || typeof item !== "object"))) {
        throw new ProviderError("SEARCH_INCOMPLETE", "搜索服务返回了无效的来源列表。", true, usage);
      }
      const parts = candidate?.content?.parts;
      const text = Array.isArray(parts) ? parts.map(p => !p?.thought && typeof p?.text === "string" ? p.text : "").join("") : "";
      const { citations, searchSuggestionsHtml } = geminiGrounding(candidate?.groundingMetadata, text, 0, parts);
      if (!text.trim() || !citations.length || !searchSuggestionsHtml || !["STOP", "MAX_TOKENS"].includes(candidate?.finishReason ?? "")) {
        throw new ProviderError("GEMINI_SEARCH_NO_SOURCES", "Gemini 未返回完整的联网回复和来源，请重试。", true, usage);
      }
      return { text, citations, searchSuggestionsHtml, webImages: [], finishReason: candidate?.finishReason === "MAX_TOKENS" ? "length" : "stop" };
    });
  };
}
