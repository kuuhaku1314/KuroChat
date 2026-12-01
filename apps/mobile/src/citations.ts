import type { Citation } from "@kuroneko/protocol/citations";

type Position = { start: { offset?: number }; end: { offset?: number } };
type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  position?: Position;
  url?: string;
  title?: string;
  data?: { hProperties: { className: string[] } };
};

type Marker = { end: number; number: number; citation: Citation };
const phrasing = new Set(["paragraph", "heading", "tableCell", "emphasis", "strong", "delete"]);

export function citationSources(citations: Citation[]): Citation[] {
  const byUrl = new Map<string, Citation>();
  for (const citation of citations) if (!byUrl.has(citation.url)) byUrl.set(citation.url, citation);
  return [...byUrl.values()];
}

function citationNode({ citation, number }: Marker): MarkdownNode {
  return {
    type: "link", url: citation.url, title: `来源 ${number} · ${citation.title}`,
    children: [{ type: "text", value: String(number) }],
    data: { hProperties: { className: ["citation-link"] } },
  };
}

function isWrappedSourceLink(node: MarkdownNode, citation: Citation, source: string) {
  const range = citation.range;
  return node.type === "link" && node.url === citation.url && range
    && node.position?.start.offset === range.start + 1
    && node.position?.end.offset === range.end - 1
    && source[range.start] === "(" && source[range.end - 1] === ")"
    && node.children?.length === 1 && node.children[0].value === new URL(citation.url).hostname;
}

export function remarkCitations(source: string, citations: Citation[], sources: Citation[]) {
  const order = new Map(sources.map(({ url }, index) => [url, index + 1]));
  const markers = citations.flatMap((citation) => {
    const end = citation.range?.end;
    const number = order.get(citation.url);
    return end !== undefined && end <= source.length && number ? [{ end, number, citation }] : [];
  }).sort((left, right) => left.end - right.end);

  return function attachCitations() {
    return (tree: MarkdownNode) => {
      const pending = new Set(markers);
      function take(position?: Position) {
        const start = position?.start.offset;
        const end = position?.end.offset;
        if (start === undefined || end === undefined) return [];
        const inside = [...pending].filter((marker) => marker.end > start && marker.end <= end);
        for (const marker of inside) pending.delete(marker);
        return inside;
      }
      function visit(node: MarkdownNode) {
        if (!node.children || !pending.size) return;
        if (!phrasing.has(node.type)) {
          for (const child of node.children) visit(child);
          return;
        }
        node.children = node.children.flatMap((child) => {
          if (phrasing.has(child.type)) visit(child);
          if (child.type === "link") {
            const sourceMarker = [...pending].find(({ citation }) => isWrappedSourceLink(child, citation, source));
            if (sourceMarker) {
              pending.delete(sourceMarker);
              return [citationNode(sourceMarker)];
            }
          }
          const inside = take(child.position);
          if (!inside.length) return [child];
          const start = child.position?.start.offset ?? 0;
          const end = child.position?.end.offset;
          const value = child.value;
          if (child.type !== "text" || value !== source.slice(start, end)) return [child, ...inside.map(citationNode)];
          const result: MarkdownNode[] = [];
          let position = 0;
          for (const marker of inside) {
            const split = marker.end - start;
            if (split > position) result.push({ type: "text", value: value.slice(position, split) });
            result.push(citationNode(marker));
            position = split;
          }
          if (position < value.length) result.push({ type: "text", value: value.slice(position) });
          return result;
        });
        node.children.push(...take(node.position).map(citationNode));
      }
      visit(tree);
    };
  };
}
