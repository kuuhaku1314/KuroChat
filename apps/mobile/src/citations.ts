import { readCitations, type Citation } from "@kuroneko/protocol/citations";
import { knownCitationSite } from "@kuroneko/protocol/citation-sites";
import { parseMarkdown } from "./streaming-markdown.ts";

export function citationSources(citations: Citation[]): Citation[] {
  const byUrl = new Map<string, Citation>();
  for (const citation of citations) if (!byUrl.has(citation.url)) byUrl.set(citation.url, citation);
  return [...byUrl.values()];
}

type Node = {
  type: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  value?: string;
  url?: string;
  data?: object;
};
type Span = { start: number; end: number };
type Hit = { at: number; citation: Citation };
const blockTypes = new Set(["paragraph", "heading", "tableCell"]);
const marker = /\uE200cite(?:\uE202turn\d+[a-z]+\d+)+\uE201|\uE200(?:c(?:i(?:t(?:e(?:\uE202[^\uE201\s]*)?)?)?)?)?$/gu;
const shortHost = (hostname: string) => hostname.toLowerCase().replace(/^www\./, "");

export function sourceSiteLabel(url: string, siteName?: string) {
  if (siteName) return siteName;
  try {
    const host = shortHost(new URL(url).hostname);
    return knownCitationSite(host) || host || "来源";
  } catch { return "来源"; }
}

function sourceChip(sources: Citation[]): Node {
  const { url, siteName } = sources[0];
  const count = sources.length > 1 ? " +" + (sources.length - 1) : "";
  return {
    type: "link", url, children: [{ type: "text", value: sourceSiteLabel(url, siteName) + count }],
    data: { hProperties: { className: ["source-chip"], dataSourceGroup: JSON.stringify(sources.map(({ url, title, siteName }) => ({ url, title, siteName }))) } },
  };
}

// Attach each group after the sentence it supports. The insertion points are
// in text nodes so emphasis, author links, code and table cells stay intact.
function insertChips(block: Node, source: string, hits: Hit[], removed: Span[]) {
  type Stop = { at: number; cut: number; text: Node; parent: Node };
  const stops: Stop[] = [];
  function collect(parent: Node) {
    for (const text of parent.children ?? []) {
      if (text.type === "link" || text.type === "linkReference") continue;
      if (text.type !== "text") { collect(text); continue; }
      const start = text.position?.start.offset, end = text.position?.end.offset;
      if (start == null || end == null || !text.value) continue;
      const raw = source.slice(start, end);
      for (const match of raw.matchAll(/(?:[。！？!?]+|\.(?![\w.]))[”’」』"']*/gu)) {
        const offset = match.index + match[0].length;
        if (raw === text.value) {
          stops.push({ at: start + offset, cut: offset, text, parent });
          continue;
        }
        const tail = raw.slice(offset).replace(marker, "");
        if (text.value.endsWith(tail)) stops.push({ at: start + offset, cut: text.value.length - tail.length, text, parent });
      }
    }
  }
  collect(block);
  const groups = new Map<Stop | undefined, Citation[]>();
  const hidden = removed.sort((a, b) => a.start - b.start);
  function onlyCitationSyntax(start: number, end: number) {
    let cursor = start;
    for (const span of hidden) {
      if (span.end <= cursor) continue;
      if (span.start >= end) break;
      if (/[^\s*_~]/u.test(source.slice(cursor, span.start))) return false;
      cursor = Math.max(cursor, span.end);
    }
    return !/[^\s*_~]/u.test(source.slice(cursor, end));
  }
  for (const { at, citation } of hits) {
    const next = stops.findIndex(stop => stop.at >= at);
    const previous = stops[next < 0 ? stops.length - 1 : next - 1];
    const stop = previous && onlyCitationSyntax(previous.at, at) ? previous : stops[next];
    const group = groups.get(stop);
    if (group) group.push(citation);
    else groups.set(stop, [citation]);
  }
  const tail = groups.get(undefined);
  if (tail) block.children!.push(sourceChip(citationSources(tail)));
  for (const stop of stops.reverse()) {
    const group = groups.get(stop);
    if (!group) continue;
    const { text, parent, cut } = stop;
    const rest = text.value!.slice(cut);
    text.value = text.value!.slice(0, cut);
    const after = parent.children!.indexOf(text) + 1;
    parent.children!.splice(after, 0, sourceChip(citationSources(group)), ...(rest ? [{ type: "text", value: rest }] : []));
  }
}

function normalizeCitations(tree: Node, source: string, citations: Citation[], preview: boolean, omitted?: Span[]) {
  const sources = readCitations(citations);
  const byUrl = new Map(citationSources(sources).map(citation => [citation.url, citation]));
  const boundary = (offset: number) => !(/[\uD800-\uDBFF]/.test(source.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(source.charAt(offset)));
  const located = sources.flatMap(citation => {
    const r = citation.range;
    return r && r.end <= source.length && boundary(r.start) && boundary(r.end) ? [{ ...r, citation }] : [];
  }).sort((a, b) => a.start - b.start);

  function block(parent: Node, hits: Hit[], removed: Span[]) {
    const children = parent.children;
    if (!children) return;
    for (let i = children.length - 1; i >= 0; i--) {
      const n = children[i];
      const start = n.position?.start.offset, end = n.position?.end.offset;
      if (start == null || end == null) continue;
      if (n.type === "text" && n.value !== undefined) {
        if (n.value.includes("\uE200")) {
          for (const m of source.slice(start, end).matchAll(marker)) {
            removed.push({ start: start + m.index, end: start + m.index + m[0].length });
          }
          n.value = n.value.replace(marker, "");
        }
        continue;
      }
      if (n.type !== "link") {
        if (n.type !== "linkReference") block(n, hits, removed);
        continue;
      }
      const label = n.children?.length === 1 && n.children[0].type === "text" ? n.children[0].value : undefined;
      if (!label || !n.url || !/^https?:\/\//i.test(n.url)) continue;
      let url: URL;
      try { url = new URL(n.url); } catch { continue; }
      const left = children[i - 1], right = children[i + 1];
      const open = left?.type === "text" && left.value?.match(/[ \t]*([（(])[ \t]*$/u);
      const close = right?.type === "text" && right.value?.match(/^[ \t]*([）)])/u);
      const wrapped = open && close && (open[1] === "(" ? close[1] === ")" : close[1] === "）") &&
        source.slice(start - open[0].length, start) === open[0] && source.slice(end, end + close[0].length) === close[0];
      const domainLabel = shortHost(label) === shortHost(url.hostname);
      const known = byUrl.get(url.href);
      const numeric = /^\d+$/.test(label) && located.some(r => r.citation.url === url.href && r.start <= start && r.end >= end);
      if (!(wrapped && domainLabel) && !numeric) continue;
      // Before the annotations arrive, only infer a source from an explicit
      // parenthesized domain link after sentence punctuation or another source.
      const previewSource = preview && wrapped && /[。！？.!?）)]$/u.test(left.value!.slice(0, -open[0].length));
      const citation = known ?? (previewSource ? readCitations([{ url: url.href, title: label }])[0] : undefined);
      if (!citation) continue;
      let from = start, to = end;
      if (wrapped) {
        left.value = left.value!.slice(0, -open[0].length);
        right.value = right.value!.slice(close[0].length);
        from -= open[0].length;
        to += close[0].length;
        if (left.position) left.position.end.offset = from;
        if (right.position) right.position.start.offset = to;
      }
      hits.unshift({ at: from, citation });
      removed.push({ start: from, end: to });
      children.splice(i, 1);
    }
  }
  function visit(node: Node) {
    if (blockTypes.has(node.type)) {
      const hits: Hit[] = [], removed: Span[] = [];
      block(node, hits, removed);
      // Providers count the closing Markdown delimiters in a span. Match
      // against the block, including emphasis, inline code and inline math.
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (!omitted && start !== undefined && end !== undefined) {
        for (const r of located) {
          if (r.end <= start || r.end > end) continue;
          if (removed.some(span => r.end > span.start && r.end <= span.end && source[span.start] !== "\uE200")) continue;
          // A literal citation example inside code isn't a link. A reference
          // covering the code including its closing delimiter is still valid.
          if (node.children?.some(child => child.type === "inlineCode" && child.position &&
              child.position.start.offset! < r.start && child.position.end.offset! > r.end)) continue;
          if (/[\p{L}\p{N}\p{S}]/u.test(source.slice(Math.max(r.start, start), r.end))) {
            hits.push({ at: r.end, citation: r.citation });
          }
        }
        hits.sort((a, b) => a.at - b.at);
      }
      if (omitted) omitted.push(...removed);
      else if (hits.length) insertChips(node, source, hits, removed);
    } else {
      node.children?.forEach(visit);
    }
  }
  visit(tree);
}

export function remarkSourceLinks(source: string, citations: Citation[]) {
  return () => (tree: Node) => normalizeCitations(tree, source, citations, false);
}

export function remarkHidePendingCitations() {
  return (tree: Node, file: { value: unknown }) => {
    if (typeof file.value === "string" && (file.value.includes("\uE200") || file.value.includes("]("))) {
      normalizeCitations(tree, file.value, [], true);
    }
  };
}

export function copyReplyMarkdown(source: string, citations: Citation[] = []) {
  if (!citations.length && !source.includes("\uE200")) return source;
  const omitted: Span[] = [];
  normalizeCitations(parseMarkdown(source), source, citations, false, omitted);
  let result = "", cursor = 0;
  for (const { start, end } of omitted.sort((a, b) => a.start - b.start)) {
    if (start > cursor) result += source.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  return result + source.slice(cursor);
}
