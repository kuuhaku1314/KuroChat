import type { Model } from "@kuroneko/protocol";
import type { Citation } from "@kuroneko/protocol/citations";
import {
  AlertCircle, ArrowDown, ArrowUpRight, Calculator, CalendarDays, Check, ChevronDown, ChevronUp,
  Clock, Compass, Copy, CornerDownRight, Globe2, Lightbulb, Palette, PenLine, RotateCcw,
  Sparkles, VolumeX,
} from "lucide-react";
import { Children, Component, isValidElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import Markdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { BrandMark } from "./BrandMark";
import { ArtifactCard } from "./ArtifactCard";
import { ExternalLink } from "./ExternalLink";
import { WebImageResults } from "./WebImageResults";
import { liveSearchHistoryNotice } from "./chat-model";
import type { Message } from "./chat-model";
import { citationSources, remarkCitations } from "./citations";
import { modelCapabilities, phaseMeta, sourceDomain, timeGreeting } from "./copy";
import { DocumentBadge } from "./DocumentBadge";
import { MessageImage } from "./ImagePreview";
import type { ChatImage } from "./images";
import { storage } from "./storage";
import type { Playback } from "./use-voice";
import { VoiceAudio } from "./VoiceAudio";

export { BrandMark };

function GoogleSearchSuggestions({ html }: { html: string }) {
  const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  return <iframe
    className="search-suggestions"
    title="Google 搜索建议"
    sandbox="allow-popups allow-popups-to-escape-sandbox"
    referrerPolicy="no-referrer"
    srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">${html}`}
  />;
}

function CopyButton({ text, variant = "reply" }: { text: string; variant?: "reply" | "code" | "user" }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    clearTimeout(timer.current);
    try {
      await storage.copy(text);
      setState("copied");
    } catch {
      setState("error");
    }
    timer.current = setTimeout(() => setState("idle"), 2000);
  }

  const label = state === "copied"
    ? "已复制"
    : state === "error"
      ? "复制失败"
      : variant === "code"
        ? "复制代码"
        : "复制";

  if (variant === "code") {
    return (
      <button className={state === "copied" ? "code-copy copied" : "code-copy"} type="button"
        title={label} aria-label={label} onClick={() => void copy()}>
        {state === "copied" ? <Check size={14} strokeWidth={2.2} /> : <Copy size={14} strokeWidth={1.9} />}
        <span>{label}</span>
      </button>
    );
  }

  if (variant === "user") {
    return (
      <button className={state === "copied" ? "user-copy copied" : "user-copy"} type="button"
        title={label} aria-label={state === "copied" ? "已复制消息" : "复制这条消息"} onClick={() => void copy()}>
        {state === "copied" ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.9} />}
        <span>{state === "copied" ? "已复制" : "复制"}</span>
      </button>
    );
  }

  return (
    <button className={state === "copied" ? "action-chip copied" : "action-chip"} type="button"
      title={label} aria-label={state === "copied" ? "已复制回复" : "复制回复"} onClick={() => void copy()}>
      {state === "copied" ? <Check size={15} strokeWidth={2.2} /> : <Copy size={15} strokeWidth={1.9} />}
      <span>{label}</span>
    </button>
  );
}

function plainText(value: ReactNode): string {
  return Children.toArray(value).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return plainText(child.props.children);
    return "";
  }).join("");
}

function renderedMarkdown(source: string, citations: Citation[], sources: Citation[]) {
  return <Markdown skipHtml
    remarkPlugins={[remarkGfm, remarkMath, ...(citations.length ? [remarkCitations(source, citations, sources)] : [])]}
    rehypePlugins={[[rehypeKatex, { trust: false, maxExpand: 200, maxSize: 12 }]]}
    components={{
      a({ href, children, className, title }) {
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
    }}
  >{source}</Markdown>;
}

class MarkdownReply extends Component<{ source: string; citations: Citation[]; sources: Citation[] }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed
      ? <div className="live-text">{this.props.source}</div>
      : renderedMarkdown(this.props.source, this.props.citations, this.props.sources);
  }
}

function Sources({ sources }: { sources: Citation[] }) {
  const [expanded, setExpanded] = useState(sources.length <= 3);
  const visible = expanded ? sources : sources.slice(0, 3);

  return (
    <section className="sources" aria-label="参考来源">
      <div className="sources-head">
        <span className="sources-title">
          <Globe2 size={14} strokeWidth={2} aria-hidden="true" />
          参考来源
          <span className="sources-count">{sources.length}</span>
        </span>
        {sources.length > 3 && (
          <button type="button" className="sources-toggle" onClick={() => setExpanded((value) => !value)}>
            {expanded ? <>收起<ChevronUp size={14} /></> : <>展开全部<ChevronDown size={14} /></>}
          </button>
        )}
      </div>
      <ol>
        {visible.map(({ url, title }, index) => {
          const domain = sourceDomain(url);
          return (
            <li key={url}>
              <ExternalLink href={url} title={title}>
                <span className="source-number">{index + 1}</span>
                <span className="source-meta">
                  <span className="source-name">{title}</span>
                  {domain && <span className="source-domain">{domain}</span>}
                </span>
                <ArrowUpRight size={15} strokeWidth={1.9} aria-hidden="true" />
              </ExternalLink>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function PhasePill({ phase }: { phase: string }) {
  const info = phaseMeta[phase] ?? { text: "正在连接助手…", icon: "think" as const };
  const Icon = info.icon === "search"
    ? Globe2
    : info.icon === "image"
      ? Palette
      : info.icon === "time"
        ? Clock
        : info.icon === "calc"
          ? Calculator
          : info.icon === "reply"
            ? PenLine
            : Sparkles;
  return (
    <div className="phase-pill" role="status">
      <Icon size={14} strokeWidth={2} className="phase-icon" aria-hidden="true" />
      <span>{info.text}</span>
    </div>
  );
}

type PromptCard = {
  icon: typeof PenLine;
  tone: "emerald" | "amber" | "sky" | "plum";
  label: string;
  desc: string;
  prompt: string;
};

function welcomeCards(model: Model | undefined, searchReady: boolean): PromptCard[] {
  const cards: PromptCard[] = [
    {
      icon: PenLine,
      tone: "emerald",
      label: "帮我润色文字",
      desc: "邮件、通知或祝福语，礼貌又得体",
      prompt: "请帮我写一段自然得体的文字，主题是：",
    },
    searchReady
      ? {
        icon: Globe2,
        tone: "sky",
        label: "查查最新消息",
        desc: "联网检索实时资讯并附带来源",
        prompt: "帮我联网查一下最近关于",
      }
      : {
        icon: Compass,
        tone: "sky",
        label: "通俗讲个知识",
        desc: "用简单好懂的话把事情讲明白",
        prompt: "请用通俗易懂的语言给我讲讲：",
      },
    model?.chatImageGeneration
      ? {
        icon: Palette,
        tone: "plum",
        label: "画一张温馨插画",
        desc: "说出脑海里的画面，直接为你生成",
        prompt: "帮我画一张温暖治愈风格的插画：",
      }
      : {
        icon: Lightbulb,
        tone: "amber",
        label: "一起出出主意",
        desc: "送礼建议、旅行灵感或日常点子",
        prompt: "帮我出几个实用又有新意的点子，关于：",
      },
    {
      icon: CalendarDays,
      tone: "amber",
      label: "安排周末行程",
      desc: "按节奏规划轻松愉快的出行清单",
      prompt: "帮我安排一个轻松惬意的周末计划，地点在",
    },
  ];
  return cards;
}

export function ChatContent({
  messages, conversationId, phase, busyId, ready, contextFull, model, imageReady, searchReady, playback, stopPlayback,
  suggest, regenerate, continueReply, openImage, openModels, token,
}: {
  messages: Message[];
  conversationId: string | null;
  busyId: string | null;
  phase: string;
  ready: boolean;
  contextFull: boolean;
  model?: Model;
  token: string | null;
  imageReady: boolean;
  searchReady: boolean;
  playback: Playback | null;
  stopPlayback(): void;
  suggest(text: string): void;
  regenerate(prompt: string): void;
  continueReply(): void;
  openImage(image: ChatImage, generated?: boolean): void;
  openModels(): void;
}) {
  const element = useRef<HTMLElement>(null);
  const pinned = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const greeting = useMemo(() => timeGreeting(), [conversationId]);
  const cards = useMemo(() => welcomeCards(model, searchReady), [model, searchReady]);
  const capabilities = useMemo(() => (model ? modelCapabilities(model) : []), [model]);

  useLayoutEffect(() => { pinned.current = true; setShowJump(false); }, [conversationId]);
  useLayoutEffect(() => {
    const box = element.current;
    if (!box) return;
    if (messages.length === 0) box.scrollTop = 0;
    else if (pinned.current) box.scrollTop = box.scrollHeight;
  }, [messages]);

  function updatePin() {
    const box = element.current;
    if (!box || messages.length === 0) return;
    pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 96;
    setShowJump(!pinned.current);
  }

  return (
    <div className="transcript-shell">
      <section ref={element} className="transcript" aria-label="聊天消息" onScroll={updatePin}>
        {messages.length === 0 ? (
          <div className="welcome">
            <div className="welcome-hero">
              <BrandMark size="lg" />
              <h1>{greeting.title}</h1>
              <p className="welcome-sub">{greeting.subtitle}</p>
              {model && capabilities.length > 0 && (
                <button type="button" className="welcome-caps" onClick={openModels} aria-label={`当前助手 ${model.label}，点此切换`}>
                  <span className="welcome-caps-model">{model.label}</span>
                  <span className="welcome-caps-dot" aria-hidden="true">·</span>
                  <span className="welcome-caps-list">
                    {capabilities.slice(0, 4).map(({ label }) => label).join(" / ")}
                  </span>
                </button>
              )}
            </div>
            <div className="suggestions-grid">
              {cards.map(({ icon: Icon, tone, label, desc, prompt }) => (
                <button key={label} type="button" className="suggestion-card" onClick={() => suggest(prompt)}>
                  <span className={`suggestion-icon tone-${tone}`} aria-hidden="true">
                    <Icon size={17} strokeWidth={1.9} />
                  </span>
                  <span className="suggestion-text">
                    <strong>{label}</strong>
                    <span>{desc}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="thread">
            {messages.map((message, index) => {
              if (message.role === "user") {
                const { image } = message;
                return (
                  <div className="user-row" key={message.id}>
                    <div className="user-stack">
                      <div className="user-bubble">
                        {image && <MessageImage image={image} open={() => openImage(image)} />}
                        {message.document && (
                          <span className="message-document"><DocumentBadge document={message.document} /></span>
                        )}
                        {message.text && <div className="user-text">{message.text}</div>}
                      </div>
                      {message.text && <div className="user-meta"><CopyButton variant="user" text={message.text} /></div>}
                    </div>
                  </div>
                );
              }
              const last = index === messages.length - 1;
              const streaming = message.status === "streaming";
              const incomplete = message.status === "interrupted" || message.status === "failed" || message.status === "stopped";
              const state = message.error === liveSearchHistoryNotice ? "历史联网回复" : message.status === "interrupted"
                ? "回复已中断"
                : message.status === "stopped"
                  ? "已停止生成"
                  : "回复未能完成";
              const citations = message.citations ?? [];
              const sources = citationSources(citations);
              const { image } = message;
              const keptImage = message.status === "completed" && message.webImageEdit && image && message.error;
              const voiceReply = playback?.id === message.id ? playback : undefined;
              const showPhase = streaming && (!message.text || ["searching", "image", "reading_web_images", "checking_time", "calculating", "processing_file"].includes(phase));

              return (
                <article className="reply" key={message.id} aria-label="KuroChat 回复">
                  <div className="reply-body">
                    {showPhase && <div className="reply-status"><PhasePill phase={phase} /></div>}
                    {image && <MessageImage image={image} generated open={() => openImage(image, true)} />}
                    {message.text && (
                      <div className={streaming ? "markdown live-text" : "markdown"}>
                        {streaming ? (
                          <>
                            {message.text}
                            <span className="stream-caret" aria-hidden="true" />
                          </>
                        ) : (
                          <MarkdownReply source={message.text} citations={citations} sources={sources} />
                        )}
                      </div>
                    )}
                    {!streaming && sources.length > 0 && <Sources sources={sources} />}
                    {!streaming && message.webImages && <WebImageResults images={message.webImages} />}
                    {!streaming && message.artifacts?.map((artifact) => <ArtifactCard key={artifact.id} artifact={artifact} token={token} />)}
                    {!streaming && message.searchSuggestionsHtml && <GoogleSearchSuggestions html={message.searchSuggestionsHtml} />}
                    {(incomplete || keptImage) && (
                      <div className={`message-notice notice-${keptImage ? "interrupted" : message.status}`} role="status">
                        <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />
                        <div>
                          <strong>{keptImage ? "已保留上一张图片" : message.resumeRequestId ? "等待重连" : state}</strong>
                          {message.resumeRequestId ? <span>连接恢复后会自动补收这条回复。</span> : message.error && <span>{message.error}</span>}
                        </div>
                      </div>
                    )}
                    {!streaming && (
                      <div className="message-actions">
                        {message.text && <CopyButton variant="reply" text={message.text} />}
                        {voiceReply && (
                          <button
                            type="button"
                            className="action-chip active"
                            aria-label="停止朗读"
                            onClick={stopPlayback}
                          >
                            <VolumeX size={15} strokeWidth={1.9} />
                            <span>停止朗读</span>
                          </button>
                        )}
                        {last && !message.resumeRequestId && (
                          <button
                            className="action-chip"
                            type="button"
                            aria-label="重新生成"
                            disabled={!ready || Boolean(busyId) || (message.imageGeneration && !imageReady) ||
                              (contextFull && !(message.webImageEdit && model?.webImageEditRetry))}
                            onClick={() => regenerate(messages[index - 1]?.text ?? "")}
                          >
                            <RotateCcw size={14} strokeWidth={1.9} />
                            <span>重新生成</span>
                          </button>
                        )}
                        {last && incomplete && !message.resumeRequestId && message.text && !message.imageGeneration && (
                          <button
                            className="continue-button"
                            type="button"
                            disabled={!ready || contextFull || Boolean(busyId)}
                            onClick={continueReply}
                          >
                            <CornerDownRight size={14} strokeWidth={2} />
                            <span>接着写</span>
                          </button>
                        )}
                      </div>
                    )}
                    {voiceReply && <VoiceAudio playback={voiceReply} />}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
      {showJump && (
        <button className="jump-button" type="button" aria-label="回到底部"
          onClick={() => {
            pinned.current = true;
            element.current?.scrollTo({ top: element.current.scrollHeight, behavior: "smooth" });
          }}>
          <ArrowDown size={18} strokeWidth={2.1} />
        </button>
      )}
    </div>
  );
}
