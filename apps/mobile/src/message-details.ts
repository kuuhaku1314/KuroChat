import type { Usage } from "@kuroneko/protocol";
import { readHandoff, type Handoff } from "./handoff.ts";

type RequestDetails = { requestId?: string; code?: string; usage?: Usage };
export type ReplyDetails = RequestDetails & {
  failedAttempt?: RequestDetails;
  /** Local source and background carried by the first user message. */
  handoff?: Handoff;
  /** This turn explicitly continued the preceding partial answer. */
  continued?: true;
  /** A hidden search result can be referenced by its question, never by its partial text. */
  googleSearch?: true;
  /** UTF-16 offset in the original text stream where the generated image was delivered. */
  imageAt?: number;
  followupIncomplete?: true;
};

const validId = (value: unknown): value is string => typeof value === "string" &&
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function readReplyUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return;
  const u = raw as Partial<Usage>;
  if (!count(u.inputTokens) || !count(u.outputTokens)) return;
  return { inputTokens: u.inputTokens, outputTokens: u.outputTokens,
    ...(count(u.cachedInputTokens) && u.cachedInputTokens <= u.inputTokens ? { cachedInputTokens: u.cachedInputTokens } : {}),
    ...(count(u.cacheWriteInputTokens) ? { cacheWriteInputTokens: u.cacheWriteInputTokens } : {}) };
}

export function replyDiagnostics(requestId: unknown, rawUsage?: unknown, error?: unknown, continued = false): ReplyDetails {
  const meta = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const id = validId(meta.requestId) ? meta.requestId : requestId;
  const code = typeof meta.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(meta.code) ? meta.code : undefined;
  const usage = readReplyUsage(rawUsage ?? meta.usage);
  return { ...(validId(id) ? { requestId: id } : {}), ...(code ? { code } : {}), ...(usage ? { usage } : {}),
    ...(continued ? { continued: true } : {}) };
}

export function readReplyDetails(raw: unknown): ReplyDetails | undefined {
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return; }
  }
  if (!raw || typeof raw !== "object") return;
  const data = raw as Record<string, unknown>;
  const details = replyDiagnostics(data.requestId, data.usage, data, data.continued === true);
  const handoff = readHandoff(data.handoff);
  if (handoff) details.handoff = handoff;
  if (data.googleSearch === true) details.googleSearch = true;
  if (count(data.imageAt)) details.imageAt = data.imageAt;
  if (data.followupIncomplete === true) details.followupIncomplete = true;
  if (data.failedAttempt && typeof data.failedAttempt === "object") {
    const failed = data.failedAttempt as Record<string, unknown>;
    const attempt = replyDiagnostics(failed.requestId, failed.usage, failed);
    if (Object.keys(attempt).length) details.failedAttempt = attempt;
  }
  return Object.keys(details).length ? details : undefined;
}

export function diagnosticText(details: ReplyDetails, version: string) {
  const safe = readReplyDetails(details);
  return [`KuroChat ${/^[\w.-]{1,60}$/.test(version) ? version : "Web"}`,
    safe?.requestId && `请求编号 ${safe.requestId}`, safe?.code && `错误码 ${safe.code}`].filter(Boolean).join("\n");
}
