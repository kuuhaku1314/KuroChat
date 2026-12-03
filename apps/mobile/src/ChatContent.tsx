import type { Model } from "@kuroneko/protocol";
import type { Citation } from "@kuroneko/protocol/citations";
import {
  AlertCircle, ArrowDown, ArrowUpRight, Calculator, CalendarDays, Check, ChevronDown, ChevronUp,
  Clock, Compass, Copy, CornerDownRight, Ellipsis, Globe2, Lightbulb, Palette, PenLine, RotateCcw,
  Sparkles, Volume2,
} from "lucide-react";
import { Children, Component, isValidElement, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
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
import { formatClockTime, modelCapabilities, phaseMeta, sourceDomain, timeGreeting } from "./copy";
import { DocumentBadge } from "./DocumentBadge";
import { MessageImage } from "./ImagePreview";
import type { ChatImage } from "./images";
import { storage } from "./storage";
import type { Playback } from "./use-voice";
import { ActiveVoiceAction, ReplayVoice } from "./VoiceAudio";
import type { VoiceReceipt } from "./voice-cache";
import type { ReplyDetails } from "./message-details";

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

const ReplyContent = memo(function ReplyContent({ reply, token }: { reply: Message; token: string | null }) {
  const citations = reply.citations ?? [];
  const sources = citationSources(citations);
  return <>
    {reply.text && <div className="markdown"><MarkdownReply source={reply.text} citations={citations} sources={sources} /></div>}
    {reply.webImages && <WebImageResults images={reply.webImages} />}
    {reply.artifacts?.map(artifact => <ArtifactCard key={artifact.id} artifact={artifact} token={token} />)}
    {reply.searchSuggestionsHtml && <GoogleSearchSuggestions html={reply.searchSuggestionsHtml} />}
    {sources.length > 0 && <Sources sources={sources} />}
  </>;
});

function MessageTime({ createdAt }: { createdAt: number }) {
  const label = formatClockTime(createdAt);
  return label ? <time className="message-time" dateTime={new Date(createdAt).toISOString()}
    aria-label={`消息时间 ${label}`}>{label}</time> : null;
}

function MessageActionToggle({ question = false, selected, visible = false, timeOnly = false, toggle }: {
  question?: boolean; selected: boolean; visible?: boolean; timeOnly?: boolean; toggle(): void;
}) {
  const label = `${selected ? "收起" : "显示"}${question ? "提问" : "回复"}${timeOnly ? "时间" : "操作"}`;
  return <button type="button" className={visible ? "action-chip reply-more" : "message-action-toggle"}
    aria-label={label} aria-expanded={selected} onClick={toggle}>
    <Ellipsis size={16} aria-hidden="true" />{!visible && label}
  </button>;
}

function PreviousTurn({ turn, token, openImage, expanded }: {
  turn: NonNullable<Message["replacing"]>; token: string | null; expanded: boolean; openImage(image: ChatImage, generated?: boolean): void;
}) {
  const { user, reply } = turn;
  const { image } = reply;
  return <details className="previous-turn" open={expanded}>
    <summary>查看原来的问答</summary>
    <p className="user-text">{user.text}</p>
    {image && <MessageImage image={image} generated open={() => openImage(image, true)} />}
    <ReplyContent reply={reply} token={token} />
  </details>;
}

export function ChatContent({
  messageTarget, selectedMessage, selectMessage,
  messages, conversationId, phase, busyId, ready, contextFull, model, imageReady, searchReady, playback, stopPlayback,
  suggest, regenerate, editLastQuestion, stopReply, continueReply, openImage, openDetails, openModels, token, receipts, replay,
  canSynthesizeVoice, readVoice,
}: {
  messages: Message[];
  conversationId: string | null;
  messageTarget: { conversationId: string; messageId: string } | null;
  selectedMessage: string | null;
  selectMessage(id: string | null): void;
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
  receipts: Map<string, VoiceReceipt>;
  replay(receipt: VoiceReceipt, text: string): void;
  canSynthesizeVoice: boolean;
  readVoice(message: Message): void;
  suggest(text: string): void;
  regenerate(prompt: string): void;
  editLastQuestion(text: string): void;
  stopReply(): void;
  continueReply(): void;
  openImage(image: ChatImage, generated?: boolean): void;
  openDetails(details: ReplyDetails): void;
  openModels(): void;
}) {
  const element = useRef<HTMLElement>(null);
  const pinned = useRef(true);
  const lastJump = useRef<typeof messageTarget>(null);
  const [showJump, setShowJump] = useState(false);
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const longPress = useRef(false);
  useEffect(() => { setEdit(null); }, [conversationId, busyId]);
  useEffect(() => {
    if (!selectedMessage) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
      if (event.target instanceof HTMLTextAreaElement) setEdit(null);
      selectMessage(null);
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [selectedMessage, selectMessage]);

  const greeting = useMemo(() => timeGreeting(), [conversationId]);
  const cards = useMemo(() => welcomeCards(model, searchReady), [model, searchReady]);
  const capabilities = useMemo(() => (model ? modelCapabilities(model) : []), [model]);

  useLayoutEffect(() => { pinned.current = true; setShowJump(false); }, [conversationId]);
  useLayoutEffect(() => {
    const box = element.current;
    if (!box) return;
    if (messageTarget && messageTarget.conversationId === conversationId && lastJump.current !== messageTarget) {
      const row = document.getElementById(`message-${messageTarget.messageId}`);
      if (row && box.contains(row)) {
        lastJump.current = messageTarget;
        pinned.current = false;
        row.scrollIntoView({ block: "start", behavior: "instant" });
        row.classList.add("search-target");
        updatePin();
        return;
      }
    }
    if (messages.length === 0) box.scrollTop = 0;
    else if (pinned.current) box.scrollTop = box.scrollHeight;
  }, [messages, messageTarget, conversationId]);

  function updatePin() {
    const box = element.current;
    if (!box || messages.length === 0) return;
    pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 96;
    setShowJump(!pinned.current);
  }

  function selectFromContent(event: MouseEvent<HTMLElement>) {
    const range = window.getSelection();
    if (longPress.current || event.detail > 1 || (range && !range.isCollapsed)) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest("a, button, form, input, textarea, select, label, details, audio, iframe, [contenteditable=true], [role=button]")) return;
    const id = target.closest<HTMLElement>("[data-select-message]")?.dataset.selectMessage;
    selectMessage(id && id !== selectedMessage ? id : null);
  }

  return (
    <div className="transcript-shell">
      <section ref={element} className="transcript" aria-label="聊天消息" onScroll={updatePin}
        onPointerDown={() => { longPress.current = false; }} onContextMenu={() => { longPress.current = true; }}
        onClick={selectFromContent}>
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
              const selected = selectedMessage === message.id;
              const toggle = () => selectMessage(selected ? null : message.id);
              if (message.role === "user") {
                const { image } = message;
                const editing = selected && edit?.id === message.id;
                return (
                  <div className="user-row" id={`message-${message.id}`} key={message.id}>
                    <div className="user-stack">
                      <div className="user-bubble" data-select-message={message.id}>
                        {image && <MessageImage image={image} open={() => openImage(image)} />}
                        {message.document && (
                          <span className="message-document"><DocumentBadge document={message.document} /></span>
                        )}
                        {editing ? <form className="edit-question" onSubmit={event => {
                          event.preventDefault();
                          if (edit.text.trim() && edit.text.trim() !== message.text) editLastQuestion(edit.text);
                        }}>
                          <label>编辑提问<textarea value={edit.text} rows={3}
                            onChange={event => setEdit({ id: message.id, text: event.target.value })} /></label>
                          <div><button type="button" className="action-chip" onClick={() => setEdit(null)}>取消</button>
                            <button type="submit" className="continue-button"
                              disabled={!ready || !!busyId || !edit.text.trim() || edit.text.trim() === message.text}>重新发送</button></div>
                        </form> : message.text && <div className="user-text">{message.text}</div>}
                      </div>
                      {!editing && <MessageActionToggle question selected={selected} visible={!message.text && !selected} toggle={toggle} />}
                      {selected && !editing && <div className="user-meta">
                        {message.text && <CopyButton variant="user" text={message.text} />}
                        {index === messages.length - 2 && !busyId && !messages[index + 1]?.resumeRequestId && ready &&
                          <button type="button" className="user-copy" aria-label="编辑最后一条提问"
                            onClick={() => setEdit({ id: message.id, text: message.text })}><PenLine size={13} />编辑</button>}
                        <MessageTime createdAt={message.createdAt} />
                      </div>}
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
              const { image } = message;
              const keptReply = message.status === "completed" && message.error;
              const details = message.details;
              const showActions = last || selected;
              const canSelect = !streaming;
              const truncated = message.finishReason === "length" && message.status === "completed";
              const voiceReply = playback?.id === message.id ? playback : undefined;
              const cached = receipts.get(message.id);
              const receipt = cached?.conversationId === conversationId ? cached : undefined;
              const readable = showActions && !voiceReply && message.status === "completed" &&
                !message.imageGeneration && Boolean(message.text.trim());
              const showPhase = streaming && !message.cancelRequested && (!message.text || ["searching", "image", "reading_web_images", "checking_time", "calculating", "processing_file"].includes(phase));

              return (
                <article className="reply" id={`message-${message.id}`} key={message.id} aria-label="KuroChat 回复">
                  <div className="reply-body" data-select-message={canSelect ? message.id : undefined}>
                    {message.replacing && <PreviousTurn turn={message.replacing} token={token} openImage={openImage} expanded={!streaming} />}
                    {showPhase && <div className="reply-status"><PhasePill phase={phase} /></div>}
                    {image && <MessageImage image={image} generated open={() => openImage(image, true)} />}
                    {streaming ? message.text && (
                      <div className="markdown live-text">{message.text}<span className="stream-caret" aria-hidden="true" /></div>
                    ) : <ReplyContent reply={message} token={token} />}
                    {(incomplete || keptReply || message.cancelRequested) && (
                      <div className={`message-notice notice-${keptReply || message.cancelRequested ? "interrupted" : message.status}`} role="status">
                        <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />
                        <div>
                          <strong>{message.cancelRequested ? "正在确认取消" : keptReply ? "已保留原回复" : message.resumeRequestId ? "等待重连" : state}</strong>
                          {message.cancelRequested ? <span>连网后会核对这次请求的最终状态。</span> : message.resumeRequestId ? <span>连接恢复后会自动补收这条回复。</span> : message.error && <span>{message.error}</span>}
                        </div>
                      </div>
                    )}
                    {truncated && <div className="message-notice notice-interrupted" role="status">
                      <AlertCircle size={16} aria-hidden="true" />
                      <div><strong>已达本轮输出上限</strong>{last && contextFull && <span>会话上下文已满，请新建对话继续。</span>}</div>
                    </div>}
                    {canSelect && <MessageActionToggle selected={selected} timeOnly={last} toggle={toggle}
                      visible={!last && !message.text && !selected} />}
                    {!streaming && (
                      <div className="message-actions" hidden={!showActions}>
                        {last && message.resumeRequestId && !message.cancelRequested && !busyId &&
                          <button className="action-chip" type="button" onClick={stopReply}>取消原请求</button>}
                        {showActions && message.text && <CopyButton variant="reply" text={message.text} />}
                        {readable && message.voiceReply && (canSynthesizeVoice || receipt) && (
                          <button className="action-chip" type="button" onClick={() => readVoice(message)}>
                            <Volume2 size={15} strokeWidth={1.9} aria-hidden="true" /><span>朗读</span>
                          </button>
                        )}
                        {readable && !message.voiceReply && receipt && (
                          <ReplayVoice receipt={receipt} text={message.text} replay={replay} />
                        )}
                        {voiceReply && <ActiveVoiceAction playback={voiceReply} visible={showActions} stop={stopPlayback} />}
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
                        {last && (incomplete || truncated) && !message.resumeRequestId && message.text && !message.imageGeneration && (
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
                        {showActions && details && <button type="button" className="action-chip reply-more" aria-label="更多操作"
                          title="消息详情" aria-haspopup="dialog" onClick={() => openDetails(details)}>
                          <Ellipsis size={18} strokeWidth={1.9} aria-hidden="true" />
                        </button>}
                        {selected && <MessageTime createdAt={message.createdAt} />}
                      </div>
                    )}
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
