import {
  AlertTriangle, Archive, Check, ChevronRight, Download, Ellipsis, FileText, Globe2, Lightbulb,
  LogOut, MessageSquare, Monitor, Moon, Pin, PinOff, Play, RotateCcw, Search, Settings, SlidersHorizontal,
  Smartphone, Sparkles, Square, SquarePen, Sun, Trash2, Upload, X, Zap,
} from "lucide-react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { AnswerDetail, DeviceUsage, Model, ReasoningEffort } from "@kuroneko/protocol";
import { deviceNameSchema, maxDeviceNameLength } from "@kuroneko/protocol";
import { maxCustomInstructionsLength } from "@kuroneko/protocol/context-budget";
import { openAIVoices, preferredVoice, speechProvider, transcriptionProvider, type Voice } from "@kuroneko/protocol/voice";
import { BrandMark } from "./BrandMark";
import { effectiveSearchMode, type Conversation, type Preferences } from "./chat-model";
import {
  effortMeta, formatTimeShort, formatUsageNumber, instructionPresets,
  modelCapabilities, modelDescription, voiceStyles,
} from "./copy";
import { ImagePreview, useImageSave } from "./ImagePreview";
import type { ChatImage } from "./images";
import { nativeFiles } from "./private-files";
import { storage } from "./storage";
import type { BackupExport, BackupImport, BackupPreview } from "./storage";
import { messageHitLimit } from "./history-search";
import type { MessageHit } from "./history-search";
import { errorText } from "./use-chat";
import type { Playback } from "./use-voice";
import { VoicePreviewAudio } from "./VoiceAudio";

export const PanelClosing = createContext(false);
export const panelExitMs = 160;

export function Panel({ title, subtitle, headerExtra, side = "sheet", handleOnly = false, close, children }: {
  title: string;
  subtitle?: string;
  headerExtra?: ReactNode;
  side?: "sheet" | "drawer";
  handleOnly?: boolean;
  close(): void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const closing = useContext(PanelClosing);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && !element.open) element.showModal();
    return () => { element?.close(); };
  }, []);
  return (
    <dialog ref={ref} className={`dialog ${side}${handleOnly ? " handle-only" : ""}${closing ? " closing" : ""}`} aria-label={title}
      onCancel={(event) => { event.preventDefault(); if (!closing) close(); }}
      onClick={(event) => { if (!closing && event.target === event.currentTarget) close(); }}>
      <div className="panel-content" inert={closing}>
        {side === "sheet" && (handleOnly ?
          <button type="button" className="sheet-handle-button" aria-label="关闭" onClick={close}>
            <span className="sheet-handle" aria-hidden="true" />
          </button> : <div className="sheet-handle" aria-hidden="true" />)}
        {!handleOnly && <div className="panel-header">
          <div className="panel-title-wrap">
            {headerExtra}
            <div>
              <h2>{title}</h2>
              {subtitle && <p className="panel-subtitle">{subtitle}</p>}
            </div>
          </div>
          <button type="button" className="icon-button close-button" aria-label="关闭" onClick={close}>
            <X size={20} strokeWidth={2} />
          </button>
        </div>}
        <div className="panel-body">{children}</div>
      </div>
    </dialog>
  );
}

function groupLabel(timestamp: number) {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "今天";
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  const weekAgo = new Date(today);
  weekAgo.setDate(today.getDate() - 7);
  if (date >= weekAgo) return "近 7 天";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "long",
    day: "numeric",
    ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  }).format(date);
}

export function HistoryPanel({ conversations, activeId, device, connected, select, close, settings, action }: {
  conversations: Conversation[];
  activeId: string | null;
  device?: string;
  connected: boolean;
  select(id: string | null, messageId?: string): void;
  close(): void;
  settings(): void;
  action(item: Conversation): void;
}) {
  const [filter, setFilter] = useState("");
  const [bodyResults, setBodyResults] = useState<{ query: string; hits: MessageHit[]; error?: string } | null>(null);
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const longPressed = useRef(false);

  function cancelPress() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }
  useEffect(() => cancelPress, []);

  const groups = new Map<string, Conversation[]>();
  const query = filter.trim();
  useEffect(() => {
    if (!query) { setBodyResults(null); return; }
    let current = true;
    const timer = setTimeout(() => {
      void storage.searchMessages(query).then(
        (hits) => { if (current) setBodyResults({ query, hits }); },
        () => { if (current) setBodyResults({ query, hits: [], error: "暂时无法搜索本机消息。" }); },
      );
    }, 180);
    return () => { current = false; clearTimeout(timer); };
  }, [query, conversations]);
  const results = bodyResults?.query === query ? bodyResults : null;
  const titles = new Map(conversations.map(({ id, title }) => [id, title]));
  const ordered = [...conversations].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
  const matches = query
    ? ordered.filter(({ title }) => title.toLowerCase().includes(query.toLowerCase())).slice(0, messageHitLimit)
    : ordered;

  for (const item of matches) {
    const label = item.pinnedAt ? "已置顶" : groupLabel(item.updatedAt);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)?.push(item);
  }

  return (
    <Panel title="KuroChat" subtitle={conversations.length ? `共 ${conversations.length} 段对话` : "私人 AI 聊天助手"}
      headerExtra={<BrandMark size="sm" />} side="drawer" close={close}>
      <div className="drawer-layout">
        <div className="drawer-tools">
          <button className="new-chat" type="button" onClick={() => select(null)}>
            <SquarePen size={18} strokeWidth={2} />
            <span>开启新对话</span>
          </button>
          <div className="history-search">
            <Search size={16} strokeWidth={2} aria-hidden="true" />
            <input type="search" aria-label="搜索聊天记录" placeholder="搜索标题或消息正文…" maxLength={120}
              value={filter} onChange={(event) => setFilter(event.target.value)} />
            {filter && (
              <button type="button" className="search-clear" aria-label="清空搜索" onClick={() => setFilter("")}>
                <X size={15} strokeWidth={2} />
              </button>
            )}
          </div>
        </div>

        <div className="history-list">
          {query && results === null && <p className="quiet" role="status">正在搜索消息…</p>}
          {results?.error && <p className="form-error" role="alert">{results.error}</p>}
          {matches.length === 0 && (!query || results && !results.error && !results.hits.length) ? (
            <div className="history-empty">
              <MessageSquare size={28} strokeWidth={1.6} aria-hidden="true" />
              <p>{query ? "没有找到相关对话" : "还没有聊天记录"}</p>
              {query ? (
                <button type="button" className="text-link-button" onClick={() => setFilter("")}>清空搜索条件</button>
              ) : (
                <span className="quiet">发送第一条消息后会自动保存在这里</span>
              )}
            </div>
          ) : (
            [...groups].map(([name, list]) => (
              <section key={name} className="history-group">
                <h3>{name}</h3>
                {list.map((item) => (
                  <div key={item.id} className={item.id === activeId ? "history-row selected" : "history-row"}>
                    <button
                      className="history-title"
                      type="button"
                      onClick={() => { if (!longPressed.current) select(item.id); longPressed.current = false; }}
                      onPointerDown={(event) => {
                        cancelPress();
                        longPressed.current = false;
                        if (!event.isPrimary || event.button !== 0) return;
                        const button = event.currentTarget;
                        press.current = {
                          x: event.clientX,
                          y: event.clientY,
                          timer: setTimeout(() => {
                            longPressed.current = true;
                            button.focus({ preventScroll: true });
                            action(item);
                          }, 480),
                        };
                      }}
                      onPointerMove={(event) => {
                        const point = press.current;
                        if (point && Math.hypot(event.clientX - point.x, event.clientY - point.y) > 10) cancelPress();
                      }}
                      onPointerUp={cancelPress}
                      onPointerCancel={cancelPress}
                      onContextMenu={(event) => event.preventDefault()}
                    >
                      {item.pinnedAt
                        ? <Pin size={16} strokeWidth={1.9} className="history-icon" aria-hidden="true" />
                        : <MessageSquare size={16} strokeWidth={1.9} className="history-icon" aria-hidden="true" />}
                      <span className="history-name">{item.title}</span>
                      <span className="history-time">{formatTimeShort(item.updatedAt)}</span>
                    </button>
                    <button type="button" className="icon-button history-action" aria-label={`管理对话 ${item.title}`}
                      onClick={(event) => {
                        event.currentTarget.focus({ preventScroll: true });
                        action(item);
                      }}>
                      <Ellipsis size={18} strokeWidth={2} />
                    </button>
                  </div>
                ))}
              </section>
            ))
          )}
          {results && results.hits.length > 0 && (
            <section className="history-group">
              <h3>消息正文{results.hits.length === messageHitLimit ? ` · 最近 ${messageHitLimit} 条` : ""}</h3>
              {results.hits.map((hit) => (
                <button type="button" className="history-hit" key={hit.messageId}
                  onClick={() => select(hit.conversationId, hit.messageId)}>
                  <span className="history-name">{titles.get(hit.conversationId)}</span>
                  <small>{hit.role === "user" ? "你" : "KuroChat"} · {hit.snippet}</small>
                </button>
              ))}
            </section>
          )}
        </div>

        <button type="button" className="drawer-footer" onClick={settings}>
          <span className="drawer-footer-left">
            <span className={connected ? "status-dot online" : "status-dot"} aria-hidden="true" />
            <span className="drawer-footer-meta">
              <strong>{device || "本机设置"}</strong>
              <small>外观、助手偏好与用量</small>
            </span>
          </span>
          <Settings size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>
    </Panel>
  );
}

function UsageMeter({ label, used, limit, format = "count", unit = "次" }: {
  label: string;
  used: number;
  limit: number;
  format?: "count" | "compact";
  unit?: string;
}) {
  const ratio = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const display = format === "compact"
    ? used < 10000 && limit >= 10000
      ? `已用 ${used.toLocaleString("zh-CN")} · 上限 ${formatUsageNumber(limit)}`
      : `${formatUsageNumber(used)} / ${formatUsageNumber(limit)}`
    : `${used} / ${limit} ${unit}`;
  return (
    <div className="usage-meter">
      <div className="usage-meter-head">
        <span>{label}</span>
        <span className="usage-meter-value">{display}</span>
      </div>
      <div className="usage-track" aria-hidden="true">
        <div className={ratio >= 85 ? "usage-fill warn" : "usage-fill"} style={{ width: `${Math.max(used > 0 ? 4 : 0, ratio)}%` }} />
      </div>
    </div>
  );
}

export function SettingsPanel({
  preferences, models, model, activeConversation, defaultModelKey, device, usage, usageError, busy, reasoningEffort,
  chooseReasoning, close, save, instructions, backup, checkUpdates, clear, disconnect, renameDevice, voicePreview,
}: {
  preferences: Preferences;
  models: Model[];
  model: Model | undefined;
  activeConversation: boolean;
  defaultModelKey?: string;
  device: string | undefined;
  usage: DeviceUsage | null;
  usageError: string;
  busy: boolean;
  reasoningEffort: ReasoningEffort;
  chooseReasoning(effort: ReasoningEffort): void;
  close(): void;
  save(prefs: Preferences): void;
  instructions(): void;
  backup?(): void;
  checkUpdates?(): void;
  clear(): void;
  disconnect(): void;
  renameDevice(): void;
  voicePreview: { play(voice: Voice): void; stop(): void; playback: Playback | null };
}) {
  const [previewError, setPreviewError] = useState("");
  const activeSearch = effectiveSearchMode(model, preferences.searchMode);
  const speech = model ? speechProvider(model) : models.map(speechProvider).find(provider => provider !== undefined);
  const hasVoice = models.some(item => transcriptionProvider(item) || speechProvider(item));
  const canAutoRead = model ? Boolean(transcriptionProvider(model) && speech)
    : models.some(item => transcriptionProvider(item) && speechProvider(item));

  return (
    <Panel title="设置" subtitle="外观和回答偏好保存在本机" close={close}>
      {checkUpdates && <button type="button" className="setting-nav-row update-setting" onClick={checkUpdates}>
        <span className="setting-nav-main">
          <span className="setting-icon-badge"><Download size={16} strokeWidth={2} /></span>
          <span className="setting-nav-text"><strong>检查更新</strong></span>
        </span>
        <span className="setting-nav-right"><ChevronRight size={16} /></span>
      </button>}
      <div className="settings-stack">
        {/* 1. 外观与阅读 */}
        <section className="settings-section">
          <h3 className="settings-section-title">外观与阅读</h3>
          <div className="settings-card">
            <div className="setting-block">
              <div className="setting-block-head">
                <span>界面主题</span>
              </div>
              <div className="segmented" role="radiogroup" aria-label="界面主题">
                {([
                  { value: "system", label: "跟随系统", icon: Monitor },
                  { value: "light", label: "浅色", icon: Sun },
                  { value: "dark", label: "深色", icon: Moon },
                ] as const).map(({ value, label, icon: Icon }) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={preferences.theme === value}
                    className={preferences.theme === value ? "seg-item active" : "seg-item"}
                    onClick={() => save({ ...preferences, theme: value })}
                  >
                    <Icon size={15} strokeWidth={2} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="setting-divider" />

            <div className="setting-block">
              <div className="setting-block-head">
                <span>文字大小</span>
                <span className="quiet">{preferences.font === "normal" ? "标准" : preferences.font === "large" ? "大号" : "特大"}</span>
              </div>
              <div className="segmented" role="radiogroup" aria-label="文字大小">
                {([
                  { value: "normal", label: "标准" },
                  { value: "large", label: "大号" },
                  { value: "extra", label: "特大" },
                ] as const).map(({ value, label }) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={preferences.font === value}
                    className={preferences.font === value ? "seg-item active" : "seg-item"}
                    onClick={() => save({ ...preferences, font: value })}
                  >
                    <span>{label}</span>
                  </button>
                ))}
              </div>
              <p className="font-preview">预览：聊天内容将按这个字号显示。</p>
            </div>
          </div>
        </section>

        {/* 2. 对话与助手 */}
        <section className="settings-section">
          <h3 className="settings-section-title">对话与助手</h3>
          <div className="settings-card">
            <button type="button" className="setting-nav-row" onClick={instructions}>
              <span className="setting-nav-main">
                <span className="setting-icon-badge"><SlidersHorizontal size={16} strokeWidth={2} /></span>
                <span className="setting-nav-text">
                  <strong>回答偏好</strong>
                  <small>调整回答详略、语气和自定义指令</small>
                </span>
              </span>
              <span className="setting-nav-right">
                <span className={preferences.answerDetail || preferences.customInstructions ? "pill-badge active" : "pill-badge"}>
                  {preferences.answerDetail ? detailLabels[preferences.answerDetail] : preferences.customInstructions ? "自定义" : "自动"}
                </span>
                <ChevronRight size={16} strokeWidth={2} />
              </span>
            </button>

            {defaultModelKey && models.length > 1 && (
              <>
                <div className="setting-divider" />
                <div className="setting-block">
                  <div className="setting-block-head">
                    <span>新对话默认助手</span>
                  </div>
                  <div className="option-chips">
                    {models.map((entry) => (
                      <button
                        key={entry.key}
                        type="button"
                        className={defaultModelKey === entry.key ? "choice-chip active" : "choice-chip"}
                        onClick={() => save({ ...preferences, defaultModelKey: entry.key })}
                      >
                        <span>{entry.label}</span>
                        {defaultModelKey === entry.key && <Check size={14} strokeWidth={2.3} />}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            {model && model.reasoningEfforts.length > 1 && (
              <>
                <div className="setting-divider" />
                <div className="setting-block">
                  <div className="setting-block-head">
                    <span>思考深度</span>
                    <span className="quiet">{activeConversation ? "当前对话" : "新对话默认"}</span>
                  </div>
                  <div className="option-chips">
                    {model.reasoningEfforts.map((effort) => (
                      <button
                        key={effort}
                        type="button"
                        disabled={busy}
                        className={reasoningEffort === effort ? "choice-chip active" : "choice-chip"}
                        onClick={() => chooseReasoning(effort)}
                      >
                        <span>{effortMeta[effort].label}</span>
                      </button>
                    ))}
                  </div>
                  <p className="setting-hint">{effortMeta[reasoningEffort].hint}</p>
                </div>
              </>
            )}

            {model && model.searchModes.length > 1 && (
              <>
                <div className="setting-divider" />
                <div className="setting-switch-row">
                  <div className="setting-nav-text">
                    <strong>联网搜索</strong>
                    <small>{activeSearch === "off" ? "已关闭，仅用模型自身知识回答" : "需要查实时资料或你要求上网查时自动联网"}</small>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={activeSearch !== "off"}
                    aria-label="联网搜索"
                    className={activeSearch !== "off" ? "switch on" : "switch"}
                    onClick={() => {
                      const next = activeSearch === "off" ? "auto" : "off";
                      save({ ...preferences, searchMode: next });
                    }}
                  >
                    <span className="switch-thumb" />
                  </button>
                </div>
              </>
            )}
          </div>
        </section>

        {/* 3. 语音与朗读 */}
        {speech && (
          <section className="settings-section">
            <h3 className="settings-section-title">语音与朗读</h3>
            <div className="settings-card">
              <div className="setting-block">
                <div className="setting-block-head">
                  <span>朗读风格</span>
                </div>
                <div className="voice-grid">
                  {openAIVoices.map((style) => {
                    const tone = preferredVoice(speech, style);
                    const label = voiceStyles[style];
                    const selected = preferences.voice === style;
                    const playing = voicePreview.playback?.previewVoice === tone;
                    return (
                      <div key={style} className={selected ? "voice-card active" : "voice-card"}>
                        <button type="button" className="voice-choice" aria-pressed={selected}
                          onClick={() => save({ ...preferences, voice: style })}>
                          {label}{selected && <Check size={14} aria-hidden="true" />}
                        </button>
                        <button type="button" className="preview-voice-btn" disabled={busy}
                          aria-label={playing ? `停止试听${label}` : `试听${label}`} onClick={() => {
                            setPreviewError("");
                            voicePreview.play(tone);
                          }}>
                          {playing ? <Square size={13} /> : <Play size={14} />}
                        </button>
                      </div>
                    );
                  })}
                </div>
                {voicePreview.playback && <VoicePreviewAudio playback={voicePreview.playback} stop={voicePreview.stop} onError={setPreviewError} />}
                {previewError && <p className="form-error" role="alert">{previewError}</p>}
              </div>

              {canAutoRead && (
                <>
                  <div className="setting-divider" />
                  <div className="setting-switch-row">
                    <div className="setting-nav-text">
                      <strong>语音提问后自动朗读</strong>
                      <small>用麦克风说话提问后，自动播报文字回复</small>
                    </div>
                    <button type="button" role="switch" aria-checked={preferences.voiceAutoplay === "voice"}
                      aria-label="语音提问后自动朗读" className={preferences.voiceAutoplay === "voice" ? "switch on" : "switch"}
                      onClick={() => save({ ...preferences, voiceAutoplay: preferences.voiceAutoplay === "voice" ? "off" : "voice" })}>
                      <span className="switch-thumb" />
                    </button>
                  </div>
                </>
              )}
            </div>
          </section>
        )}

        {/* 4. 设备与今日用量 */}
        <section className="settings-section">
          <h3 className="settings-section-title">设备与今日用量</h3>
          <div className="settings-card">
            {device && (
              <>
                <button type="button" className="setting-nav-row" aria-label="修改用户名" onClick={renameDevice}>
                  <span className="setting-nav-main">
                    <span className="setting-icon-badge"><Smartphone size={16} strokeWidth={1.9} aria-hidden="true" /></span>
                    <span className="setting-nav-text">
                      <strong>用户名</strong>
                      <small>{device}</small>
                    </span>
                  </span>
                  <span className="setting-nav-right">
                    <span>改名</span>
                    <ChevronRight size={16} strokeWidth={2} className="quiet" />
                  </span>
                </button>
                <div className="setting-divider" />
              </>
            )}
            <div className="setting-block usage-block">
              {usage ? (
                <>
                  <UsageMeter label="今日请求次数" used={usage.requestCount} limit={usage.dailyRequests} />
                  <UsageMeter label="今日已确认 Token" used={Math.max(0, usage.usedUnits - usage.pendingUnits)}
                    limit={usage.dailyUnits} format="compact" />
                  {(usage.inFlightUnits ?? 0) > 0 && <p className="setting-hint">生成中暂占 {usage.inFlightUnits!.toLocaleString("zh-CN")} Token。</p>}
                  {(usage.unconfirmedUnits ?? 0) > 0 && <p className="setting-hint">另有 {usage.unconfirmedUnits!.toLocaleString("zh-CN")} Token 暂占额度，上游未返回最终用量。</p>}
                  {usage.inFlightUnits === undefined && usage.pendingUnits > 0 && (
                    <p className="setting-hint">另有 {usage.pendingUnits.toLocaleString("zh-CN")} Token 暂占额度，实际用量待确认。</p>
                  )}
                  {models.some(({ chatImageGeneration }) => chatImageGeneration) && (
                    <UsageMeter label="今日画图次数" used={usage.imageRequestCount} limit={usage.dailyImages} />
                  )}
                  {hasVoice && typeof usage.voiceRequestCount === "number" && typeof usage.dailyVoice === "number" && (
                    <UsageMeter label="今日语音次数" used={usage.voiceRequestCount} limit={usage.dailyVoice} />
                  )}
                </>
              ) : (
                <p className="quiet usage-placeholder">{usageError ? "暂未获取到今日用量" : "正在查询今日用量…"}</p>
              )}
            </div>
          </div>
        </section>

        {/* 5. 数据与设备管理 */}
        <section className="settings-section">
          <h3 className="settings-section-title">数据与设备管理</h3>
          <div className="settings-card">
            {backup && (
              <>
                <button type="button" className="setting-nav-row" onClick={backup} disabled={busy}>
                  <span className="setting-nav-main">
                    <span className="setting-icon-badge"><Archive size={16} strokeWidth={2} /></span>
                    <span className="setting-nav-text">
                      <strong>聊天记录备份</strong>
                      <small>导出或恢复聊天、图片、文件与偏好</small>
                    </span>
                  </span>
                  <ChevronRight size={16} strokeWidth={2} className="quiet" />
                </button>
                <div className="setting-divider" />
              </>
            )}
            <button type="button" className="setting-nav-row danger-row" disabled={busy} onClick={clear}>
              <span className="setting-nav-main">
                <span className="setting-icon-badge danger"><Trash2 size={16} strokeWidth={2} /></span>
                <span className="setting-nav-text">
                  <strong>清空本机聊天记录</strong>
                  <small>删除这台设备上的全部对话与本地附件</small>
                </span>
              </span>
              <ChevronRight size={16} strokeWidth={2} />
            </button>
            <div className="setting-divider" />
            <button type="button" className="setting-nav-row" disabled={busy} onClick={disconnect}>
              <span className="setting-nav-main">
                <span className="setting-icon-badge"><LogOut size={16} strokeWidth={2} /></span>
                <span className="setting-nav-text">
                  <strong>解除本机配对</strong>
                  <small>退出当前连接，下次需重新输入配对码</small>
                </span>
              </span>
              <ChevronRight size={16} strokeWidth={2} className="quiet" />
            </button>
          </div>
        </section>
      </div>
    </Panel>
  );
}

function usePanelTask(close: () => void, onBusyChange?: (busy: boolean) => void) {
  const active = useRef(false);
  const mounted = useRef(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function run(task: () => Promise<void>, closeAfter = false) {
    if (active.current) return;
    active.current = true;
    setSaving(true);
    onBusyChange?.(true);
    setError("");
    try {
      await task();
      if (closeAfter && mounted.current) close();
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      active.current = false;
      onBusyChange?.(false);
      if (mounted.current) setSaving(false);
    }
  }
  return { saving, error, setError, run, dismiss: () => { if (!active.current) close(); } };
}

export function DeviceNamePanel({ value, close, save, onBusyChange }: {
  value: string;
  onBusyChange?(busy: boolean): void;
  close(): void;
  save(label: string): Promise<void>;
}) {
  const [name, setName] = useState(value);
  const { saving, error, setError, run, dismiss } = usePanelTask(close, onBusyChange);
  const parsed = deviceNameSchema.safeParse({ label: name });
  const canSave = parsed.success && parsed.data.label !== value;

  return (
    <Panel title="修改用户名" close={dismiss}>
      <form className="manage-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving || !parsed.success || !canSave) return;
        await run(() => save(parsed.data.label), true);
      }}>
        <label htmlFor="device-name" className="field-label">用户名</label>
        <input id="device-name" value={name} maxLength={maxDeviceNameLength * 2} disabled={saving}
          onChange={(event) => { setName(event.target.value); setError(""); }} autoComplete="nickname" enterKeyHint="done" />
        {!parsed.success && <small className="quiet">请输入 1 至 {maxDeviceNameLength} 个字符。</small>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="primary-button" type="submit" disabled={!canSave || saving}>
          {saving ? "保存中…" : "保存用户名"}
        </button>
      </form>
    </Panel>
  );
}

const detailLabels = { auto: "自动", brief: "简洁", detailed: "详细" } as const;

export function InstructionsPanel({ value, detail, close, save, onBusyChange }: {
  value: string;
  onBusyChange?(busy: boolean): void;
  detail?: AnswerDetail;
  close(): void;
  save(text: string, detail?: AnswerDetail): Promise<void>;
}) {
  const [text, setText] = useState(value);
  const [answerDetail, setAnswerDetail] = useState(detail);
  const { saving, error, setError, run, dismiss } = usePanelTask(close, onBusyChange);
  const changed = text.trim() !== value || answerDetail !== detail;

  function toggleStyle(line: string) {
    const lines = text.split("\n");
    const next = lines.includes(line)
      ? lines.filter(item => item !== line).join("\n")
      : [text, line].filter(Boolean).join("\n");
    if (next.length > maxCustomInstructionsLength) {
      setError("加入这条风格后会超过字数上限，请先缩短自定义指令。");
      return;
    }
    setError("");
    setText(next);
  }

  return (
    <Panel title="回答偏好" subtitle="仅对新对话生效" close={dismiss}>
      <form className="instructions-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving || !changed) return;
        await run(() => save(text.trim(), answerDetail), true);
      }}>
        <div className="preset-block">
          <span className="field-label">回答详略</span>
          <div className="answer-detail" role="group" aria-label="回答详略">
            {([undefined, "brief", "detailed"] as const).map((option) => (
              <button key={option ?? "auto"} type="button" disabled={saving}
                aria-pressed={answerDetail === option} onClick={() => setAnswerDetail(option)}>
                {detailLabels[option ?? "auto"]}
              </button>
            ))}
          </div>
        </div>
        <div className="preset-block">
          <span className="field-label">语气与风格</span>
          <div className="preset-chips">
            {instructionPresets.map((preset) => (
              <button key={preset.title} type="button" className="preset-chip" disabled={saving}
                aria-pressed={text.split("\n").includes(preset.text)} onClick={() => toggleStyle(preset.text)}>
                <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
                <span>{preset.title}</span>
              </button>
            ))}
          </div>
        </div>

        <label htmlFor="custom-instructions" className="field-label">你希望助手怎么回答？</label>
        <textarea id="custom-instructions" rows={5} value={text}
          maxLength={maxCustomInstructionsLength} disabled={saving}
          onChange={(event) => { setText(event.target.value); setError(""); }}
          placeholder="例如，遇到专业术语时，用生活里的例子解释一下。" />
        <div className="textarea-footer">
          <span className="quiet">{text.trim().length} / {maxCustomInstructionsLength} 字</span>
          {(text || answerDetail) && (
            <button type="button" className="text-link-button" disabled={saving}
              onClick={() => { setText(""); setAnswerDetail(undefined); setError(""); }}>
              <RotateCcw size={13} strokeWidth={2} />恢复默认
            </button>
          )}
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="submit" className="primary-button" disabled={saving || !changed}>
          {saving ? "正在保存…" : "保存偏好"}
        </button>
      </form>
    </Panel>
  );
}

export function BackupPanel({ close, setBusy, save, restore }: {
  close(): void;
  setBusy(value: boolean): void;
  save(textOnly: boolean): Promise<BackupExport>;
  restore?(previewId: string): Promise<BackupImport>;
}) {
  type Operation = "export" | "text" | "preview" | "import";
  const [operation, setOperation] = useState<Operation | null>(null);
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const staged = useRef<string | null>(null);
  const running = useRef(false);
  const mounted = useRef(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  function discardPreview() {
    if (staged.current) void storage.discardImport(staged.current).catch(() => undefined);
    staged.current = null;
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; discardPreview(); };
  }, []);

  async function run(kind: Operation) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setOperation(kind);
    setNotice("");
    setError("");
    try {
      if (kind === "export" || kind === "text") {
        const result = await save(kind === "text");
        if (!("cancelled" in result)) setNotice(`备份已保存，共打包 ${result.conversations} 段对话。`);
      } else if (kind === "preview") {
        const result = await storage.previewBackup();
        if (!("cancelled" in result)) {
          staged.current = result.previewId;
          if (mounted.current) setPreview(result);
          else discardPreview();
        }
      } else if (preview && restore) {
        const result = await restore(preview.previewId);
        const skipped = result.skipped ? `已跳过本机已有的 ${result.skipped} 段对话。` : "";
        const instructions = result.instructionsRestored ? "同时已恢复回答偏好。" : "";
        setNotice(`已导入 ${result.conversations} 段对话、${result.messages} 条消息。${skipped}${instructions}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "备份操作未完成，请稍后重试。");
    } finally {
      if (kind === "import") { discardPreview(); setPreview(null); }
      running.current = false;
      setOperation(null);
      setBusy(false);
    }
  }

  return (
    <Panel title="聊天记录备份" subtitle="备份文件未加密，请保存在私密位置" close={() => { if (!running.current) close(); }}>
      <div className="backup-cards">
        {!preview && <div className="backup-card">
          <div className="backup-card-head">
            <Download size={18} strokeWidth={2} />
            <strong>导出到本地备份</strong>
          </div>
          <p className="quiet">备份聊天记录、图片、上传的文档和回答偏好。需要保留助手导出的文件时，请先在聊天中点文件卡片保存。</p>
          <button type="button" className="primary-button" disabled={operation !== null}
            onClick={() => void run("export")}>
            <Download size={16} strokeWidth={2} />
            <span>{operation === "export" ? "正在打包导出…" : "导出备份文件"}</span>
          </button>
          <button type="button" className="secondary-button" disabled={operation !== null}
            onClick={() => void run("text")}>{operation === "text" ? "正在导出文字…" : "仅导出文字"}</button>
          <p className="quiet">仅文字备份会保留对话正文和回答偏好，适合附件缺失或只需保存文字时使用。</p>
        </div>}

        {restore && <div className="backup-card">
          <div className="backup-card-head">
            <Upload size={18} strokeWidth={2} />
            <strong>从备份文件恢复</strong>
          </div>
          {preview ? <>
            <p role="status">将新增 {preview.conversations} 段对话、{preview.messages} 条消息，跳过 {preview.skipped} 段已有对话。</p>
            <p className="quiet">本机的回答偏好为空时，将从备份恢复。</p>
            <button type="button" className="primary-button" disabled={operation !== null}
              onClick={() => void run("import")}>{operation === "import" ? "正在导入…" : "确认导入"}</button>
            <button type="button" className="secondary-button" disabled={operation !== null}
              onClick={() => { discardPreview(); setPreview(null); }}>取消</button>
          </> : <>
          <p className="quiet">选择备份文件，预览将新增和跳过的对话数量。</p>
          <button type="button" className="secondary-button" disabled={operation !== null}
            onClick={() => void run("preview")}>
            <Upload size={16} strokeWidth={2} />
            <span>{operation === "preview" ? "正在读取预览…" : "选择备份文件"}</span>
          </button>
          </>}
        </div>}

        {notice && <p className="form-success" role="status"><Check size={16} strokeWidth={2.2} /><span>{notice}</span></p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </Panel>
  );
}

export function ModelPanel({ models, current, defaultKey, choose, close }: {
  models: Model[];
  current: string | undefined;
  defaultKey?: string;
  choose(key: string): void;
  close(): void;
}) {
  return (
    <Panel title="选择聊天助手" subtitle="新对话发送前可自由切换" close={close}>
      <div className="model-cards">
        {models.map((entry) => {
          const selected = entry.key === current;
          const caps = modelCapabilities(entry);
          return (
            <button key={entry.key} type="button" className={selected ? "model-card selected" : "model-card"}
              onClick={() => choose(entry.key)}>
              <div className="model-card-head">
                <div className="model-card-title">
                  <strong>{entry.label}</strong>
                  {entry.key === defaultKey && <span className="pill-badge">默认</span>}
                </div>
                <span className={selected ? "model-check checked" : "model-check"} aria-hidden="true">
                  {selected && <Check size={14} strokeWidth={2.6} />}
                </span>
              </div>
              <p className="model-card-desc">{modelDescription(entry)}</p>
              {caps.length > 0 && (
                <div className="cap-tags">
                  {caps.map(({ id, label }) => <span key={id} className="cap-tag">{label}</span>)}
                </div>
              )}
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

export function ConversationInfoPanel({ model, reasoningEffort, busy, chooseReasoning, startNewChat, summarize, close }: {
  model: Model;
  reasoningEffort: ReasoningEffort;
  busy: boolean;
  chooseReasoning(effort: ReasoningEffort): void;
  startNewChat(): void;
  summarize?(): void;
  close(): void;
}) {
  const caps = modelCapabilities(model);
  return (
    <Panel title={model.label} subtitle="当前对话所使用的助手" close={close}>
      <div className="info-sheet">
        <p className="info-desc">{modelDescription(model)}</p>
        {caps.length > 0 && (
          <div className="cap-tags">
            {caps.map(({ id, label }) => <span key={id} className="cap-tag">{label}</span>)}
          </div>
        )}
        {model.reasoningEfforts.length > 1 && (
          <div className="info-section">
            <div className="setting-block-head">
              <span>当前对话思考深度</span>
            </div>
            <div className="option-chips">
              {model.reasoningEfforts.map((effort) => (
                <button
                  key={effort}
                  type="button"
                  disabled={busy}
                  className={reasoningEffort === effort ? "choice-chip active" : "choice-chip"}
                  onClick={() => chooseReasoning(effort)}
                >
                  <span>{effortMeta[effort].label}</span>
                </button>
              ))}
            </div>
            <p className="setting-hint">{effortMeta[reasoningEffort].hint}</p>
          </div>
        )}
        <div className="info-note">
          <Globe2 size={15} strokeWidth={2} aria-hidden="true" />
          <span>为保证上下文连贯，已开始的对话会固定使用同一位助手。如需切换，可直接开启新对话。</span>
        </div>
        <button type="button" className="primary-button" onClick={startNewChat}>
          <SquarePen size={16} strokeWidth={2} />
          <span>开启新对话并切换助手</span>
        </button>
          {summarize && <button type="button" className="secondary-button" onClick={summarize}>
            <FileText size={16} /><span>带摘要开启新对话</span>
          </button>}
      </div>
    </Panel>
  );
}

export function ReasoningPanel({ efforts, current, activeConversation, busy, choose, close }: {
  efforts: ReasoningEffort[];
  current: ReasoningEffort;
  activeConversation: boolean;
  busy: boolean;
  choose(effort: ReasoningEffort): void;
  close(): void;
}) {
  return (
    <Panel title="思考深度" subtitle={activeConversation ? "调整当前对话接下来的回答深度" : "设置新对话的思考深度"} close={close}>
      <div className="model-cards">
        {efforts.map((effort) => {
          const meta = effortMeta[effort];
          const selected = effort === current;
          return (
            <button key={effort} type="button" disabled={busy}
              className={selected ? "model-card selected" : "model-card"}
              onClick={() => { choose(effort); close(); }}>
              <div className="model-card-head">
                <div className="model-card-title">
                  {effort === "default"
                    ? <Zap size={16} strokeWidth={1.9} className="effort-icon" aria-hidden="true" />
                    : <Lightbulb size={16} strokeWidth={1.9} className="effort-icon" aria-hidden="true" />}
                  <strong>{meta.label}</strong>
                </div>
                <span className={selected ? "model-check checked" : "model-check"} aria-hidden="true">
                  {selected && <Check size={14} strokeWidth={2.6} />}
                </span>
              </div>
              <p className="model-card-desc">{meta.hint}</p>
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

export function ManagePanel({ item, busy, close, rename, togglePin, remove }: {
  item: Conversation;
  busy: boolean;
  close(): void;
  rename(title: string): Promise<void>;
  togglePin(): Promise<void>;
  remove(): void;
}) {
  const [title, setTitle] = useState(item.title);
  const { saving, error, run, dismiss } = usePanelTask(close);
  const locked = busy || saving;

  return (
    <Panel title="管理对话" close={dismiss}>
      <form className="manage-form" onSubmit={(event) => {
        event.preventDefault();
        if (!locked && title.trim() && title.trim() !== item.title) void run(() => rename(title.trim()));
      }}>
        <label htmlFor="rename-input" className="field-label">对话标题</label>
        <input id="rename-input" value={title} maxLength={80} disabled={locked}
          onChange={(event) => setTitle(event.target.value)} placeholder="给这段对话起个好记的名字" />
        {error && <p role="alert">{error}</p>}
        <button className="primary-button" type="submit" disabled={locked || !title.trim() || title.trim() === item.title}>
          保存标题
        </button>
        <div className="setting-divider" />
        <button className="secondary-button" type="button" disabled={locked} onClick={() => void run(togglePin)}>
          {item.pinnedAt ? <PinOff size={16} /> : <Pin size={16} />}
          <span>{item.pinnedAt ? "取消置顶" : "置顶这条对话"}</span>
        </button>
        <button className="danger-outline-button" type="button" disabled={locked} onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          remove();
        }}>
          <Trash2 size={16} strokeWidth={2} />
          <span>删除这条对话</span>
        </button>
      </form>
    </Panel>
  );
}

export function ConfirmPanel({ title, description, cancelLabel = "取消", confirmLabel = "确认", close, confirm }: {
  title: string;
  description: string;
  cancelLabel?: string;
  confirmLabel?: string;
  close(): void;
  confirm(): Promise<void>;
}) {
  const { saving, error, run, dismiss } = usePanelTask(close);
  return (
    <Panel title={title} close={dismiss}>
      <div className="confirm-body">
        <div className="confirm-badge" aria-hidden="true">
          <AlertTriangle size={22} strokeWidth={2} />
        </div>
        <p className="confirm-description">{description}</p>
      </div>
      <div className="confirm-actions">
        <button className="secondary-button" type="button" disabled={saving} onClick={dismiss}>{cancelLabel}</button>
        <button className="danger-button" type="button" disabled={saving} onClick={() => void run(confirm)}>{confirmLabel}</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </Panel>
  );
}

export function ImageLightbox({ image, jpeg, generated = false, close, edit, ask }: {
  image: ChatImage;
  jpeg?: Blob;
  generated?: boolean;
  close(): void;
  edit?(): void;
  ask?(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const closing = useContext(PanelClosing);
  const { download, saving, notice, error } = useImageSave(image, generated);

  useLayoutEffect(() => {
    const element = ref.current;
    if (element && !element.open) element.showModal();
    return () => { element?.close(); };
  }, []);

  return (
    <dialog ref={ref} className={closing ? "dialog lightbox closing" : "dialog lightbox"} aria-label={`查看图片 ${image.name}`}
      onCancel={(event) => { event.preventDefault(); if (!closing) close(); }}
      onClick={(event) => { if (!closing && event.target === event.currentTarget) close(); }}>
      <div className="lightbox-inner" inert={closing}>
        <div className="lightbox-bar">
          <span className="lightbox-name">{image.name}</span>
          <div className="lightbox-actions">
            {!jpeg && (
              <button type="button" className="lightbox-btn" onClick={() => void download()} aria-label="保存图片" disabled={saving}>
                {notice ? <Check size={17} strokeWidth={2.2} /> : <Download size={17} strokeWidth={2} />}
                <span role="status">{saving ? "正在保存…" : notice || "保存"}</span>
              </button>
            )}
            <button type="button" className="lightbox-btn icon-only" onClick={close} aria-label="关闭大图">
              <X size={20} strokeWidth={2} />
            </button>
          </div>
        </div>
        {error && <p className="lightbox-error" role="alert">{error}</p>}
        <div className="lightbox-stage" onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
          <ImagePreview image={image} jpeg={jpeg} onLongPress={jpeg ? undefined : download} />
        </div>
        {(ask || edit) && <div className="lightbox-draft-actions">
          {ask && <button type="button" className="lightbox-btn" onClick={ask} disabled={saving}>
            <MessageSquare size={17} strokeWidth={2} /><span>用这张图提问</span>
          </button>}
          {edit && <button type="button" className="lightbox-btn" onClick={edit} disabled={saving}>
            <SquarePen size={17} strokeWidth={2} /><span>继续编辑</span>
          </button>}
        </div>}
      </div>
    </dialog>
  );
}
