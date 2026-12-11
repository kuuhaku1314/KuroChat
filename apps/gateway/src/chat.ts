import { chatRequestSchema, requestIdSchema } from "@kuroneko/protocol";
import type { ChatEvent, ChatRequest, Usage } from "@kuroneko/protocol";
import type { Artifact } from "@kuroneko/protocol/artifacts";
import { knownCitationSite } from "@kuroneko/protocol/citation-sites";
import { groundingSourceHost } from "@kuroneko/protocol/citations";
import { attachmentContextUnits, customInstructionsContextUnits, messageContextUnits, textContextLimit } from "@kuroneko/protocol/context-budget";
import { imageChunkBytes, imageContextUnits, maxContextImages } from "@kuroneko/protocol/images";
import type { WebImageEditRecipe } from "@kuroneko/protocol/web-images";
import { stream } from "hono/streaming";
import { resolveAttachment } from "./attachments.ts";
import { artifactKey, artifactMetadata, isTextArtifact, readArtifactTexts, saveArtifact } from "./artifacts.ts";
import { fail, gatewayError } from "./context.ts";
import type { GatewayContext, GatewayEnv } from "./context.ts";
import { validInlineImage } from "./inline-image.ts";
import { editingSource } from "./image-edit.ts";
import { modelGrant } from "./model-access.ts";
import { createSandbox, deleteSandbox, retrieveOutputFile, stageArtifact } from "./openai-artifacts.ts";
import { createOpenAIFiles } from "./openai-files.ts";
import { openAIFetch } from "./openai-relay.ts";
import { webImageCatalog } from "./web-image-catalog.ts";
import { createPageTool } from "./page-reader.ts";
import { ProviderError } from "./provider.ts";
import type { ChatProvider, ProviderEvent, ProviderImageSource, ResolvedDocument } from "./provider.ts";
import { availableProviders } from "./providers.ts";
import { googleRefinement } from "./gemini-search-service.ts";
import { claimChatImage, extendChatReservation, reserve, settle } from "./repository.ts";

const encoder = new TextEncoder();
const searchReservationUnits = 8_192;
const imageToolReservationUnits = 512;

export type ReplyInput = {
  deviceId: string;
  request: ChatRequest;
  inputBytes: number;
  documents: [string, ResolvedDocument][];
  artifacts?: Artifact[];
  artifactTextBudget?: number;
  pageTextBudget?: number;
  webImageReadLimit?: number;
  webImageEditing?: boolean;
  replaceGroundingText?: boolean;
  webImageRoundUnits?: number;
  units: number;
};

export const generationLimitMs = 150_000;
const sandboxLimitMs = 120_000;

export async function runReply(
  env: GatewayEnv["Bindings"], { deviceId, request, inputBytes, documents, artifacts, artifactTextBudget, pageTextBudget, webImageReadLimit, webImageRoundUnits, webImageEditing, replaceGroundingText, units }: ReplyInput,
  controller: AbortController, emit: (event: ChatEvent) => void | Promise<unknown>, googleHistory?: ChatRequest["googleSearchHistory"],
) {
  const messageId = crypto.randomUUID();
  const requestId = request.requestId;
  const { DB: db } = env;
  const retry = request.webImageEditRetry;
  let usage: Usage | undefined = { inputTokens: 0, outputTokens: 0 };
  let settled = false;
  async function settleUsage() {
    try {
      await settle(db, deviceId, requestId, usage);
      settled = true;
    } catch {
      // The reservation still covers this request. Keep an already-generated reply available to the device.
      console.error(JSON.stringify({ requestId, code: "SETTLEMENT_FAILED" }));
    }
  }
  const staged: string[] = [];
  let sandboxId: string | undefined;
  let sandboxTimeout: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  const timeout = setTimeout(() => controller.abort(new DOMException("Generation timed out", "TimeoutError")), generationLimitMs);
  const { signal } = controller;
  try {
    await emit({ event: "start", data: { requestId, messageId, modelKey: request.modelKey } });
    signal.throwIfAborted();
    const grantRow = await db.prepare("SELECT models_json FROM devices WHERE id = ? AND status = 'active'")
      .bind(deviceId).first<{ models_json: string }>();
    const grants: string[] = grantRow ? JSON.parse(grantRow.models_json) : [];
    if (!grants.includes(modelGrant(request.modelKey))) throw new ProviderError("MODEL_FORBIDDEN", "此设备的模型授权已更改。");
    const provider = availableProviders(env, grants, async (grant, signal) => {
      signal.throwIfAborted();
      const allowed = await db.prepare(`SELECT 1 FROM devices WHERE id = ? AND status = 'active'
        AND ? IN (SELECT value FROM json_each(models_json)) AND ? IN (SELECT value FROM json_each(models_json))`)
        .bind(deviceId, modelGrant(request.modelKey), grant).first();
      if (!allowed) throw new ProviderError("SEARCH_FORBIDDEN", "此设备未开通所选搜索服务。", false, { inputTokens: 0, outputTokens: 0 });
    }).find(({ model }) => model.key === request.modelKey);
    if (!provider) throw new ProviderError("UNKNOWN_MODEL", "该模型当前不可用。");
    const bucket = request.fileOutput && provider.model.fileOutput ? env.ARTIFACTS : undefined;
    const key = bucket && modelGrant(request.modelKey) === "openai" ? env.OPENAI_API_KEY?.trim() : undefined;
    const fetcher = key ? openAIFetch(env) : fetch;
    const readLimit = provider.model.webImageReading ? webImageReadLimit ?? 0 : 0;
    const priorFiles = new Map(artifacts?.map((artifact) => [artifact.id, artifact]));
    let contextRoom = artifactTextBudget ?? pageTextBudget ?? attachmentContextUnits;
    const job = { request, messageId, inputBytes, documents: new Map(documents),
      pageTool: createPageTool(request, pageTextBudget === undefined ? undefined : provider.pageReader, async count => {
        // Reader input varies with page size. Reserve only after selection and settle both models' actual usage.
        const limit = Math.min(12_288, contextRoom);
        if (limit < 512) throw new ProviderError("PAGE_CONTEXT_LIMIT", "本轮剩余上下文不足以阅读网页，请新建对话。");
        const output = provider.outputBudget?.(request.reasoningEffort) ?? provider.model.maxOutputTokens;
        const extra = count * 32_768 + attachmentContextUnits + limit + 2 * output;
        if (!await extendChatReservation(db, deviceId, requestId, request.modelKey, units,
          extra, Number(env.GLOBAL_DAILY_UNITS), Date.now())) {
          throw new ProviderError("DAILY_QUOTA", "本次网页阅读所需额度不足，请稍后再试。");
        }
        return limit;
      }),
      refineGoogleSearch: provider.refineGoogleSearch && request.searchMode !== "off" && !retry
        ? googleRefinement(request.messages, googleHistory, provider.refineGoogleSearch) : undefined,
      webImageReadLimit: readLimit, replaceGroundingText,
      webImageEditing: Boolean(webImageEditing && canEditWebImages(provider, request)),
      reserveWebImageRead: readLimit && webImageRoundUnits !== undefined ? async (count: number) => {
        signal.throwIfAborted();
        if (!Number.isSafeInteger(count) || count < 1 || count > readLimit) return false;
        if (count * imageContextUnits > contextRoom) {
          throw new ProviderError("WEB_IMAGE_CONTEXT_LIMIT", "这次读取的文件和图片超出上下文上限，请减少图片数量或新建对话。");
        }
        return extendChatReservation(db, deviceId, requestId, request.modelKey, units,
          webImageRoundUnits + count * imageContextUnits, Number(env.GLOBAL_DAILY_UNITS), Date.now());
      } : undefined,
      artifacts: priorFiles,
      readArtifactTexts: bucket && artifactTextBudget !== undefined ? async (ids: string[], signal: AbortSignal) => {
        const selected = ids.map(id => priorFiles.get(id));
        const files = await readArtifactTexts(bucket, deviceId, request.conversationId, selected, contextRoom, signal);
        contextRoom -= selected.reduce((sum, file) => sum + (file?.size ?? 0), 0);
        return files;
      } : undefined,
      stageArtifact: bucket && key ? async (id: string, signal: AbortSignal) => {
        if (!artifacts?.some((artifact) => artifact.id === id)) throw new ProviderError("ARTIFACT_UNAVAILABLE", "引用的文件不可用。");
        const uploaded = await stageArtifact(key, fetcher, bucket, deviceId, id, signal);
        staged.push(uploaded);
        return uploaded;
      } : undefined,
      openSandbox: bucket && key ? async (fileIds: string[]) => {
        signal.throwIfAborted();
        sandboxTimeout = setTimeout(() => controller.abort(new DOMException("File processing timed out", "TimeoutError")), sandboxLimitMs);
        sandboxId = await createSandbox(key, fetcher, fileIds);
        return sandboxId;
      } : undefined,
    };
    if (request.fileOutput && !bucket) throw new ProviderError("FILE_OUTPUT_FORBIDDEN", "该模型暂未开放文件导出。");
    if (request.editSource !== undefined && !provider.model.imageEditing) throw new ProviderError("IMAGE_EDIT_FORBIDDEN", "该模型暂未开放图片编辑。");
    if (retry && !provider.model.webImageEditRetry) throw new ProviderError("IMAGE_EDIT_FORBIDDEN", "该模型暂未开放网页图片编辑。");
    signal.throwIfAborted();
    // Preparation consumes no chat tokens. Once dispatched, hold the reservation until usage is known.
    if (!retry) usage = undefined;
    // A saved edit already has the exact brief and source chosen on the first turn.
    const events: Iterable<ProviderEvent> | AsyncIterable<ProviderEvent> = retry
      ? [{ event: "done", data: { finishReason: "stop", usage }, imagePrompt: retry.prompt }]
      : provider.generate(job, signal);
    for await (const event of events) {
      if (event.event === "done") usage = event.data.usage;
      signal.throwIfAborted();
      if (event.event === "done") {
        if (event.imagePrompt) {
          if (!request.imageMode || !provider.generateImage) throw new ProviderError("IMAGE_FORBIDDEN", "这台设备未开通生图。");
          let source: ProviderImageSource | undefined;
          let webImageEdit: WebImageEditRecipe | null = retry ?? null;
          if (event.webEditImageNumber !== undefined) {
            const number = event.webEditImageNumber;
            const image = job.webImageEditing && Number.isSafeInteger(number) && number >= 1
              ? request.webImageReferences?.[number - 1] : undefined;
            if (!image) throw new ProviderError("IMAGE_EDIT_SOURCE_REQUIRED", "所选网页图片不可用，请重新选择。");
            webImageEdit = { image, prompt: event.imagePrompt };
          }
          if (webImageEdit) {
            source = { type: "webImage", imageUrl: webImageEdit.image.imageUrl };
          } else if (event.editImage) {
            source = editingSource(request);
            if (!source) throw new ProviderError("IMAGE_EDIT_SOURCE_REQUIRED", "找不到要编辑的图片，请重新选择。");
          }
          // Android 0.1.14 drops web references when retrying a reply marked as an image.
          // Keep an unsuccessful edit eligible for an ordinary retry with the original gallery.
          await emit({ event: "status", data: { phase: webImageEdit ? "reading_web_images" : "image", webImageEdit } });
          signal.throwIfAborted();
          if (!await claimChatImage(db, deviceId, requestId, request.modelKey, Date.now(), provider.imageGrant)) {
            throw new ProviderError("DAILY_IMAGE_QUOTA", "今日生图次数已达上限，或设备的生图权限已变更。");
          }
          signal.throwIfAborted();
          const bytes = await provider.generateImage(event.imagePrompt, signal, source);
          if (webImageEdit) await emit({ event: "status", data: { phase: "image", webImageEdit } });
          for (let offset = 0; offset < bytes.length; offset += imageChunkBytes) {
            signal.throwIfAborted();
            const chunk = bytes.subarray(offset, offset + imageChunkBytes);
            await emit({ event: "image", data: { index: offset / imageChunkBytes, base64: btoa(String.fromCharCode(...chunk)) } });
          }
          event.data.imageBytes = bytes.length;
          event.data.webImageEdit = webImageEdit;
        }
        if (bucket && (event.outputFiles?.length || event.inlineArtifacts?.length)) {
          const saved: Artifact[] = [];
          try {
            for (const file of event.outputFiles ?? []) {
              if (!key) throw new ProviderError("ARTIFACT_TRANSFER_FAILED", "暂时无法保存导出文件，请重试。", true);
              const bytes = await retrieveOutputFile(key, fetcher, file, signal);
              saved.push(await saveArtifact(bucket, deviceId, request.conversationId, file.name, bytes));
            }
            for (const file of event.inlineArtifacts ?? []) {
              signal.throwIfAborted();
              saved.push(await saveArtifact(bucket, deviceId, request.conversationId, file.name, file.bytes));
            }
          } catch (error) {
            await Promise.allSettled(saved.map(({ id }) => bucket.delete(artifactKey(deviceId, id))));
            throw error;
          }
          event.data.artifacts = saved;
        }
        for (const citation of event.data.citations ?? []) {
          const source = event.data.searchSuggestionsHtml ? groundingSourceHost(citation.url, citation.title) : undefined;
          const siteName = citation.siteName ?? knownCitationSite(source ?? new URL(citation.url).hostname) ?? source;
          if (siteName) citation.siteName = siteName;
        }
        await settleUsage();
        await emit({ event: "done", data: event.data });
        return;
      }
      await emit(event);
    }
    throw new Error("Provider ended before done");
  } catch (cause) {
    if (cause instanceof ProviderError) usage ??= cause.usage;
    const error = signal.reason?.name === "TimeoutError"
      ? gatewayError(requestId, "GENERATION_TIMEOUT", "生成超时，请重试。", true)
      : signal.aborted
        ? gatewayError(requestId, "GENERATION_STOPPED", "已停止生成。")
        : cause instanceof ProviderError
          ? gatewayError(requestId, cause.code, cause.message, cause.retryable)
          : gatewayError(requestId, "GENERATION_FAILED", "生成未完成，请重试。", true);
    if (!settled) await settleUsage();
    await emit({ event: "error", data: error });
  } finally {
    clearTimeout(timeout);
    if (sandboxTimeout !== undefined) clearTimeout(sandboxTimeout);
    const key = env.OPENAI_API_KEY?.trim();
    if (key && (staged.length || sandboxId)) {
      const cleanupTransport = openAIFetch(env);
      const files = createOpenAIFiles(key, request.modelKey, cleanupTransport);
      const cleanup = await Promise.allSettled([
        ...(sandboxId ? [deleteSandbox(key, cleanupTransport, sandboxId)] : []),
        ...staged.map((id) => files.remove(id, AbortSignal.timeout(5000))),
      ]);
      if (cleanup.some(({ status }) => status === "rejected")) console.warn(JSON.stringify({ requestId, code: "FILE_CLEANUP_FAILED" }));
    }
    console.info(JSON.stringify({ requestId, status: settled && usage ? "completed" : "unknown", elapsedMs: Date.now() - started, usage }));
  }
}

function legacyStream(c: GatewayContext, input: ReplyInput, googleHistory?: ChatRequest["googleSearchHistory"]) {
  c.header("Content-Type", "text/event-stream; charset=utf-8");
  return stream(c, async (writer) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const signal = c.req.raw.signal;
    writer.onAbort(cancel);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const heartbeat = setInterval(() => { void writer.write(": keep-alive\n\n"); }, 15_000);
    const task = runReply(c.env, input, controller, (event) => {
      if (!writer.aborted && !signal?.aborted) return writer.write(replyEvent(event));
    }, googleHistory).finally(() => {
      clearInterval(heartbeat);
      signal?.removeEventListener("abort", cancel);
    });
    c.executionCtx.waitUntil(task);
    await task;
  });
}

export function replyEvent({ event, data }: ChatEvent) {
  return ["event: " + event, "data: " + JSON.stringify(data), "", ""].join("\n");
}

export async function reserveReply(env: GatewayEnv["Bindings"], { request, deviceId, units }: ReplyInput) {
  const globalUnits = Number(env.GLOBAL_DAILY_UNITS);
  if (!Number.isSafeInteger(globalUnits) || globalUnits < 1) throw new Error("Invalid gateway quota configuration");
  const now = Date.now();
  const result = await reserve(env.DB, { requestId: request.requestId, deviceId, modelKey: request.modelKey, units, globalUnits, now });
  if (result === "reserved") return;
  const errors = {
    revoked: [401, "DEVICE_UNAUTHORIZED", "请重新配对设备。"],
    forbidden: [403, "MODEL_FORBIDDEN", "这台设备未开通该模型。"],
    duplicate: [409, "DUPLICATE_REQUEST", "该请求已提交。"],
    busy: [409, "GENERATION_IN_PROGRESS", "正在生成回复，请稍后重试。"],
    quota: [429, "DAILY_QUOTA", "今日额度已达上限。"],
  } as const;
  const [status, code, message] = errors[result];
  return Response.json(gatewayError(request.requestId, code, message, result === "busy"), {
    status, headers: status === 429 ? { "Retry-After": String(Math.ceil((86_400_000 - now % 86_400_000) / 1_000)) } : undefined,
  });
}

function replyStub(c: GatewayContext, requestId: string) {
  const namespace = c.env.REPLIES;
  return namespace?.get(namespace.idFromName(c.get("device").id + ":" + requestId));
}

export async function chatReply(c: GatewayContext) {
  const parsed = requestIdSchema.safeParse(c.req.param("id"));
  if (!parsed.success) return fail(c, 400, "INVALID_REQUEST_ID", "回复编号有误。");
  const requestId = parsed.data;
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);
  const stub = replyStub(c, requestId);
  if (!stub) return fail(c, 404, "REPLY_UNAVAILABLE", "服务端暂存的回复已过期或不存在。");
  const url = new URL("https://reply.internal/" + requestId);
  return stub.fetch(url, { method: c.req.method });
}


function canEditWebImages(provider: ChatProvider, request: ChatRequest) {
  return Boolean(request.webImageReferences?.length && request.imageMode === "auto" && provider.model.webImageEditRetry);
}

function budgetWebImages(request: ChatRequest, provider: ChatProvider, imageSlots: number, textRoom: number, contextRoom: number) {
  const images = request.webImageReferences;
  if (images?.length && (provider.model.webImageReading || canEditWebImages(provider, request)) && request.imageMode !== "retry") {
    const editing = canEditWebImages(provider, request);
    const limit = provider.model.webImageReading ? Math.min(images.length, imageSlots, Math.floor(contextRoom / imageContextUnits)) : 0;
    for (let count = limit; count >= 0; count--) {
      const catalogUnits = encoder.encode(webImageCatalog(images, count, editing)).byteLength;
      if (catalogUnits <= textRoom && catalogUnits + count * imageContextUnits <= contextRoom) {
        return { count, catalogUnits, editing };
      }
    }
    if (editing) {
      const catalogUnits = encoder.encode(webImageCatalog(images, 0)).byteLength;
      if (catalogUnits <= textRoom) return { count: 0, catalogUnits, editing: false };
    }
  }
  // Optional reference metadata must fit before it can be forwarded with the user's question.
  delete request.webImageReferences;
  return { count: 0, catalogUnits: 0, editing: false };
}

export async function chat(c: GatewayContext) {
  const raw: unknown = await c.req.json().catch(() => null);
  const parsed = chatRequestSchema.safeParse(raw);
  if (!parsed.success) return fail(c, 400, "INVALID_CHAT", "聊天请求格式有误，请检查消息和模型设置。");

  const { googleSearchHistory, ...request } = parsed.data;
  c.set("requestId", request.requestId);
  c.header("X-Request-Id", request.requestId);
  const device = c.get("device");
  const provider = availableProviders(c.env, device.modelKeys).find(({ model }) => model.key === request.modelKey);
  if (!provider) return fail(c, 400, "UNKNOWN_MODEL", "该模型当前不可用。");
  if (!device.modelKeys.includes(modelGrant(request.modelKey))) return fail(c, 403, "MODEL_FORBIDDEN", "这台设备未开通该模型。");
  const model = provider.model;
  if (!model.imageSearch || request.searchMode === "off") delete request.imageSearch;
  if (request.fileOutput && !model.fileOutput) return fail(c, 403, "FILE_OUTPUT_FORBIDDEN", "该模型暂未开放文件导出。");
  if (request.editSource !== undefined && (!model.imageEditing || !validInlineImage(editingSource(request)?.data ?? ""))) {
    return fail(c, 400, "IMAGE_EDIT_SOURCE_REQUIRED", "找不到可编辑的图片，或图片格式有误。");
  }
  const liveSearch = model.liveSearch && request.searchMode !== "off";
  if (liveSearch && c.req.query("grounding") !== "1") {
    return fail(c, 400, "UNSUPPORTED_CAPABILITY", "请更新 App 后再使用 Gemini 联网搜索。");
  }
  if (request.reasoningEffort === "default" && (!model.reasoningEfforts.includes("default") || !Object.hasOwn(raw as object, "reasoningEffort"))) {
    request.reasoningEffort = model.defaultReasoningEffort ?? model.reasoningEfforts[0] ?? "default";
  }
  const historyEfforts = provider.supportedReasoningEfforts ?? model.reasoningEfforts;
  if (!model.searchModes.includes(request.searchMode) || !model.reasoningEfforts.includes(request.reasoningEffort) ||
      request.messages.some(({ reasoningEffort }) => reasoningEffort && reasoningEffort !== "default" && !historyEfforts.includes(reasoningEffort))) {
    return fail(c, 400, "UNSUPPORTED_CAPABILITY", "该模型不支持所选的搜索或推理设置。");
  }
  if (request.imageMode && !model.chatImageGeneration) {
    return fail(c, 403, "IMAGE_FORBIDDEN", "这台设备未开通聊天生图。");
  }
  if (request.webImageEditRetry && !model.webImageEditRetry) {
    return fail(c, 403, "IMAGE_EDIT_FORBIDDEN", "该模型暂未开放网页图片编辑。");
  }
  let inputBytes = 0;
  let attachmentUnits = 0;
  let contextImages = 0;
  const documentIds: string[] = [];
  for (const message of request.messages) {
    for (const part of message.parts) {
      if (part.type === "text") {
        inputBytes += encoder.encode(part.text).byteLength;
      } else if (part.type === "inlineImage") {
        if (!model.vision) return fail(c, 400, "VISION_UNSUPPORTED", "该模型未开放图片问答。");
        if (!validInlineImage(part.data)) return fail(c, 400, "INVALID_IMAGE", "图片不是有效的 JPEG，或超出了尺寸限制。");
        attachmentUnits += imageContextUnits;
        contextImages++;
      } else {
        if (!model.files || !provider.files) return fail(c, 400, "FILES_UNSUPPORTED", "该模型未开放文件问答。");
        documentIds.push(part.attachmentId);
      }
    }
  }
  const documents = new Map<string, ResolvedDocument>();
  const distinctIds = [...new Set(documentIds)];
  const resolved = await Promise.all(distinctIds.map((id) => resolveAttachment(c.env.DB, device.id, id, request.modelKey)));
  for (let index = 0; index < distinctIds.length; index++) {
    const document = resolved[index];
    if (!document) return fail(c, 404, "ATTACHMENT_UNAVAILABLE", "附件需要重新上传。");
    documents.set(distinctIds[index], document);
  }
  for (const id of documentIds) attachmentUnits += documents.get(id)!.inputTokens;

  const textUnits = inputBytes + request.messages.length * messageContextUnits + customInstructionsContextUnits(request.customInstructions);
  if (textUnits > textContextLimit(model.maxInputBytes, attachmentUnits)) {
    return attachmentUnits > 0
      ? fail(c, 413, "FILE_CONTEXT_LIMIT", "附件和聊天上下文超出上限，请拆小文件或新建对话。")
      : fail(c, 413, "CONTEXT_LIMIT", "聊天上下文已达上限，请新建对话。");
  }

  const bucket = c.env.ARTIFACTS;
  const artifacts = bucket && request.artifactReferences?.length ? (await Promise.all([...new Set(request.artifactReferences)]
    .map((id) => artifactMetadata(bucket, device.id, id, request.conversationId)))).filter((item) => item !== undefined) : undefined;
  const remainingContext = attachmentContextUnits - textUnits - attachmentUnits;
  const webImages = budgetWebImages(request, provider, maxContextImages - contextImages,
    textContextLimit(model.maxInputBytes, attachmentUnits) - textUnits, remainingContext);
  const fileRoom = remainingContext - webImages.catalogUnits;
  const artifactTextBudget = request.artifactReferences?.length && modelGrant(request.modelKey) === "gemini" ? fileRoom : undefined;
  const artifactUnits = artifactTextBudget === undefined ? 0 : Math.min(fileRoom,
    artifacts?.filter(file => isTextArtifact(file) && file.size <= fileRoom).reduce((sum, file) => sum + file.size, 0) ?? 0);
  const initialUnits = textUnits + webImages.catalogUnits + attachmentUnits + artifactUnits + (request.searchMode === "off" ? 0 : searchReservationUnits)
    + (request.imageMode ? imageToolReservationUnits : 0) + (provider.outputBudget?.(request.reasoningEffort) ?? model.maxOutputTokens);
  const otherRounds = provider.additionalReservation?.(request, initialUnits, 0) ?? 0;
  const input: ReplyInput = {
    deviceId: device.id, request, inputBytes, documents: [...documents], artifactTextBudget,
    ...(provider.pageReader && request.searchMode !== "off" ? { pageTextBudget: fileRoom } : {}),
    ...(liveSearch && c.req.query("replaceText") === "1" ? { replaceGroundingText: true } : {}),
    ...(webImages.editing ? { webImageEditing: true } : {}),
    ...(webImages.count ? { webImageReadLimit: webImages.count,
      webImageRoundUnits: (provider.additionalReservation?.(request, initialUnits, webImages.count) ?? 0) - otherRounds } : {}),
    ...(artifacts?.length ? { artifacts } : {}),
    // Image-only requests need a positive D1 lease and settle with zero chat tokens.
    units: request.webImageEditRetry ? 1 : initialUnits + otherRounds + (liveSearch && googleSearchHistory
      ? Math.max(...googleSearchHistory.map(({ answer }) => encoder.encode(answer).length)) : 0),
  };
  const stub = !liveSearch && c.req.query("resume") === "1" && c.env.RESUMABLE_CHAT !== "false"
    ? replyStub(c, request.requestId) : undefined;
  if (stub) {
    // Bind retries to the validated client request, before model defaults and attachment budgets are applied.
    const original = JSON.stringify({ ...parsed.data, googleSearchHistory: undefined });
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(original));
    return stub.fetch("https://reply.internal/" + request.requestId, {
      method: "POST", headers: { "X-Request-Digest": btoa(String.fromCharCode(...new Uint8Array(digest))) },
      body: JSON.stringify(input),
    });
  }
  const rejection = await reserveReply(c.env, input);
  return rejection ?? legacyStream(c, input, liveSearch ? googleSearchHistory : undefined);
}
