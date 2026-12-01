import { App as NativeApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { ChatRequest, GatewayConfig, ReasoningEffort } from "@kuroneko/protocol";
import { deviceTokenSchema, protocolVersion, titleExcerptLength } from "@kuroneko/protocol";
import { textContextLimit } from "@kuroneko/protocol/context-budget";
import { imageContextUnits } from "@kuroneko/protocol/images";
import { ApiError, ChatConnectionError, cancelChat, deleteUploadedDocument, ensureDocument, fetchConfig, fetchTitle, pairDevice, resumeChat, streamChat, updateDeviceName } from "./api";
import { buildContext, ContextLimitError, createId, defaultPreferences, initialTitle, liveSearchHistoryNotice, recentArtifactReferences } from "./chat-model";
import type { Conversation, Message, Preferences } from "./chat-model";
import { documentFiles } from "./documents";
import type { ChatDocument, PreparedDocument } from "./documents";
import { imageFiles } from "./images";
import type { PreparedImage } from "./images";
import { storage } from "./storage";

type Run = {
  conversationId: string;
  reply: Message;
  controller: AbortController;
  paint?: ReturnType<typeof setTimeout>;
  checkpoint?: ReturnType<typeof setTimeout>;
  writes: Promise<void>;
  userStopped: boolean;
  smoothText: boolean;
  visibleLength: number;
  charactersPerPaint: number;
  afterPaint?: () => void;
  liveSearch?: boolean;
};

const paintInterval = 24;
const paintCatchUpFrames = 8;
const titleExcerpt = (text: string) => text.trim().slice(0, titleExcerptLength).replace(/[\uD800-\uDBFF]$/, "").trimEnd();

function checkChatAbort(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Stopped", "AbortError");
}

function canResume(error: unknown) {
  return error instanceof ChatConnectionError || error instanceof TypeError ||
    (error instanceof ApiError && !error.code && error.status >= 500);
}

function keepPreviousWebImage(run: Run, previous?: Message) {
  if (previous?.webImageEdit && previous.image && run.reply.image?.id === previous.image.id && !run.reply.resumeRequestId) {
    run.reply.status = "completed";
    if (run.userStopped) run.reply.error = "已停止重新生成。";
  }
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
  const nextResumeAt = useRef(0);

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
      if (error instanceof ApiError && error.status === 401) {
        await storage.unpair().catch(() => undefined);
        if (attempt === connecting.current) {
          setToken(null);
          setConfig(null);
        }
      } else if (!refresh) setConnectionError(errorText(error));
    }
  }, []);

  const initialize = useCallback(async () => {
    setReady(false);
    setStartupError("");
    try {
      await storage.open();
      const [list, prefs, credential] = await Promise.all([storage.conversations(), storage.preferences(), storage.token()]);
      setConversations(list);
      setPreferences(prefs);
      setToken(credential);
      if (list[0]) {
        selected.current = list[0].id;
        setActiveId(list[0].id);
        setMessages(await storage.messages(list[0].id));
      }
      setReady(true);
      if (credential) void connect(credential);
    } catch {
      setStartupError("无法打开手机本地存储。");
    }
  }, [connect]);

  useEffect(() => { void initialize(); }, [initialize]);

  const flush = useCallback((run: Run) => {
    clearTimeout(run.checkpoint);
    run.checkpoint = undefined;
    const snapshot = { ...run.reply };
    if (run.liveSearch) {
      snapshot.text = "";
      snapshot.citations = undefined;
      snapshot.webImages = undefined;
      snapshot.artifacts = undefined;
      snapshot.searchSuggestionsHtml = undefined;
      if (snapshot.status === "completed") {
        snapshot.status = "interrupted";
        snapshot.error = liveSearchHistoryNotice;
      }
    }
    run.writes = run.writes.catch(() => undefined).then(() => storage.checkpoint(snapshot));
    return run.writes;
  }, []);

  const refreshConfig = useEffectEvent(() => {
    if (token && Date.now() - lastConfigAttempt.current >= 20_000) void connect(token, true);
  });

  useEffect(() => {
    const save = () => {
      if (current.current) void flush(current.current).catch(() => setNotice("本地保存失败，请检查设备存储。"));
    };
    const onVisibility = () => { if (document.hidden) save(); else refreshConfig(); };
    document.addEventListener("visibilitychange", onVisibility);
    const handle = Capacitor.isNativePlatform()
      ? NativeApp.addListener("appStateChange", ({ isActive }) => { if (isActive) refreshConfig(); else save(); })
      : undefined;
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      void handle?.then((value) => value.remove());
    };
  }, [flush]);

  const selectedConversation = conversations.find(({ id }) => id === activeId);
  const customInstructions = selectedConversation?.customInstructions ?? preferences.customInstructions;
  const defaultModel = config?.models.find(({ key }) => key === preferences.defaultModelKey)
    ?? config?.models.find(({ key }) => key === config.defaultModelKey) ?? config?.models[0];
  const model = selectedConversation ? config?.models.find(({ key }) => key === selectedConversation.modelKey)
    : config?.models.find(({ key }) => key === draftModelKey) ?? defaultModel;
  const searchMode = preferences.searchMode === "off"
    ? (model?.searchModes.includes("off") ? "off" : model?.searchModes[0] ?? "off")
    : (model?.searchModes.includes("auto") ? "auto" : model?.searchModes.find((mode) => mode !== "off") ?? "off");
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
    setActiveId(id);
    setMessages([]);
    setNotice("");
    setContextLimited(false);
    if (!id) {
      setDraftModelKey("");
      return;
    }
    try {
      const found = await storage.messages(id);
      if (load !== selection.current) return;
      const running = current.current;
      if (running?.conversationId === id) {
        running.visibleLength = running.reply.text.length;
        running.charactersPerPaint = 0;
      }
      setMessages(running?.conversationId === id
        ? found.map((message) => message.id === running.reply.id ? { ...running.reply } : message)
        : found);
      loadingSelection.current = false;
      setLoadingHistory(false);
    } catch (error) {
      if (load === selection.current) throw error;
    }
  }

  function paint(run: Run, immediate = false) {
    clearTimeout(run.paint);
    run.paint = undefined;
    if (selected.current === run.conversationId) {
      const { text } = run.reply;
      if (run.smoothText && !immediate && !document.hidden && !run.controller.signal.aborted) {
        const remaining = text.length - run.visibleLength;
        run.charactersPerPaint = Math.max(run.charactersPerPaint, 4, Math.ceil(remaining / paintCatchUpFrames));
        let end = Math.min(run.visibleLength + run.charactersPerPaint, text.length);
        const lastUnit = text.charCodeAt(end - 1);
        if (end < text.length && lastUnit >= 0xd800 && lastUnit <= 0xdbff) end++;
        run.visibleLength = end;
      } else {
        run.visibleLength = text.length;
      }
      const snapshot = { ...run.reply, text: text.slice(0, run.visibleLength) };
      setMessages((prior) => prior.map((message) => message.id === snapshot.id ? snapshot : message));
      if (run.visibleLength < text.length) {
        run.paint = setTimeout(() => paint(run), paintInterval);
        return;
      }
    }
    run.charactersPerPaint = 0;
    run.afterPaint?.();
  }

  function waitForPaint(run: Run) {
    if (!run.smoothText || !run.paint || document.hidden || selected.current !== run.conversationId ||
        run.controller.signal.aborted) return;
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(deadline);
        run.afterPaint = undefined;
        resolve();
      };
      const deadline = setTimeout(finish, paintInterval * (paintCatchUpFrames + 1));
      run.afterPaint = finish;
    });
  }

  const resumePending = useEffectEvent(async () => {
    if (!token || checkingReplies.current || current.current || document.hidden || !navigator.onLine) return;
    const connection = connecting.current;
    checkingReplies.current = true;
    try {
      const [pending] = await storage.pendingReplies();
      if (!pending) return;
      const history = await storage.messages(pending.conversationId);
      const saved = history.find(({ id }) => id === pending.id);
      if (!saved?.resumeRequestId || current.current || document.hidden || connection !== connecting.current) return;
      const reply: Message = { ...saved, status: "streaming", error: null };
      const run: Run = {
        conversationId: pending.conversationId, reply, controller: new AbortController(), writes: Promise.resolve(),
        userStopped: false, smoothText: false, visibleLength: saved.text.length, charactersPerPaint: 0,
      };
      current.current = run;
      setBusyId(run.conversationId);
      setPhase("generating");
      paint(run, true);
      let reconstructed = "";
      try {
        const { image: jpeg, citations, webImages, webImageEdit, artifacts } = await resumeChat(saved.resumeRequestId, token, run.controller.signal, {
          onStatus(phase, edit) { updatePhase(run, phase, edit); },
          onDelta(delta) {
            reconstructed += delta;
            if (saved.text.startsWith(reconstructed) && reconstructed.length < saved.text.length) return;
            reply.text = reconstructed;
            run.paint ??= setTimeout(() => paint(run), paintInterval);
            scheduleCheckpoint(run);
          },
        });
        checkChatAbort(run.controller.signal);
        if (webImageEdit !== undefined) reply.webImageEdit = webImageEdit;
        if (jpeg) await saveGeneratedImage(run, jpeg);
        const previousEdit = saved.webImageEdit && saved.image ? saved : undefined;
        reply.text = reconstructed || previousEdit?.text || "";
        reply.citations = citations.length ? citations : previousEdit?.citations;
        reply.webImages = webImages.length ? webImages : previousEdit?.webImages;
        reply.artifacts = artifacts.length ? artifacts : undefined;
        reply.status = "completed";
        reply.resumeRequestId = undefined;
        const conversation = conversations.find(({ id }) => id === run.conversationId);
        const question = history.find(({ role }) => role === "user");
        if (!previousEdit && conversation && question && conversation.title === initialTitle(question.text) &&
            !history.some(({ role, status }) => role === "assistant" && status === "completed")) {
          requestTitle(conversation, question.text, reply.text, token);
        }
      } catch (error) {
        reply.status = run.userStopped ? "stopped" : "interrupted";
        reply.error = run.userStopped ? null : errorText(error);
        if (!canResume(error) || run.userStopped) reply.resumeRequestId = undefined;
        keepPreviousWebImage(run, saved);
        nextResumeAt.current = Date.now() + 5_000;
      } finally {
        paint(run, true);
        try {
          await flush(run);
          if (reply.status === "completed" && saved.image && saved.image.id !== reply.image?.id) {
            await imageFiles.remove(saved.image.id).catch(() => undefined);
          }
        }
        catch { setNotice("本地保存失败，请检查设备存储。"); }
        current.current = null;
        setBusyId(null);
        setPhase("");
      }
    } catch {
      setNotice("暂时无法读取本地的待恢复回复。");
    } finally {
      checkingReplies.current = false;
    }
  });

  useEffect(() => {
    if (!token || !config || busyId) return;
    let timer: ReturnType<typeof setTimeout>;
    const wake = () => {
      clearTimeout(timer);
      if (!document.hidden && navigator.onLine) {
        timer = setTimeout(() => { void resumePending(); }, Math.max(80, nextResumeAt.current - Date.now()));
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
  }, [busyId, config, token]);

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
    const { signal } = run.controller;
    checkChatAbort(signal);
    const generated = await imageFiles.putGenerated(jpeg);
    if (signal.aborted) {
      await imageFiles.remove(generated.id);
      checkChatAbort(signal);
    }
    run.reply.imageGeneration = true;
    run.reply.image = generated;
  }

  function requestTitle(conversation: Conversation, question: string, reply: string, token: string) {
    if (conversation.modelKey === "mock") return;
    void fetchTitle({
      conversationId: conversation.id, question: titleExcerpt(question), reply: titleExcerpt(reply) || undefined,
      ...(conversation.modelKey.startsWith("gemini-") ? { modelKey: conversation.modelKey } : {}),
    }, token)
      .then((title) => rename(conversation.id, title, conversation.title)).catch(() => undefined);
  }

  async function send(value: string, regenerate = false, prepared?: PreparedImage | PreparedDocument, continueIncomplete = false) {
    if (!config || !token || !model || loadingSelection.current || current.current || (!value.trim() && !prepared)) return false;
    const newImage = prepared && "image" in prepared ? prepared : undefined;
    const newDocument = prepared && "document" in prepared ? prepared : undefined;
    const text = value.trim() || (newDocument ? "请概括这份文件的主要内容。" : "请描述这张图片。");
    const prior = regenerate ? messages.slice(0, -2) : messages;
    const lastReply = regenerate ? messages[messages.length - 1] : undefined;
    const lastUser = regenerate ? messages[messages.length - 2] : undefined;
    if (regenerate && (lastReply?.role !== "assistant" || lastUser?.role !== "user")) return false;
    const webImageEditRetry = lastReply?.webImageEdit ?? undefined;
    const retryImage = lastReply?.imageGeneration === true || Boolean(webImageEditRetry);
    if (contextFull && !webImageEditRetry) return false;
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
        buildContext(prior, text, model, { image, document, customInstructions, continueIncomplete, retryImage });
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
      createdAt: selectedConversation?.createdAt ?? now,
      updatedAt: now,
    };
    const user: Message = lastUser ? { ...lastUser, reasoningEffort }
      : { id: createId(), role: "user", text, image, document, status: "completed", error: null, createdAt: now, reasoningEffort };
    const firstQuestion = messages.find(({ role }) => role === "user")?.text ?? user.text;
    const canAutoTitle = !webImageEditRetry && model.key !== "mock" && conversation.title === initialTitle(firstQuestion) &&
      !messages.some(({ role, status }) => role === "assistant" && status === "completed");
    const requestId = createId();
    const resumable = Boolean(config.resumableChat) && !(model.liveSearch && requestSearchMode !== "off");
    const reply: Message = {
      id: lastReply?.id ?? createId(), role: "assistant", text: lastReply?.webImageEdit ? lastReply.text : "", status: "streaming", error: null,
      createdAt: lastReply?.createdAt ?? now, imageGeneration: retryImage, image: lastReply?.image,
      citations: webImageEditRetry ? lastReply?.citations : undefined,
      webImages: lastReply?.webImages, webImageEdit: lastReply?.webImageEdit,
      resumeRequestId: resumable ? requestId : undefined,
    };
    const run: Run = {
      reply, conversationId: conversation.id, controller: new AbortController(), writes: Promise.resolve(), userStopped: false,
      smoothText: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      visibleLength: 0, charactersPerPaint: 0,
    };
    current.current = run;
    setBusyId(conversation.id);
    setPhase(context.attachments.some((attachment) => "document" in attachment) ? "uploading" : "thinking");
    const notices: string[] = [];
    if (context.omittedImages) notices.push("本次使用的模型无法处理图片。");
    if (context.omittedDocuments) notices.push("本次使用的模型无法处理文件。");
    if (!webImageEditRetry || !contextLimited) setNotice(notices.join(" "));
    const onScreen = selection.current;
    let began = false;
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
        const reference = image ?? [...prior].reverse().find(({ image, status }) => image && status === "completed")?.image;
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
        await storage.begin(conversation, user, reply, regenerate, updatedDocuments);
      } catch {
        throw new Error("消息保存失败，请重试。");
      }
      began = true;
      setConversations((items) => {
        const previous = items.find(({ id }) => id === conversation.id);
        const updated = previous ? { ...conversation, title: previous.title } : conversation;
        return [updated, ...items.filter(({ id }) => id !== conversation.id)];
      });
      if (onScreen === selection.current) {
        selected.current = conversation.id;
        setActiveId(conversation.id);
        const history = prior.map((message) => {
          const updated = updatedDocuments.get(message.id);
          return updated ? { ...message, document: updated } : message;
        });
        setMessages([...history, user, { ...reply }]);
      }
      const body: ChatRequest = {
        requestId, conversationId: conversation.id, modelKey: model.key,
        searchMode: requestSearchMode,
        ...(context.webImageReferences ? { webImageReferences: context.webImageReferences } : {}),
        ...(model.imageSearch && requestSearchMode !== "off" && !retryImage ? { imageSearch: true } : {}),
        reasoningEffort,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
        customInstructions: webImageEditRetry ? undefined : conversation.customInstructions || undefined,
        ...(webImageEditRetry ? { webImageEditRetry } : {}),
        ...(model.chatImageGeneration ? { imageMode: retryImage ? "retry" : "auto" } : {}),
        ...(editSource === undefined ? {} : { editSource }),
        ...(fileOutput ? { fileOutput: true, ...(artifactReferences.length ? { artifactReferences } : {}) } : {}),
        messages: context.messages,
      };
      const { image: jpeg, citations, webImages, webImageEdit, searchSuggestionsHtml, artifacts } = await streamChat(body, token, signal, {
        onStatus(phase, edit) {
          if (phase === "searching" && model.liveSearch) run.liveSearch = true;
          updatePhase(run, phase, edit);
        },
        onDelta(delta) {
          run.reply.text += delta;
          run.paint ??= setTimeout(() => paint(run), paintInterval);
          scheduleCheckpoint(run);
        },
      }, resumable);
      if (webImageEdit !== undefined) run.reply.webImageEdit = webImageEdit;
      if (citations.length) run.reply.citations = citations;
      if (artifacts.length) run.reply.artifacts = artifacts;
      if (searchSuggestionsHtml && model.liveSearch) {
        run.liveSearch = true;
        run.reply.searchSuggestionsHtml = searchSuggestionsHtml;
      }
      if (jpeg) await saveGeneratedImage(run, jpeg);
      await waitForPaint(run);
      checkChatAbort(signal);
      run.reply.webImages = webImages.length ? webImages : webImageEditRetry ? lastReply?.webImages : undefined;
      run.reply.status = "completed";
      run.reply.resumeRequestId = undefined;
    } catch (error) {
      if (!canResume(error) || run.userStopped) run.reply.resumeRequestId = undefined;
      if (error instanceof ContextLimitError || (error instanceof ApiError && ["CONTEXT_LIMIT", "FILE_CONTEXT_LIMIT"].includes(error.code ?? ""))) {
        setContextLimited(true);
        setNotice(errorText(error));
      }
      if (!began) setNotice(errorText(error));
      else {
        if (!run.reply.text && lastReply?.text && !lastReply.searchSuggestionsHtml) {
          run.reply.text = lastReply.text;
          run.reply.citations = lastReply.citations;
        }
        if (!run.reply.artifacts?.length && lastReply?.artifacts?.length) run.reply.artifacts = lastReply.artifacts;
        const interrupted = [
          "GENERATION_TIMEOUT", "GEMINI_INCOMPLETE", "OPENAI_INCOMPLETE", "IMAGE_GENERATION_TIMEOUT", "IMAGE_PROVIDER_FAILED",
        ];
        const failed = error instanceof ApiError && !interrupted.includes(error.code ?? "");
        run.reply.status = run.userStopped ? "stopped" : failed ? "failed" : "interrupted";
        run.reply.error = run.userStopped ? null : errorText(error);
        keepPreviousWebImage(run, lastReply);
        if (error instanceof ApiError && error.status === 401) {
          await storage.unpair().catch(() => undefined);
          setToken(null);
          setConfig(null);
        }
      }
    } finally {
      if (began) {
        paint(run, true);
        try {
          await flush(run);
          if (canAutoTitle && run.reply.status === "completed") {
            requestTitle(conversation, user.text, run.liveSearch ? "" : run.reply.text, token);
          }
          if (lastReply?.image && lastReply.image.id !== run.reply.image?.id) {
            await imageFiles.remove(lastReply.image.id);
          }
        } catch {
          setNotice("本地保存失败，请检查设备存储。");
        }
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
    if (!began) return false;
    const completedHere = run.reply.status === "completed" && !run.userStopped && selection.current === onScreen;
    return { reply: completedHere ? run.reply : undefined };
  }

  function stop() {
    const run = current.current;
    if (!run) return;
    const requestId = run.reply.resumeRequestId;
    run.reply.resumeRequestId = undefined;
    run.userStopped = true;
    run.controller.abort();
    if (requestId && token) void cancelChat(requestId, token).catch(() => undefined);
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

  async function remove(id: string) {
    if (current.current?.conversationId === id) return;
    const documents = await storage.remove(id);
    setConversations((items) => items.filter((item) => item.id !== id));
    if (selected.current === id) await select(null);
    void removeRemoteFiles(documents);
  }

  async function clear() {
    if (current.current) return;
    const documents = await storage.clear();
    setConversations([]);
    await select(null);
    void removeRemoteFiles(documents);
  }

  async function restoreBackup() {
    const result = await storage.importBackup();
    if (!("cancelled" in result)) {
      const [nextConversations, nextPreferences] = await Promise.all([storage.conversations(), storage.preferences()]);
      setConversations(nextConversations);
      setPreferences(nextPreferences);
    }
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
    preferences, savePreferences, model, defaultModel, chooseModel, reasoningEffort, chooseReasoning, conversations, activeId, messages, loadingHistory,
    busyId, phase, notice, contextLimited, contextFull, select, send, stop, rename, remove, clear, restoreBackup,
  };
}
