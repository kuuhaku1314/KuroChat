import { readCitations, type Citation } from "@kuroneko/protocol/citations";
import { Children, PureComponent, createContext, createRef, isValidElement, memo, useContext, useDeferredValue, useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import Markdown, { type Components, type Options as MarkdownOptions } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkHidePendingCitations, remarkSourceLinks, sourceSiteLabel } from "./citations";
import { CopyButton } from "./CopyButton";
import { ExternalLink } from "./ExternalLink";
import { StreamingTable } from "./StreamingTable";
import { SourceMark } from "./SourceMark";
import { remarkPendingMath, StreamingMarkdownBlocks } from "./streaming-markdown";

function plainText(value: ReactNode): string {
  return Children.toArray(value).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return plainText(child.props.children);
    return "";
  }).join("");
}

const SourceNavigation = createContext<((sources: Citation[]) => void) | undefined>(undefined);

function SourceChip({ sources }: { sources: Citation[] }) {
  const open = useContext(SourceNavigation);
  const first = sources[0];
  if (!first) return null;
  const label = sourceSiteLabel(first.url, first.siteName);
  const content = <><SourceMark site={label} className="source-monogram" />
    <span className="source-chip-name">{label}</span>{sources.length > 1 && <span>+{sources.length - 1}</span>}</>;
  return <><wbr />{open
    ? <button type="button" className="source-chip" aria-haspopup="dialog" aria-label={`查看来源：${label}（${sources.length} 条）`}
      onClick={() => open(sources)}>{content}</button>
    : <ExternalLink href={first.url} title={first.title} className="source-chip">{content}</ExternalLink>}</>;
}

const markdownComponents: Components = {
  a({ href, children, className, title, node }) {
    const group = node?.properties.dataSourceGroup;
    if (className === "source-chip" && typeof group === "string") {
      try { return <SourceChip sources={readCitations(JSON.parse(group))} />; }
      catch { return null; }
    }
    return <ExternalLink href={href} className={className} title={title}>{children}</ExternalLink>;
  },
  img() { return null; },
  pre({ children }) {
    const child = Children.toArray(children)[0];
    const language = isValidElement<{ className?: string }>(child)
      ? child.props.className?.match(/\blanguage-([\w-]+)/)?.[1] : undefined;
    return <div className="code-block">
      <div className="code-header">
        <span className="code-lang">{language ?? "代码"}</span>
        <CopyButton variant="code" text={plainText(children)} />
      </div>
      <pre>{children}</pre>
    </div>;
  },
  table({ children }) { return <div className="table-scroll"><table>{children}</table></div>; },
};
const markdownPlugins = [remarkGfm, remarkMath];
const livePlugins = [...markdownPlugins, remarkPendingMath, remarkHidePendingCitations];
const mathPlugins: MarkdownOptions["rehypePlugins"] = [[rehypeKatex, { trust: false, strict: "ignore", maxExpand: 200, maxSize: 12 }]];

function renderedMarkdown(source: string, citations?: Citation[], live = false) {
  const base = live ? livePlugins : markdownPlugins;
  const plugins = !live && (citations?.length || source.includes("\uE200"))
    ? [...base, remarkSourceLinks(source, citations ?? [])] : base;
  return <Markdown skipHtml remarkPlugins={plugins} rehypePlugins={mathPlugins} components={markdownComponents}>{source}</Markdown>;
}

function renderLiveMarkdown(source: string) {
  return renderedMarkdown(source, undefined, true);
}

class MarkdownReply extends PureComponent<{ source: string; citations?: Citation[]; live?: boolean }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: Readonly<MarkdownReply["props"]>, state: { failed: boolean }) {
    if (state.failed && this.state.failed &&
        (previous.source !== this.props.source || previous.citations !== this.props.citations || previous.live !== this.props.live)) {
      this.setState({ failed: false });
    }
  }

  render() {
    const { source, citations, live } = this.props;
    if (this.state.failed) return <div className="live-text">{source}</div>;
    if (live) return <StreamingTable source={source} components={markdownComponents}
      remarkPlugins={livePlugins} rehypePlugins={mathPlugins} renderMarkdown={renderLiveMarkdown} />;
    return renderedMarkdown(source, citations);
  }
}

const StreamingBlock = memo(function StreamingBlock({ source, active }: { source: string; active: boolean }) {
  // A long table or list may stay open for many frames. Let React skip obsolete
  // previews when the device is busy, while sealing a block always uses its latest text.
  const deferred = useDeferredValue(active && source.length >= 1_024 ? source : null);
  const visible = active && deferred && source.startsWith(deferred) ? deferred : source;
  return <MarkdownReply source={visible} live />;
});

function StreamingReplyMarkdown({ source }: { source: string }) {
  const committed = useRef<StreamingMarkdownBlocks | null>(null);
  const blocks = committed.current?.snapshot() ?? new StreamingMarkdownBlocks();
  const { stable, active } = blocks.update(source);
  useLayoutEffect(() => { committed.current = blocks; });
  const children = stable.map(block => <StreamingBlock key={block.start} source={block.source} active={false} />);
  if (active.source) children.push(<StreamingBlock key={active.start} source={active.source} active />);
  return <>{children}</>;
}

type BodyProps = { source: string; streaming: boolean; citations?: Citation[]; openSources?: (sources: Citation[]) => void };
const scrollableBlocks = [".table-scroll", ".code-block pre", ".katex-display"];
type ScrollPosition = { selector: string; index: number; left: number };

export class MessageMarkdown extends PureComponent<BodyProps> {
  private body = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: BodyProps): ScrollPosition[] | null {
    if (!previous.streaming || this.props.streaming || !this.body.current) return null;
    // Keep the reader's horizontal position when switching to the canonical full document.
    const positions: ScrollPosition[] = [];
    for (const selector of scrollableBlocks) {
      this.body.current.querySelectorAll<HTMLElement>(selector).forEach((node, index) => {
        if (node.scrollLeft) positions.push({ selector, index, left: node.scrollLeft });
      });
    }
    return positions;
  }

  componentDidUpdate(_previous: BodyProps, _state: unknown, positions: ScrollPosition[] | null) {
    if (!positions) return;
    for (const { selector, index, left } of positions) {
      const node = this.body.current?.querySelectorAll<HTMLElement>(selector)[index];
      if (node) node.scrollLeft = left;
    }
  }

  render() {
    const { source, streaming, citations } = this.props;
    return <SourceNavigation.Provider value={this.props.openSources}><div className={streaming ? "markdown markdown-stream" : "markdown"} ref={this.body}>
      {streaming ? <StreamingReplyMarkdown source={source} /> : <MarkdownReply source={source} citations={citations} />}
    </div></SourceNavigation.Provider>;
  }
}
