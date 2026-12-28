import { Capacitor, registerPlugin } from "@capacitor/core";
import { answerDetail, modelKeySchema, reasoningEffort } from "@kuroneko/protocol";
import type { ReasoningEffort } from "@kuroneko/protocol";
import { decodeWebReferences, encodeWebReferences } from "./web-references";
import { readArtifacts } from "@kuroneko/protocol/artifacts";
import { readWebImageEdit } from "@kuroneko/protocol/web-images";
import { maxCustomInstructionsLength } from "@kuroneko/protocol/context-budget";
import type { Conversation, Message, Preferences } from "./chat-model";
import { defaultPreferences, liveSearchHistoryNotice, replySnapshot, retainedReply } from "./chat-model";
import { hasDeliveredImage } from "./reply-parts";
import { readReplyDetails } from "./message-details";
import { DraftBook, draftKey, emptyDraft, remainingDraft, type Draft, type SubmittedDraft } from "./drafts";
import { readHandoff } from "./handoff";
import { documentFiles, readDocument } from "./documents";
import type { ChatDocument } from "./documents";
import { imageFiles, readImageMetadata } from "./images";
import { messageHitLimit, searchBrowserMessages, searchMessagesSql } from "./history-search";
import type { MessageHit } from "./history-search";
import { clearVoices, forgetVoiceReply } from "./voice-cache";

type Value = string | number | null;
type Statement = { sql: string; params?: Value[] };
type BackupCounts = { conversations: number; messages: number };
type Cancelled = { cancelled: true };
export type BackupExport = BackupCounts | Cancelled;
export type BackupPreview = BackupCounts & { previewId: string; skipped: number };
export type BackupImport = BackupCounts & { skipped: number; instructionsRestored: boolean };
type NativeStorage = {
  query(input: Statement): Promise<{ rows: unknown[] }>;
  transaction(input: { statements: Statement[] }): Promise<void>;
  getToken(): Promise<{ token: string | null }>;
  setToken(input: { token: string }): Promise<void>;
  clearToken(): Promise<void>;
  copy(input: { text: string }): Promise<void>;
  exportBackup(input: { textOnly: boolean }): Promise<BackupExport>;
  previewBackup(): Promise<BackupPreview | Cancelled>;
  confirmImport(input: { previewId: string }): Promise<BackupImport>;
  discardImport(input: { previewId: string }): Promise<void>;
  saveImage(input: { id: string; name: string; mimeType: string; original: boolean }): Promise<{ cancelled: boolean }>;
  saveArtifact(input: { id: string; name: string; mimeType: string }): Promise<{ cancelled: boolean }>;
};

const native = Capacitor.isNativePlatform();
const Native = registerPlugin<NativeStorage>("KuronekoStorage");
const browserKey = "kuroneko-chat-local-v1";
const tokenKey = "kuroneko-chat-preview-token";
type Attempt = { user: Message; reply: Message };
type Snapshot = { conversations: Conversation[]; messages: Record<string, Message[]>; preferences: Preferences; attempts?: Record<string, Attempt>; imageOffsets?: true };
const lostAttempt = "重新发送时应用已关闭，已保留原来的问答。";

function parseStored<T>(value: string): T | undefined {
  try { return JSON.parse(value); }
  catch { return; }
}

function readAttempt(value: unknown, id: string) {
  const row = (typeof value === "string" ? parseStored(value) : value) as Attempt | undefined;
  if (row?.user?.role !== "user" || typeof row.user.id !== "string" || typeof row.user.text !== "string" ||
      row.reply?.role !== "assistant" || row.reply.id !== id || typeof row.reply.text !== "string") return;
  return row;
}

function attemptForStorage(user: Message, reply: Message): Attempt {
  const { replacing: _previous, ...candidate } = reply;
  return { user, reply: candidate };
}

// Match SQLite's edit update. The original user message owns its immutable
// metadata, including the summary carried into the first question.
function editedQuestion(original: Message, edited: Message): Message {
  return { ...original, text: edited.text, reasoningEffort: edited.reasoningEffort, document: edited.document };
}

function showAttempts(messages: Message[], attempts: Record<string, Attempt>) {
  const history = [...messages];
  for (let i = 1; i < history.length; i++) {
    const reply = history[i];
    const user = history[i - 1];
    const pending = readAttempt(attempts[reply.id], reply.id);
    if (!pending || pending.user.id !== user.id) continue;
    history[i - 1] = editedQuestion(user, pending.user);
    history[i] = { ...pending.reply, status: "interrupted", replacing: { user, reply } };
  }
  return history;
}

function saveAttempt(attempt: Attempt): Statement {
  return {
    sql: "INSERT OR REPLACE INTO reply_attempts (reply_id,request_id,data) VALUES (?,?,?)",
    params: [attempt.reply.id, attempt.reply.resumeRequestId ?? null, JSON.stringify(attempt)],
  };
}

export function forgetReplacedMedia(previous: Message, reply: Message) {
  void forgetVoiceReply(reply.id).catch(() => undefined);
  if (previous.image && previous.image.id !== reply.image?.id) {
    void imageFiles.remove(previous.image.id).catch(() => undefined);
  }
}

type ReplyWriter = { reply: Message; attemptUser?: Message; writes: Promise<void> };

// Image delivery, the final event and background checkpoints can race. Commit the
// replacement in the same transaction as its edited question before retiring any
// media. A failed write keeps the live attempt intact for the next checkpoint.
export function queueReplyCheckpoint(run: ReplyWriter, onReplaced: () => void) {
  const { reply, attemptUser } = run;
  const snapshot = replySnapshot(reply);
  const previous = reply.status === "completed" || hasDeliveredImage(reply) ? reply.replacing : undefined;
  if (previous) delete snapshot.replacing;
  run.writes = run.writes.catch(() => undefined).then(async () => {
    await storage.checkpoint(snapshot, attemptUser);
    // A second snapshot may already be queued for the very same replacement.
    if (!previous || reply.replacing !== previous) return;
    delete reply.replacing;
    forgetReplacedMedia(previous.reply, reply);
    onReplaced();
  });
  return run.writes;
}

function readBrowser(): Snapshot {
  const raw = localStorage.getItem(browserKey);
  if (raw) {
    const data = parseStored<Snapshot>(raw);
    if (Array.isArray(data?.conversations) && data.messages && typeof data.messages === "object" &&
        Object.values(data.messages).every(Array.isArray)) return data;
    // Keep the original snapshot and its files available for recovery. If
    // the copy cannot be stored, fail before any write can overwrite it.
    if (localStorage.getItem(browserKey + ":unreadable") !== raw) {
      localStorage.setItem(browserKey + ":unreadable", raw);
    }
  }
  return { conversations: [], messages: {}, preferences: defaultPreferences };
}

function writeBrowser(update: (data: Snapshot) => void) {
  const data = readBrowser();
  update(data);
  localStorage.setItem(browserKey, JSON.stringify(data));
}

function readCustomInstructions(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, maxCustomInstructionsLength) : "";
}

async function query<T>(sql: string, params: Value[] = []) {
  const { rows } = await Native.query({ sql, params });
  return rows as T[];
}

const transaction = (...statements: Statement[]) => Native.transaction({ statements });

async function upgradeImagePositions() {
  const marker = "image-offsets-v1";
  if ((await query("SELECT 1 FROM settings WHERE key=?", [marker])).length) return;
  // Prior releases always rendered the image first. Leave pending jobs to replay
  // their original stream. Do not require sqlite's optional JSON extension.
  const rows = await query<{ id: string; details: string | null }>(
    "SELECT id,details_json AS details FROM messages WHERE role='assistant' AND image_generation=1 AND image_json IS NOT NULL AND resume_request_id IS NULL");
  const statements: Statement[] = [];
  for (const row of rows) {
    try {
      const details = row.details ? JSON.parse(row.details) : {};
      if (!details || typeof details !== "object" || Array.isArray(details) || details.imageAt !== undefined) continue;
      statements.push({ sql: "UPDATE messages SET details_json=? WHERE id=?", params: [JSON.stringify({ ...details, imageAt: 0 }), row.id] });
    } catch { /* Keep malformed metadata intact, including the original text and file. */ }
  }
  await transaction(...statements, { sql: "INSERT OR REPLACE INTO settings(key,value) VALUES (?, '1')", params: [marker] });
}

// Use a stable property order for both saving and the conditional SQLite
// cleanup. Spreading a shared draft or loading one can reorder its fields.
function draftJson({ text, fromVoice, shareId, handoff, handoffModelKey }: Draft) {
  return JSON.stringify({ text, fromVoice, shareId, handoff: handoff && { title: handoff.title, summary: handoff.summary },
    handoffModelKey: handoff && handoffModelKey });
}

export const drafts = new DraftBook({
  async read(key) {
    const raw = native ? (await query<{ value: string }>("SELECT value FROM settings WHERE key=?", [key]))[0]?.value
      : localStorage.getItem(key);
    if (!raw) return emptyDraft;
    const draft = parseStored<Draft>(raw);
    const handoff = key === draftKey(null) ? readHandoff(draft?.handoff) : undefined;
    return typeof draft?.text === "string" ? { text: draft.text, fromVoice: draft.fromVoice === true,
      ...(typeof draft.shareId === "string" ? { shareId: draft.shareId } : {}),
      ...(handoff ? { handoff, handoffModelKey: modelKeySchema.safeParse(draft.handoffModelKey).data } : {}) } : emptyDraft;
  },
  async write(key, draft) {
    const keep = draft.text || draft.handoff;
    if (native) return transaction(keep
      ? { sql: "INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)", params: [key, draftJson(draft)] }
      : { sql: "DELETE FROM settings WHERE key=?", params: [key] });
    if (keep) localStorage.setItem(key, draftJson(draft));
    else localStorage.removeItem(key);
  },
});

function submittedDraftChange({ key, value }: SubmittedDraft) {
  const current = drafts.get(key).draft;
  const remaining = remainingDraft(current, value);
  if (remaining === current) return { key, expected: draftJson(value) };
  return { key, expected: draftJson(current), replacement: remaining.text ? draftJson(remaining) : undefined };
}

function storedArtifacts(json: string | null) {
  if (!json) return;
  try { return readArtifacts(JSON.parse(json)); }
  catch { return; }
}

async function attachments(conversationId?: string) {
  if (!native) {
    const { messages } = readBrowser();
    const relevant = conversationId ? messages[conversationId] ?? [] : Object.values(messages).flat();
    return {
      images: relevant.flatMap(({ image }) => image ? [image.id] : []),
      documents: relevant.flatMap(({ document }) => document ? [document] : []),
    };
  }
  const rows = await query<{ imageJson: string | null; documentJson: string | null }>(
    `SELECT image_json AS imageJson,document_json AS documentJson FROM messages
     WHERE (image_json IS NOT NULL OR document_json IS NOT NULL)${conversationId ? " AND conversation_id=?" : ""}`,
    conversationId ? [conversationId] : [],
  );
  const images: string[] = [];
  const documents: ChatDocument[] = [];
  for (const { imageJson, documentJson } of rows) {
    const image = readImageMetadata(imageJson);
    const document = readDocument(documentJson);
    if (image) images.push(image.id);
    if (document) documents.push(document);
  }
  return { images, documents };
}

async function removeChatFiles({ images, documents }: Awaited<ReturnType<typeof attachments>>, conversationId?: string) {
  const [voiceCacheCleared] = await Promise.all([
    clearVoices(conversationId).then(() => true, () => false),
    ...images.map(imageFiles.remove), ...documents.map(documentFiles.remove),
  ]);
  return { documents, voiceCacheCleared };
}

export const storage = {
  async lastConversation() {
    if (native) return (await query<{ value: string }>("SELECT value FROM settings WHERE key='composer-location'"))[0]?.value;
    return localStorage.getItem("composer-location");
  },
  async rememberConversation(id: string | null) {
    const value = id ?? "new";
    if (native) return transaction({ sql: "INSERT OR REPLACE INTO settings(key,value) VALUES ('composer-location',?)", params: [value] });
    localStorage.setItem("composer-location", value);
  },
  exportBackup: (textOnly = false) => Native.exportBackup({ textOnly }),
  previewBackup: () => Native.previewBackup(),
  confirmImport: (previewId: string) => Native.confirmImport({ previewId }),
  discardImport: (previewId: string) => Native.discardImport({ previewId }),
  saveImage: (input: Parameters<NativeStorage["saveImage"]>[0]) => Native.saveImage(input),
  saveArtifact: (input: Parameters<NativeStorage["saveArtifact"]>[0]) => Native.saveArtifact(input),
  async open() {
    if (native) {
      const { customInstructions } = await storage.preferences();
      const attempts = await query<{ id: string; data: string; requestId: string | null; details: string | null }>(
        "SELECT reply_id AS id, data, request_id AS requestId, details_json AS details FROM reply_attempts JOIN messages ON messages.id=reply_id");
      const abandoned = attempts.flatMap(row => {
        const attempt = readAttempt(row.data, row.id);
        if (row.requestId && attempt?.reply.resumeRequestId === row.requestId) return [];
        return [{ id: row.id, details: readReplyDetails(row.details), failedAttempt: readReplyDetails(attempt?.reply.details) }];
      });
      await transaction(
        ...abandoned.flatMap(row => [{
          sql: "UPDATE messages SET error=CASE WHEN error=? THEN error ELSE ? END,details_json=? WHERE id=?",
          params: [liveSearchHistoryNotice, lostAttempt,
            JSON.stringify({ ...row.details, failedAttempt: row.failedAttempt }), row.id],
        }, { sql: "DELETE FROM reply_attempts WHERE reply_id=?", params: [row.id] }]),
        { sql: "UPDATE messages SET status='interrupted' WHERE status='streaming'" },
        { sql: "UPDATE conversations SET custom_instructions=? WHERE custom_instructions IS NULL", params: [customInstructions] },
      );
      // A failed migration rolls back independently and can retry on the next launch.
      await upgradeImagePositions().catch(() => undefined);
    } else {
      writeBrowser((data) => {
        const customInstructions = readCustomInstructions(data.preferences?.customInstructions);
        for (const conversation of data.conversations) conversation.customInstructions ??= customInstructions;
        for (const messages of Object.values(data.messages)) {
          for (const message of messages) {
            if (message.status === "streaming") message.status = "interrupted";
            const attempt = readAttempt(data.attempts?.[message.id], message.id);
            if (data.attempts?.[message.id] && !attempt?.reply.resumeRequestId) {
              if (attempt) Object.assign(message, retainedReply(message, attempt.reply, lostAttempt));
              delete data.attempts[message.id];
            }
            if (!data.imageOffsets && message.role === "assistant" && message.imageGeneration &&
                message.image && !message.resumeRequestId && message.details?.imageAt === undefined) {
              message.details = { ...message.details, imageAt: 0 };
            }
          }
        }
        data.imageOffsets = true;
      });
      if (localStorage.getItem(browserKey + ":unreadable")) return;
    }
    const { images, documents } = await attachments();
    await Promise.all([imageFiles.prune(new Set(images)), documentFiles.prune(new Set(documents.map(({ id }) => id)))]);
  },
  async conversations() {
    const list = native ? (await query<Conversation & { effort: string | null }>(`
      SELECT id,title,model_key AS modelKey,created_at AS createdAt,updated_at AS updatedAt,pinned_at AS pinnedAt,
             custom_instructions AS customInstructions,reasoning_effort AS effort,answer_detail AS answerDetail
      FROM conversations ORDER BY updated_at DESC
    `)).map(({ effort, ...conversation }) => ({ ...conversation, reasoningEffort: reasoningEffort.safeParse(effort).data }))
      : readBrowser().conversations;
    return list.map(item => ({
      ...item,
      answerDetail: answerDetail.safeParse(item.answerDetail).data,
      pinnedAt: item.pinnedAt && Number.isSafeInteger(item.pinnedAt) && item.pinnedAt > 0 ? item.pinnedAt : undefined,
    })).sort((left, right) => right.updatedAt - left.updatedAt);
  },
  async searchMessages(text: string): Promise<MessageHit[]> {
    const term = text.trim();
    if (!term) return [];
    return native ? query<MessageHit>(searchMessagesSql, [term, messageHitLimit]) : searchBrowserMessages(readBrowser().messages, term);
  },
  async messages(conversationId: string) {
    if (!native) {
      const data = readBrowser();
      const messages = (data.messages[conversationId] ?? []).map(message =>
        ({ ...message, details: readReplyDetails(message.details),
          webImageEdit: message.webImageEdit == null ? message.webImageEdit : readWebImageEdit(message.webImageEdit) }));
      return showAttempts(messages, data.attempts ?? {});
    }
    const rows = await query<Omit<Message, "imageGeneration" | "reasoningEffort" | "voiceReply"> & {
      imageJson: string | null; citationsJson: string | null; documentJson: string | null; artifactsJson: string | null;
      imageGeneration: number; effort: string | null; cancelling: number; detailsJson: string | null; attemptJson: string | null; voiceReply: number;
    }>(`
      SELECT id,role,text,status,error,created_at AS createdAt,image_json AS imageJson,
             citations_json AS citationsJson,document_json AS documentJson,image_generation AS imageGeneration,
             finish_reason AS finishReason,cancel_requested AS cancelling,voice_reply AS voiceReply,
             reasoning_effort AS effort,resume_request_id AS resumeRequestId,artifacts_json AS artifactsJson,details_json AS detailsJson,
             a.data AS attemptJson
      FROM messages LEFT JOIN reply_attempts a ON a.reply_id=messages.id WHERE conversation_id=? ORDER BY ordinal
    `, [conversationId]);
    const attempts = Object.fromEntries(rows.flatMap(row => {
      const attempt = row.attemptJson && readAttempt(row.attemptJson, row.id);
      return attempt ? [[row.id, attempt] as const] : [];
    }));
    const messages = rows.map(({ imageJson, citationsJson, documentJson, artifactsJson, imageGeneration, effort, cancelling, detailsJson, attemptJson: _attempt, voiceReply, ...message }) => ({
      voiceReply: voiceReply === 1,
      cancelRequested: cancelling === 1,
      ...message, image: readImageMetadata(imageJson), imageGeneration: imageGeneration === 1,
      ...decodeWebReferences(citationsJson), document: readDocument(documentJson),
      artifacts: storedArtifacts(artifactsJson),
      details: readReplyDetails(detailsJson),
      reasoningEffort: reasoningEffort.safeParse(effort).data,
    }));
    return showAttempts(messages, attempts);
  },
  async pendingReplies() {
    if (native) return query<{ conversationId: string; id: string }>(`
      SELECT conversation_id AS conversationId,id FROM messages
      WHERE resume_request_id IS NOT NULL OR id IN (SELECT reply_id FROM reply_attempts WHERE request_id IS NOT NULL)
      ORDER BY ordinal DESC
    `);
    const data = readBrowser();
    return Object.entries(data.messages).flatMap(([conversationId, messages]) =>
      messages.filter(({ id, resumeRequestId }) => resumeRequestId || data.attempts?.[id]?.reply.resumeRequestId)
        .map(({ id }) => ({ conversationId, id })));
  },
  async preferences(): Promise<Preferences> {
    let saved: Partial<Preferences>;
    if (native) {
      const [row] = await query<{ value: string }>("SELECT value FROM settings WHERE key='preferences'");
      saved = row ? parseStored<Partial<Preferences>>(row.value) ?? {} : {};
    } else {
      saved = readBrowser().preferences;
    }
    const voiceAutoplay = saved?.voiceAutoplay;
    return {
      ...defaultPreferences, ...saved,
      voiceAutoplay: voiceAutoplay === "voice" || voiceAutoplay === "off" ? voiceAutoplay : defaultPreferences.voiceAutoplay,
      customInstructions: readCustomInstructions(saved?.customInstructions),
      answerDetail: answerDetail.safeParse(saved?.answerDetail).data,
    };
  },
  async savePreferences(preferences: Preferences) {
    if (native) return transaction({
      sql: "INSERT OR REPLACE INTO settings (key,value) VALUES ('preferences',?)", params: [JSON.stringify(preferences)],
    });
    writeBrowser((data) => { data.preferences = preferences; });
  },
  async begin(
    conversation: Conversation, user: Message, reply: Message, regenerate: boolean,
    updatedDocuments: ReadonlyMap<string, ChatDocument>, submission?: SubmittedDraft,
  ) {
    while (submission && drafts.writesFor(submission.key)) await drafts.writesFor(submission.key);
    const change = submission && submittedDraftChange(submission);
    if (native) {
      const addMessage = (message: Message): Statement => ({
        sql: "INSERT INTO messages (id,conversation_id,role,text,status,error,created_at,image_json,document_json,image_generation,reasoning_effort,resume_request_id,citations_json,details_json,voice_reply) "
          + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params: [message.id, conversation.id, message.role, message.text, message.status, message.error, message.createdAt,
          message.image ? JSON.stringify(message.image) : null, message.document ? JSON.stringify(message.document) : null,
          message.imageGeneration ? 1 : 0, message.reasoningEffort ?? null, message.resumeRequestId ?? null,
          encodeWebReferences(message.citations, message.webImages, message.webImageEdit), message.details ? JSON.stringify(message.details) : null,
          message.voiceReply ? 1 : 0],
      });
      return transaction(
        {
          sql: "INSERT OR IGNORE INTO conversations "
            + "(id,title,model_key,created_at,updated_at,reasoning_effort,custom_instructions,answer_detail,pinned_at) VALUES (?,?,?,?,?,?,?,?,?)",
          params: [conversation.id, conversation.title, conversation.modelKey, conversation.createdAt, conversation.updatedAt,
            conversation.reasoningEffort ?? null, conversation.customInstructions, conversation.answerDetail ?? null, conversation.pinnedAt ?? null],
        },
        {
          sql: "UPDATE conversations SET updated_at=? WHERE id=?",
          params: [conversation.updatedAt, conversation.id],
        },
        ...(regenerate ? [saveAttempt(attemptForStorage(user, reply))] : [addMessage(user), addMessage(reply)]),
        ...(change ? [change.replacement
          ? { sql: "UPDATE settings SET value=? WHERE key=? AND value=?", params: [change.replacement, change.key, change.expected] }
          : { sql: "DELETE FROM settings WHERE key=? AND value=?", params: [change.key, change.expected] }] : []),
        ...Array.from(updatedDocuments, ([id, document]) => ({
          sql: "UPDATE messages SET document_json=? WHERE id=? AND conversation_id=?",
          params: [JSON.stringify(document), id, conversation.id],
        })),
      );
    }
    writeBrowser((data) => {
      const index = data.conversations.findIndex(({ id }) => id === conversation.id);
      if (index === -1) data.conversations.push(conversation);
      else data.conversations[index].updatedAt = conversation.updatedAt;
      const messages = data.messages[conversation.id] ??= [];
      for (const message of messages) {
        const updated = updatedDocuments.get(message.id);
        if (updated) message.document = updated;
      }
      if (regenerate) {
        (data.attempts ??= {})[reply.id] = attemptForStorage(user, reply);
      } else messages.push(user, reply);
    });
    try {
      if (change && localStorage.getItem(change.key) === change.expected) {
        if (change.replacement) localStorage.setItem(change.key, change.replacement);
        else localStorage.removeItem(change.key);
      }
    } catch { /* History is committed. DraftBook.accepted retries the separate localStorage write. */ }
  },
  async checkpoint(reply: Message, attemptUser?: Message) {
    if (reply.replacing && attemptUser && (reply.status === "streaming" || reply.resumeRequestId)) {
      const attempt = attemptForStorage(attemptUser, reply);
      if (native) return transaction(saveAttempt(attempt));
      writeBrowser(data => { (data.attempts ??= {})[reply.id] = attempt; });
      return;
    }
    if (native) return transaction(
      ...(attemptUser ? [{
        sql: "UPDATE messages SET text=?,reasoning_effort=?,document_json=? WHERE id=?",
        params: [attemptUser.text, attemptUser.reasoningEffort ?? null, attemptUser.document ? JSON.stringify(attemptUser.document) : null, attemptUser.id],
      }, { sql: "DELETE FROM reply_attempts WHERE reply_id=?", params: [reply.id] }] : []), {
      sql: "UPDATE messages SET text=?,status=?,error=?,citations_json=?,image_json=?,image_generation=?,resume_request_id=?,artifacts_json=?,finish_reason=?,cancel_requested=?,details_json=?,voice_reply=? WHERE id=?",
      params: [reply.text, reply.status, reply.error, encodeWebReferences(reply.citations, reply.webImages, reply.webImageEdit),
        reply.image ? JSON.stringify(reply.image) : null, reply.imageGeneration ? 1 : 0, reply.resumeRequestId ?? null,
        reply.artifacts?.length ? JSON.stringify(reply.artifacts) : null, reply.finishReason ?? null, reply.cancelRequested ? 1 : 0,
        reply.details ? JSON.stringify(reply.details) : null, reply.voiceReply ? 1 : 0, reply.id],
    });
    writeBrowser((data) => {
      for (const messages of Object.values(data.messages)) {
        const index = messages.findIndex(({ id }) => id === reply.id);
        if (index !== -1) {
          if (attemptUser) {
            messages[index - 1] = editedQuestion(messages[index - 1], attemptUser);
            if (data.attempts) delete data.attempts[reply.id];
          }
          messages[index] = reply;
          break;
        }
      }
    });
  },
  async rename(id: string, title: string, expectedTitle?: string) {
    if (native) {
      const sql = "UPDATE conversations SET title=? WHERE id=?";
      await transaction(expectedTitle === undefined
        ? { sql, params: [title, id] }
        : { sql: sql + " AND title=?", params: [title, id, expectedTitle] });
      if (expectedTitle === undefined) return true;
      const [item] = await query<{ title: string }>("SELECT title FROM conversations WHERE id=?", [id]);
      return item?.title === title;
    }
    let saved = false;
    writeBrowser((data) => {
      const conversation = data.conversations.find((item) => item.id === id);
      if (conversation && (expectedTitle === undefined || conversation.title === expectedTitle)) {
        conversation.title = title;
        saved = true;
      }
    });
    return saved;
  },
  async setPinned(id: string, pinned: boolean) {
    const pinnedAt = pinned ? Date.now() : undefined;
    if (native) {
      await transaction({ sql: "UPDATE conversations SET pinned_at=? WHERE id=?", params: [pinnedAt ?? null, id] });
    } else {
      writeBrowser(data => {
        const conversation = data.conversations.find(item => item.id === id);
        if (conversation) conversation.pinnedAt = pinnedAt;
      });
    }
    return pinnedAt;
  },
  async setReasoning(id: string, effort: ReasoningEffort) {
    if (native) return transaction({ sql: "UPDATE conversations SET reasoning_effort=? WHERE id=?", params: [effort, id] });
    writeBrowser((data) => {
      const conversation = data.conversations.find((item) => item.id === id);
      if (conversation) conversation.reasoningEffort = effort;
    });
  },
  async remove(id: string) {
    const files = await attachments(id);
    if (native) await transaction({ sql: "DELETE FROM conversations WHERE id=?", params: [id] },
      { sql: "DELETE FROM settings WHERE key=?", params: [draftKey(id)] });
    else writeBrowser((data) => {
      data.conversations = data.conversations.filter((item) => item.id !== id);
      for (const message of data.messages[id] ?? []) if (data.attempts) delete data.attempts[message.id];
      delete data.messages[id];
    });
    await drafts.set(draftKey(id), emptyDraft);
    return removeChatFiles(files, id);
  },
  async clear() {
    const files = await attachments();
    if (native) await transaction({ sql: "DELETE FROM conversations" }, { sql: "DELETE FROM settings WHERE key LIKE 'composer:%'" });
    else {
      writeBrowser((data) => { data.conversations = []; data.messages = {}; data.attempts = {}; });
      localStorage.removeItem(browserKey + ":unreadable");
      for (const key of Object.keys(localStorage)) if (key.startsWith("composer:")) localStorage.removeItem(key);
    }
    await drafts.clearMemory();
    return removeChatFiles(files);
  },
  async token() {
    return native ? (await Native.getToken()).token : sessionStorage.getItem(tokenKey);
  },
  async pair(token: string) {
    if (native) return Native.setToken({ token });
    sessionStorage.setItem(tokenKey, token);
  },
  async unpair() {
    if (native) return Native.clearToken();
    sessionStorage.removeItem(tokenKey);
  },
  async copy(text: string) {
    if (native) return Native.copy({ text });
    await navigator.clipboard.writeText(text);
  },
};
