import { maxCitations, readCitations } from "@kuroneko/protocol/citations";
import type { Citation } from "@kuroneko/protocol/citations";
import { readWebImages } from "@kuroneko/protocol/web-images";

export type OutputItem = {
  type?: string;
  status?: string;
  results?: Array<{
    type?: string; image_url?: string; source_website_url?: string; thumbnail_url?: string; caption?: string;
  }>;
  action?: { sources?: Array<{ type?: string; url?: string }> };
  content?: Array<{
    type?: string;
    text?: string;
    annotations?: Array<{
      type?: string; url?: string; title?: string; start_index?: number; end_index?: number;
      container_id?: string; file_id?: string; filename?: string;
    }>;
  }>;
};

export function webSearchPages(output: OutputItem[]): Citation[] {
  const urls = output.flatMap((item) => item.type === "web_search_call"
    ? (item.action?.sources ?? []).flatMap((source) => source.type === "url" && source.url ? [source.url] : []) : []);
  return readCitations([...new Set(urls)].map((url) => ({ url })));
}

export function webSearchImages(output: OutputItem[]) {
  const results = output.flatMap((item) => item.type === "web_search_call" && item.status !== "failed" && Array.isArray(item.results)
    ? item.results.filter((result) => result?.type === "image_result").map((result) => ({
      imageUrl: result.image_url, sourceUrl: result.source_website_url, thumbnailUrl: result.thumbnail_url, caption: result.caption,
    })) : []);
  return readWebImages(results);
}

export function stripCitationMarkers() {
  let insideMarker = 0;
  return (delta: string) => {
    let text = "";
    for (const character of delta) {
      if (character === "\uE200") insideMarker = 1;
      else if (character === "\uE201") insideMarker = 0;
      else if (!insideMarker || character === "\n" || insideMarker >= 256) {
        insideMarker = 0;
        text += character;
      } else insideMarker++;
    }
    return text;
  };
}

export function verifiedMarkdownCitations(text: string, pages: Citation[]) {
  const urls = new Set(pages.map(({ url }) => url));
  const citations: Citation[] = [];
  for (const [, title, url] of text.matchAll(/\[([^\]\r\n]{1,160})\]\(<?(https?:\/\/(?:[^\s><()]|\([^\s><()]*\))+)>?\)/gi)) {
    const [citation] = readCitations([{ title, url }]);
    if (!citation || !urls.delete(citation.url)) continue;
    citations.push(citation);
    if (!urls.size || citations.length >= maxCitations) break;
  }
  return citations;
}

type TextSpan = { start: number; length: number; contiguous: boolean };

export function openAICitations(start = 0) {
  const spans = new Map<string, TextSpan>();
  let position = start;
  return {
    append(outputIndex: number, contentIndex: number, delta: string) {
      const key = `${outputIndex}:${contentIndex}`;
      const span = spans.get(key) ?? { start: position, length: 0, contiguous: true };
      span.contiguous &&= span.start + span.length === position;
      span.length += delta.length;
      spans.set(key, span);
      position += delta.length;
    },
    read(output?: OutputItem[] | null): Citation[] {
      const raw: unknown[] = [];
      for (const [index, item] of (output ?? []).entries()) {
        if (item.type !== "message") continue;
        for (const [partIndex, part] of (item.content ?? []).entries()) {
          if (part.type !== "output_text" || typeof part.text !== "string" || !part.annotations?.length) continue;
          const span = spans.get(`${index}:${partIndex}`);
          let offsets: number[] | undefined;
          if (span?.contiguous && span.length === part.text.length) {
            offsets = [span.start];
            for (const character of part.text) offsets.push(offsets[offsets.length - 1] + character.length);
          }
          for (const annotation of part.annotations) {
            if (annotation.type !== "url_citation") continue;
            const start = offsets?.[annotation.start_index ?? -1];
            const end = offsets?.[annotation.end_index ?? -1];
            raw.push({ url: annotation.url, title: annotation.title, range: { start, end } });
            if (raw.length >= maxCitations) return readCitations(raw);
          }
        }
      }
      return readCitations(raw);
    },
  };
}
