import { googleSearchTurnNote, maxGoogleSearchHistoryBytes, maxGoogleSearchHistoryEntries, type ChatRequest, type GoogleSearchHistoryEntry, type Model, type ReasoningEffort } from "@kuroneko/protocol";
import { defaultVoice } from "@kuroneko/protocol/voice";
import type { VoiceStyle } from "@kuroneko/protocol/voice";
import type { Citation } from "@kuroneko/protocol/citations";
import { readWebImages, type WebImage, type WebImageEditRecipe } from "@kuroneko/protocol/web-images";
import { maxArtifactReferences, type Artifact } from "@kuroneko/protocol/artifacts";
import { customInstructionsContextUnits, maxTextPartLength, messageContextUnits, textContextLimit } from "@kuroneko/protocol/context-budget";
import { maxDocumentsPerDevice } from "@kuroneko/protocol/documents";
import { imageContextUnits, maxContextImages } from "@kuroneko/protocol/images";
import type { ChatImage } from "./images";
import type { ChatDocument } from "./documents";

export type Status = "completed" | "streaming" | "interrupted" | "stopped" | "failed";
export const voiceAutoplayModes = ["voice", "off"] as const;
export type Conversation = {
  id: string;
  title: string;
  modelKey: string;
  createdAt: number;
  updatedAt: number;
  customInstructions: string;
  reasoningEffort?: ReasoningEffort;
};
export type Message = {
  details?: import("./message-details").ReplyDetails;
  id: string;
  role: "user" | "assistant";
  text: string;
  status: Status;
  error: string | null;
  createdAt: number;
  image?: ChatImage;
  imageGeneration?: boolean;
  voiceReply?: boolean;
  // Null identifies a non-web image operation. Older replies have no record of the source.
  webImageEdit?: WebImageEditRecipe | null;
  document?: ChatDocument;
  citations?: Citation[];
  webImages?: WebImage[];
  artifacts?: Artifact[];
  searchSuggestionsHtml?: string;
  /** Set as soon as a grounded stream starts, before its final search metadata arrives. */
  googleSearch?: boolean;
  reasoningEffort?: ReasoningEffort;
  resumeRequestId?: string;
  finishReason?: "stop" | "length";
  cancelRequested?: boolean;
  /** In-memory view of the committed turn while a replacement is in flight. */
  replacing?: { user: Message; reply: Message };
};
export type Preferences = {
  theme: "system" | "light" | "dark";
  font: "normal" | "large" | "extra";
  defaultModelKey: string;
  searchMode: ChatRequest["searchMode"];
  reasoningEffort?: ChatRequest["reasoningEffort"];
  voice: VoiceStyle;
  voiceAutoplay: typeof voiceAutoplayModes[number];
  customInstructions: string;
};
export const defaultPreferences: Preferences = {
  theme: "system", font: "normal", defaultModelKey: "", searchMode: "auto",
  voice: defaultVoice, voiceAutoplay: "off", customInstructions: "",
};

// The switch means "allow search when needed", even if a saved preference
// came from a model that also offered forced search.
export function effectiveSearchMode(model: Model | undefined, preferred: Preferences["searchMode"]) {
  const modes = model?.searchModes ?? [];
  if (preferred === "off") return modes.includes("off") ? "off" : modes[0] ?? "off";
  return modes.includes("auto") ? "auto" : modes.find(mode => mode !== "off") ?? "off";
}

export const initialTitle = (text: string) => Array.from(text.trim().replace(/\s+/g, " ")).slice(0, 28).join("");
export const liveSearchHistoryNotice = "Gemini 联网回复和来源仅在本次打开的对话中显示。";

export function wasCompletedReply(reply: Message) {
  return reply.role === "assistant" && (reply.status === "completed" || reply.error === liveSearchHistoryNotice);
}

export function replySnapshot(reply: Message): Message {
  if (!reply.googleSearch && !reply.searchSuggestionsHtml) return { ...reply };
  const { googleSearch: _live, searchSuggestionsHtml: _suggestions, citations: _sources, webImages: _images,
    artifacts: _files, ...saved } = reply;
  return { ...saved, text: "", details: { ...saved.details, googleSearch: true },
    ...(reply.status === "completed" ? { status: "interrupted", error: liveSearchHistoryNotice } : {}) };
}

export function retainedReply(previous: Message, attempt: Message, reason: string): Message {
  return { ...previous, error: previous.error === liveSearchHistoryNotice ? previous.error : reason,
    details: { ...previous.details, failedAttempt: attempt.details } };
}

export function createId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

const encoder = new TextEncoder();

type ContextAttachment = ({ image: ChatImage } | { document: ChatDocument }) & { index: number; messageId?: string };

export class ContextLimitError extends Error {
  constructor(message = "加上这条消息会超出上下文上限。请缩短消息或新建对话。") {
    super(message);
  }
}

export function recentArtifactReferences(previous: Message[], modelKey: string, now = Date.now()) {
  // Gemini's file reader can explain an expired reference when the user asks about it.
  const includeExpired = modelKey.startsWith("gemini-");
  const ids = previous.flatMap(({ role, status, artifacts }) => role === "assistant" && status === "completed"
    ? artifacts?.filter(({ expiresAt }) => includeExpired || expiresAt > now).map(({ id }) => id) ?? [] : []);
  return [...new Set(ids)].slice(-maxArtifactReferences);
}

// A completed continuation depends on its partial prefix, which may itself be
// a continuation. An abandoned retry must not pull that prefix into an unrelated turn.
function continuedReplies(history: Message[], continuing = false) {
  const indices = new Set<number>();
  for (let index = history.length - 1; index > 0; index -= 2) {
    const reply = history[index];
    const included = wasCompletedReply(reply) || (continuing && !reply.resumeRequestId);
    if (included && continuing) indices.add(index);
    continuing = included && reply.details?.continued === true;
  }
  return indices;
}

export function buildContext(
  previous: Message[], prompt: string, model: Model,
  { image, document, customInstructions, continueIncomplete, retryImage, searchMode }: {
    image?: ChatImage; document?: ChatDocument; customInstructions?: string; continueIncomplete?: boolean; retryImage?: boolean;
    searchMode?: ChatRequest["searchMode"];
  } = {},
) {
  let inputUnits = customInstructionsContextUnits(customInstructions);
  let attachmentUnits = 0;
  let imageCount = 0;
  let fileCount = 0;
  let omittedImages = false;
  let omittedDocuments = false;
  let webImageReferences: WebImage[] | undefined;
  let editReference: ChatImage | undefined;
  const canReferenceWebImages = ((model.vision && model.webImageReading) || model.webImageEditRetry) && !retryImage;
  const messages: ChatRequest["messages"] = [];
  const googleSearchHistory: GoogleSearchHistoryEntry[] = [];
  let searchBytes = 0;
  const attachments: ContextAttachment[] = [];
  function append(role: Message["role"], value: string, effort?: ReasoningEffort) {
    const text = value.trim();
    if (text.length > maxTextPartLength) throw new ContextLimitError();
    inputUnits += encoder.encode(text).byteLength + messageContextUnits;
    // The total can only grow as more messages are appended.
    if (inputUnits > model.maxInputBytes) throw new ContextLimitError();
    messages.push({ role, parts: [{ type: "text", text }],
      ...(effort && effort !== "default" ? { reasoningEffort: effort } : {}),
    });
  }
  function attach(item: Pick<Message, "image" | "document">, messageId?: string) {
    const index = messages.length;
    if (item.image) {
      if (!model.vision) { omittedImages = true; return; }
      if (++imageCount > maxContextImages) throw new ContextLimitError("对话最多可引用三张图片，请新建对话继续添加。");
      attachments.push({ image: item.image, index, messageId });
      attachmentUnits += imageContextUnits;
    } else if (item.document) {
      if (!model.files) { omittedDocuments = true; return; }
      if (++fileCount > maxDocumentsPerDevice) throw new ContextLimitError("此对话的文件数量已达上限，请新建对话。");
      attachments.push({ document: item.document, index, messageId });
      attachmentUnits += item.document.inputTokens ?? 0;
    }
  }
  const continued = continuedReplies(previous, continueIncomplete);
  for (let index = 0; index + 1 < previous.length; index += 2) {
    const user = previous[index];
    const assistant = previous[index + 1];
    if (user.role !== "user" || assistant.role !== "assistant") continue;
    const completed = wasCompletedReply(assistant);
    if (!completed && !continued.has(index + 1)) continue;
    const grounded = assistant.googleSearch || assistant.details?.googleSearch || assistant.searchSuggestionsHtml || assistant.error === liveSearchHistoryNotice;
    const turn = messages.length / 2 + 1;
    const images = !grounded && assistant.webImages?.length ? readWebImages(assistant.webImages) : undefined;
    const reply = grounded ? googleSearchTurnNote(turn) : assistant.text.trim() ||
      (assistant.image && assistant.imageGeneration ? "已生成图片。" : assistant.artifacts?.length ? "已生成文件。" :
        images?.length ? `已找到 ${images.length} 张网页图片。` : completed ? "（这次回复没有可显示的文字。）" : "");
    if (!reply) continue;
    attach(user, user.id);
    editReference = (completed && assistant.image) || user.image || editReference;
    append("user", user.text, user.reasoningEffort);
    append("assistant", reply);
    if (model.liveSearch && searchMode && searchMode !== "off" && !retryImage &&
        assistant.status === "completed" && assistant.searchSuggestionsHtml && assistant.text.trim()) {
      const bytes = encoder.encode(assistant.text).length;
      if (bytes <= maxGoogleSearchHistoryBytes) {
        while (googleSearchHistory.length >= maxGoogleSearchHistoryEntries || searchBytes + bytes > maxGoogleSearchHistoryBytes) {
          searchBytes -= encoder.encode(googleSearchHistory.shift()!.answer).length;
        }
        googleSearchHistory.push({ turn, answer: assistant.text });
        searchBytes += bytes;
      }
    }
    if (canReferenceWebImages && assistant.status === "completed" && images?.length) webImageReferences = images;
  }
  attach({ image, document });
  append("user", prompt);
  if (inputUnits > textContextLimit(model.maxInputBytes, attachmentUnits)) {
    throw new ContextLimitError("附件和聊天上下文合计超出上限，请拆小文件或新建对话。");
  }
  return { messages, inputUnits, textLimit: textContextLimit(model.maxInputBytes, attachmentUnits),
    attachments, omittedImages, omittedDocuments, webImageReferences, editReference: image ?? editReference,
    googleSearchHistory: googleSearchHistory.length ? googleSearchHistory : undefined };
}

export function attachmentPrompt(text: string, hasImage: boolean, hasDocument: boolean) {
  return text.trim() || (hasDocument ? "请概括这份文件的主要内容。" : hasImage ? "请描述这张图片。" : "");
}

// The empty final user turn includes its own overhead. Only its UTF-8 text changes while typing.
export function composerCapacity(previous: Message[], model: Model, options: Parameters<typeof buildContext>[3]) {
  try {
    const context = buildContext(previous, "", model, options);
    return { available: context.textLimit - context.inputUnits, limit: context.textLimit,
      unknownFileSize: context.attachments.some(item => "document" in item && item.document.inputTokens == null) };
  } catch (error) {
    if (!(error instanceof ContextLimitError)) throw error;
    return { error: error.message };
  }
}

export function composerBudget(capacity: ReturnType<typeof composerCapacity>, prompt: string) {
  if (capacity.available === undefined) return { blocked: true, hint: capacity.error };
  const text = prompt.trim();
  const remaining = capacity.available - encoder.encode(text).byteLength;
  if (remaining < 0 || text.length > maxTextPartLength) {
    return { blocked: true, hint: "这条草稿超出当前会话预算，请缩短文字、移除附件或开启新对话。" };
  }
  const hints: string[] = [];
  if (remaining <= capacity.limit * 0.2) hints.push(`本轮输入预算还可容纳 ${remaining.toLocaleString("zh-CN")} 字节文字。`);
  if (capacity.unknownFileSize) hints.push("文件用量将在上传后核算。");
  return { blocked: false, hint: hints.join("") };
}
