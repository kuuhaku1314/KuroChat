import { maxTextPartLength } from "@kuroneko/protocol/context-budget";
import { liveSearchHistoryNotice, type Message } from "./chat-model.ts";
import type { Draft } from "./drafts.ts";
import { replyMarkdown } from "./reply-parts.ts";
import { parseMarkdown } from "./streaming-markdown.ts";

export function canQuoteReply(reply: Message) {
  return reply.role === "assistant" && reply.status === "completed" && !reply.replacing &&
    !reply.resumeRequestId && !reply.cancelRequested && !reply.googleSearch && !reply.details?.googleSearch &&
    !reply.searchSuggestionsHtml && reply.error !== liveSearchHistoryNotice && Boolean(reply.text.trim());
}

type Tree = ReturnType<typeof parseMarkdown>;
const inline = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"]);

function visibleText(node: Tree | Tree["children"][number]): string {
  if (node.type === "html" || node.type === "footnoteDefinition") return "";
  if (node.type === "break") return "\n";
  if ("value" in node) return node.value;
  if (!("children" in node)) return "";
  const text = node.children.map(visibleText).join(inline.has(node.type) ? "" : node.type === "tableRow" ? " | " : "\n");
  if (node.type === "link" && /^https?:/i.test(node.url)) {
    if (/^(?:https?:\/\/|www\.)/i.test(text)) return "";
    try {
      if (text.toLowerCase() === new URL(node.url).hostname.replace(/^www\./i, "")) return "";
    } catch { /* Only the visible label of an invalid link can be quoted. */ }
  }
  return text;
}

export function quoteSource(reply: Message) {
  if (!canQuoteReply(reply)) return "";
  // Use the same citation removal and part boundaries as Copy. Markdown link
  // destinations, remote image embeds and hidden HTML must not become prompts.
  const body = replyMarkdown(reply, source => visibleText(parseMarkdown(source)));
  return body.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const utf8 = new TextEncoder();
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;
const maxExcerpt = 240;
const suffix = "…（节选）";

export function quoteDraft(source: string, draft: Draft, availableBytes: number): Draft | undefined {
  // Leave room for the user's question. The chat budget counts UTF-8 bytes,
  // while the textarea's length limit counts UTF-16 code units.
  const bytes = availableBytes - utf8.encode(draft.text).length - 48;
  const units = maxTextPartLength - draft.text.length - 24;
  if (!source || bytes <= 0 || units <= 0) return;
  const format = (text: string) => "> " + text.replace(/\n/g, "\n> ") + "\n\n";
  const fits = (text: string) => text.length <= units && utf8.encode(text).length <= bytes;
  const chars: string[] = [];
  for (const item of segmenter?.segment(source) ?? source) {
    chars.push(typeof item === "string" ? item : item.segment);
    if (chars.length > maxExcerpt) break;
  }
  if (chars.length <= maxExcerpt && fits(format(source))) return { ...draft, text: format(source) + draft.text };
  let lo = 0, hi = Math.min(chars.length, maxExcerpt);
  while (lo < hi) {
    const mid = Math.ceil((hi + lo) / 2);
    if (fits(format(chars.slice(0, mid).join("") + suffix))) lo = mid;
    else hi = mid - 1;
  }
  const excerpt = chars.slice(0, lo).join("").trimEnd();
  if (excerpt.length < 8) return;
  return { ...draft, text: format(excerpt + suffix) + draft.text };
}
