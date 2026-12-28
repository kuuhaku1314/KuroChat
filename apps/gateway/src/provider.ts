import type { ChatEvent, ChatRequest, Model, ReasoningEffort, Usage } from "@kuroneko/protocol";
import { defaultTextContextUnits } from "@kuroneko/protocol/context-budget";
import type { DocumentMime } from "@kuroneko/protocol/documents";
import type { Artifact } from "@kuroneko/protocol/artifacts";
import type { ImageOptions, InlineImage } from "@kuroneko/protocol/images";
import type { ImagePlan } from "./image-turn.ts";
import type { googleRefinement, RefineGoogleSearch } from "./gemini-search-service.ts";
import type { PageReader, PageTool } from "./page-reader.ts";

// Provider completion events may repeat the full answer and all search or tool metadata.
export const maxProviderEventChars = 1024 * 1024;

// Per generation, including reasoning. Short auxiliary tasks have their own limits.
export const responseBudgets: Record<ReasoningEffort, number> = {
  default: 2048, low: 4096, medium: 8192, high: 12_288, xhigh: 14_336, max: 16_384,
};

export type ResolvedDocument = { providerId: string; mimeType: DocumentMime; inputTokens: number };
export type OutputFile = { containerId: string; fileId: string; name: string };
export type InlineArtifact = { name: string; bytes: Uint8Array };
export type ProviderImageSource = InlineImage | { type: "webImage"; imageUrl: string };
export type ProviderEvent = ChatEvent<"status" | "delta"> | (ChatEvent<"done"> & {
  imagePlan?: ImagePlan;
  /** Internal only. Publish this text once all attachments are available to the device. */
  artifactText?: string;
  imagePrompt?: string; editImage?: boolean; webEditImageNumber?: number; outputFiles?: OutputFile[]; inlineArtifacts?: InlineArtifact[];
});
export type ProviderInput = {
  request: ChatRequest;
  /** Parsed upstream activity, including results deliberately withheld until delivery. */
  onProgress?(stage?: "python"): void;
  /** Internal, single-pass handoff. Keep tool definitions for cache locality but never dispatch a tool. */
  summaryOutputTokens?: number;
  orderedParts?: boolean;
  reviewingImage?: boolean;
  reserveSearchStep?(): Promise<boolean>;
  reserveSearchImageRead?(count: number): Promise<boolean>;
  searchImageSlots?: number;
  reserveGeneratedImageRead?(): Promise<boolean>;
  messageId: string;
  inputBytes: number;
  documents?: ReadonlyMap<string, ResolvedDocument>;
  webImageReadLimit?: number;
  webImageEditing?: boolean;
  replaceGroundingText?: boolean;
  refineGoogleSearch?: ReturnType<typeof googleRefinement>;
  pageTool?: PageTool;
  reserveWebImageRead?(count: number): Promise<boolean>;
  artifacts?: ReadonlyMap<string, Artifact>;
  readArtifactTexts?(ids: string[], signal: AbortSignal): Promise<{ name: string; text: string }[]>;
  stageArtifact?(id: string, signal: AbortSignal): Promise<string>;
  openSandbox?(fileIds: string[]): Promise<string>;
};
export type ProviderFiles = {
  upload(body: ReadableStream<Uint8Array>, mimeType: DocumentMime, size: number, signal: AbortSignal):
    Promise<ResolvedDocument & { expiresAt: number }>;
  remove(id: string, signal: AbortSignal): Promise<void>;
};
export type ChatProvider = {
  model: Model;
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  voiceCapabilities?: { transcription?: boolean; speech?: boolean };
  files?: ProviderFiles;
  refineGoogleSearch?: RefineGoogleSearch;
  pageReader?: PageReader;
  imageGrant?: "openai" | "gemini";
  imageReviewTokens?: number;
  generateImage?(prompt: string, signal: AbortSignal, source?: ProviderImageSource, options?: ImageOptions,
    preview?: (jpeg: Uint8Array<ArrayBuffer>) => Promise<void>): Promise<Uint8Array<ArrayBuffer>>;
  title?: {
    maxOutputTokens: number;
    generate(input: string, signal: AbortSignal): Promise<{ title?: string; usage?: Usage }>;
  };
  outputBudget?(effort: ReasoningEffort): number;
  additionalReservation?(request: ChatRequest, initialUnits: number, webImageReadLimit?: number): number;
  generate(input: ProviderInput, signal: AbortSignal): AsyncIterable<ProviderEvent>;
};

// All counts start at zero. A missing count in any provider round makes
// that aggregate unknown for the rest of the request.
export const initialUsage: Readonly<Usage> = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };

// Read the decoded response stream too: Content-Length may be absent or may
// refer to compressed bytes. Abort must also wake a pending reader.read().
export async function readProviderJson<T>(response: Response, signal: AbortSignal, limit = maxProviderEventChars): Promise<T> {
  if (!response.body || signal.aborted || Number(response.headers.get("Content-Length")) > limit) {
    await response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
    throw new Error("Missing or oversized response");
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const chunks: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit || chunks.length >= 65_536) throw new Error("Oversized response");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    const text = chunks.join("");
    chunks.length = 0;
    return JSON.parse(text) as T;
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function combineUsage(total: Usage | undefined, next: Usage | undefined): Usage | undefined {
  if (!total || !next) return;
  const usage = { inputTokens: total.inputTokens + next.inputTokens, outputTokens: total.outputTokens + next.outputTokens };
  if (!Number.isSafeInteger(usage.inputTokens + usage.outputTokens)) return;
  return {
    ...usage,
    ...(total.cachedInputTokens !== undefined && next.cachedInputTokens !== undefined
      ? { cachedInputTokens: total.cachedInputTokens + next.cachedInputTokens } : {}),
    ...(total.cacheWriteInputTokens !== undefined && next.cacheWriteInputTokens !== undefined
      ? { cacheWriteInputTokens: total.cacheWriteInputTokens + next.cacheWriteInputTokens } : {}),
  };
}

export function continuationReservation(rounds: number, initialUnits: number, outputBudget: number) {
  const replayedOutput = rounds * (rounds + 1) / 2 * (outputBudget + 512);
  return (rounds + 1) * 2_048 + rounds * initialUnits + replayedOutput;
}

export class ProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly usage?: Usage;
  constructor(code: string, message: string, retryable = false, usage?: Usage) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.usage = usage;
  }
}

const encoder = new TextEncoder();
const mockReply = [
  "你好！🐈‍⬛ 这是",
  " KuroChat 的本地模拟回复。\n\n",
  "这条消息可用来检查以下功能。\n\n",
  "- **中文与 Markdown**\n",
  "- 流式显示、停止和复制\n\n",
  "```js\n",
  "console.log('你好，Kuroneko');\n",
  "```",
];

function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export const mockProvider: ChatProvider = {
  model: {
    key: "mock",
    label: "本地模拟",
    searchModes: ["off"],
    reasoningEfforts: ["default"],
    vision: true,
    files: false,
    maxInputBytes: defaultTextContextUnits,
    maxOutputTokens: 512,
  },
  async *generate({ request, messageId, inputBytes }, signal) {
    const hasImage = request.messages.some(({ parts }) => parts.some(({ type }) => type === "inlineImage"));
    const reply = hasImage ? [
      "收到图片及问题。🐈‍⬛ ",
      "这是本地模拟回复，可以用来检查选图、发送与历史预览。",
    ] : mockReply;
    yield { event: "status", data: { phase: "thinking" } };
    await delay(150, signal);
    yield { event: "status", data: { phase: "generating" } };
    for (const text of reply) {
      await delay(110, signal);
      yield { event: "delta", data: { itemId: messageId, partIndex: 0, text } };
    }
    yield {
      event: "done",
      data: {
        finishReason: "stop",
        usage: {
          inputTokens: Math.ceil(inputBytes / 4) + request.messages.length * 4,
          outputTokens: Math.ceil(encoder.encode(reply.join("")).length / 4),
        },
      },
    };
  },
};
