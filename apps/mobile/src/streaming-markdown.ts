import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import type {} from "micromark-extension-math";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();

export function parseMarkdown(source: string) {
  return parser.parse(source);
}

// remark-math also accepts EOF as the end of a display. During streaming only,
// keep it as selectable plain text until the parser actually sees both fences.
export function remarkPendingMath(this: Processor) {
  const data = this.data();
  const extensions = data.fromMarkdownExtensions ??= [];
  const fences = new WeakMap<object, number>();
  extensions.push({
    afterExit(token) {
      const root = this.stack[0];
      if (token.type === "mathFlowFence" || token.type === "codeFencedFence") {
        fences.set(root, (fences.get(root) ?? 0) + 1);
      } else if (token.type === "mathFlow" || token.type === "codeFenced") {
        const closed = fences.get(root) === 2;
        fences.delete(root);
        if (closed) return;
        const parent = this.stack.at(-1);
        const block = parent && "children" in parent ? parent.children.at(-1) : undefined;
        if (block && (block.type === "math" || (block.type === "code" && block.lang === "math"))) {
          block.data = { hName: "div", hProperties: { className: ["live-text"] },
            hChildren: [{ type: "text", value: block.value }] };
        }
      }
    },
  });
}

export type MarkdownBlock = Readonly<{ start: number; source: string }>;
export type StreamingMarkdown = Readonly<{ stable: readonly MarkdownBlock[]; active: MarkdownBlock }>;

const empty: StreamingMarkdown = { stable: [], active: { start: 0, source: "" } };

function lineStart(text: string, offset: number) {
  while (offset > 0 && text[offset - 1] !== "\n" && text[offset - 1] !== "\r") offset--;
  return offset;
}

function afterBlankLine(text: string, start: number) {
  if (start === 0) return false;
  let previousEnd = start - 1;
  if (text[previousEnd] === "\n" && text[previousEnd - 1] === "\r") previousEnd--;
  const previous = lineStart(text, previousEnd);
  return previous > 0 && /^[\t ]*$/.test(text.slice(previous, previousEnd));
}

export class StreamingMarkdownBlocks {
  private previous = "";
  private view = empty;
  private nextScan = 0;
  private wholeDocument = false;

  snapshot() {
    return Object.assign(new StreamingMarkdownBlocks(), this);
  }

  update(source: string): StreamingMarkdown {
    if (source === this.previous) return this.view;
    if (!source.startsWith(this.previous)) {
      this.previous = "";
      this.view = empty;
      this.nextScan = 0;
      this.wholeDocument = false;
    }
    const appendedFrom = this.previous.length;
    this.previous = source;
    let { stable, active: { start } } = this.view;

    // Reference and footnote definitions can change earlier paragraphs. Treat
    // even an unfinished definition as document-wide until the final render.
    const marker = source.indexOf("]:", Math.max(start, appendedFrom - 1));
    if (!this.wholeDocument && marker >= 0) {
      const tail = source.slice(start);
      const tree = parser.parse(tail);
      // Markers inside literal code or math cannot define references.
      const literal = tree.children.filter(node => node.type === "code" || node.type === "math");
      for (let at = marker - start; at >= 0; at = tail.indexOf("]:", at + 2)) {
        if (!literal.some(({ position }) => position?.start.offset !== undefined && position.end.offset !== undefined &&
          position.start.offset <= at && at + 2 <= position.end.offset)) {
          this.wholeDocument = true;
          break;
        }
      }
    }
    if (this.wholeDocument) {
      stable = empty.stable;
      start = 0;
    } else if (source.length >= this.nextScan ||
        /(?:\r?\n|\r)[\t ]*\r?\n/.test(source.slice(Math.max(start, appendedFrom - 3)))) {
      const added = source.slice(appendedFrom);
      const newLine = Math.max(added.lastIndexOf("\n"), added.lastIndexOf("\r"));
      if (newLine >= 0) {
        const end = appendedFrom + newLine + 1;
        const completeLines = source.slice(start, end);
        // The incomplete line after 'end' can still change into e.g. a
        // paragraph instead of a heading. Never use it to seal the prior node.
        // A contiguous table can grow to hundreds of cells without any
        // possible boundary. Only run the block parser when a gap exists.
        const hasGap = /(?:\n|\r(?!\n))[\t ]*[\r\n]/.test(completeLines);
        const nodes = hasGap ? parser.parse(completeLines).children : [];
        const sealed: MarkdownBlock[] = [];
        const base = start;
        for (const node of nodes.slice(1)) {
          const offset = node.position?.start.offset;
          if (offset === undefined) continue;
          const localStart = lineStart(completeLines, offset);
          // Without a blank line, interruption rules can parse this node
          // differently at the start of a fresh Markdown document.
          if (!afterBlankLine(completeLines, localStart)) continue;
          const boundary = base + localStart;
          if (boundary > start) {
            sealed.push({ start, source: source.slice(start, boundary) });
            start = boundary;
          }
        }
        if (sealed.length) stable = [...stable, ...sealed];
        // Long open lists, tables and fences remain one node. Increase the
        // distance between structural scans as that active node grows.
        this.nextScan = end + Math.max(1, Math.floor((end - start) / 4));
      }
    }
    this.view = { stable, active: { start, source: source.slice(start) } };
    return this.view;
  }
}
