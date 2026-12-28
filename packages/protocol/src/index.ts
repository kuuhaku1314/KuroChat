import { z } from "zod";
import { artifactIdPattern, maxArtifactReferences } from "./artifacts.ts";
import type { Artifact } from "./artifacts.ts";
import type { Citation } from "./citations.ts";
import { maxWebImages, readWebImages, webImageEditSchema, webImageReferenceSchema, type WebImage, type WebImageEditRecipe } from "./web-images.ts";
import { maxChatMessages, maxCustomInstructionsLength, maxTextPartLength, modelText } from "./context-budget.ts";
import { documentRefPattern, maxDocumentsPerDevice } from "./documents.ts";
import { inlineImageMime, maxContextImages, maxImagePromptLength, maxInlineBase64Length } from "./images.ts";
import { voiceMaxText, voices } from "./voice.ts";
import type { AudioProvider } from "./voice.ts";

export const protocolVersion = 1;
export const modelKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const pairCodeSchema = z.string().regex(/^knp_[a-f0-9]{32}$/);
export const deviceTokenSchema = z.string().regex(/^knd_[a-f0-9]{64}$/);

export const pairRequestSchema = z.strictObject({ code: pairCodeSchema });
export type PairResponse = { deviceId: string; token: string; label: string };
export const maxDeviceNameLength = 48;
export const deviceNameSchema = z.strictObject({
  label: z.string().trim().min(1).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
    .refine((label) => Array.from(label).length <= maxDeviceNameLength),
});

export const searchMode = z.enum(["off", "auto", "on"]);
export const reasoningEffort = z.enum(["default", "low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof reasoningEffort>;
export const answerDetail = z.enum(["brief", "detailed"]);
export type AnswerDetail = z.infer<typeof answerDetail>;
export const maxSummaryLength = 3_000;
const handoffText = z.string().trim().min(1).refine((text) => text.length <= maxSummaryLength);
const textPart = z.strictObject({
  type: z.literal("text"), text: z.string().trim().min(1).max(maxTextPartLength), handoff: handoffText.optional(),
});
const inlineImagePart = z.strictObject({
  type: z.literal("inlineImage"),
  mimeType: z.literal(inlineImageMime),
  data: z.string().min(16).max(maxInlineBase64Length),
});
const documentPart = z.strictObject({
  type: z.literal("document"), attachmentId: z.string().regex(documentRefPattern),
  name: z.string().trim().min(1).max(200).optional(),
});
const webImageReferences = z.array(webImageReferenceSchema).min(1).max(maxWebImages).transform((entries, ctx) => {
  const images = readWebImages(entries);
  // Reject invalid or duplicate items instead of silently renumbering a displayed result.
  if (images.length !== entries.length || entries.some((item, i) => item.thumbnailUrl && !images[i].thumbnailUrl)) {
    ctx.addIssue({ code: "custom", message: "网页图片引用无效。" });
    return z.NEVER;
  }
  return images;
});
const message = z.strictObject({
  role: z.enum(["user", "assistant"]),
  parts: z.array(z.discriminatedUnion("type", [textPart, inlineImagePart, documentPart])).min(1).max(8),
  reasoningEffort: reasoningEffort.optional(),
});
export const requestIdSchema = z.uuid().transform((id) => id.toLowerCase());
const localId = requestIdSchema;

export const imageRequestSchema = z.strictObject({
  requestId: localId,
  modelKey: modelKeySchema.optional(),
  prompt: z.string().trim().min(1).max(maxImagePromptLength),
});
export type ImageRequest = z.infer<typeof imageRequestSchema>;
export const voiceRequestIdSchema = localId;
export const speechRequestSchema = z.strictObject({
  requestId: localId, text: z.string().trim().min(1).max(voiceMaxText), voice: z.enum(voices),
});
export type SpeechRequest = z.infer<typeof speechRequestSchema>;

export const titleExcerptLength = 600;
export const titleRequestSchema = z.strictObject({
  conversationId: localId,
  modelKey: modelKeySchema.optional(),
  question: z.string().trim().min(1).max(titleExcerptLength),
  reply: z.string().trim().min(1).max(titleExcerptLength).optional(),
});
export type TitleRequest = z.infer<typeof titleRequestSchema>;
export const titleResponseSchema = z.strictObject({
  title: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
});
export type TitleResponse = z.infer<typeof titleResponseSchema>;

export const maxSummaryInputBytes = 192 * 1024;
const summaryText = z.string().refine((text) => text.trim().length > 0);
export const summaryRequestSchema = z.strictObject({
  requestId: localId,
  conversationId: localId,
  modelKey: modelKeySchema,
  searchMode: searchMode.optional(),
  reasoningEffort: reasoningEffort.optional(),
  answerDetail: answerDetail.optional(),
  customInstructions: z.string().trim().min(1).max(maxCustomInstructionsLength).optional(),
  turns: z.array(z.strictObject({
    question: summaryText, handoff: handoffText.optional(), answer: summaryText.optional(), reasoningEffort: reasoningEffort.optional(),
  })).min(1).max(Math.floor(maxChatMessages / 2)),
}).refine(({ turns }) => turns.every((turn, index) =>
  (!index || !turn.handoff) && (index === turns.length - 1 || turn.answer !== undefined))).refine(({ turns }) => {
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const { question, handoff, answer } of turns) {
    bytes += encoder.encode(modelText({ text: question, handoff })).byteLength;
    if (answer) bytes += encoder.encode(answer).byteLength;
    if (bytes > maxSummaryInputBytes) return false;
  }
  return true;
}, { message: "总结素材过长。", params: { code: "SUMMARY_INPUT_LIMIT" } });
export type SummaryRequest = z.infer<typeof summaryRequestSchema>;
export const summaryResponseSchema = z.strictObject({
  summary: handoffText,
  usage: z.strictObject({
    inputTokens: z.int().nonnegative(), outputTokens: z.int().nonnegative(),
    cachedInputTokens: z.int().nonnegative().optional(), cacheWriteInputTokens: z.int().nonnegative().optional(),
  }).optional(),
});
export type SummaryResponse = z.infer<typeof summaryResponseSchema>;

// Numbered within the transmitted history, which consists of complete user/assistant pairs.
export const googleSearchTurnNote = (turn: number) => `（第 ${turn} 轮使用了 Google 搜索。）`;
export const maxGoogleSearchHistoryBytes = 48 * 1024;
export const maxGoogleSearchHistoryEntries = 4;
const googleSearchHistoryEntry = z.strictObject({
  turn: z.int().positive().max(Math.floor(maxChatMessages / 2)),
  answer: z.string().min(1).max(maxGoogleSearchHistoryBytes),
});
export type GoogleSearchHistoryEntry = z.infer<typeof googleSearchHistoryEntry>;

export const chatRequestSchema = z.strictObject({
  requestId: localId,
  conversationId: localId,
  modelKey: modelKeySchema,
  searchMode: searchMode.default("off"),
  googleSearchHistory: z.array(googleSearchHistoryEntry).min(1).max(maxGoogleSearchHistoryEntries).optional(),
  imageSearch: z.literal(true).optional(),
  webImageReferences: webImageReferences.optional(),
  webImageEditRetry: webImageEditSchema.optional(),
  reasoningEffort: reasoningEffort.default("default"),
  imageMode: z.enum(["auto", "retry"]).optional(),
  editSource: z.union([z.int().min(0).max(maxChatMessages - 1), inlineImagePart]).optional(),
  fileOutput: z.literal(true).optional(),
  artifactReferences: z.array(z.string().regex(artifactIdPattern)).max(maxArtifactReferences).optional(),
  timezone: z.string().regex(/^(?:[A-Za-z][A-Za-z0-9_+./-]{0,63}|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/).optional(),
  customInstructions: z.string().trim().min(1).max(maxCustomInstructionsLength).optional(),
  answerDetail: answerDetail.optional(),
  messages: z.array(message).min(1).max(maxChatMessages),
}).refine(({ messages }) =>
  messages.length % 2 === 1 && messages.every(({ role }, index) => role === (index % 2 === 0 ? "user" : "assistant")),
  "聊天上下文须包含完整对话轮次，最后一条应是用户消息。",
).refine(({ messages, webImageEditRetry }) => messages.every(({ parts }, i) => parts.every((part, j) =>
  part.type !== "text" || !part.handoff || (!i && !j && !webImageEditRetry && modelText(part).length <= maxTextPartLength))),
  "对话摘要只能随首个问题发送。",
).refine(({ googleSearchHistory: history, messages, searchMode, imageMode }) => {
  if (!history) return true;
  if (searchMode === "off" || imageMode === "retry") return false;
  let previous = 0;
  let bytes = 0;
  const encoder = new TextEncoder();
  return history.every(({ turn, answer }) => {
    const message = messages[2 * turn - 1];
    if (turn <= previous || message?.role !== "assistant" || message.parts.length !== 1) return false;
    previous = turn;
    bytes += encoder.encode(answer).length;
    const [part] = message.parts;
    return bytes <= maxGoogleSearchHistoryBytes && part.type === "text" && part.text === googleSearchTurnNote(turn);
  });
}, "联网追问须引用本次对话中的搜索轮次。",
).refine(({ webImageEditRetry, imageMode, searchMode, imageSearch, webImageReferences, editSource, fileOutput, artifactReferences, messages }) =>
  !webImageEditRetry || (imageMode === "retry" && searchMode === "off" && !imageSearch && !webImageReferences &&
    editSource === undefined && !fileOutput && !artifactReferences && messages.length === 1 &&
    messages[0].parts.length === 1 && messages[0].parts[0].type === "text"),
  "重新编辑网页图片时须使用已选原图和编辑描述。",
).refine(({ messages, imageMode, editSource, fileOutput, artifactReferences }) =>
  (editSource === undefined || Boolean(imageMode) && (typeof editSource !== "number" ||
    messages[editSource]?.parts.some(({ type }) => type === "inlineImage"))) &&
  (!artifactReferences?.length || fileOutput),
  "引用的图片或文件不可用。",
).refine(({ messages }) => {
  let images = 0;
  let documents = 0;
  for (const message of messages) {
    if (message.role === "assistant" && message.reasoningEffort) return false;
    let attachments = 0;
    for (const part of message.parts) {
      if (part.type !== "text" && (message.role !== "user" || ++attachments > 1)) return false;
      if (part.type === "inlineImage" && ++images > maxContextImages) return false;
      if (part.type === "document" && ++documents > maxDocumentsPerDevice) return false;
    }
  }
  return true;
}, "每条用户消息最多一个附件，每次请求最多包含 3 张图片和 12 份文件。");

export type ChatRequest = z.infer<typeof chatRequestSchema>;
export type Usage = { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number };
export type FinishReason = "stop" | "length";
export const maxSearchSuggestionsHtml = 24_000;

export function searchSuggestionLink(href: string) {
  try {
    const url = new URL(href);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["google.com", "www.google.com", "vertexaisearch.cloud.google.com"].includes(url.hostname);
  } catch { return false; }
}

// Reject unexpected active content at the service boundary. The WebView
// separately validates the parsed DOM before mounting the search widget.
export function safeSearchSuggestions(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > maxSearchSuggestionsHtml ||
      /<\s*(?:base|meta|link|script|iframe|object|embed|form|input|foreignobject)\b|\s(?:on\w+|srcdoc)\s*=/i.test(value)) return;
  for (const link of value.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)) {
    if (!searchSuggestionLink(link[1] ?? link[2] ?? link[3])) return;
  }
  return value;
}
export type GatewayError = { code: string; safeMessage: string; retryable: boolean; requestId: string; usage?: Usage };
export type Model = {
  key: string;
  label: string;
  description?: string;
  searchModes: z.infer<typeof searchMode>[];
  reasoningEfforts: z.infer<typeof reasoningEffort>[];
  defaultReasoningEffort?: ReasoningEffort;
  summary?: boolean;
  vision: boolean;
  files: boolean;
  imageGeneration?: boolean;
  chatImageGeneration?: boolean;
  imageEditing?: boolean;
  fileOutput?: boolean;
  voice?: boolean;
  transcriptionProvider?: AudioProvider;
  speechProvider?: AudioProvider;
  maxInputBytes: number;
  maxOutputTokens: number;
  liveSearch?: boolean;
  imageSearch?: boolean;
  webImageReading?: boolean;
  pageReading?: boolean;
  webImageEditRetry?: boolean;
};
export type GatewayConfig = {
  protocolVersion: number;
  resumableChat?: boolean;
  device: { id: string; label: string };
  models: Model[];
  defaultModelKey: string;
};
export type DeviceUsage = {
  dayUtc: string;
  requestCount: number;
  usedUnits: number;
  pendingUnits: number;
  inFlightUnits?: number;
  unconfirmedUnits?: number;
  dailyRequests: number;
  dailyUnits: number;
  imageRequestCount: number;
  dailyImages: number;
  voiceRequestCount?: number;
  dailyVoice?: number;
};
export type ChatEventData = {
  start: { requestId: string; messageId: string; modelKey: string };
  status: { phase: "thinking" | "searching" | "generating" | "image" | "reviewing_image" | "reading_web_images" | "checking_time" | "calculating" | "processing_file" | "saving_file"; webImageEdit?: WebImageEditRecipe | null; replaceText?: true };
  delta: { itemId: string; partIndex: number; text: string };
  image: { index: number; base64: string };
  image_preview: { preview: number; index: number; base64: string; last: boolean };
  image_ready: { partIndex: 1; imageBytes: number; webImageEdit?: WebImageEditRecipe | null };
  done: { finishReason: FinishReason; usage?: Usage; citations?: Citation[]; webImages?: WebImage[]; imageBytes?: number; webImageEdit?: WebImageEditRecipe | null; searchSuggestionsHtml?: string; artifacts?: Artifact[]; followupIncomplete?: true };
  error: GatewayError;
};

export type ChatEvent<Name extends keyof ChatEventData = keyof ChatEventData> = {
  [Event in Name]: { event: Event; data: ChatEventData[Event] };
}[Name];
