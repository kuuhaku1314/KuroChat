import type { FinishReason, Usage } from "@kuroneko/protocol";
import type { Citation } from "@kuroneko/protocol/citations";
import { maxWebImages, type WebImage } from "@kuroneko/protocol/web-images";
import { openAICitations, verifiedMarkdownCitations, webSearchImages, webSearchPages, type OutputItem } from "./openai-citations.ts";
import { openAIHeaders } from "./openai-headers.ts";
import { readOpenAIUsage } from "./openai-usage.ts";
import { initialUsage, ProviderError, readProviderJson } from "./provider.ts";
import { hasUnsafePageLink } from "./page-links.ts";

export type SearchKind = "web" | "images";
export type SearchResult = {
  text: string;
  citations: Citation[];
  webImages: WebImage[];
  usage?: Usage;
  finishReason: FinishReason;
  searchSuggestionsHtml?: string;
};
export type SearchService = (query: string, kind: SearchKind, signal: AbortSignal) => Promise<SearchResult>;

const incomplete = (usage?: Usage) =>
  new ProviderError("SEARCH_INCOMPLETE", "搜索服务未返回可用的结果，请重试。", true, usage);

// Failures here belong to the delegated search, even when the chat model and
// its tools use the same provider. A transport error has no confirmed usage.
export async function requestSearch<T>(signal: AbortSignal, send: () => Promise<Response>,
  httpError: (status: number) => ProviderError): Promise<T> {
  signal.throwIfAborted();
  try {
    const response = await send();
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw httpError(response.status);
    }
    const result = await readProviderJson<T>(response, signal);
    signal.throwIfAborted();
    if (!result || typeof result !== "object" || Array.isArray(result)) throw incomplete();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ProviderError) throw error;
    throw new ProviderError("SEARCH_UNAVAILABLE", "搜索服务暂不可用，请稍后重试。", true);
  }
}

// A valid JSON envelope can include usage even when its source list is malformed.
export function decodeSearchResult(usage: Usage | undefined, decode: () => Omit<SearchResult, "usage">): SearchResult {
  try { return { ...decode(), usage }; }
  catch (error) {
    if (error instanceof ProviderError) throw error;
    throw incomplete(usage);
  }
}

const maxQueryLength = 960;
export const searchQueryParameters = {
  type: "object", additionalProperties: false, required: ["query"],
  properties: { query: { type: "string", maxLength: maxQueryLength,
    description: "A stand-alone search query in the user's language. Include only the subject and details needed for the search." } },
};

export function searchQuery(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Object.keys(args).length !== 1 || !("query" in args) || typeof args.query !== "string") return;
  const query = args.query.trim();
  if (query && query.length <= maxQueryLength && !hasUnsafePageLink(query)) return query;
}

export function searchResultsAtOffset(citations: Citation[], offset: number): Citation[] {
  if (!offset) return citations;
  return citations.map(source => source.range ? {
    ...source, range: { start: offset + source.range.start, end: offset + source.range.end },
  } : source);
}

type OpenAISearchResponse = {
  status?: string; incomplete_details?: { reason?: string };
  output?: OutputItem[];
  usage?: Parameters<typeof readOpenAIUsage>[0];
};

export function createOpenAISearch(apiKey: string, modelId: string, fetcher: typeof fetch): SearchService {
  return async (query, kind, signal) => {
    const input = searchQuery({ query });
    if (!input) throw new ProviderError("INVALID_SEARCH_QUERY", "搜索词为空或过长，请缩短后重试。", false, initialUsage);
    const images = kind === "images";
    const result = await requestSearch<OpenAISearchResponse>(signal, () => fetcher("https://api.openai.com/v1/responses", {
      method: "POST", redirect: "manual", signal, headers: openAIHeaders(apiKey, { contentType: "application/json" }),
      body: JSON.stringify({
        model: modelId, input, store: false, max_output_tokens: 2048, reasoning: { effort: "low" },
        instructions: images
          ? "Find existing web images matching the query. KuroChat displays actual returned images with links to their source pages. Answer briefly in the language of the query and do not invent URLs or include Markdown image embeds."
          : "Search the web to answer the query. Give a concise answer in the language of the query and cite the sources that support your answer.",
        tools: [{ type: "web_search", search_context_size: "low", ...(images ? {
          search_content_types: ["image", "text"], image_settings: { max_results: maxWebImages, caption: true },
        } : {}) }],
        tool_choice: { type: "web_search" },
        include: ["web_search_call.action.sources", ...(images ? ["web_search_call.results"] : [])],
      }),
    }), status => {
      const usage = [400, 401, 403, 404, 413, 422, 429].includes(status) ? initialUsage : undefined;
      if (status === 429) return new ProviderError("SEARCH_RATE_LIMITED", "搜索服务的额度或请求频率受限，请稍后重试。", true, usage);
      return new ProviderError("SEARCH_UNAVAILABLE", "搜索服务暂不可用，请检查供应商和模型配置。", status >= 500, usage);
    });
    const usage = readOpenAIUsage(result.usage);
    return decodeSearchResult(usage, () => {
      const finishReason = result.status === "incomplete" && result.incomplete_details?.reason === "max_output_tokens" ? "length" : "stop";
      const searches = Array.isArray(result.output)
        ? result.output.filter(item => item.type === "web_search_call" && item.status === "completed") : [];
      if ((result.status !== "completed" && finishReason !== "length") || !result.output || !searches.length) {
        throw new ProviderError("SEARCH_INCOMPLETE", "搜索服务未完成这次检索，请重试。", true, usage);
      }
      const annotations = openAICitations();
      let text = "";
      for (const [index, item] of result.output.entries()) {
        if (item.type !== "message") continue;
        for (const [part, content] of (item.content ?? []).entries()) {
          if (content.type !== "output_text" || typeof content.text !== "string") continue;
          annotations.append(index, part, content.text);
          text += content.text;
        }
      }
      let citations = annotations.read(result.output);
      if (!citations.length) citations = verifiedMarkdownCitations(text, webSearchPages(searches));
      const webImages = images ? webSearchImages(searches) : [];
      if (images && !webImages.length) {
        if (!citations.length) citations = webSearchPages(searches);
        text = "本次检索没有返回可展示的图片。" + (citations.length ? "可以打开参考来源查看。" : "");
        citations = citations.map(({ url, title }) => ({ url, title }));
      } else if (!images && (!text.trim() || !citations.length)) {
        throw new ProviderError("SEARCH_NO_SOURCES", "搜索服务未返回可核对的答案和来源，请重试。", true, usage);
      }
      return { text: text || "找到了这些图片。", citations, webImages, finishReason };
    });
  };
}
