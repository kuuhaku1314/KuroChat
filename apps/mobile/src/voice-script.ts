import type { Citation } from "@kuroneko/protocol/citations";
import { voiceMaxText } from "@kuroneko/protocol/voice";
import { copyReplyMarkdown } from "./citations.ts";
import { parseMarkdown } from "./streaming-markdown.ts";
import type { Message } from "./chat-model.ts";
import { replyMarkdown } from "./reply-parts.ts";

// Keep the original digest input for existing offline recordings. When an
// image separated two text blocks, their citation ranges are local to each.
export function voiceInput(reply: Message) {
  const at = reply.details?.imageAt;
  return at && at < reply.text.length
    ? { text: replyMarkdown(reply), citations: undefined }
    : { text: reply.text, citations: reply.citations };
}

type Markdown = ReturnType<typeof parseMarkdown>;
const inline = new Set(["paragraph", "heading", "tableCell", "emphasis", "strong", "delete", "link", "linkReference"]);
const chinese = /\p{Script=Han}/u;

function spokenText(node: Markdown | Markdown["children"][number]): string {
  if (node.type === "html") return "";
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if (!("children" in node)) return "";
  if (node.type === "list" && node.ordered) {
    return node.children.map((item, index) => {
      const number = (node.start ?? 1) + index;
      const body = spokenText(item);
      return chinese.test(body) ? `第${number}，${body}` : `${number}. ${body}`;
    }).join("\n");
  }
  const separator = inline.has(node.type) ? "" : node.type === "tableRow" ? "，" : "\n";
  const body = node.children.map(spokenText).join(separator);
  if (node.type === "heading" && /[\p{L}\p{N}]$/u.test(body)) return body + (chinese.test(body) ? "：" : ":");
  return body;
}

export function voiceScript(source: string, citations?: Citation[]) {
  // The URL behind a short label can consume the whole speech budget.
  const text = spokenText(parseMarkdown(copyReplyMarkdown(source, citations))).trim();
  if (text.length <= voiceMaxText) return { text, truncated: false };
  const limit = text.slice(0, voiceMaxText).replace(/[\uD800-\uDBFF]$/, "");
  const end = Math.max(...["。", "！", "？", ". ", "! ", "? ", "\n"].map(mark => limit.lastIndexOf(mark)));
  if (end > voiceMaxText * 0.8) return { text: limit.slice(0, end + 1).trimEnd(), truncated: true };
  // Don't turn 12.5% into 12 or spell out the first half of an English word.
  const unfinished = /[\dA-Za-z.%/+:,−-]/.test(text[limit.length]) && limit.match(/[\dA-Za-z.%/+:,−-]+$/);
  const prefix = unfinished && unfinished.index ? limit.slice(0, unfinished.index) : limit;
  return { text: prefix.trimEnd(), truncated: true };
}
