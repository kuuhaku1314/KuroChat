import type { Citation } from "@kuroneko/protocol/citations";

export function citationSources(citations: Citation[]): Citation[] {
  const byUrl = new Map<string, Citation>();
  for (const citation of citations) if (!byUrl.has(citation.url)) byUrl.set(citation.url, citation);
  return [...byUrl.values()];
}

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  url?: string;
  title?: string;
  value?: string;
  data?: { hProperties: { className: string[] } };
};
type SourceRange = { start: number; end: number; citation: Citation };
const textNode = (value: string): MarkdownNode => ({ type: "text", value });
const sourceLink = (value: string, citation: Citation): MarkdownNode => ({
  type: "link", url: citation.url, title: citation.title, children: [textNode(value)],
});
const sourcePointer = (citation: Citation): MarkdownNode => ({
  ...sourceLink("↗", citation), title: `查看来源：${citation.title}`,
  data: { hProperties: { className: ["source-pointer"] } },
});

// A split provider marker can reach a preview before its URL annotation.
// Only hide the provider's private-use syntax in prose; code remains literal.
export function remarkHidePendingCitations() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    if (typeof file.value !== "string" || !file.value.includes("\uE200")) return;
    function visit(node: MarkdownNode) {
      if (node.type === "text" && node.value?.includes("\uE200")) {
        node.value = node.value.replace(/\uE200cite(?:\uE202turn\d+[a-z]+\d+)+\uE201/g, "")
          .replace(/\uE200(?:c(?:i(?:t(?:e(?:\uE202[^\uE201\s]*)?)?)?)?)?$/u, "");
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}

// Keep citation numbers in the source list. An annotated phrase can carry its
// source link directly, so adding a citation does not add words to the answer.
export function remarkSourceLinks(source: string, citations: Citation[]) {
  return () => (tree: MarkdownNode) => {
    const ranges: SourceRange[] = [];
    const atBoundary = (index: number) => !(index > 0 && index < source.length &&
      /[\uD800-\uDBFF]/.test(source[index - 1]) && /[\uDC00-\uDFFF]/.test(source[index]));
    for (const citation of citations) {
      const range = citation.range;
      if (range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
          range.start >= 0 && range.end > range.start && range.end <= source.length &&
          atBoundary(range.start) && atBoundary(range.end)) ranges.push({ ...range, citation });
    }
    if (!ranges.length) return;

    function visit(parent: MarkdownNode) {
      const children = parent.children;
      if (!children) return;
      // Unwrap only URL- and position-verified provider placeholders. Markdown
      // links with descriptive labels and code examples retain their original text.
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child.type !== "link") continue;
        const start = child.position?.start.offset, end = child.position?.end.offset;
        const label = child.children?.length === 1 && child.children[0].type === "text" ? child.children[0].value : undefined;
        if (start == null || end == null || !label || !child.url || !/^https?:\/\//i.test(child.url)) continue;
        const left = children[i - 1], right = children[i + 1];
        const open = source[start - 1], close = source[end];
        const wrapped = ((open === "(" && close === ")") || (open === "（" && close === "）")) &&
          left?.type === "text" && left.value?.endsWith(open) && right?.type === "text" && right.value?.startsWith(close);
        let url: URL;
        try { url = new URL(child.url); } catch { continue; }
        const numeric = /^\d+$/.test(label);
        if (!numeric && !(wrapped && label.toLowerCase() === url.hostname)) continue;
        const match = ranges.find(range => range.citation.url === url.href && (
          (range.start === start && range.end === end) || (wrapped && range.start === start - 1 && range.end === end + 1)
        ));
        if (!match) continue;
        if (wrapped) {
          left.value = left.value!.slice(0, -1);
          right.value = right.value!.slice(1);
          if (left.position) left.position.end = { ...left.position.end, offset: start - 1 };
          if (right.position) right.position.start = { ...right.position.start, offset: end + 1 };
        }
        if (numeric) {
          // A numbered Markdown link following a claim can use the preceding
          // word as its label. A standalone marker still offers a source link.
          const nearby = left?.type === "text" && left.value?.match(/([\p{L}\p{N}\p{M}]+)[\s.,;:!?。，；：！？]*$/u);
          const offset = left?.position?.start.offset;
          if (nearby && Array.from(nearby[1]).length > 1 && nearby.index !== undefined && offset !== undefined &&
              left.value === source.slice(offset, left.position?.end.offset)) {
            const wordStart = offset + nearby.index;
            ranges.push({ start: wordStart, end: wordStart + nearby[1].length, citation: match.citation });
            children.splice(i, 1);
          } else {
            children[i] = sourcePointer(match.citation);
          }
        }
      }

      parent.children = children.flatMap(child => {
        if (child.type === "link" || child.type === "linkReference") return [child];
        if (child.type !== "text") { visit(child); return [child]; }
        const start = child.position?.start.offset, end = child.position?.end.offset;
        if (start == null || end == null || child.value !== source.slice(start, end)) return [child];
        const hits = ranges.filter(range => range.start < end && range.end > start).sort((a, b) => a.start - b.start);
        if (!hits.length) return [child];
        const parts: MarkdownNode[] = [];
        let offset = start;
        for (const { start: from, end: to, citation } of hits) {
          const first = Math.max(offset, from), last = Math.min(end, to);
          if (last <= first) continue;
          const value = source.slice(first, last);
          if (!/[\p{L}\p{N}\p{S}]/u.test(value)) continue;
          if (offset < first) parts.push(textNode(source.slice(offset, first)));
          const previous = parts.at(-1);
          if (first === from && last === to && /^\uE200cite(?:\uE202turn\d+[a-z]+\d+)+\uE201$/.test(value)) {
            parts.push(sourcePointer(citation));
          } else if (previous?.type === "link" && previous.url === citation.url && !previous.data && previous.children) {
            previous.children.push(textNode(value));
          } else {
            parts.push(sourceLink(value, citation));
          }
          offset = last;
        }
        if (offset < end) parts.push(textNode(source.slice(offset, end)));
        return parts;
      });
    }
    visit(tree);
  };
}
