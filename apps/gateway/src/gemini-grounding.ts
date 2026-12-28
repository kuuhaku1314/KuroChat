import { maxCitations, readCitations } from "@kuroneko/protocol/citations";
import { safeSearchSuggestions } from "@kuroneko/protocol";

type Segment = { partIndex?: number; startIndex?: number; endIndex?: number; text?: string };
export type GroundingMetadata = {
  groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
  groundingSupports?: Array<{ segment?: Segment; groundingChunkIndices?: number[] }>;
  searchEntryPoint?: { renderedContent?: string };
};

// Chunks can be repeated in snapshots or sent in a later SSE frame. Map
// indices from an individual frame to the combined citation catalogue.
export function mergeGrounding(previous: GroundingMetadata | undefined, frame: GroundingMetadata): GroundingMetadata {
  const result = previous ?? {};
  const chunks = result.groundingChunks ??= [];
  const supports = result.groundingSupports ??= [];
  if (frame.searchEntryPoint?.renderedContent) result.searchEntryPoint = frame.searchEntryPoint;
  const indices: number[] = [];
  if (Array.isArray(frame.groundingChunks)) for (const chunk of frame.groundingChunks.slice(0, 512)) {
    const url = chunk?.web?.uri;
    let index = url ? chunks.findIndex(record => record.web?.uri === url) : -1;
    if (index < 0 && chunks.length < 512) index = chunks.push(chunk ?? {}) - 1;
    indices.push(index);
  }
  if (Array.isArray(frame.groundingSupports)) for (const support of frame.groundingSupports) {
    if (supports.length >= 512) break;
    if (!support?.segment || !Array.isArray(support.groundingChunkIndices)) continue;
    const mapped = support.groundingChunkIndices.slice(0, 512).map(i => indices[i] ?? i);
    supports.push({ segment: support.segment, groundingChunkIndices: mapped });
  }
  return result;
}

type VisiblePart = { thought?: boolean; text?: string };

// For multi-part answers the API can report a byte range relative to a
// particular part. Keep just the requested UTF-8 boundaries as UTF-16 offsets.
function rangeResolver(text: string, supports: NonNullable<GroundingMetadata["groundingSupports"]>, parts?: VisiblePart[]) {
  const offsets = new Map<number, number>([[0, 0]]);
  const bases = new Map<number, number>();
  const byPart = new Map<number, number[]>();
  const wanted = new Set<number>();
  for (const support of supports) {
    const s = support?.segment;
    if (!s || !Number.isSafeInteger(s.startIndex ?? 0) || !Number.isSafeInteger(s.endIndex)) continue;
    const part = s.partIndex ?? 0;
    const positions = byPart.get(part) ?? [];
    positions.push(s.startIndex ?? 0, s.endIndex!);
    byPart.set(part, positions);
    wanted.add(s.startIndex ?? 0).add(s.endIndex!);
  }
  let bytes = 0, index = 0;
  for (const [partIndex, part] of (parts ?? [{ text }]).entries()) {
    if (part?.thought || typeof part?.text !== "string") continue;
    if (byPart.has(partIndex)) {
      bases.set(partIndex, bytes);
      offsets.set(bytes, index);
      for (const position of byPart.get(partIndex)!) wanted.add(bytes + position);
    }
    for (const char of part.text) {
      const cp = char.codePointAt(0)!;
      bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      index += char.length;
      if (wanted.has(bytes)) offsets.set(bytes, index);
    }
  }
  return (segment?: Segment) => {
    if (typeof segment?.text !== "string" || !segment.text) return;
    if (Number.isSafeInteger(segment.startIndex ?? 0) && Number.isSafeInteger(segment.endIndex)) {
      const base = bases.get(segment.partIndex ?? 0) ?? 0;
      for (const origin of base ? [base, 0] : [0]) {
        const start = offsets.get(origin + (segment.startIndex ?? 0));
        const end = offsets.get(origin + segment.endIndex!);
        if (start !== undefined && end !== undefined && text.slice(start, end) === segment.text) return { start, end };
      }
    }
    const start = text.indexOf(segment.text);
    if (start >= 0 && start === text.lastIndexOf(segment.text)) return { start, end: start + segment.text.length };
  };
}

export function geminiGrounding(metadata: GroundingMetadata | undefined, text: string, offset: number, parts?: VisiblePart[]) {
  const suggestions = metadata?.searchEntryPoint?.renderedContent;
  const searchSuggestionsHtml = safeSearchSuggestions(suggestions);
  const chunks = metadata?.groundingChunks ?? [];
  const citations: ReturnType<typeof readCitations> = [];
  const valid = new Map<number, (typeof citations)[number]>();
  for (const [index, chunk] of chunks.slice(0, 512).entries()) {
    if (!chunk?.web) continue;
    const [citation] = readCitations([{ url: chunk.web.uri, title: chunk.web.title }]);
    if (citation) valid.set(index, citation);
  }
  const covered = new Set<number>();
  const supports = (metadata?.groundingSupports ?? []).slice(0, 512);
  const match = rangeResolver(text, supports, parts);
  for (const support of supports) {
    const range = match(support?.segment);
    if (!range || !Array.isArray(support.groundingChunkIndices)) continue;
    const start = offset + range.start;
    const end = offset + range.end;
    for (const index of support.groundingChunkIndices.slice(0, 512)) {
      const citation = valid.get(index);
      if (!citation) continue;
      covered.add(index);
      if (citations.some(item => item.url === citation.url && item.range?.start === start && item.range.end === end)) continue;
      citations.push({ ...citation, range: { start, end } });
      if (citations.length >= maxCitations) return { citations, searchSuggestionsHtml };
    }
  }
  for (const [index, citation] of valid) {
    if (!covered.has(index) && !citations.some(item => item.url === citation.url)) citations.push(citation);
    if (citations.length >= maxCitations) break;
  }
  return { citations, searchSuggestionsHtml };
}
