import { App as NativeApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChatRequest, GatewayConfig, ReasoningEffort } from "@kuroneko/protocol";
import { deviceTokenSchema, protocolVersion, titleExcerptLength } from "@kuroneko/protocol";
import { textContextLimit } from "@kuroneko/protocol/context-budget";
import { imageContextUnits } from "@kuroneko/protocol/images";
import { ApiError, ChatConnectionError, cancelChat, deleteUploadedDocument, ensureDocument, fetchConfig, fetchTitle, onDeviceUnauthorized, pairDevice, resumeChat, streamChat, updateDeviceName } from "./api";
import { attachmentPrompt, buildContext, ContextLimitError, createId, defaultPreferences, effectiveSearchMode,
  initialTitle, recentArtifactReferences, replySnapshot, retainedReply, wasCompletedReply } from "./chat-model";
import type { Conversation, Message, Preferences } from "./chat-model";
import { documentFiles } from "./documents";
import type { ChatDocument, PreparedDocument } from "./documents";
import { imageFiles } from "./images";
import type { PreparedImage } from "./images";
import { drafts, forgetReplacedMedia, queueReplyCheckpoint, storage } from "./storage";
import { draftKey, modelForDraft, type SubmittedDraft } from "./drafts";
import { replyDiagnostics } from "./message-details";
import { hasDeliveredImage, replyContextText } from "./reply-parts";
import { ReplyTextReveal, finishRevealMs } from "./reply-text-reveal";
import { reconcileAttempt, ReplyBackoff } from "./reply-recovery";

type Run = {
  conversationId: string;
  reply: Message;
  controller: AbortController;
  frame?: number;
  checkpoint?: ReturnType<typeof setTimeout>;
  writes: Promise<void>;
  userStopped: boolean;
  reveal?: ReplyTextReveal;
  afterPaint?: () => void;
  persisted: boolean;
  submitted: boolean;
  attemptUser?: Message;
  savingStop?: Promise<boolean>;
};

const titleExcerpt = (text: string) => text.trim().slice(0, titleExcerptLength).replace(/[\uD800-\uDBFF]$/, "").trimEnd();

function checkChatAbort(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Stopped", "AbortError");
}

function canResume(error: unknown) {
  return error instanceof ChatConnectionError || error instanceof TypeError ||
    (error instanceof ApiError && !error.code && error.status >= 500);
}

function failRun(run: Run, error: unknown) {
  const reply = run.reply;
  delete reply.imagePreview;
  const stopped = error instanceof ApiError && error.code === "GENERATION_STOPPED";
  // A lost DELETE response is ambiguous. Replay the original job before reporting a terminal state.
  const pending = !!reply.resumeRequestId && (run.userStopped && run.submitted || canResume(error));
  if (!pending || stopped) {
    reply.resumeRequestId = undefined;
    reply.cancelRequested = undefined;
    if (hasDeliveredImage(reply)) {
      reply.status = "completed";
      reply.error = null;
      reply.details = { ...reply.details, followupIncomplete: true };
      return;
    }
  }
  const interrupted = ["GENERATION_TIMEOUT", "GENERATION_INTERRUPTED", "GEMINI_INCOMPLETE", "OPENAI_INCOMPLETE", "IMAGE_GENERATION_TIMEOUT", "IMAGE_PROVIDER_FAILED"];
  reply.status = stopped || (run.userStopped && !pending) ? "stopped" :
    !pending && error instanceof ApiError && !interrupted.includes(error.code ?? "") ? "failed" : "interrupted";
  reply.error = run.userStopped || stopped ? null : errorText(error);
}

function finishDetails(reply: Message, requestId: string, usage?: unknown, error?: unknown, followupIncomplete?: true) {
  reply.details = {
    ...replyDiagnostics(requestId, usage, error, reply.details?.continued),
    ...(hasDeliveredImage(reply) ? { imageAt: reply.details?.imageAt, followupIncomplete } : {}),
  };
}

export function errorText(error: unknown) {
  if (error instanceof ApiError) return error.message;
  if (error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) {
    return "暂时无法连接，请检查网络后再试。";
  }
  return error instanceof Error ? error.message : "操作未完成，请再试一次。";
}

export function useChat() {
  const [ready, setReady] = useState(false);
  const [startupError, setStartupError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [config, setConfig] = useState<GatewayConfig | null>(null);
  const [preferences, setPreferences] = useState<Preferences>(defaultPreferences);
  const [draftModelKey, setDraftModelKey] = useState("");
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [phase, setPhase] = useState("");
  const [notice, setNotice] = useState("");
  const [contextLimited, setContextLimited] = useState(false);
  const selected = useRef<string | null>(null);
  const selection = useRef(0);
  const loadingSelection = useRef(false);
  const current = useRef<Run | null>(null);
  const connecting = useRef(0);
  const lastConfigAttempt = useRef(0);
  const checkingReplies = useRef(false);
  const backoff = useRef(new ReplyBackoff());
  const historyVersion = useRef(0);
  const changingHistory = useRef(false);
  const [resumeCheck, setResumeCheck] = useState(0);
  const recentStop = useRef<{ requestId: string; acknowledged: Promise<boolean> } | null>(null);

  const invalidateDevice = useCallback(() => {
    ++connecting.current;
    setToken(null);
    setConfig(null);
    setConnectionError("");
    void storage.unpair().catch(() => setNotice("设备已失效，本机凭证暂未清除。"));
  }, []);
  useEffect(() => token ? onDeviceUnauthorized(token, invalidateDevice) : undefined, [token, invalidateDevice]);

  const connect = useCallback(async (credential: string, refresh = false) => {
    const attempt = ++connecting.current;
    lastConfigAttempt.current = Date.now();
    if (!refresh) {
      setConfig(null);
      setConnectionError("");
    }
    try {
      const state = await fetchConfig(credential);
      if (state.protocolVersion !== protocolVersion) {
        throw new Error("当前服务与 App 的协议版本不匹配。");
      }
      const models = state.models?.filter(({ key }) => __KUROCHAT_LOCAL__ || key !== "mock");
      if (attempt !== connecting.current) return;
      setConfig(models?.length ? { ...state, models } : null);
      setConnectionError(models?.length ? "" : "这台设备目前没有可用模型，请联系管理员。");
    } catch (error) {
      if (attempt !== connecting.current) return;
      if (error instanceof ApiError && error.status === 401) invalidateDevice();
      else if (!refresh) setConnectionError(errorText(error));
    }
  }, [invalidateDevice]);

  const initialize = useCallback(async () => {
    setReady(false);
    setStartupError("");
    try {
      await storage.open();
      const [list, prefs, credential, last] = await Promise.all([storage.conversations(), storage.preferences(), storage.token(), storage.lastConversation()]);
      setConversations(list);
      setPreferences(prefs);
      setToken(credential);
      const restored = last === "new" ? undefined : list.find(item => item.id === last) ?? list[0];
      if (restored) {
        selected.current = restored.id;
        setActiveId(restored.id);
        setMessages(await storage.messages(restored.id));
      }
      setReady(true);
      if (credential) void connect(credential);
    } catch {
      setStartupError("无法打开手机本地存储。");
    }
  }, [connect]);

  useEffect(() => { void initialize(); }, [initialize]);
  useEffect(() => {
    if (ready) void storage.rememberConversation(activeId).catch(() => undefined);
  }, [ready, activeId]);

  const flush = useCallback((run: Run) => {
    clearTimeout(run.checkpoint);
    run.checkpoint = undefined;
    if (!run.persisted) return run.writes;
    return queueReplyCheckpoint(run, () => {
      if (selected.current !== run.conversationId) return;
      setMessages(items => items.map(message => message.id === run.reply.id && message.replacing
        ? { ...message, replacing: undefined } : message));
    });
  }, []);

  const refreshConfig = useEffectEvent(() => {
    if (token && Date.now() - lastConfigAttempt.current >= 20_000) void connect(token, true);
  });

  useEffect(() => {
    const save = () => {
      if (current.current) {
        paint(current.current, true);
        void flush(current.current).catch(() => setNotice("本地保存失败，请检查设备存储。"));
      }
    };
    const wake = () => {
      if (current.current) paint(current.current, true);
      refreshConfig();
    };
    const onVisibility = () => { if (document.hidden) save(); else wake(); };
    document.addEventListener("visibilitychange", onVisibility);
    const handle = Capacitor.isNativePlatform()
      ? NativeApp.addListener("appStateChange", ({ isActive }) => { if (isActive) wake(); else save(); })
      : undefined;
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      void handle?.then((value) => value.remove());
    };
  }, [flush]);

  const slotKey = draftKey(activeId);
  const draftSlot = useSyncExternalStore(drafts.subscribe, () => drafts.get(slotKey));
  useEffect(() => { if (ready) void drafts.load(slotKey); }, [slotKey, ready]);
  const selectedConversation = conversations.find(({ id }) => id === activeId);
  const customInstructions = selectedConversation?.customInstructions ?? preferences.customInstructions;
  const defaultModel = config?.models.find(({ key }) => key === preferences.defaultModelKey)
    ?? config?.models.find(({ key }) => key === config.defaultModelKey) ?? config?.models[0];
  const model = selectedConversation ? config?.models.find(({ key }) => key === selectedConversation.modelKey)
    : modelForDraft(draftSlot.draft, config?.models ?? [], draftModelKey, defaultModel);
  const searchMode = effectiveSearchMode(model, preferences.searchMode);
  const savedEffort = selectedConversation
    ? selectedConversation.reasoningEffort ?? messages[messages.length - 2]?.reasoningEffort
    : preferences.reasoningEffort;
  const reasoningEffort = savedEffort && model?.reasoningEfforts.includes(savedEffort)
    ? savedEffort : model?.defaultReasoningEffort ?? model?.reasoningEfforts[0] ?? "default";
  const contextFull = useMemo(() => {
    if (!model || !activeId || busyId || loadingHistory) return false;
    try {
      buildContext(messages, "a", model, { customInstructions });
      return false;
    } catch (error) {
      return error instanceof ContextLimitError;
    }
  }, [model, activeId, busyId, loadingHistory, messages, customInstructions]);

  async function pair(code: string) {
    const paired = await pairDevice(code.trim());
    const credential = deviceTokenSchema.safeParse(paired.token);
    if (!credential.success) throw new Error("设备凭证格式异常，请重新生成配对码。");
    await storage.pair(credential.data);
    setToken(credential.data);
    void connect(credential.data);
  }

  async function disconnect() {
    if (current.current) return;
    ++connecting.current;
    await storage.unpair();
    ++connecting.current;
    setToken(null);
    setConfig(null);
    setConnectionError("");
  }

  async function select(id: string | null) {
    setDraftModelKey("");
    const load = ++selection.current;
    loadingSelection.current = Boolean(id);
    setLoadingHistory(Boolean(id));
    selected.current = id;
    if (current.current && current.current.conversationId !== id) paint(current.current, true);
    setActiveId(id);
    setMessages([]);
    setNotice("");
    setContextLimited(false);
    if (!id) {
      setDraftModelKey("");
      return;
    }
    try {
      const before = current.current;
      let found = await storage.messages(id);
      if (load !== selection.current) return;
      // The last checkpoint may have finished while SQLite was serving a stale snapshot.
      if (before?.conversationId === id && before !== current.current) found = await storage.messages(id);
      if (load !== selection.current) return;
      const running = current.current;
      if (running?.conversationId === id && running.reveal) running.reveal = new ReplyTextReveal(running.reply.text.length);
      setMessages(running?.persisted && running.conversationId === id ? reconcileAttempt(found, running) : found);
      loadingSelection.current = false;
      setLoadingHistory(false);
    } catch (error) {
      if (load !== selection.current) return;
      // Never submit a new question under an existing ID with an empty history.
      selected.current = null;
      setActiveId(null);
      loadingSelection.current = false;
      setLoadingHistory(false);
      throw error;
    }
  }

  function schedulePaint(run: Run) {
    if (run.frame === undefined && !document.hidden && selected.current === run.conversationId) {
      run.frame = requestAnimationFrame(time => { run.frame = undefined; paint(run, false, time); });
    }
  }

  function paint(run: Run, immediate = false, time = performance.now()) {
    if (!run.persisted) return;
    if (immediate && run.frame !== undefined) {
      cancelAnimationFrame(run.frame);
      run.frame = undefined;
    }
    if (selected.current === run.conversationId) {
      const { text } = run.reply;
      const before = run.reveal?.visible;
      const end = run.reveal && !immediate ? run.reveal.advance(text, time) : text.length;
      if (immediate && run.reveal) run.reveal = new ReplyTextReveal(text.length);
      if (immediate || end !== before || end === text.length) {
        const snapshot = { ...run.reply, text: text.slice(0, end) };
        if (end < text.length && snapshot.status === "completed") snapshot.status = "streaming";
        setMessages(prior => prior.map(message => message.id === snapshot.id ? snapshot : message));
      }
      if (end < text.length) { schedulePaint(run); return; }
    }
    run.afterPaint?.();
  }

  function waitForPaint(run: Run) {
    if (!run.reveal || run.reveal.visible >= run.reply.text.length || document.hidden ||
        selected.current !== run.conversationId || run.controller.signal.aborted) return;
    run.reveal.finishBy = performance.now() + finishRevealMs;
    return new Promise<void>((resolve) => {
      // A throttled or suspended WebView can stop producing animation frames.
      const deadline = setTimeout(() => paint(run, true), finishRevealMs + 80);
      run.afterPaint = () => {
        clearTimeout(deadline);
        run.afterPaint = undefined;
        resolve();
      };
      schedulePaint(run);
    });
  }

  function finishAttempt(run: Run) {
    const previous = run.reply.replacing;
    if (!previous || run.reply.resumeRequestId || run.reply.status === "completed") return;
    const reason = run.reply.error ?? "已停止重新发送。";
    run.attemptUser = previous.user;
    run.reply = retainedReply(previous.reply, run.reply, reason);
    if (selected.current === run.conversationId) {
      setMessages(history => history.map(message => message.id === previous.user.id ? previous.user : message));
    }
  }

  const resumePending = useEffectEvent(async () => {
    if (!token || !config || checkingReplies.current || current.current || changingHistory.current || document.hidden || !navigator.onLine) return;
    const connection = connecting.current;
    const version = historyVersion.current;
    const stale = () => current.current || changingHistory.current || version !== historyVersion.current ||
      connection !== connecting.current || document.hidden || !navigator.onLine;
    checkingReplies.current = true;
    try {
      const [pending] = await storage.pendingReplies();
      if (!pending || stale()) return;
      const history = await storage.messages(pending.conversationId);
      const saved = history.find(({ id }) => id === pending.id);
      if (!saved?.resumeRequestId || stale()) return;
      // Before separate attempts were stored, a pending web edit kept its old image in the reply row itself.
      const legacyEdit = !saved.replacing && saved.webImageEdit && saved.image && !hasDeliveredImage(saved) ? saved : undefined;
      const reply: Message = { ...saved, status: "streaming", error: null };
      const run: Run = {
        conversationId: pending.conversationId, reply, controller: new AbortController(), writes: Promise.resolve(),
        userStopped: false,
        persisted: true, submitted: true, attemptUser: saved.replacing ? history.find(message => message.id === saved.replacing!.user.id) : undefined,
      };
      current.current = run;
      setBusyId(run.conversationId);
      setPhase("generating");
      paint(run, true);
      let accepted = false;
      try {
        const sent = recentStop.current;
        const cancelFirst = saved.cancelRequested && (sent?.requestId !== saved.resumeRequestId || !await sent.acknowledged);
        const progress = replyProgress(run, false, saved.text);
        const { image: jpeg, citations, webImages, webImageEdit, artifacts, usage, finishReason, followupIncomplete } =
          await resumeChat(saved.resumeRequestId, token, run.controller.signal, progress, cancelFirst);
        checkChatAbort(run.controller.signal);
        if (webImageEdit !== undefined) reply.webImageEdit = webImageEdit;
        if (jpeg && !hasDeliveredImage(reply)) await saveGeneratedImage(run, jpeg);
        const previousEdit = jpeg && saved.webImageEdit && saved.replacing?.reply.webImageEdit &&
          saved.replacing.user.text === run.attemptUser?.text ? saved.replacing.reply : legacyEdit;
        reply.text = progress.text;
        reply.citations = citations.length ? citations : undefined;
        reply.webImages = webImages.length ? webImages : previousEdit?.webImages ?? reply.webImages;
        reply.artifacts = artifacts.length ? artifacts : undefined;
        reply.status = "completed";
        reply.finishReason = finishReason;
        finishDetails(reply, saved.resumeRequestId, usage, undefined, followupIncomplete);
        reply.cancelRequested = undefined;
        reply.resumeRequestId = undefined;
        accepted = true;
      } catch (error) {
        finishDetails(reply, saved.resumeRequestId, undefined, error);
        failRun(run, error);
        accepted = reply.status === "completed";
        if (!accepted && legacyEdit && !reply.resumeRequestId) {
          run.reply = { ...retainedReply(legacyEdit, reply, reply.error ?? "已停止重新生成。"), status: "completed",
            resumeRequestId: undefined, cancelRequested: undefined };
        }
      } finally {
        if (run.savingStop) await run.savingStop;
        if (!reply.resumeRequestId && recentStop.current?.requestId === saved.resumeRequestId) recentStop.current = null;
        finishAttempt(run);
        paint(run, true);
        let persisted = false;
        try {
          await flush(run);
          persisted = true;
          const previous = saved.replacing?.reply ?? legacyEdit;
          if (legacyEdit && (accepted || hasDeliveredImage(reply))) forgetReplacedMedia(legacyEdit, reply);
          const conversation = conversations.find(({ id }) => id === run.conversationId);
          const question = history.find(({ role }) => role === "user");
          if (accepted && !previous && conversation && question && conversation.title === initialTitle(question.text) &&
              !history.some(wasCompletedReply)) {
            requestTitle(conversation, question.text, replyContextText(reply), token);
          }
        }
        catch {
          setNotice("本地保存失败，请检查设备存储。");
        }
        if (!persisted || run.reply.resumeRequestId) backoff.current.defer(saved.resumeRequestId);
        else backoff.current.reset();
        current.current = null;
        setBusyId(null);
        setPhase("");
        // Busy and idle can be batched into a single render on a fast retry.
        setResumeCheck(value => value + 1);
      }
    } catch {
      setNotice("暂时无法读取本地的待恢复回复。");
    } finally {
      checkingReplies.current = false;
      // A history change or configuration refresh may have overtaken the read.
      if (version !== historyVersion.current || connection !== connecting.current) setResumeCheck(value => value + 1);
    }
  });

  useEffect(() => {
    if (!token || !config || busyId) return;
    let timer: ReturnType<typeof setTimeout>;
    const wake = (event?: Event) => {
      clearTimeout(timer);
      if (!document.hidden && navigator.onLine) {
        if (event) backoff.current.reset();
        timer = setTimeout(() => { void resumePending(); }, backoff.current.wait());
      }
    };
    wake();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [busyId, config, token, resumeCheck]);

  function scheduleCheckpoint(run: Run) {
    run.checkpoint ??= setTimeout(() => {
      void flush(run).catch(() => setNotice("本地保存失败，请检查设备存储。"));
    }, 300);
  }

  function updatePhase(run: Run, phase: string, edit: Message["webImageEdit"]) {
    setPhase(phase);
    if (edit !== undefined) run.reply.webImageEdit = edit;
    if (phase === "image" || edit) {
      run.reply.imageGeneration = true;
      scheduleCheckpoint(run);
    }
  }

  async function saveGeneratedImage(run: Run, jpeg: Blob) {
    const generated = await imageFiles.putGenerated(jpeg);
    run.reply.imageGeneration = true;
    run.reply.image = generated;
    run.reply.details = { ...run.reply.details, imageAt: 0 };
    delete run.reply.imagePreview;
  }

  function replyProgress(run: Run, liveSearch: boolean, savedText = "") {
    const reply = run.reply;
    let text = "";
    return {
      expectImage: reply.imageGeneration,
      get text() { return text; },
      onStatus(phase: string, edit: Message["webImageEdit"], replaceText?: boolean) {
        if (phase === "searching" && liveSearch) reply.googleSearch = true;
        if (replaceText && reply.googleSearch) {
          text = reply.text = "";
          if (run.reveal) run.reveal = new ReplyTextReveal();
          paint(run, true);
          void flush(run).catch(() => setNotice("本地保存失败，请检查设备存储。"));
        }
        updatePhase(run, phase, edit);
      },
      onDelta(delta: string, partIndex: 0 | 2) {
        if (partIndex === 2 && text.length === reply.details?.imageAt) setPhase("generating");
        text += delta;
        // A replay starts at the first event. Avoid shrinking an existing answer as it catches up.
        if (text.length < savedText.length && savedText.startsWith(text)) return;
        reply.text = text;
        schedulePaint(run);
        scheduleCheckpoint(run);
      },
      onImagePreview(frame: Blob) {
        if (hasDeliveredImage(reply) || run.controller.signal.aborted) return;
        reply.imagePreview = frame;
        paint(run, true);
      },
      async onImageReady(jpeg: Blob, edit: Message["webImageEdit"]) {
        if (hasDeliveredImage(reply)) {
          // Same request, same immutable image. Replay only the remaining commentary.
          if (reply.details?.imageAt !== text.length || !reply.image || !await imageFiles.matchesGenerated(reply.image, jpeg)) {
            throw new ApiError("补收的图片与本地记录不符。", 502, "IMAGE_REPLAY_MISMATCH");
          }
          return;
        }
        await saveGeneratedImage(run, jpeg);
        if (edit !== undefined) reply.webImageEdit = edit;
        const original = reply.replacing;
        if (edit && original?.reply.webImageEdit && original.user.text === run.attemptUser?.text) {
          reply.webImages = original.reply.webImages;
        }
        reply.details = { ...reply.details, imageAt: text.length };
        // Checkpoint the delivered image before waiting for optional commentary.
        paint(run, true);
        await flush(run).catch(() => setNotice("暂时无法保存本地记录，请检查设备存储。"));
      },
    };
  }

  function requestTitle(conversation: Conversation, question: string, reply: string, token: string) {
    if (conversation.modelKey === "mock") return;
    void fetchTitle({
      conversationId: conversation.id, question: titleExcerpt(question), reply: titleExcerpt(reply) || undefined,
      ...(conversation.modelKey.startsWith("gemini-") ? { modelKey: conversation.modelKey } : {}),
    }, token)
      .then((title) => rename(conversation.id, title, conversation.title)).catch(() => undefined);
  }

  async function send(value: string, regenerate = false, prepared?: PreparedImage | PreparedDocument, continueIncomplete = false,
    submission?: SubmittedDraft, edited = false) {
    if (!config || !token || !model || changingHistory.current || loadingSelection.current || current.current || (!value.trim() && !prepared)) return false;
    const newImage = prepared && "image" in prepared ? prepared : undefined;
    const newDocument = prepared && "document" in prepared ? prepared : undefined;
    const text = attachmentPrompt(value, Boolean(newImage), Boolean(newDocument));
    if (messages[messages.length - 1]?.resumeRequestId) return false;
    const prior = regenerate ? messages.slice(0, -2) : messages;
    const lastReply = regenerate ? messages[messages.length - 1] : undefined;
    const lastUser = regenerate ? messages[messages.length - 2] : undefined;
    if (regenerate && (lastReply?.role !== "assistant" || lastUser?.role !== "user")) return false;
    const continuing = continueIncomplete || lastReply?.details?.continued === true;
    const webImageEditRetry = edited ? undefined : lastReply?.webImageEdit ?? undefined;
    const retryImage = !edited && (lastReply?.imageGeneration === true || Boolean(webImageEditRetry));
    if (contextFull && !regenerate) return false;
    if (webImageEditRetry && model.webImageEditRetry !== true) {
      setNotice("当前网关或模型暂不支持按原图重新编辑。");
      return false;
    }
    if (retryImage && lastReply?.webImageEdit === undefined && prior.some((message) =>
      message.role === "assistant" && message.status === "completed" && message.webImages?.length)) {
      setNotice("这条回复没有保存原图来源。请发一条新消息，指定要编辑的图片。");
      return false;
    }
    if (retryImage && !model.chatImageGeneration) {
      setNotice("请切换到支持生图的模型。");
      return false;
    }
    if (!webImageEditRetry) setContextLimited(false);
    const requestSearchMode = retryImage ? "off" : searchMode;
    const fileOutput = model.fileOutput && !retryImage;
    const image = webImageEditRetry ? undefined : newImage?.image ?? lastUser?.image;
    const document = webImageEditRetry ? undefined : newDocument?.document ?? lastUser?.document;
    const handoff = lastUser?.details?.handoff ?? (!selectedConversation ? submission?.value.handoff : undefined);
    if (image && !model.vision) {
      setNotice("请先切换到支持图片的模型，或移除待发送图片。");
      return false;
    }
    if (document && !model.files) {
      setNotice("请先切换到支持文件的模型，或移除待发送文件。");
      return false;
    }
    let context: ReturnType<typeof buildContext>;
    try {
      context = webImageEditRetry ? buildContext([], "重新执行上次的图片编辑。", model) :
        buildContext(prior, text, model, { image, document, customInstructions, handoff,
          continueIncomplete: continuing, retryImage, searchMode: requestSearchMode });
    } catch (error) {
      setNotice(errorText(error));
      setContextLimited(error instanceof ContextLimitError);
      return false;
    }
    const now = Date.now();
    const conversation: Conversation = {
      id: selectedConversation?.id ?? createId(),
      title: selectedConversation?.title ?? initialTitle(text),
      modelKey: model.key,
      reasoningEffort,
      customInstructions,
      // An absent snapshot means automatic detail, even after global preferences change.
      answerDetail: selectedConversation ? selectedConversation.answerDetail : preferences.answerDetail,
      pinnedAt: selectedConversation?.pinnedAt,
      createdAt: selectedConversation?.createdAt ?? now,
      updatedAt: now,
    };
    const user: Message = lastUser ? { ...lastUser, text, reasoningEffort }
      : { id: createId(), role: "user", text, image, document, status: "completed", error: null, createdAt: now, reasoningEffort,
        ...(handoff ? { details: { handoff } } : {}) };
    const firstQuestion = messages.find(({ role }) => role === "user")?.text ?? user.text;
    const canAutoTitle = !webImageEditRetry && model.key !== "mock" && conversation.title === initialTitle(firstQuestion) &&
      !messages.some(wasCompletedReply);
    const requestId = createId();
    const resumable = Boolean(config.resumableChat) && !(model.liveSearch && requestSearchMode !== "off");
    const reply: Message = {
      id: lastReply?.id ?? createId(), role: "assistant", text: "", status: "streaming", error: null,
      voiceReply: submission?.value.fromVoice === true || (!edited && lastReply?.voiceReply === true),
      createdAt: lastReply?.createdAt ?? now, imageGeneration: retryImage, webImageEdit: webImageEditRetry,
      replacing: lastReply && lastUser ? { user: lastUser, reply: lastReply } : undefined,
      resumeRequestId: resumable ? requestId : undefined,
      details: replyDiagnostics(requestId, undefined, undefined, continuing),
    };
    const run: Run = {
      reply, conversationId: conversation.id, controller: new AbortController(), writes: Promise.resolve(), userStopped: false,
      reveal: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? undefined : new ReplyTextReveal(),
      persisted: false, submitted: false, attemptUser: lastUser ? user : undefined,
    };
    ++historyVersion.current;
    current.current = run;
    setBusyId(conversation.id);
    setPhase(context.attachments.some((attachment) => "document" in attachment) ? "uploading" : "thinking");
    const notices: string[] = [];
    if (context.omittedImages) notices.push("本次使用的模型无法处理图片。");
    if (context.omittedDocuments) notices.push("本次使用的模型无法处理文件。");
    if (!webImageEditRetry || !contextLimited) setNotice(notices.join(" "));
    const onScreen = selection.current;
    let accepted = false;
    try {
      let attachmentUnits = 0;
      const signal = run.controller.signal;
      const updatedDocuments = new Map<string, ChatDocument>();
      if (newImage) await imageFiles.put(newImage);
      if (newDocument) await documentFiles.put(newDocument);
      for (const attachment of context.attachments) {
        if (signal.aborted) return false;
        const parts = context.messages[attachment.index].parts;
        if ("image" in attachment) {
          try {
            parts.push(await imageFiles.wire(attachment.image.id));
          } catch {
            throw new Error(attachment.messageId
              ? "无法读取历史图片，请新建对话后重新添加。"
              : "无法读取这张图片，请重新选择。");
          }
          attachmentUnits += imageContextUnits;
        } else {
          const attached = attachment.document;
          const fileTokens = await ensureDocument(attached, model.key, token, signal, async () => {
            if (newDocument?.document.id === attached.id) return newDocument.original;
            try {
              return await documentFiles.open(attached, signal);
            } catch (error) {
              if (attachment.messageId && !signal.aborted) throw new Error("无法读取历史文件原件，请新建对话后重新添加。");
              throw error;
            }
          });
          attachmentUnits += fileTokens;
          if (fileTokens !== attached.inputTokens) {
            const updated = { ...attached, inputTokens: fileTokens };
            if (attachment.messageId) updatedDocuments.set(attachment.messageId, updated);
            else user.document = updated;
          }
          parts.push({ type: "document", attachmentId: attached.id, ...(fileOutput && attached.name ? { name: attached.name } : {}) });
        }
        if (context.inputUnits > textContextLimit(model.maxInputBytes, attachmentUnits)) {
          throw new ContextLimitError("附件和聊天上下文合计超出上限，请拆小文件或新建对话。");
        }
      }
      let editSource: ChatRequest["editSource"];
      if (!webImageEditRetry && model.imageEditing && model.chatImageGeneration) {
        const reference = context.editReference;
        if (reference) {
          const existing = context.attachments.find((item) => "image" in item && item.image.id === reference.id);
          if (existing) editSource = existing.index;
          else {
            try { editSource = await imageFiles.wire(reference.id); }
            catch {
              if (!signal.aborted) setNotice("找不到前面的原图。需要编辑时，可以重新选择图片。");
            }
          }
        }
      }
      const artifactReferences = fileOutput ? recentArtifactReferences(prior, model.key) : [];
      setPhase("thinking");
      if (run.userStopped) return false;
      try {
        await storage.begin(conversation, user, reply, regenerate, updatedDocuments, submission);
      } catch {
        throw new Error("消息保存失败，请重试。");
      }
      run.persisted = true;
      submission?.accepted(conversation.id);
      setConversations((items) => {
        const previous = items.find(({ id }) => id === conversation.id);
        const updated = previous ? { ...conversation, title: previous.title, pinnedAt: previous.pinnedAt } : conversation;
        return [updated, ...items.filter(({ id }) => id !== conversation.id)];
      });
      const reopened = onScreen !== selection.current && selected.current === conversation.id;
      if (onScreen === selection.current || reopened) {
        // A selection started during the upload may still be reading the thread
        // as it looked before this turn was committed.
        if (reopened && loadingSelection.current) {
          ++selection.current;
          loadingSelection.current = false;
          setLoadingHistory(false);
        }
        selected.current = conversation.id;
        setActiveId(conversation.id);
        const history = prior.map((message) => {
          const updated = updatedDocuments.get(message.id);
          if (updated) return { ...message, document: updated };
          return reopened && message.role === "assistant" ? replySnapshot(message) : message;
        });
        setMessages([...history, user, { ...reply }]);
      }
      const body: ChatRequest = {
        requestId, conversationId: conversation.id, modelKey: model.key,
        searchMode: requestSearchMode,
        ...(context.googleSearchHistory ? { googleSearchHistory: context.googleSearchHistory } : {}),
        ...(context.webImageReferences ? { webImageReferences: context.webImageReferences } : {}),
        ...(model.imageSearch && requestSearchMode !== "off" && !retryImage ? { imageSearch: true } : {}),
        reasoningEffort,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
        customInstructions: webImageEditRetry ? undefined : conversation.customInstructions || undefined,
        ...(!webImageEditRetry && conversation.answerDetail ? { answerDetail: conversation.answerDetail } : {}),
        ...(webImageEditRetry ? { webImageEditRetry } : {}),
        ...(model.chatImageGeneration ? { imageMode: retryImage ? "retry" : "auto" } : {}),
        ...(editSource === undefined ? {} : { editSource }),
        ...(fileOutput ? { fileOutput: true, ...(artifactReferences.length ? { artifactReferences } : {}) } : {}),
        messages: context.messages,
      };
      checkChatAbort(signal);
      run.submitted = true;
      const { image: jpeg, citations, webImages, webImageEdit, searchSuggestionsHtml, artifacts, usage, finishReason, followupIncomplete } =
        await streamChat(body, token, signal, replyProgress(run, Boolean(model.liveSearch)), resumable);
      if (webImageEdit !== undefined) run.reply.webImageEdit = webImageEdit;
      if (citations.length) run.reply.citations = citations;
      if (artifacts.length) run.reply.artifacts = artifacts;
      if (searchSuggestionsHtml && model.liveSearch) {
        run.reply.googleSearch = true;
        run.reply.searchSuggestionsHtml = searchSuggestionsHtml;
      }
      if (jpeg && !hasDeliveredImage(run.reply)) await saveGeneratedImage(run, jpeg);
      delete run.reply.imagePreview;
      checkChatAbort(signal);
      run.reply.webImages = webImages.length ? webImages : webImageEditRetry ? lastReply?.webImages : undefined;
      run.reply.status = "completed";
      finishDetails(run.reply, requestId, usage, undefined, followupIncomplete);
      run.reply.finishReason = finishReason;
      run.reply.resumeRequestId = undefined;
      accepted = true;
    } catch (error) {
      finishDetails(run.reply, requestId, undefined, error);
      if (error instanceof ContextLimitError || (error instanceof ApiError && ["CONTEXT_LIMIT", "FILE_CONTEXT_LIMIT"].includes(error.code ?? ""))) {
        setContextLimited(true);
        setNotice(errorText(error));
      }
      if (!run.persisted) {
        if (!run.userStopped) setNotice(errorText(error));
      } else {
        failRun(run, error);
        accepted = run.reply.status === "completed";
      }
    } finally {
      if (run.persisted) {
        if (run.savingStop) await run.savingStop;
        finishAttempt(run);
        const draining = accepted ? waitForPaint(run) : undefined;
        if (!draining) paint(run, true);
        try {
          await flush(run);
          if (canAutoTitle && accepted) {
            requestTitle(conversation, user.text, run.reply.googleSearch ? "" : replyContextText(run.reply), token);
          }
        } catch {
          backoff.current.defer(requestId);
          setNotice(run.reply.replacing ? "新回复暂未保存，原问答仍在。请检查设备存储。" : "本地保存失败，请检查设备存储。");
        }
        if (draining) await draining;
      } else {
        if (newImage) await imageFiles.remove(newImage.image.id);
        if (newDocument) {
          await documentFiles.remove(newDocument.document);
          void deleteUploadedDocument(newDocument.document.id, token).catch(() => undefined);
        }
      }
      current.current = null;
      setBusyId(null);
      setPhase("");
    }
    if (!run.persisted) return false;
    // Do not overwrite the original recording if the replacement never committed.
    const completedHere = accepted && !run.reply.replacing && !run.userStopped && selection.current === onScreen;
    return { conversationId: conversation.id, reply: completedHere ? run.reply : undefined };
  }

  function requestStop(run: Run) {
    const requestId = run.reply.resumeRequestId;
    run.reply.cancelRequested = true;
    backoff.current.reset();
    const saved = run.savingStop = flush(run).then(() => true, () => {
      run.reply.cancelRequested = undefined;
      if (requestId) backoff.current.defer(requestId);
      paint(run, true);
      setNotice("取消请求保存失败，请再试一次。");
      return false;
    });
    if (requestId && token && navigator.onLine) {
      // Dispatch even if the app is backgrounded before the next replay. After process death DELETE is safe to repeat.
      recentStop.current = { requestId, acknowledged: saved.then(async ok => {
        if (!ok) return false;
        await cancelChat(requestId, token);
        return true;
      }).catch(() => false) };
    }
    return saved;
  }

  function stop() {
    const run = current.current;
    if (!run) {
      const saved = messages[messages.length - 1];
      if (changingHistory.current || !activeId || !saved?.resumeRequestId || saved.cancelRequested) return;
      const reply = { ...saved, cancelRequested: true };
      const user = saved.replacing ? messages[messages.length - 2] : undefined;
      // Claim the pending record while the cancellation intent is being saved, before a foreground replay can start.
      const pending: Run = { conversationId: activeId, reply, attemptUser: user, controller: new AbortController(),
        writes: Promise.resolve(), userStopped: true, persisted: true, submitted: true };
      ++historyVersion.current;
      current.current = pending;
      setBusyId(activeId);
      paint(pending, true);
      void requestStop(pending).finally(() => {
        current.current = null;
        setBusyId(null);
        setResumeCheck(value => value + 1);
      });
      return;
    }
    if (run.reply.status === "completed") { paint(run, true); return; }
    if (run.userStopped || run.reply.cancelRequested) return;
    run.userStopped = true;
    if (run.reply.resumeRequestId && run.submitted) {
      void requestStop(run);
    }
    run.controller.abort();
  }

  async function savePreferences(prefs: Preferences) {
    await storage.savePreferences(prefs);
    setPreferences(prefs);
  }

  async function renameDevice(label: string) {
    if (!token || !config) throw new Error("当前设备尚未连接。");
    const { id } = config.device;
    const updated = await updateDeviceName(label, token);
    setConfig((state) => state?.device.id === id ? { ...state, device: { id, label: updated } } : state);
  }

  async function chooseModel(key: string) {
    if (selected.current || current.current || !config?.models.some((entry) => entry.key === key)) return;
    if (draftSlot.draft.handoff) return drafts.selectHandoffModel(key);
    setDraftModelKey(key);
  }

  async function chooseReasoning(effort: ReasoningEffort) {
    if (current.current || !model?.reasoningEfforts.includes(effort)) return;
    const id = selected.current;
    if (!id) {
      await savePreferences({ ...preferences, reasoningEffort: effort });
      return;
    }
    await storage.setReasoning(id, effort);
    setConversations((items) => items.map((item) => item.id === id ? { ...item, reasoningEffort: effort } : item));
  }

  async function rename(id: string, title: string, expectedTitle?: string) {
    if (!await storage.rename(id, title, expectedTitle)) return;
    setConversations((items) => items.map((item) =>
      item.id === id && (expectedTitle === undefined || item.title === expectedTitle) ? { ...item, title } : item));
  }

  async function setPinned(id: string, pinned: boolean) {
    const pinnedAt = await storage.setPinned(id, pinned);
    setConversations(items => items.map(item => item.id === id ? { ...item, pinnedAt } : item));
  }

  async function removeHistory(id: string | null) {
    if (changingHistory.current || current.current && (id === null || current.current.conversationId === id)) {
      throw new Error("当前对话仍在处理，请稍后再试。");
    }
    // Invalidate pending reads before the first await. While removal owns
    // the slot, neither a new submission nor a replay may create a journal.
    ++historyVersion.current;
    changingHistory.current = true;
    try {
      const { documents, voiceCacheCleared } = id !== null ? await storage.remove(id) : await storage.clear();
      setConversations(items => id !== null ? items.filter(item => item.id !== id) : []);
      if (id === null || selected.current === id) await select(null);
      if (!voiceCacheCleared) setNotice("已删除对话，未能确认本机朗读缓存已清理。");
      void removeRemoteFiles(documents);
    } finally {
      changingHistory.current = false;
      setResumeCheck(value => value + 1);
    }
  }

  async function restoreBackup(previewId: string) {
    const result = await storage.confirmImport(previewId);
    const [nextConversations, nextPreferences] = await Promise.all([storage.conversations(), storage.preferences()]);
    setConversations(nextConversations);
    setPreferences(nextPreferences);
    return result;
  }

  async function removeRemoteFiles(documents: ChatDocument[]) {
    if (!documents.length) return;
    const removed = token ? await Promise.allSettled(documents.map(({ id }) => deleteUploadedDocument(id, token))) : [];
    if (!token || removed.some(({ status }) => status === "rejected")) {
      setNotice("本机文件已清理。服务器上的附件会在到期后失效。");
    }
  }

  return {
    ready, startupError, initialize, token, config, connectionError,
    reconnect: () => { if (token) void connect(token); }, pair, disconnect, renameDevice,
    preferences, savePreferences, model, defaultModel, chooseModel, reasoningEffort, chooseReasoning, searchMode, conversations, activeId, messages, loadingHistory,
    busyId, phase, notice, contextLimited, contextFull, select, send, slotKey, draftSlot,
    editLastQuestion: (text: string) => send(text, true, undefined, false, undefined, true), stop, rename, setPinned,
    remove: (id: string) => removeHistory(id), clear: () => removeHistory(null), restoreBackup,
  };
}
