import type { ChatEvent, ChatRequest } from "@kuroneko/protocol";
import { imageChunkBytes, imageContextUnits } from "@kuroneko/protocol/images";
import { editingSource } from "./image-edit.ts";
import { combineUsage, ProviderError, type ChatProvider, type ProviderEvent, type ProviderImageSource } from "./provider.ts";

type ImageTurn = {
  provider: ChatProvider;
  request: ChatRequest;
  messageId: string;
  ordered: boolean;
  hasText: boolean;
  webImageEditing: boolean;
  signal: AbortSignal;
  claim(): Promise<boolean>;
  reserveReview(units: number): Promise<boolean>;
  emit(event: ChatEvent): void | Promise<unknown>;
};

type Completion = Extract<ProviderEvent, { event: "done" }>;

function reviewEffort({ reasoningEfforts = [], defaultReasoningEffort }: ChatProvider["model"]) {
  if (reasoningEfforts.includes("low")) return "low";
  if (defaultReasoningEffort && (!reasoningEfforts.length || reasoningEfforts.includes(defaultReasoningEffort))) return defaultReasoningEffort;
  return reasoningEfforts[0] ?? "default";
}

// Each non-final chunk is a multiple of three bytes, so the same encoding
// can be concatenated for a visual follow-up without transcoding the image.
function* chunks(bytes: Uint8Array) {
  const block = 8 * 1024;
  for (let offset = 0; offset < bytes.length; offset += imageChunkBytes) {
    const chunk = bytes.subarray(offset, offset + imageChunkBytes);
    let binary = "";
    for (let i = 0; i < chunk.length; i += block) binary += String.fromCharCode(...chunk.subarray(i, i + block));
    yield { index: offset / imageChunkBytes, base64: btoa(binary) };
  }
}

async function review(turn: ImageTurn, event: Completion, jpeg: string) {
  const { provider, request, messageId, emit, signal } = turn;
  const question = request.messages.at(-1)?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? "";
  const text = JSON.stringify({ request: question, brief: event.imagePrompt,
    ...(!turn.hasText && event.imagePlan?.before ? { already_shown: event.imagePlan.before } : {}) });
  const inputBytes = new TextEncoder().encode(text).byteLength;
  const prior = event.data.usage;
  let dispatched = false;
  try {
    signal.throwIfAborted();
    // A fresh, tool-free turn keeps even a long history out of this request.
    if (!provider.model.vision || !await turn.reserveReview(inputBytes + imageContextUnits + 1024 + (provider.imageReviewTokens ?? 1024))) {
      event.data.followupIncomplete = true;
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const reviewSignal = AbortSignal.any([signal, controller.signal]);
      reviewSignal.throwIfAborted();
      const reviewRequest: ChatRequest = {
        requestId: request.requestId, conversationId: request.conversationId, modelKey: request.modelKey,
        searchMode: "off", reasoningEffort: reviewEffort(provider.model),
        messages: [{ role: "user", parts: [
          { type: "text", text }, { type: "inlineImage", mimeType: "image/jpeg", data: jpeg },
        ] }],
      };
      await emit({ event: "status", data: { phase: "reviewing_image" } });
      reviewSignal.throwIfAborted();
      dispatched = true;
      let hasText = false;
      for await (const part of provider.generate({ request: reviewRequest, inputBytes, messageId, reviewingImage: true }, reviewSignal)) {
        reviewSignal.throwIfAborted();
        if (part.event === "delta") {
          hasText ||= Boolean(part.data.text.trim());
          await emit({ event: "delta", data: { ...part.data, partIndex: 2 } });
        } else if (part.event === "done") {
          event.data.usage = combineUsage(prior, part.data.usage);
          if (!hasText || part.data.finishReason !== "stop") event.data.followupIncomplete = true;
          return;
        }
      }
      event.data.usage = undefined;
      event.data.followupIncomplete = true;
    } finally { clearTimeout(timer); }
  } catch (error) {
    // The delivered JPEG is a completed result, even if critique fails or the user stops it.
    if (dispatched) event.data.usage = combineUsage(prior, error instanceof ProviderError ? error.usage : undefined);
    event.data.followupIncomplete = true;
  }
}

export async function deliverImage(turn: ImageTurn, event: Completion) {
  const { request, provider, emit, signal, ordered, messageId } = turn;
  const prompt = event.imagePrompt;
  if (!prompt || !request.imageMode || !provider.generateImage) {
    throw new ProviderError("IMAGE_FORBIDDEN", "这台设备未开通生图。");
  }
  const plan = ordered ? event.imagePlan : undefined;
  let recipe = request.webImageEditRetry ?? null;
  let source: ProviderImageSource | undefined;
  if (event.webEditImageNumber !== undefined) {
    const number = event.webEditImageNumber;
    const image = turn.webImageEditing && Number.isSafeInteger(number) && number >= 1
      ? request.webImageReferences?.[number - 1] : undefined;
    if (!image) throw new ProviderError("IMAGE_EDIT_SOURCE_REQUIRED", "所选网页图片不可用，请重新选择。");
    recipe = { image, prompt, ...(plan ? { options: plan.options } : {}) };
  }
  if (recipe) source = { type: "webImage", imageUrl: recipe.image.imageUrl };
  else if (event.editImage) {
    source = editingSource(request);
    if (!source) throw new ProviderError("IMAGE_EDIT_SOURCE_REQUIRED", "找不到要编辑的图片，请重新选择。");
  }
  signal.throwIfAborted();
  if (!await turn.claim()) throw new ProviderError("DAILY_IMAGE_QUOTA", "今日生图次数已达上限，或设备的生图权限已变更。");
  signal.throwIfAborted();
  if (plan?.before && !turn.hasText) {
    await emit({ event: "delta", data: { itemId: messageId, partIndex: 0, text: plan.before } });
  }
  await emit({ event: "status", data: { phase: recipe ? "reading_web_images" : "image", webImageEdit: recipe } });
  signal.throwIfAborted();
  let preview = 0;
  const previewImage = async (jpeg: Uint8Array) => {
    if (preview >= 2) return;
    for (const frame of chunks(jpeg)) {
      signal.throwIfAborted();
      const last = (frame.index + 1) * imageChunkBytes >= jpeg.length;
      await emit({ event: "image_preview", data: { ...frame, preview, last } });
    }
    preview++;
  };
  let bytes: Uint8Array;
  try {
    bytes = await provider.generateImage(prompt, signal, source, plan?.options ?? recipe?.options, ordered ? previewImage : undefined);
  } catch (error) {
    if (signal.aborted || error instanceof ProviderError) throw error;
    throw new ProviderError("IMAGE_PROVIDER_FAILED", "未能收到生成的图片，请稍后重试。", true);
  }
  if (recipe) await emit({ event: "status", data: { phase: "image", webImageEdit: recipe } });
  const encoded: string[] = [];
  // Once the final JPEG exists, checkpoint it in full before honoring a
  // stop during the optional follow-up. Previews remain cancellable.
  for (const frame of chunks(bytes)) {
    if (plan?.review) encoded.push(frame.base64);
    await emit({ event: "image", data: frame });
  }
  event.data.imageBytes = bytes.length;
  event.data.webImageEdit = recipe;
  if (!ordered) return;
  await emit({ event: "image_ready", data: { partIndex: 1, imageBytes: bytes.length, webImageEdit: recipe } });
  if (plan?.review) await review(turn, event, encoded.join(""));
  else if (plan?.after) {
    if (signal.aborted) event.data.followupIncomplete = true;
    else await emit({ event: "delta", data: { itemId: messageId, partIndex: 2, text: plan.after } });
  }
}
