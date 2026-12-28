export type Citation = { url: string; title: string; siteName?: string; range?: { start: number; end: number } };
export const maxCitations = 24;

// Google may supply the publisher's hostname as the title of a grounding redirect.
export function groundingSourceHost(url: string, title: string): string | undefined {
  if (!url.startsWith("https://vertexaisearch.cloud.google.com/grounding-api-redirect/")) return;
  const host = title.toLowerCase().replace(/^www\./, "");
  if (host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(host)) return host;
}

export function readCitations(value: unknown): Citation[] {
  if (!Array.isArray(value)) return [];
  const citations: Citation[] = [];
  for (const item of value) {
    if (citations.length >= maxCitations) break;
    if (typeof item?.url !== "string" || !/^https?:\/\//i.test(item.url) || item.url.length > 2_048) continue;
    try {
      const url = new URL(item.url);
      if (!url.hostname || url.username || url.password || url.href.length > 2_048) continue;
      const title = typeof item.title === "string" ? item.title.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
        .trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, "") : "";
      const name = typeof item.siteName === "string" ? item.siteName.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim() : "";
      const siteName = Array.from(name).slice(0, 80).join("").trimEnd();
      const { start, end } = item.range ?? {};
      const range = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start
        ? { start, end } : undefined;
      citations.push({ url: url.href, title: title || url.hostname, ...(siteName ? { siteName } : {}), ...(range ? { range } : {}) });
    } catch {
      continue;
    }
  }
  return citations;
}
