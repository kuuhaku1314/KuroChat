import { App as NativeApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import {
  AlertCircle, ArrowUp, ChevronDown, ClipboardPaste, Globe2,
  Lightbulb, LoaderCircle, Mic, Plus, Settings, ShieldCheck, Square, SquarePen, WifiOff, X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ClipboardEvent, DragEvent, FormEvent, ReactNode } from "react";
import type { DeviceUsage } from "@kuroneko/protocol";
import type { Citation } from "@kuroneko/protocol/citations";
import { preferredVoice, speechProvider, transcriptionProvider, voiceMaxSeconds } from "@kuroneko/protocol/voice";
import { fetchUsage } from "./api";
import { BrandMark } from "./BrandMark";
import type { Conversation, Message } from "./chat-model";
import { composerCapacity, composerBudget, attachmentPrompt, wasCompletedReply } from "./chat-model";
import { HandoffChip, HandoffPanel } from "./HandoffPanel";
import type { Handoff } from "./handoff";
import { maxTextPartLength } from "@kuroneko/protocol/context-budget";
import { draftKey, type Draft, type SubmittedDraft } from "./drafts";
import { ChatContent } from "./ChatContent";
import { ReplyDetailsPanel, SourcesPanel } from "./ReplyDetails";
import type { ReplyDetails } from "./message-details";
import { quoteDraft, quoteSource } from "./reply-quote";
import { canReadReply, effortMeta, formatDuration } from "./copy";
import { DocumentBadge } from "./DocumentBadge";
import { documentMime, prepareDocument } from "./documents";
import type { PreparedDocument } from "./documents";
import { ImagePreview } from "./ImagePreview";
import { IncomingShare, sharedFile, type SharedItem } from "./IncomingShare";
import { imageFiles, prepareImage } from "./images";
import type { ChatImage, PreparedImage } from "./images";
import {
  BackupPanel, ConfirmPanel, ConversationInfoPanel, DeviceNamePanel, HistoryPanel, ImageLightbox,
  InstructionsPanel, ManagePanel, ModelPanel, Panel, PanelClosing, panelExitMs, ReasoningPanel, SettingsPanel,
} from "./Panels";
import { drafts, storage } from "./storage";
import { errorText, useChat } from "./use-chat";
import { useAppUpdate } from "./use-app-update";
import { useVoice, voicePreviewId } from "./use-voice";
import { voiceInput } from "./voice-script";
import { forgetVoiceReply } from "./voice-cache";
import { hasDeliveredImage } from "./reply-parts";

type Overlay =
  | "history"
  | "models"
  | "info"
  | "handoff"
  | "edit-handoff"
  | "reasoning"
  | "settings"
  | "device-name"
  | "instructions"
  | "backup"
  | "rescue"
  | "manage"
  | "delete"
  | "clear"
  | "disconnect"
  | "update"
  | "reply-details"
  | "reply-sources"
  | "image";


function includesOverlay(current: Overlay | null, panel: Overlay) {
  if (current === panel) return true;
  if (current === "device-name") return panel === "settings";
  if (current === "delete") return panel === "history" || panel === "manage";
  return current === "manage" && panel === "history";
}

function watchNetwork(refresh: () => void) {
  window.addEventListener("online", refresh);
  window.addEventListener("offline", refresh);
  return () => {
    window.removeEventListener("online", refresh);
    window.removeEventListener("offline", refresh);
  };
}

// Transcript actions use the latest draft and voice state, without changing
// every child callback as the user types or the recording clock advances.
function useTranscriptAction<Args extends unknown[]>(action: (...args: Args) => void) {
  const current = useRef(action);
  useLayoutEffect(() => { current.current = action; });
  return useCallback((...args: Args) => current.current(...args), []);
}

function Pairing({ pair, exportLocal }: { pair(code: string): Promise<void>; exportLocal?: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pasted, setPasted] = useState(false);
  const pasteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pasteTimer.current), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = code.trim();
    if (!cleaned || busy) return;
    setBusy(true);
    setError("");
    try {
      await pair(cleaned);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function pasteCode() {
    setError("");
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        setCode(text.trim().slice(0, 64));
        setPasted(true);
        clearTimeout(pasteTimer.current);
        pasteTimer.current = setTimeout(() => setPasted(false), 1800);
      } else {
        setError("剪贴板里还没有配对码，请先复制后再粘贴。");
      }
    } catch {
      setError("无法自动读取剪贴板，请长按输入框手动粘贴。");
    }
  }

  return (
    <main className="pair-screen">
      <div className="pair-card">
        <div className="pair-hero">
          <div className="pair-halo">
            <BrandMark size="lg" />
          </div>
          <h1>欢迎使用 KuroChat</h1>
          <p className="pair-lead">私人 AI 聊天助手。输入一次配对码即可开始聊天，无需账号密码。</p>
        </div>

        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="pair-code">一次性设备配对码</label>
          <div className="pair-input-wrap">
            <input
              id="pair-code"
              type="text"
              value={code}
              maxLength={64}
              onChange={(event) => {
                setCode(event.target.value);
                if (error) setError("");
              }}
              placeholder="例如 knp_…"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="go"
            />
            {typeof navigator !== "undefined" && Boolean(navigator.clipboard?.readText) && (
              <button type="button" className="paste-button" onClick={() => void pasteCode()} disabled={busy}>
                <ClipboardPaste size={15} strokeWidth={2} aria-hidden="true" />
                <span>{pasted ? "已粘贴" : "粘贴"}</span>
              </button>
            )}
          </div>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="primary-button pair-submit" type="submit" disabled={!code.trim() || busy}>
            {busy && <LoaderCircle size={17} className="spin" aria-hidden="true" />}
            <span>{busy ? "正在验证配对…" : "连接这台设备"}</span>
          </button>
        </form>

        {exportLocal && <button type="button" className="secondary-button" onClick={exportLocal}>导出本机聊天记录</button>}
        <div className="pair-footnote">
          <ShieldCheck size={15} strokeWidth={2} aria-hidden="true" />
          <span>配对码 24 小时内有效。聊天记录保存在本机，回复在服务端暂存 7 天以便断线补收。提问和附件会发送给模型服务处理。</span>
        </div>
      </div>
    </main>
  );
}

export default function App() {
  const chat = useChat();
  const updates = useAppUpdate();
  const online = useSyncExternalStore(watchNetwork, () => navigator.onLine);
  const [{ overlay, exiting, instances }, updateOverlay] = useState<{
    overlay: Overlay | null; exiting: Overlay | null; instances: Partial<Record<Overlay, number>>;
  }>({
    overlay: null, exiting: null, instances: {},
  });
  const setOverlay = useCallback((next: Overlay | null) => {
    const animate = !document.hidden && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    updateOverlay((previous) => {
      const current = previous.overlay;
      if (current === next) return previous;
      const instances = next && !includesOverlay(current, next)
        ? { ...previous.instances, [next]: (previous.instances[next] ?? 0) + 1 }
        : previous.instances;
      return { overlay: next, exiting: animate && current && !includesOverlay(next, current) ? current : null, instances };
    });
  }, []);
  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => updateOverlay((current) =>
      current.exiting === exiting ? { ...current, exiting: null } : current), panelExitMs);
    return () => clearTimeout(timer);
  }, [exiting]);

  function renderPanel(name: Overlay, children: ReactNode) {
    const active = includesOverlay(overlay, name);
    if (!active && !includesOverlay(exiting, name)) return null;
    return <PanelClosing key={name + (instances[name] ?? 0)} value={!active}>{children}</PanelClosing>;
  }

  const [managed, setManaged] = useState<Conversation | null>(null);
  const [selectedMessage, setSelectedMessage] = useState<string | null>(null);
  const selectionRef = useRef<string | null>(null);
  selectionRef.current = selectedMessage;
  useEffect(() => { setSelectedMessage(null); }, [chat.activeId]);
  const [replyDetails, setReplyDetails] = useState<{ details: ReplyDetails; sourceId?: string; conversationId: string | null } | null>(null);
  const [replySources, setReplySources] = useState<Citation[] | null>(null);
  const openSources = useCallback((sources: Citation[]) => {
    setReplySources(sources);
    setOverlay("reply-sources");
  }, [setOverlay]);
  const openDetails = useCallback((details: ReplyDetails, sourceId?: string) => {
    setReplyDetails({ details, sourceId, conversationId: chat.activeId });
    setOverlay("reply-details");
  }, [chat.activeId, setOverlay]);
  const { slotKey, draftSlot } = chat;
  const draft = draftSlot.draft;
  const setDraft = (value: Draft | ((previous: Draft) => Draft)) => { void drafts.set(slotKey, value); };
  const [attachmentDraft, setAttachmentDraft] = useState<PreparedImage | PreparedDocument | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [viewImage, setViewImage] = useState<{ image: ChatImage; jpeg?: Blob; generated?: boolean } | null>(null);
  const openImage = useCallback((image: ChatImage, generated?: boolean) => {
    setViewImage({ image, generated });
    setOverlay("image");
  }, [setOverlay]);
  const [actionError, setActionError] = useState("");
  const [usage, setUsage] = useState<DeviceUsage | null>(null);
  const [usageError, setUsageError] = useState("");
  const [recordSeconds, setRecordSeconds] = useState(0);

  const voice = useVoice(chat.token, chat.activeId, chat.model, (text) => {
    setDraft((previous) => ({
      ...previous,
      text: [previous.text.trimEnd(), text].filter(Boolean).join("\n"),
      fromVoice: true,
    }));
  }, setActionError);

  const previewActive = voice.playback?.id === voicePreviewId;
  // A process may stop after the SQLite replacement commits but before
  // IndexedDB finishes deleting the old recording. Reconcile on reopen.
  useEffect(() => {
    if (!chat.activeId || chat.busyId || chat.loadingHistory || !voice.receipts.size) return;
    for (const message of chat.messages) {
      const cached = voice.receipts.get(message.id);
      if (cached?.conversationId === chat.activeId && !message.replacing && hasDeliveredImage(message)) {
        void forgetVoiceReply(message.id, cached).catch(() => undefined);
      }
    }
  }, [chat.activeId, chat.busyId, chat.loadingHistory, chat.messages, voice.receipts]);

  const stopSpeech = voice.stopSpeech;
  const input = useRef<HTMLTextAreaElement>(null);
  const focusQuote = useRef<Draft | null>(null);
  const focusAttachment = useRef<PreparedImage | PreparedDocument | null>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const draftRevision = useRef(0);
  const currentDraft = useRef({ attachmentDraft, slotKey });
  currentDraft.current = { attachmentDraft, slotKey };
  const voicePreferences = useRef(chat.preferences);
  voicePreferences.current = chat.preferences;
  const overlayRef = useRef(overlay);
  overlayRef.current = overlay;
  const backupRunning = useRef(false);
  const actionRunning = useRef(false);
  const formRunning = useRef(false);
  const setFormBusy = useCallback((busy: boolean) => { formRunning.current = busy; }, []);
  const [messageTarget, setMessageTarget] = useState<{ conversationId: string; messageId: string } | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = chat.preferences.theme;
    document.documentElement.dataset.font = chat.preferences.font;

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const syncThemeColor = () => {
      const dark = chat.preferences.theme === "dark" || (chat.preferences.theme === "system" && media.matches);
      const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (meta) meta.content = dark ? "#212121" : "#ffffff";
    };
    syncThemeColor();
    media.addEventListener?.("change", syncThemeColor);
    return () => media.removeEventListener?.("change", syncThemeColor);
  }, [chat.preferences.font, chat.preferences.theme]);

  useEffect(() => {
    if (previewActive && overlay !== "settings") stopSpeech();
  }, [overlay, previewActive, stopSpeech]);

  useEffect(() => {
    if (voice.capture !== "recording") {
      setRecordSeconds(0);
      return;
    }
    setRecordSeconds(0);
    const started = Date.now();
    const timer = setInterval(() => {
      setRecordSeconds(Math.min(voiceMaxSeconds, Math.floor((Date.now() - started) / 1000)));
    }, 250);
    return () => clearInterval(timer);
  }, [voice.capture]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const listener = NativeApp.addListener("backButton", () => {
      if (backupRunning.current || actionRunning.current || formRunning.current) return;
      if (overlayRef.current === "instructions" || overlayRef.current === "backup" ||
          overlayRef.current === "update" || overlayRef.current === "device-name") setOverlay("settings");
      else if (overlayRef.current === "delete") setOverlay("manage");
      else if (overlayRef.current === "manage") setOverlay("history");
      else if (overlayRef.current === "clear" || overlayRef.current === "disconnect") setOverlay("settings");
      else if (overlayRef.current) setOverlay(null);
      else if (document.activeElement instanceof HTMLElement && document.activeElement.matches("textarea, input")) {
        document.activeElement.blur();
      } else if (selectionRef.current) setSelectedMessage(null);
      else void NativeApp.minimizeApp();
    });
    return () => { void listener.then((handle) => handle.remove()); };
  }, [setOverlay]);

  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const resize = () => {
      field.style.height = "auto";
      field.style.height = `${Math.min(156, field.scrollHeight)}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [draft.text, chat.token, chat.ready, chat.preferences.font, updates.starting, updates.release]);

  async function act(action: () => Promise<unknown>, next: Overlay | null = null) {
    if (actionRunning.current) return;
    actionRunning.current = true;
    setActionError("");
    try {
      await action();
      if (overlayRef.current === overlay) setOverlay(next);
    } catch (error) {
      setActionError(errorText(error));
      if (overlayRef.current === overlay) setOverlay(null);
    } finally { actionRunning.current = false; }
  }

  function resetComposerMedia() {
    voice.cancelRecording();
    voice.stopSpeech();
    ++draftRevision.current;
    focusAttachment.current = null;
    setAttachmentDraft(null);
    setPreparing(false);
  }

  function select(id: string | null, messageId?: string) {
    setMessageTarget(id && messageId ? { conversationId: id, messageId } : null);
    resetComposerMedia();
    act(() => chat.select(id));
  }

  async function prepareForModel(file: File) {
    const mime = documentMime(file.name, file.type);
    if (mime && !chat.model?.files) throw new Error("当前助手暂不支持读取文件，可以切换到支持文件的助手。");
    if (!mime && !chat.model?.vision) throw new Error("当前助手暂不支持图片，请选择 PDF、TXT、CSV 或 Markdown 文件。");
    return mime ? prepareDocument(file, mime) : prepareImage(file);
  }

  async function receiveShare(item: SharedItem) {
    const revision = draftRevision.current;
    setPreparing(true);
    try {
      const file = await sharedFile(item);
      const attachment = file ? await prepareForModel(file) : undefined;
      const current = currentDraft.current;
      if (revision !== draftRevision.current || slotKey !== current.slotKey) throw new Error("对话已切换，请重新加入草稿。");
      if (attachment && current.attachmentDraft) throw new Error("请先发送或移除草稿中的附件。");
      if (item.text) await drafts.addSharedText(slotKey, item.id, item.text);
      if (attachment && (revision !== draftRevision.current || slotKey !== currentDraft.current.slotKey)) {
        throw new Error("对话已切换，附件仍在分享列表中。");
      }
      if (attachment) setAttachmentDraft(attachment);
    } finally {
      if (revision === draftRevision.current) setPreparing(false);
    }
  }

  async function chooseAttachment(file: File) {
    const revision = draftRevision.current;
    setPreparing(true);
    setActionError("");
    try {
      const attachment = await prepareForModel(file);
      if (draftRevision.current === revision) {
        setAttachmentDraft(attachment);
        return attachment;
      }
    } catch (error) {
      if (draftRevision.current === revision) setActionError(errorText(error));
    } finally {
      if (draftRevision.current === revision) setPreparing(false);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = event.clipboardData?.files;
    if (canSend && accepts && files && files.length > 0) {
      const file = files[0];
      if (file.type.startsWith("image/") || documentMime(file.name, file.type)) {
        event.preventDefault();
        void chooseAttachment(file);
        return;
      }
    }
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    const pasted = event.clipboardData.getData("text/plain");
    if (value.length - (selectionEnd - selectionStart) + pasted.length > messageLengthLimit) {
      event.preventDefault();
      setActionError("粘贴后会超过单条消息上限，请分段粘贴或改用文件发送。");
    }
  }

  async function selectImageForDraft(image: ChatImage, generated?: boolean, edit = false) {
    const revision = draftRevision.current;
    setOverlay(null);
    if (attachmentDraft) { setActionError("请先发送或移除草稿中的附件，再选择这张图片。"); return; }
    setPreparing(true);
    try {
      const blob = await imageFiles.exportBlob(image, !generated);
      if (revision !== draftRevision.current) return;
      const attachment = await chooseAttachment(new File([blob], image.name, { type: blob.type }));
      if (!attachment || revision !== draftRevision.current) return;
      focusAttachment.current = attachment;
      if (edit && !drafts.get(slotKey).draft.text.trim()) {
        setDraft(previous => previous.text.trim() ? previous : { ...previous, fromVoice: false, text: "请修改这张图片，" });
      }
    } catch {
      if (revision === draftRevision.current) {
        setPreparing(false);
        setActionError("找不到这张图片，请重新选择。");
      }
    }
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (!canSend || !accepts) return;
    if (event.dataTransfer.types.includes("Files")) {
      event.preventDefault();
      if (!dragging) setDragging(true);
    }
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    setDragging(false);
    if (!canSend || !accepts) return;
    const file = event.dataTransfer.files?.[0];
    if (file) {
      event.preventDefault();
      void chooseAttachment(file);
    }
  }

  function showSettings() {
    voice.cancelRecording();
    voice.stopSpeech();
    setActionError("");
    setUsage(null);
    setUsageError("");
    setOverlay("settings");
    if (chat.token) void fetchUsage(chat.token).then(setUsage).catch(() => setUsageError("暂不可用"));
  }

  async function sendMessage(text: string, regenerate = false, attachment?: PreparedImage | PreparedDocument, fromVoice = false, continueIncomplete = false,
    submission?: SubmittedDraft) {
    voice.stopSpeech();
    const sent = await chat.send(text, regenerate, attachment, continueIncomplete, submission);
    const provider = speechProvider(chat.model);
    if (!fromVoice || !sent || !sent.reply?.voiceReply || !canReadReply(sent.reply) || !provider || document.hidden ||
        overlayRef.current) return sent;
    if (voicePreferences.current.voiceAutoplay === "voice") {
      const speech = voiceInput(sent.reply);
      void voice.play(sent.conversationId, sent.reply.id, speech.text, preferredVoice(provider, voicePreferences.current.voice),
        true, { citations: speech.citations });
    }
    return sent;
  }

  function readVoice(message: Message) {
    if (!chat.activeId || !message.voiceReply || !canReadReply(message)) return;
    const saved = voice.receipts.get(message.id);
    const provider = speechProvider(chat.model);
    const speech = voiceInput(message);
    if (saved?.conversationId === chat.activeId) void voice.replay(saved, speech.text);
    else if (provider) void voice.play(chat.activeId, message.id, speech.text, preferredVoice(provider, voicePreferences.current.voice),
      Boolean(chat.token), { citations: speech.citations });
  }

  function submit() {
    if (!canSend || !hasDraft || budget?.blocked) return;
    const value = draft;
    const attachment = attachmentDraft;
    const revision = draftRevision.current;
    setActionError("");
    void sendMessage(value.text, false, attachment ?? undefined, value.fromVoice, false, { key: slotKey, value, accepted(id) {
      const sameView = draftRevision.current === revision;
      void drafts.accepted(slotKey, value, sameView ? draftKey(id) : slotKey);
      if (sameView) setAttachmentDraft(current => current === attachment ? null : current);
    } });
  }

  function suggest(text: string) {
    setDraft({ text, fromVoice: false, handoff: draft.handoff, handoffModelKey: draft.handoffModelKey });
    requestAnimationFrame(() => {
      const field = input.current;
      if (field) {
        field.focus();
        field.setSelectionRange(text.length, text.length);
      }
    });
  }

  const uploading = chat.phase === "uploading";
  const activeRun = chat.busyId !== null && (chat.busyId === chat.activeId || (chat.activeId === null && uploading));
  const draftImage = attachmentDraft && "image" in attachmentDraft ? attachmentDraft : null;
  const draftDocument = attachmentDraft && "document" in attachmentDraft ? attachmentDraft.document : null;
  const conversation = chat.conversations.find(item => item.id === chat.activeId);
  const instructions = conversation?.customInstructions ?? chat.preferences.customInstructions;
  const handoff = !chat.activeId ? draft.handoff : undefined;
  const capacity = useMemo(() => chat.model && !chat.busyId && !chat.loadingHistory
    ? composerCapacity(chat.messages, chat.model, { image: draftImage?.image, document: draftDocument ?? undefined,
      customInstructions: instructions, handoff })
    : undefined, [chat.model, chat.messages, chat.busyId, chat.loadingHistory, draftImage, draftDocument, instructions, handoff]);
  const budget = capacity && composerBudget(capacity, attachmentPrompt(draft.text, Boolean(draftImage), Boolean(draftDocument)));
  const messageLengthLimit = capacity?.maxLength ?? maxTextPartLength;
  const incompatible = Boolean((draftImage && !chat.model?.vision) || (draftDocument && !chat.model?.files));
  const speechLoading = Boolean(voice.playback && !voice.playback.url);
  const awaitingReply = Boolean(chat.messages[chat.messages.length - 1]?.resumeRequestId);
  const canSend = Boolean(draftSlot.ready && chat.config && chat.model && !chat.busyId && !chat.loadingHistory && !chat.contextFull &&
    !preparing && !incompatible && !voice.capture && !speechLoading && !awaitingReply);
  const canSummarize = Boolean(conversation && chat.model?.summary && draftSlot.ready && !chat.loadingHistory && !chat.busyId &&
    !preparing && !voice.capture && !awaitingReply && chat.messages.some(wasCompletedReply));
  const openHandoff = () => { voice.stopSpeech(); setOverlay("handoff"); };
  async function continueWithSummary(value: Handoff) {
    if (!conversation || !canSummarize || drafts.get(slotKey).draft !== draft) throw new Error("原对话已变更，请重新打开。");
    await drafts.stageHandoff(value, conversation.modelKey, draft);
    if (overlayRef.current !== "handoff" || currentDraft.current.slotKey !== slotKey) return;
    setMessageTarget(null);
    setActionError("");
    resetComposerMedia();
    await chat.select(null);
    setOverlay(null);
  }
  async function editHandoff(value: Handoff) {
    if (drafts.get(slotKey).draft !== draft) throw new Error("草稿已变更，请重新打开。");
    await drafts.set(slotKey, { ...draft, handoff: value });
    if (drafts.get(slotKey).problem) throw new Error("本机草稿保存失败，请先复制摘要。");
    setOverlay(null);
  }
  const source = (overlay === "reply-details" || exiting === "reply-details") && canSend && !draftSlot.problem &&
    chat.activeId && replyDetails?.sourceId && replyDetails.conversationId === chat.activeId
    ? chat.messages.find(item => item.id === replyDetails.sourceId) : undefined;
  const excerpt = useMemo(() => source ? quoteSource(source) : "", [source]);
  const quoted = excerpt ? quoteDraft(excerpt, draft, capacity?.available ?? 0) : undefined;
  function quoteReply() {
    if (!quoted || overlay !== "reply-details" || drafts.get(slotKey).draft !== draft) return;
    focusQuote.current = quoted;
    setDraft(quoted);
    setActionError("");
    setOverlay(null);
  }
  useEffect(() => {
    // A closing modal keeps the composer inert until the exit animation finishes.
    if ((!focusQuote.current && !focusAttachment.current) || exiting) return;
    const expected = focusQuote.current ? draft === focusQuote.current : attachmentDraft === focusAttachment.current;
    focusQuote.current = null;
    focusAttachment.current = null;
    const field = input.current;
    if (overlay || !expected || !field || field.disabled) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    field.scrollTop = field.scrollHeight;
  }, [overlay, exiting, draft, attachmentDraft]);
  const canRecord = !chat.busyId && !chat.loadingHistory && !chat.contextFull && !preparing && !speechLoading && !awaitingReply;
  const hasDraft = Boolean(draft.text.trim() || attachmentDraft);
  const accepts = [
    chat.model?.vision ? "image/jpeg,image/png,image/webp" : "",
    chat.model?.files ? "application/pdf,text/plain,text/csv,application/csv,text/markdown,.pdf,.txt,.csv,.md,.markdown" : "",
  ].filter(Boolean).join(",");
  const searchOptions = chat.model?.searchModes ?? ["off"];
  const searchEnabled = chat.searchMode !== "off";
  const hasReasoningChoices = Boolean(chat.model && chat.model.reasoningEfforts.length > 1);
  const close = () => {
    if (voice.playback?.id === voicePreviewId) voice.stopSpeech();
    setOverlay(null);
  };
  const unavailableModel = Boolean(chat.config && chat.activeId && !chat.model && !chat.loadingHistory);
  const needsHandoffModel = Boolean(chat.config && handoff && !chat.model);
  const error = actionError || (unavailableModel ? "此对话绑定的模型暂不可用，可以开启新对话继续。" :
    chat.contextFull ? canSummarize ? "对话已满，可带着摘要继续聊。" : "这段对话已满，请开启新对话。" : chat.notice);
  const composerPlaceholder = chat.contextFull
    ? "这段对话已满，请开启新对话继续"
    : "询问 KuroChat";

  const transcript = {
    suggest: useTranscriptAction(suggest),
    openModels: useTranscriptAction(() => { if (chat.config && !chat.busyId && !voice.capture) setOverlay("models"); }),
    regenerate: useTranscriptAction((prompt: string) => void sendMessage(prompt, true)),
    stopReply: useTranscriptAction(chat.stop),
    editLastQuestion: useTranscriptAction((text: string) => { voice.stopSpeech(); void chat.editLastQuestion(text); }),
    continueReply: useTranscriptAction(() => void sendMessage("请接着上一条回复继续写。", false, undefined, false, true)),
    readVoice: useTranscriptAction(readVoice),
    replay: useTranscriptAction(voice.replay),
  };

  if (updates.starting || updates.release) {
    return (
      <main className="pair-screen" aria-live="polite">
        <div className="status-card update-required">
          <div className="pair-halo"><BrandMark size="lg" /></div>
          {updates.release ? <>
            <h2>请更新 KuroChat</h2>
            <p>安装 {updates.release.versionName} 后继续使用。</p>
            {updates.release.notes && <p className="update-notes">{updates.release.notes}</p>}
            <button type="button" className="primary-button" disabled={updates.checking || updates.progress !== null}
              onClick={() => void updates.install()}>
              {updates.progress === null ? "下载安装" : updates.progress === 100 ? "正在验证安装包…" : `正在下载 ${updates.progress}%`}
            </button>
            {updates.status && <p role="status">{updates.status}</p>}
            <button type="button" className="text-link-button" disabled={updates.checking || updates.progress !== null}
              onClick={() => void updates.check(true)}>{updates.checking ? "正在检查…" : "重新检查"}</button>
          </> : <p className="loading-line"><LoaderCircle size={17} className="spin" aria-hidden="true" /><span>正在检查应用版本…</span></p>}
        </div>
      </main>
    );
  }

  if (!chat.ready) {
    return (
      <main className="pair-screen" aria-live="polite">
        <div className="status-card">
          <div className="pair-halo"><BrandMark size="lg" /></div>
          {chat.startupError ? (
            <>
              <h2>暂时无法打开聊天记录</h2>
              <p>{chat.startupError}</p>
              <button type="button" className="primary-button" onClick={() => void chat.initialize()}>重新打开</button>
            </>
          ) : (
            <>
              <p className="loading-line"><LoaderCircle size={17} className="spin" aria-hidden="true" /><span>正在打开 KuroChat…</span></p>
            </>
          )}
        </div>
      </main>
    );
  }

  if (!chat.token) return <>
    <Pairing pair={chat.pair} exportLocal={chat.conversations.length && Capacitor.getPlatform() === "android"
      ? () => setOverlay("rescue") : undefined} />
    {renderPanel("rescue", <BackupPanel close={() => setOverlay(null)} save={storage.exportBackup}
      setBusy={(value) => { backupRunning.current = value; }} />)}
  </>;

  return (
    <main className="chat-app">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <button type="button" className="top-circle-btn" aria-label="打开历史对话" onClick={() => setOverlay("history")}>
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="M3.5 7.25H16.5M3.5 12.75H11.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
              </svg>
            </button>
          </div>

          <div className="top-center">
            <button
              type="button"
              className="model-pill"
              aria-label={chat.activeId ? "查看当前对话助手与思考深度" : "切换聊天助手"}
              disabled={Boolean(chat.busyId || voice.capture) || !chat.config || !draftSlot.ready || (!chat.model && !needsHandoffModel)}
              onClick={() => setOverlay(chat.activeId ? "info" : "models")}
            >
              <span className="model-pill-name">{chat.model?.label ?? (needsHandoffModel ? "请选择助手" : "KuroChat")}</span>
              {hasReasoningChoices && chat.reasoningEffort !== "default" && (
                <span className="model-pill-tag">{effortMeta[chat.reasoningEffort].short}</span>
              )}
              {chat.config && (chat.model || needsHandoffModel) && <ChevronDown size={15} strokeWidth={2} className="model-pill-arrow" />}
            </button>
          </div>

          <div className="topbar-actions">
            <button type="button" className={chat.activeId ? "top-circle-btn desktop-only" : "top-circle-btn"}
              aria-label="打开设置" onClick={showSettings}>
              <Settings size={19} strokeWidth={1.85} />
            </button>
            {chat.activeId && (
              <button type="button" className="top-circle-btn" aria-label="开启新对话" onClick={() => select(null)}>
                <SquarePen size={19} strokeWidth={1.85} />
              </button>
            )}
          </div>
        </div>
      </header>

      {chat.connectionError && (
        <div className="connection-bar warn" role="status">
          <WifiOff size={15} strokeWidth={2} aria-hidden="true" />
          <span>{chat.connectionError}</span>
          <button type="button" onClick={chat.reconnect}>重新连接</button>
        </div>
      )}
      {!chat.config && !chat.connectionError && (
        <div className="connection-bar" role="status">
          <LoaderCircle size={15} className="spin" aria-hidden="true" />
          <span>正在连接服务…</span>
        </div>
      )}
      {needsHandoffModel && (
        <div className="connection-bar warn" role="status">
          <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
          <span>摘要原先使用的助手暂不可用，请重新选择</span>
          <button type="button" onClick={() => setOverlay("models")}>选择助手</button>
        </div>
      )}
      {chat.config && chat.activeId && !chat.model && (
        <div className="connection-bar warn" role="status">
          <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
          <span>这段对话原先使用的助手暂不可用</span>
          <button type="button" onClick={() => select(null)}>开启新对话</button>
        </div>
      )}

      <ChatContent
        selectedMessage={selectedMessage}
        selectMessage={setSelectedMessage}
        messageTarget={messageTarget}
        messages={chat.messages}
        conversationId={chat.activeId}
        phase={chat.phase}
        busyId={chat.busyId}
        ready={Boolean(chat.model) && !chat.loadingHistory && !voice.capture && !speechLoading}
        contextFull={chat.contextFull}
        hasHandoff={Boolean(handoff)}
        model={chat.model}
        token={chat.token}
        imageReady={Boolean(chat.model?.chatImageGeneration)}
        searchReady={searchEnabled}
        playback={voice.playback}
        receipts={voice.receipts}
        canSynthesizeVoice={Boolean(chat.token && speechProvider(chat.model) && !voice.capture && online)}
        stopPlayback={voice.stopSpeech}
        openImage={openImage}
        openDetails={openDetails}
        openSources={openSources}
        {...transcript}
      />

      <div className="composer-area">
        <IncomingShare receive={receiveShare} disabled={!draftSlot.ready || !chat.model || chat.loadingHistory || chat.contextFull || preparing ||
          overlay === "handoff" || overlay === "edit-handoff" || Boolean(voice.capture || chat.busyId)}
          hasAttachment={Boolean(attachmentDraft)} />
        {error && (
          <div className={actionError ? "composer-banner error" : "composer-banner"} role="status">
            <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
            <span className="banner-text">{error}</span>
            {!actionError && (chat.contextFull || (chat.activeId && chat.contextLimited)) && (
              <button type="button" className="banner-action" onClick={canSummarize ? openHandoff : () => select(null)}>
                {canSummarize ? "摘要续聊" : "开启新对话"}
              </button>
            )}
            {actionError && (
              <button type="button" className="banner-dismiss" aria-label="关闭提示" onClick={() => setActionError("")}>
                <X size={14} strokeWidth={2.2} />
              </button>
            )}
          </div>
        )}
        {uploading && (
          <div className="composer-banner" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            <span className="banner-text">正在上传文件并读取内容…</span>
          </div>
        )}
        {chat.busyId && !activeRun && !uploading && (
          <div className="composer-banner" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            <span className="banner-text">另一个对话正在回复中，请稍候…</span>
          </div>
        )}
        {preparing && (
          <div className="composer-banner" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            <span className="banner-text">正在整理附件…</span>
          </div>
        )}
        {voice.capture && (
          <div className={voice.capture === "recording" ? "composer-banner voice-bar recording" : "composer-banner voice-bar"} role="status">
            <div className="voice-bar-left">
              {voice.capture === "recording" ? (
                <>
                  <span className="voice-waves" aria-hidden="true"><i /><i /><i /></span>
                  <span>正在聆听</span>
                  <span className={recordSeconds >= voiceMaxSeconds - 10 ? "voice-timer warn" : "voice-timer"}>
                    {formatDuration(recordSeconds)} / {formatDuration(voiceMaxSeconds)}
                  </span>
                </>
              ) : (
                <>
                  <LoaderCircle size={15} className="spin" aria-hidden="true" />
                  <span>{voice.capture === "transcribing" ? "正在把语音转为文字…" : "正在打开麦克风…"}</span>
                </>
              )}
            </div>
            <div className="voice-bar-actions">
              {voice.capture === "recording" && (
                <button type="button" className="voice-done-btn" onClick={() => void voice.finish()}>说完了</button>
              )}
              <button type="button" className="banner-action muted" onClick={voice.cancelRecording}>取消</button>
            </div>
          </div>
        )}
        {incompatible && chat.model && (
          <div className="composer-banner error" role="status">
            <AlertCircle size={15} strokeWidth={2} aria-hidden="true" />
            <span className="banner-text">当前助手不支持这个附件，请切换助手或先移除附件。</span>
          </div>
        )}

        <form
          className={dragging ? "composer dragging" : "composer"}
          onSubmit={(event) => { event.preventDefault(); submit(); }}
          onDragOver={handleDragOver}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          {handoff && <HandoffChip value={handoff} disabled={Boolean(chat.busyId)} edit={() => setOverlay("edit-handoff")}
            remove={() => setDraft({ ...draft, handoff: undefined, handoffModelKey: undefined })} />}
          {draftImage && (
            <div className="draft-chip">
              <button
                type="button"
                className="draft-image-btn"
                aria-label={`预览待发送图片 ${draftImage.image.name}`}
                onClick={() => { setViewImage({ image: draftImage.image, jpeg: draftImage.jpeg }); setOverlay("image"); }}
              >
                <span className="draft-image-thumb"><ImagePreview image={draftImage.image} jpeg={draftImage.jpeg} /></span>
                <span className="draft-chip-name">{draftImage.image.name}</span>
              </button>
              <button className="draft-remove" type="button" aria-label="移除图片" onClick={() => setAttachmentDraft(null)}>
                <X size={15} strokeWidth={2.2} />
              </button>
            </div>
          )}
          {draftDocument && (
            <div className="draft-chip doc">
              <DocumentBadge document={draftDocument} />
              <button className="draft-remove" type="button" aria-label="移除文件" onClick={() => setAttachmentDraft(null)}>
                <X size={15} strokeWidth={2.2} />
              </button>
            </div>
          )}

          <textarea
            ref={input}
            value={draft.text}
            onChange={(event) => {
              const text = event.currentTarget.value;
              setDraft({ ...draft, text, fromVoice: Boolean(text.trim()) && draft.fromVoice });
            }}
            onPaste={handlePaste}
            rows={1}
            maxLength={messageLengthLimit}
            disabled={!draftSlot.ready || chat.contextFull || unavailableModel}
            placeholder={composerPlaceholder}
            aria-label="输入消息"
            enterKeyHint="enter"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !Capacitor.isNativePlatform()) {
                event.preventDefault();
                submit();
              }
            }}
          />

          {draftSlot.problem && <p className="composer-budget" role="status">本机草稿读写失败，请先复制保留文字。</p>}
          {!chat.contextFull && budget?.hint && <div className="composer-budget" role="status">
            {budget.hint}
            {canSummarize && !chat.contextLimited && (budget.blocked || budget.nearLimit) &&
              <button type="button" className="text-link-button" onClick={openHandoff}>摘要续聊</button>}
          </div>}
          <div className="composer-actions">
            <div className="composer-tools">
              {accepts && (
                <>
                  <input ref={attachmentInput} type="file" hidden accept={accepts} onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void chooseAttachment(file);
                  }} />
                  <button
                    className="tool-icon-btn plus-btn"
                    type="button"
                    title={chat.model?.files ? "添加图片或文件" : "添加图片"}
                    aria-label={chat.model?.files ? "添加图片或文件" : "添加图片"}
                    disabled={!canSend}
                    onClick={() => attachmentInput.current?.click()}
                  >
                    <Plus size={20} strokeWidth={1.9} />
                  </button>
                </>
              )}

              {searchOptions.length > 1 && (
                <button
                  className={searchEnabled ? "tool-pill search-on" : "tool-pill"}
                  type="button"
                  aria-pressed={searchEnabled}
                  title={searchEnabled ? "已开启联网搜索，点击关闭" : "点击开启联网搜索"}
                  aria-label={searchEnabled ? "关闭联网搜索" : "开启联网搜索"}
                  disabled={Boolean(chat.busyId || voice.capture) || chat.contextFull}
                  onClick={() => {
                    const next = searchEnabled ? "off" : "auto";
                    void chat.savePreferences({ ...chat.preferences, searchMode: next }).catch((error) => setActionError(errorText(error)));
                  }}
                >
                  <Globe2 size={15} strokeWidth={1.9} />
                  <span>联网搜索</span>
                </button>
              )}

              {hasReasoningChoices && (
                <button
                  className={chat.reasoningEffort === "default" ? "tool-pill" : "tool-pill on"}
                  type="button"
                  title={`思考深度：${effortMeta[chat.reasoningEffort].label}`}
                  aria-label={`思考深度：${effortMeta[chat.reasoningEffort].label}`}
                  disabled={Boolean(chat.busyId || voice.capture) || chat.contextFull}
                  onClick={() => setOverlay("reasoning")}
                >
                  <Lightbulb size={15} strokeWidth={1.9} />
                  <span>{effortMeta[chat.reasoningEffort].short}</span>
                </button>
              )}
            </div>

            <div className="composer-right">
              {transcriptionProvider(chat.model) && (
                <button
                  className={voice.capture === "recording" ? "tool-icon-btn voice-mic recording" : "tool-icon-btn voice-mic"}
                  type="button"
                  title={voice.capture === "recording" ? "停止录音并转为文字" : "按一下说话输入"}
                  aria-label={voice.capture === "recording" ? "停止录音并转为文字" : "语音输入"}
                  disabled={!canRecord || voice.capture === "requesting" || voice.capture === "transcribing"}
                  onClick={() => void (voice.capture === "recording" ? voice.finish() : voice.record())}
                >
                  {voice.capture === "recording" ? <Square size={15} fill="currentColor" /> : <Mic size={19} strokeWidth={1.9} />}
                </button>
              )}
              {activeRun ? (
                <button className="send-button stop" type="button" aria-label="停止回复" title="停止回复" onClick={chat.stop}>
                  <Square size={15} fill="currentColor" />
                </button>
              ) : (
                <button className="send-button" type="submit" aria-label="发送消息" title="发送消息" disabled={!canSend || !hasDraft || budget?.blocked}>
                  <ArrowUp size={20} strokeWidth={2.3} />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>

      {renderPanel("history",
        <HistoryPanel
          conversations={chat.conversations}
          activeId={chat.activeId}
          device={chat.config?.device.label}
          connected={Boolean(chat.config) && !chat.connectionError}
          close={close}
          select={select}
          settings={showSettings}
          action={(item) => { setManaged(item); setOverlay("manage"); }}
        />,
      )}
      {chat.config && !chat.activeId && renderPanel("models",
        <ModelPanel
          models={chat.config.models}
          current={chat.model?.key}
          defaultKey={chat.defaultModel?.key}
          close={close}
          choose={(key) => act(() => chat.chooseModel(key))}
        />,
      )}
      {chat.model && renderPanel("info",
        <ConversationInfoPanel
          model={chat.model}
          reasoningEffort={chat.reasoningEffort}
          busy={Boolean(chat.busyId)}
          summarize={canSummarize ? openHandoff : undefined}
          chooseReasoning={(effort) => {
            void chat.chooseReasoning(effort).catch((error) => { setActionError(errorText(error)); close(); });
          }}
          startNewChat={() => {
            resetComposerMedia();
            act(() => chat.select(null), "models");
          }}
          close={close}
        />,
      )}
      {conversation && chat.model && renderPanel("handoff",
        <HandoffPanel onBusyChange={setFormBusy} source={{
          token: chat.token, conversation, label: chat.model.label, messages: chat.messages,
          draftText: draft.text, openDraft: () => select(null),
          session: { conversationId: conversation.id, modelKey: conversation.modelKey, searchMode: chat.searchMode,
            reasoningEffort: chat.reasoningEffort, answerDetail: conversation.answerDetail,
            customInstructions: conversation.customInstructions || undefined },
        }} close={close} save={continueWithSummary} />,
      )}
      {handoff && renderPanel("edit-handoff",
        <HandoffPanel onBusyChange={setFormBusy} draft={handoff} close={close} save={editHandoff} />,
      )}
      {chat.model && chat.model.reasoningEfforts.length > 1 && renderPanel("reasoning",
        <ReasoningPanel
          efforts={chat.model.reasoningEfforts}
          current={chat.reasoningEffort}
          activeConversation={Boolean(chat.activeId)}
          busy={Boolean(chat.busyId)}
          choose={(effort) => {
            void chat.chooseReasoning(effort).catch((error) => { setActionError(errorText(error)); close(); });
          }}
          close={close}
        />,
      )}
      {renderPanel("settings",
        <SettingsPanel
          preferences={chat.preferences}
          models={chat.config?.models ?? []}
          model={chat.model}
          activeConversation={Boolean(chat.activeId)}
          defaultModelKey={chat.defaultModel?.key}
          device={chat.config?.device.label}
          usage={usage}
          usageError={usageError}
          busy={Boolean(chat.busyId)}
          close={close}
          reasoningEffort={chat.reasoningEffort}
          chooseReasoning={(effort) => {
            void chat.chooseReasoning(effort).catch((error) => { setActionError(errorText(error)); close(); });
          }}
          voicePreview={{
            play: voice.preview,
            stop: voice.stopSpeech,
            playback: voice.playback?.id === voicePreviewId ? voice.playback : null,
          }}
          save={(preferences) => {
            if (preferences.voice !== chat.preferences.voice || preferences.voiceAutoplay !== chat.preferences.voiceAutoplay) voice.stopSpeech();
            void chat.savePreferences(preferences).catch((error) => { setActionError(errorText(error)); close(); });
          }}
          instructions={() => setOverlay("instructions")}
          renameDevice={() => setOverlay("device-name")}
          backup={Capacitor.getPlatform() === "android" ? () => setOverlay("backup") : undefined}
          checkUpdates={updates.supported ? () => { setOverlay("update"); void updates.check(true); } : undefined}
          clear={() => setOverlay("clear")}
          disconnect={() => setOverlay("disconnect")}
        />,
      )}
      {updates.supported && renderPanel("update",
        <Panel title="应用更新" subtitle={updates.version ? `当前版本 ${updates.version}` : undefined} close={() => setOverlay("settings")}>
          <div className="update-panel">
            {updates.status && <p role="status">{updates.status}</p>}
            <button type="button" className="text-link-button" disabled={updates.checking}
              onClick={() => void updates.check(true)}>{updates.checking ? "正在检查…" : "重新检查"}</button>
          </div>
        </Panel>,
      )}
      {chat.config && renderPanel("device-name",
        <DeviceNamePanel onBusyChange={setFormBusy} value={chat.config.device.label}
          close={() => setOverlay("settings")} save={chat.renameDevice} />,
      )}
      {renderPanel("instructions",
        <InstructionsPanel
          onBusyChange={setFormBusy}
          value={chat.preferences.customInstructions}
          detail={chat.preferences.answerDetail}
          close={() => setOverlay("settings")}
          save={(customInstructions, answerDetail) => chat.savePreferences({ ...chat.preferences, customInstructions, answerDetail })}
        />,
      )}
      {renderPanel("backup",
        <BackupPanel
          close={() => setOverlay("settings")}
          setBusy={(value) => { backupRunning.current = value; }}
          save={storage.exportBackup}
          restore={chat.restoreBackup}
        />,
      )}
      {managed && renderPanel("manage",
        <ManagePanel
          key={managed.id}
          item={managed}
          busy={chat.busyId === managed.id}
          close={() => setOverlay("history")}
          rename={(value) => act(() => chat.rename(managed.id, value), "history")}
          togglePin={() => act(() => chat.setPinned(managed.id, !managed.pinnedAt), "history")}
          remove={() => setOverlay("delete")}
        />,
      )}
      {managed && renderPanel("delete",
        <ConfirmPanel
          title="删除这条对话？"
          description="删除后，本机保存的这条对话内容和相关附件都将移除，无法恢复。"
          confirmLabel="确认删除"
          close={() => setOverlay("manage")}
          confirm={() => act(async () => {
            const revision = draftRevision.current;
            await chat.remove(managed.id);
            if (chat.activeId === managed.id && revision === draftRevision.current) resetComposerMedia();
          }, "history")}
        />,
      )}
      {renderPanel("clear",
        <ConfirmPanel
          title="清空全部聊天记录？"
          description="这台设备上的所有对话历史与本地图片、文件都将被清空，操作后无法恢复。"
          confirmLabel="确认清空"
          close={() => setOverlay("settings")}
          confirm={() => act(async () => { await chat.clear(); resetComposerMedia(); })}
        />,
      )}
      {renderPanel("disconnect",
        <ConfirmPanel
          title="解除本机配对？"
          description="解除后将退出当前连接，下次使用时需要向家人索取新的配对码。"
          confirmLabel="确认解除"
          close={() => setOverlay("settings")}
          confirm={() => act(async () => { await chat.disconnect(); resetComposerMedia(); })}
        />,
      )}
      {replyDetails && renderPanel("reply-details", <ReplyDetailsPanel details={replyDetails.details} close={close}
        quote={quoted ? quoteReply : undefined} noRoom={Boolean(excerpt && !quoted)} />)}
      {replySources && renderPanel("reply-sources", <SourcesPanel sources={replySources} close={close} />)}
      {viewImage && renderPanel("image",
        <ImageLightbox {...viewImage} close={close}
          ask={chat.model?.vision && canSend && !viewImage.jpeg
            ? () => void selectImageForDraft(viewImage.image, viewImage.generated) : undefined}
          edit={chat.model?.imageEditing && canSend && !viewImage.jpeg
            ? () => void selectImageForDraft(viewImage.image, viewImage.generated, true) : undefined} />,
      )}
    </main>
  );
}
