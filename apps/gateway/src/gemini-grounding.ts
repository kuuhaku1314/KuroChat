import { maxCitations, readCitations } from "@kuroneko/protocol/citations";
import { maxSearchSuggestionsHtml } from "@kuroneko/protocol";

type Segment = { partIndex?: number; startIndex?: number; endIndex?: number; text?: string };
export type GroundingMetadata = {
  groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
  groundingSupports?: Array<{ segment?: Segment; groundingChunkIndices?: number[] }>;
  searchEntryPoint?: { renderedContent?: string };
};

const encoder = new TextEncoder();

function utf8Offset(text: string, requested: number) {
  let bytes = 0;
  let index = 0;
  for (const char of text) {
    if (bytes >= requested) break;
    bytes += encoder.encode(char).length;
    index += char.length;
  }
  return bytes === requested ? index : undefined;
}

function matchingRange(text: string, segment?: Segment) {
  if (!segment || !segment.text) return;
  if ((segment.partIndex ?? 0) === 0 && Number.isSafeInteger(segment.startIndex ?? 0) && Number.isSafeInteger(segment.endIndex)) {
    const start = utf8Offset(text, segment.startIndex ?? 0);
    const end = utf8Offset(text, segment.endIndex!);
    if (start !== undefined && end !== undefined && text.slice(start, end) === segment.text) return { start, end };
  }
  const start = text.indexOf(segment.text);
  if (start >= 0 && start === text.lastIndexOf(segment.text)) return { start, end: start + segment.text.length };
}

export function geminiGrounding(metadata: GroundingMetadata | undefined, text: string, offset: number) {
  const suggestions = metadata?.searchEntryPoint?.renderedContent;
  const searchSuggestionsHtml = typeof suggestions === "string" && suggestions.length <= maxSearchSuggestionsHtml ? suggestions : undefined;
  const chunks = metadata?.groundingChunks ?? [];
  const covered = new Set<number>();
  const raw = [];
  for (const support of metadata?.groundingSupports ?? []) {
    const range = matchingRange(text, support.segment);
    if (!range) continue;
    for (const index of support.groundingChunkIndices ?? []) {
      const web = chunks[index]?.web;
      if (!web) continue;
      covered.add(index);
      raw.push({ url: web.uri, title: web.title, range: { start: range.start + offset, end: range.end + offset } });
      if (raw.length >= maxCitations) return { citations: readCitations(raw), searchSuggestionsHtml };
    }
  }
  chunks.forEach(({ web }, index) => {
    if (web && !covered.has(index)) raw.push({ url: web.uri, title: web.title });
  });
  return { citations: readCitations(raw), searchSuggestionsHtml };
}
