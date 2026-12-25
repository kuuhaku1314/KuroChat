import { maxSummaryInputBytes, summaryResponseSchema, titleResponseSchema, type SummaryRequest } from "@kuroneko/protocol";
import { maxChatMessages, modelText } from "@kuroneko/protocol/context-budget";
import { contextTurns, type Message } from "./chat-model.ts";

/** title is a local label. Only summary becomes part of the new conversation. */
export type Handoff = { title: string; summary: string };

export function readHandoff(value: unknown): Handoff | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const data = value as Record<string, unknown>;
  const title = titleResponseSchema.safeParse({ title: data.title });
  const summary = summaryResponseSchema.safeParse({ summary: data.summary });
  // Match Android's UTF-16 limits, including supplementary characters.
  if (!title.success || !summary.success || title.data.title.length > 80) return;
  return { title: title.data.title, summary: summary.data.summary };
}

const encoder = new TextEncoder();

export function summarySource(messages: Message[]) {
  const turns: SummaryRequest["turns"] = [];
  let excludedMedia = false, omittedGrounding = false, bytes = 0;
  for (const { user, assistant, question, handoff, answer, grounded, failedTool } of contextTurns(messages)) {
    // Never serialize attachment metadata, file references or a live search response.
    const uploads = [user.image && "（附有图片）", user.document && "（附有文档）"].filter(Boolean);
    const media: string[] = [];
    if (assistant.image || assistant.details?.imageAt !== undefined) media.push("已生成图片。");
    if (assistant.artifacts?.length) media.push("已生成文件。");
    if (assistant.webImages?.length) media.push(`已找到 ${assistant.webImages.length} 张网页图片。`);
    if (uploads.length || media.length) excludedMedia = true;
    if (grounded) omittedGrounding = true;
    const text = [question, ...uploads].filter(Boolean).join("\n");
    let reply = answer;
    if (!grounded && !failedTool && media.length) {
      // Ordered image replies already include a marker between the text parts.
      reply = [answer, ...media.filter(note => !answer.includes(note))].join("\n");
    }
    const effort = user.reasoningEffort;
    bytes += encoder.encode(modelText({ text, handoff })).byteLength + encoder.encode(reply).byteLength;
    if (bytes > maxSummaryInputBytes || turns.length >= Math.floor(maxChatMessages / 2)) {
      throw new Error("对话过长，无法完整总结。请选取重点内容带到新对话。");
    }
    turns.push({ question: text, answer: reply, ...(handoff ? { handoff } : {}),
      ...(effort && effort !== "default" ? { reasoningEffort: effort } : {}) });
  }
  if (!turns.length) throw new Error("还没有可以总结的完整问答。");
  return { turns, excludedMedia, omittedGrounding };
}
