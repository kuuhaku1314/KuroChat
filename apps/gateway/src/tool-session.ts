import type { ChatRequest, Usage } from "@kuroneko/protocol";
import { maxCitations, type Citation } from "@kuroneko/protocol/citations";
import { maxWebImages } from "@kuroneko/protocol/web-images";
import { assistantTools, maxAssistantToolRounds, runAssistantTool } from "./assistant-tools.ts";
import { nextStep, type PageTool } from "./page-reader.ts";
import { ProviderError } from "./provider.ts";
import { searchQuery, searchQueryParameters } from "./search-service.ts";

// A single model choice covers both finding images and optionally inspecting their pixels.
export const imageSearchParameters = (limit = maxWebImages) => ({
  ...searchQueryParameters, required: ["query", "inspect_numbers"],
  properties: { ...searchQueryParameters.properties, inspect_numbers: {
    type: "array", maxItems: limit, items: { type: "integer", minimum: 1, maximum: maxWebImages },
    description: `Use [] to show pictures. Only if the user also asks to inspect their visual contents, select up to ${limit} result positions (1 to ${maxWebImages}) to view before answering.`,
  } },
});

export function parseImageSearch(args: unknown, limit = maxWebImages) {
  if (!args || typeof args !== "object" || !("query" in args) || !("inspect_numbers" in args) ||
      Object.keys(args).length !== 2) return;
  const query = searchQuery({ query: args.query });
  const numbers = args.inspect_numbers;
  if (!query || !Array.isArray(numbers) || numbers.length > limit ||
      !numbers.every(n => Number.isSafeInteger(n) && n >= 1 && n <= maxWebImages)) return;
  return { query, numbers: [...new Set<number>(numbers)] };
}

// Bound the whole turn as well as individual tools. Both provider adapters retain
// their native call IDs and reasoning signatures when sending tool results back.
export class ToolSession {
  private readonly request: ChatRequest;
  private rounds = 0;
  private localCalls = 0;
  private pageStep?: string;
  readonly sources: Citation[] = [];

  constructor(request: ChatRequest) {
    this.request = request;
  }

  beginRound(usage?: Usage) {
    if (++this.rounds > 8) throw new ProviderError("TOOL_ROUND_LIMIT", "本轮工具步骤过多，请拆分任务。", false, usage);
  }

  get canRunLocal() { return this.request.imageMode !== "retry" && this.localCalls < maxAssistantToolRounds; }
  get pagesRead() { return this.pageStep !== undefined; }
  get allowPageAnalysis() { return !!this.request.fileOutput && (this.pageStep === "analyze" || this.pageStep === "export"); }
  get allowPageExport() { return !!this.request.fileOutput && this.pageStep === "export"; }
  get allowPageImage() { return this.request.imageMode === "auto" && this.pageStep === "illustrate"; }

  runLocal(name: string, argumentsJson: string | undefined, usage?: Usage) {
    const tool = assistantTools.find(t => t.name === name);
    if (!this.canRunLocal || !tool) throw new ProviderError("ASSISTANT_TOOL_INVALID", "本轮无法继续调用该工具。", false, usage);
    this.localCalls++;
    return runAssistantTool(tool.name, argumentsJson, this.request.timezone);
  }

  addSources(citations: Citation[]) {
    this.sources.push(...citations.slice(0, maxCitations - this.sources.length));
  }

  planSearch(args: string | undefined, usage?: Usage) {
    let plan;
    try { if (args && args.length < 256) plan = JSON.parse(args); } catch { /* Rejected below. */ }
    if (!plan || Object.keys(plan).length !== 1 || !nextStep.enum.includes(plan.next_step)) {
      throw new ProviderError("INVALID_SEARCH_QUERY", "不能确认搜索后的操作。", true, usage);
    }
    if ((plan.next_step === "analyze" || plan.next_step === "export") && this.request.fileOutput ||
        plan.next_step === "illustrate" && this.request.imageMode === "auto") return String(plan.next_step);
  }

  acceptSearch(step: string, citations: Citation[]) {
    this.pageStep = step;
    this.addSources(citations.map(({ range, ...source }) => source));
  }

  async readPages(tool: PageTool, args: unknown, usage: Usage | undefined, signal: AbortSignal) {
    if (this.pagesRead || !args || typeof args !== "object") {
      throw new ProviderError("PAGE_SELECTION_INVALID", "本轮无法继续读取网页。", false, usage);
    }
    const { next_step = "answer", ...selection } = args as Record<string, unknown>;
    if (typeof next_step !== "string" || !nextStep.enum.includes(next_step)) {
      throw new ProviderError("PAGE_SELECTION_INVALID", "网页阅读步骤无效。", false, usage);
    }
    const result = await tool.read(selection, usage, signal);
    this.pageStep = next_step;
    this.addSources(result.citations);
    return result;
  }
}
