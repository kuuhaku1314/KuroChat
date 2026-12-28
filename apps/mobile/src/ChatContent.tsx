import { safeSearchSuggestions, searchSuggestionLink, type Model } from "@kuroneko/protocol";
import { maxTextPartLength } from "@kuroneko/protocol/context-budget";
import type { Citation } from "@kuroneko/protocol/citations";
import {
  AlertCircle, ArrowDown, Calculator, CalendarDays,
  Clock, Compass, CornerDownRight, Ellipsis, FileText, Globe2, Lightbulb, Palette, PenLine, RotateCcw,
  Sparkles, Volume2,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { useTranscriptScroll } from "./use-transcript-scroll";
import { BrandMark } from "./BrandMark";
import { ArtifactCard } from "./ArtifactCard";
import { WebImageResults } from "./WebImageResults";
import { liveSearchHistoryNotice } from "./chat-model";
import type { Message } from "./chat-model";
import { replyParts } from "./reply-parts";
import { voiceInput } from "./voice-script";
import { canQuoteReply } from "./reply-quote";
import { failedToolResult } from "./tool-outcome";
import { citationSources, sourceSiteLabel } from "./citations";
import { canReadReply, formatClockTime, modelCapabilities, phaseMeta, timeGreeting } from "./copy";
import { DocumentBadge } from "./DocumentBadge";
import { DrawingPreview, MessageImage } from "./ImagePreview";
import type { ChatImage } from "./images";
import { CopyButton } from "./CopyButton";
import { MessageMarkdown } from "./MessageMarkdown";
import type { ReplyDetails } from "./message-details";
import { SourceMark } from "./SourceMark";
import type { Playback } from "./use-voice";
import { ActiveVoiceAction, ReplayVoice } from "./VoiceAudio";
import type { VoiceReceipt } from "./voice-cache";

export { BrandMark };

const suggestionTags = new Set(["style", "div", "span", "a", "p", "strong", "b", "br", "svg", "g", "path",
  "rect", "circle", "ellipse", "polygon", "polyline", "line", "title", "defs", "clipPath", "linearGradient", "stop"]);

function GoogleSearchSuggestions({ html }: { html: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = host.current;
    if (!box || !safeSearchSuggestions(html)) return;
    // Keep provider styling local. Parse in an inert template and move only
    // validated nodes, never reparsing the fragment as a browsing context.
    const template = document.createElement("template");
    template.innerHTML = html;
    const elements = template.content.querySelectorAll("*");
    if (elements.length > 512) return;
    for (const element of elements) {
      if (!suggestionTags.has(element.localName)) return;
      for (const attr of element.attributes) {
        if (/^(?:on|src|ping|is$|href$|xlink:|target$|download$|popover|slot$|part$)/i.test(attr.name) &&
            !(element instanceof HTMLAnchorElement && ["href", "target"].includes(attr.name))) return;
      }
      const css = element.localName === "style" ? element.textContent : element.getAttribute("style");
      if (css && /@import|:host|::slotted|url\s*\(|image-set\s*\(|\\/i.test(css)) return;
      if (element instanceof HTMLAnchorElement) {
        if (!searchSuggestionLink(element.getAttribute("href") ?? "")) return;
        element.target = "_blank";
        element.rel = "noopener noreferrer";
        element.referrerPolicy = "no-referrer";
      }
    }
    const root = box.shadowRoot ?? box.attachShadow({ mode: "open" });
    root.append(template.content);
    return () => { root.textContent = ""; };
  }, [html]);
  return <div ref={host} className="search-suggestions" role="group" aria-label="Google 搜索建议" />;
}

const phaseIcons = {
  think: Sparkles, search: Globe2, image: Palette, time: Clock, calc: Calculator, reply: PenLine, file: FileText,
};

function PhasePill({ phase }: { phase: string }) {
  const info = phaseMeta[phase] ?? { text: "正在连接助手…", icon: "think" as const };
  const Icon = phaseIcons[info.icon];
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

type OpenSources = (sources: Citation[]) => void;
type OpenDetails = (details: ReplyDetails, sourceId?: string) => void;

const ReplyContent = memo(function ReplyContent({ reply, token, openImage, openSources }: {
  openImage(image: ChatImage, generated?: boolean): void;
  reply: Message; token: string | null; openSources: OpenSources;
}) {
  const streaming = reply.status === "streaming";
  return <>
    {replyParts(reply).map(part => {
      switch (part.type) {
        case "text": return <MessageMarkdown key={"text-" + part.start} source={part.source}
          streaming={streaming && !reply.imagePreview && (!reply.image || part.start === reply.details?.imageAt)}
          citations={part.citations} openSources={openSources} />;
        case "image": return <MessageImage key={part.image.id} image={part.image} generated open={() => openImage(part.image, true)} />;
        case "preview": return <DrawingPreview key="preview" frame={part.frame} />;
        case "gallery": return <WebImageResults key="gallery" images={part.images} />;
        case "file": return <ArtifactCard key={part.artifact.id} artifact={part.artifact} token={token} />;
      }
    })}
    {!streaming && reply.image && reply.details?.followupIncomplete &&
      <small className="quiet image-followup-note" role="status">图片已保存，后续文字未完成。</small>}
    {!streaming && reply.searchSuggestionsHtml && <GoogleSearchSuggestions html={reply.searchSuggestionsHtml} />}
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

const ReplyInfoActions = memo(function ReplyInfoActions({ reply, openDetails, openSources }: {
  reply: Message; openDetails: OpenDetails; openSources: OpenSources;
}) {
  const { details, citations } = reply;
  const quotable = canQuoteReply(reply);
  const sources = citationSources(citations ?? []);
  const sites = [...new Set(sources.map(({ url, siteName }) => sourceSiteLabel(url, siteName)))].slice(0, 3);
  return <>
    {(details || quotable) && <button type="button" className="action-chip reply-more" aria-label="更多操作" title="消息详情"
      aria-haspopup="dialog" onClick={() => openDetails(details ?? {}, quotable ? reply.id : undefined)}>
      <Ellipsis size={18} strokeWidth={1.9} aria-hidden="true" />
    </button>}
    {sources.length > 0 && <button type="button" className="action-chip reply-sources" aria-label={`查看全部来源（${sources.length}）`}
      aria-haspopup="dialog" onClick={() => openSources(sources)}>
      <span className="source-marks" aria-hidden="true">
        {sites.map(site => <SourceMark key={site} className="source-mark" site={site} />)}
      </span>
      <span>来源</span>
    </button>}
  </>;
});

function PreviousTurn({ turn, token, openImage, openSources, openDetails, expanded }: {
  turn: NonNullable<Message["replacing"]>; token: string | null; expanded: boolean; openImage(image: ChatImage, generated?: boolean): void;
  openSources: OpenSources; openDetails(details: ReplyDetails): void;
}) {
  const { user, reply } = turn;
  return <details className="previous-turn" open={expanded}>
    <summary>查看原来的问答</summary>
    <p className="user-text">{user.text}</p>
    <ReplyContent reply={reply} token={token} openImage={openImage} openSources={openSources} />
    <div className="message-actions"><ReplyInfoActions reply={reply} openDetails={details => openDetails(details)} openSources={openSources} /></div>
  </details>;
}

export const ChatContent = memo(function ChatContent({
  messageTarget, selectedMessage, selectMessage,
  messages, conversationId, phase, busyId, ready, contextFull, hasHandoff, model, imageReady, searchReady, playback, stopPlayback,
  suggest, regenerate, editLastQuestion, stopReply, continueReply, openImage, openDetails, openSources, openModels, token, receipts, replay,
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
  hasHandoff?: boolean;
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
  openDetails: OpenDetails;
  openSources: OpenSources;
  openModels(): void;
}) {
  const { element, showJump, jump, update } = useTranscriptScroll(conversationId, messages[messages.length - 1], messageTarget);
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const longPress = useRef(false);
  useEffect(() => { setEdit(null); }, [conversationId, busyId]);
  useEffect(() => { setEdit(current => current?.id === selectedMessage ? current : null); }, [selectedMessage]);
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

  function selectFromContent(event: MouseEvent<HTMLElement>) {
    const range = window.getSelection();
    if (longPress.current || event.detail > 1 || (range && !range.isCollapsed)) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest("a, button, form, input, textarea, select, label, details, audio, .search-suggestions, [contenteditable=true], [role=button]")) return;
    const id = target.closest<HTMLElement>("[data-select-message]")?.dataset.selectMessage;
    selectMessage(id && id !== selectedMessage ? id : null);
  }

  return (
    <div className="transcript-shell">
      <section ref={element} className="transcript" aria-label="聊天消息" onScroll={update}
        onPointerDown={() => { longPress.current = false; }} onContextMenu={() => { longPress.current = true; }}
        onClick={selectFromContent}>
        {messages.length === 0 ? (
          <div className="welcome">
            <div className="welcome-hero">
              <BrandMark size="lg" />
              <h1>{hasHandoff ? "接着上次聊" : greeting.title}</h1>
              <p className="welcome-sub">{hasHandoff ? "摘要会随第一条消息发送" : greeting.subtitle}</p>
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
            {!hasHandoff && <div className="suggestions-grid">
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
            </div>}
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
                      {index === 0 && message.details?.handoff && <details className="sent-handoff">
                        <summary>对话摘要 · {message.details.handoff.title}</summary>
                        <div>{message.details.handoff.summary}</div>
                      </details>}
                      <div className="user-bubble" data-select-message={message.id}>
                        {image && <MessageImage image={image} open={() => openImage(image)} />}
                        {message.document && (
                          <span className="message-document"><DocumentBadge document={message.document} /></span>
                        )}
                        {editing ? <form className="edit-question" onSubmit={event => {
                          event.preventDefault();
                          if (edit.text.trim() && edit.text.trim() !== message.text) editLastQuestion(edit.text);
                        }}>
                          <label>编辑提问<textarea value={edit.text} rows={3} autoFocus maxLength={maxTextPartLength}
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
              const keptReply = message.status === "completed" && message.error;
              const showActions = last || selected;
              const canSelect = !streaming;
              const truncated = message.finishReason === "length" && message.status === "completed";
              const voiceReply = playback?.id === message.id ? playback : undefined;
              const cached = receipts.get(message.id);
              const receipt = cached?.conversationId === conversationId ? cached : undefined;
              const readable = showActions && !voiceReply && canReadReply(message);
              const showPhase = streaming && !message.cancelRequested && (message.image
                ? phase === "reviewing_image" && message.details?.imageAt === message.text.length
                : !message.text || ["searching", "image", "reading_web_images", "checking_time", "calculating", "processing_file", "saving_file"].includes(phase));

              return (
                <article className="reply" id={`message-${message.id}`} key={message.id} aria-label="KuroChat 回复">
                  <div className="reply-body" data-select-message={canSelect ? message.id : undefined}>
                    {message.replacing && <PreviousTurn turn={message.replacing} token={token} openImage={openImage} openSources={openSources}
                      openDetails={openDetails} expanded={!streaming} />}
                    <ReplyContent reply={message} token={token} openImage={openImage} openSources={openSources} />
                    {showPhase && <div className="reply-status" data-phase={phase}><PhasePill phase={phase} /></div>}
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
                      <div className="message-actions" hidden={!showActions && !voiceReply}>
                        {last && message.resumeRequestId && !message.cancelRequested && !busyId &&
                          <button className="action-chip" type="button" onClick={stopReply}>取消原请求</button>}
                        {showActions && message.text && <CopyButton variant="reply" text={message.text} reply={message} />}
                        {readable && message.voiceReply && (canSynthesizeVoice || receipt) && (
                          <button className="action-chip" type="button" onClick={() => readVoice(message)}>
                            <Volume2 size={15} strokeWidth={1.9} aria-hidden="true" /><span>朗读</span>
                          </button>
                        )}
                        {readable && !message.voiceReply && receipt && (
                          <ReplayVoice receipt={receipt} text={voiceInput(message).text} replay={replay} />
                        )}
                        {voiceReply && <ActiveVoiceAction playback={voiceReply} visible stop={stopPlayback} />}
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
                        {last && (incomplete || truncated) && !message.resumeRequestId && message.text && !message.imageGeneration && !failedToolResult(message) && (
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
                        {showActions && <ReplyInfoActions reply={message} openDetails={openDetails} openSources={openSources} />}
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
          onClick={jump}>
          <ArrowDown size={18} strokeWidth={2.1} />
        </button>
      )}
    </div>
  );
});
