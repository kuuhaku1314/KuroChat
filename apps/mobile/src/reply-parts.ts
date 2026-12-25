import type { Citation } from "@kuroneko/protocol/citations";
import type { Artifact } from "@kuroneko/protocol/artifacts";
import type { WebImage } from "@kuroneko/protocol/web-images";
import type { Message } from "./chat-model.ts";
import type { ChatImage } from "./images.ts";
import { copyReplyMarkdown } from "./citations.ts";

export type ReplyPart =
  | { type: "text"; source: string; citations?: Citation[]; start: number }
  | { type: "image"; image: ChatImage }
  | { type: "preview"; frame: Blob }
  | { type: "gallery"; images: WebImage[] }
  | { type: "file"; artifact: Artifact };

// Store a single copy of the Markdown. Boundaries are offsets into that original
// stream so citation positions remain valid across streaming, replay and backup.
function imageBoundary(reply: Message) {
  const at = reply.details?.imageAt;
  if (at === undefined || !Number.isSafeInteger(at) || at < 0 || at > reply.text.length ||
      /[\uD800-\uDBFF]/.test(reply.text.charAt(at - 1))) return 0;
  return at;
}

export function replyParts(reply: Message): ReplyPart[] {
  const parts: ReplyPart[] = [];
  function text(start: number, end: number) {
    if (end <= start) return;
    const citations = reply.citations?.map(source => {
      const range = source.range;
      if (!range || (!start && range.end <= end)) return source;
      if (range.start < start || range.end > end) return { ...source, range: undefined };
      return { ...source, range: { start: range.start - start, end: range.end - start } };
    });
    parts.push({ type: "text", start, source: reply.text.slice(start, end), citations });
  }
  if (reply.image || reply.details?.imageAt !== undefined) {
    const at = imageBoundary(reply);
    text(0, at);
    if (reply.image) parts.push({ type: "image", image: reply.image });
    text(at, reply.text.length);
  } else {
    text(0, reply.text.length);
    if (reply.imagePreview) parts.push({ type: "preview", frame: reply.imagePreview });
  }
  if (reply.status !== "streaming") {
    if (reply.webImages?.length) parts.push({ type: "gallery", images: reply.webImages });
    for (const artifact of reply.artifacts ?? []) parts.push({ type: "file", artifact });
  }
  return parts;
}

// Strip citations using each block's local offsets before joining the text.
// Text-only backups still carry the original image boundary.
export function replyMarkdown(reply: Message, render: (source: string) => string = source => source) {
  return replyParts(reply).flatMap(part => part.type === "text"
    ? [render(copyReplyMarkdown(part.source, part.citations))] : []).join("\n\n");
}

export function replyContextText(reply: Message) {
  const generated = reply.image && reply.imageGeneration;
  if (!generated && reply.details?.imageAt === undefined) return reply.text.trim();
  const at = imageBoundary(reply);
  // Text-only backups can retain the boundary without the original image.
  return [reply.text.slice(0, at).trim(), generated ? "已生成图片。" : "", reply.text.slice(at).trim()].filter(Boolean).join("\n\n");
}

export function hasDeliveredImage(reply: Message) {
  return Boolean(reply.image && reply.imageGeneration && reply.details?.imageAt !== undefined);
}
