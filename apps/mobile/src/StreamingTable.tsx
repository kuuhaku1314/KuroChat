import { memo, useMemo } from "react";
import type { ReactNode } from "react";
import Markdown, { type Components, type Options } from "react-markdown";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();
const pipeLine = /^ {0,3}\|/;
const tableStart = /^(?:[\t ]*(?:\n|\r\n|\r(?!\n)))*( {0,3}\|[^\r\n]*)\r?\n( {0,3}\|[\t :|-]+)(?:\r?\n|$)/;
const simpleCells = /^[\p{L}\p{N}\t |,%+.-]+$/u;
const passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
const nothing = () => null;

function readHeader(line: string, delimiter: string) {
  const source = line + "\n" + delimiter;
  const [table] = parser.parse(source).children;
  if (table?.type !== "table" || !table.align?.length) return null;
  const align = table.align;
  // GFM decides how to treat escaped pipes, pad missing cells and drop extras.
  // A one-row table lets the regular renderer apply exactly those rules to rich cells.
  return { source, align, shell: "|" + "x|".repeat(align.length) + "\n" + delimiter + "\n" };
}

type Header = NonNullable<ReturnType<typeof readHeader>>;
type Rendering = Pick<Options, "remarkPlugins" | "rehypePlugins"> & { components: Components };

const HeaderRow = memo(function HeaderRow({ header, rendering }: { header: Header; rendering: Rendering }) {
  return <Markdown {...rendering} skipHtml>{header.source}</Markdown>;
});

const BodyRow = memo(function BodyRow({ line, header, rendering }: { line: string; header: Header; rendering: Rendering }) {
  // Numbers and plain words need no inline parsing. Anything that might carry
  // Markdown, an entity, or an autolink takes the same path as the final reply.
  if (simpleCells.test(line) && !/www\./i.test(line)) {
    const cells = line.trim().slice(1).replace(/\|$/, "").split("|");
    return <tr>{header.align.map((align, index) =>
      <td key={index} style={align ? { textAlign: align } : undefined}>{cells[index]?.trim()}</td>)}</tr>;
  }
  return <Markdown {...rendering} skipHtml>{header.shell + line}</Markdown>;
});

type Props = Rendering & { source: string; renderMarkdown(source: string): ReactNode };

export function StreamingTable({ source, components, remarkPlugins, rehypePlugins, renderMarkdown }: Props) {
  const match = tableStart.exec(source);
  const head = match?.[1] ?? "", delimiter = match?.[2] ?? "";
  const header = useMemo(() => head ? readHeader(head, delimiter) : null, [head, delimiter]);
  const rendering = useMemo(() => {
    const base = { ...components, table: passthrough, thead: passthrough, tbody: passthrough };
    return {
      head: { components: base, remarkPlugins, rehypePlugins },
      body: { components: { ...base, thead: nothing }, remarkPlugins, rehypePlugins },
    };
  }, [components, remarkPlugins, rehypePlugins]);

  const body = match ? source.slice(match[0].length) : "";
  const tailStart = Math.max(body.lastIndexOf("\r"), body.lastIndexOf("\n")) + 1;
  const completeLines = body.slice(0, tailStart);
  const sealed = useMemo(() => {
    if (!header) return null;
    const rows: ReactNode[] = [];
    let cursor = 0;
    for (const newline of completeLines.matchAll(/\r\n|[\r\n]/g)) {
      const line = completeLines.slice(cursor, newline.index);
      cursor = newline.index + newline[0].length;
      if (/^[\t ]*$/.test(line)) return { rows, restAt: cursor };
      if (!pipeLine.test(line)) return null;
      rows.push(<BodyRow key={rows.length} line={line} header={header} rendering={rendering.body} />);
    }
    return { rows, restAt: undefined };
  }, [completeLines, header, rendering]);

  if (!header || !sealed || source.includes("]:")) return renderMarkdown(source);
  const rest = sealed.restAt === undefined ? "" : body.slice(sealed.restAt);
  const tail = sealed.restAt === undefined ? body.slice(tailStart) : "";
  let rows = sealed.rows;
  if (tail && !/^[\t ]*$/.test(tail)) {
    if (!pipeLine.test(tail)) return renderMarkdown(source);
    rows = [...rows, <BodyRow key={rows.length} line={tail} header={header} rendering={rendering.body} />];
  }
  return <>
    <div className="table-scroll"><table>
      <thead><HeaderRow header={header} rendering={rendering.head} /></thead>
      {rows.length > 0 && <tbody>{rows}</tbody>}
    </table></div>
    {rest && renderMarkdown(rest)}
  </>;
}
