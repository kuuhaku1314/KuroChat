export type Citation = { url: string; title: string; range?: { start: number; end: number } };
export const maxCitations = 24;

export function readCitations(value: unknown): Citation[] {
  if (!Array.isArray(value)) return [];
  const citations: Citation[] = [];
  for (const item of value.slice(0, maxCitations)) {
    if (typeof item?.url !== "string" || !/^https?:\/\//i.test(item.url) || item.url.length > 2_048) continue;
    try {
      const url = new URL(item.url);
      if (!url.hostname || url.username || url.password || url.href.length > 2_048) continue;
      const title = typeof item.title === "string" ? item.title.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : "";
      const { start, end } = item.range ?? {};
      const range = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start
        ? { start, end } : undefined;
      citations.push({ url: url.href, title: title || url.hostname, ...(range ? { range } : {}) });
    } catch {
      continue;
    }
  }
  return citations;
}
