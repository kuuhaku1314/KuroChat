import { modelKeySchema, type Model } from "@kuroneko/protocol";
import { maxTextPartLength } from "@kuroneko/protocol/context-budget";
import { readHandoff, type Handoff } from "./handoff.ts";

export type Draft = Readonly<{
  text: string; fromVoice: boolean; shareId?: string; handoff?: Handoff;
  /** Local routing for the unsent summary. Do not copy it into the message. */
  handoffModelKey?: string;
}>;
export type SubmittedDraft = { key: string; value: Draft; accepted(conversationId: string): void };
export const emptyDraft: Draft = Object.freeze({ text: "", fromVoice: false });
export const draftKey = (id: string | null) => `composer:${id ?? "new"}`;

export function modelForDraft(draft: Draft, models: Model[], selected: string, fallback?: Model) {
  // Preserve the intended recipient of the summary across restarts. If that
  // model is unavailable, require an explicit selection instead of rerouting.
  if (draft.handoff) return models.find(model => model.key === draft.handoffModelKey);
  return models.find(model => model.key === selected) ?? fallback;
}

type DraftSlot = { draft: Draft; ready: boolean; problem: boolean };
type Persistence = { read(key: string): Promise<Draft>; write(key: string, draft: Draft): Promise<void> };

function sameHandoff(left?: Handoff, right?: Handoff) {
  return left?.title === right?.title && left?.summary === right?.summary;
}

// Use the same check before generating, while editing, and again before the write.
export function handoffConflict(current: Draft, text: string, incoming?: Handoff) {
  if (current.handoff && !sameHandoff(current.handoff, incoming)) {
    return "新对话里还有另一份摘要，请先发送或移除它。";
  }
  if (current.text && current.text !== text) {
    return "新对话里已有其他草稿，请先处理后再带入摘要。";
  }
}

// A handoff belongs to the first question only, even if the next draft was
// typed into the same composer before the first upload finished.
export function remainingDraft(current: Draft, sent: Draft): Draft {
  if (current === sent) return emptyDraft;
  if (!current.handoff || !sameHandoff(current.handoff, sent.handoff)) return current;
  const { handoff: _consumed, handoffModelKey: _model, ...edited } = current;
  return edited.text ? edited : emptyDraft;
}

export class DraftBook {
  private slots = new Map<string, DraftSlot>();
  private reads = new Map<string, Promise<void>>();
  private writes = new Map<string, Promise<void>>();
  private listeners = new Set<() => void>();
  private initial: DraftSlot = { draft: emptyDraft, ready: false, problem: false };
  private readonly persistence: Persistence;
  constructor(persistence: Persistence) { this.persistence = persistence; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get = (key: string) => this.slots.get(key) ?? this.initial;
  writesFor(key: string) { return this.writes.get(key); }
  private publish(key: string, value: DraftSlot) {
    this.slots.set(key, value);
    for (const listener of this.listeners) listener();
  }
  load(key: string) {
    if (this.get(key).ready) return;
    if (!this.reads.has(key)) {
      const before = this.get(key);
      const read = this.persistence.read(key).then(draft => {
        if (before === this.get(key)) this.publish(key, { draft, ready: true, problem: false });
      }).catch(() => {
        if (before === this.get(key)) this.publish(key, { draft: emptyDraft, ready: true, problem: true });
      }).finally(() => this.reads.delete(key));
      this.reads.set(key, read);
    }
    return this.reads.get(key);
  }
  set(key: string, value: Draft | ((draft: Draft) => Draft)) {
    const draft = typeof value === "function" ? value(this.get(key).draft) : value;
    this.publish(key, { draft, ready: true, problem: false });
    const write = (this.writes.get(key) ?? Promise.resolve()).then(async () => {
      if (this.get(key).draft !== draft) return;
      try { await this.persistence.write(key, draft); }
      catch { if (this.get(key).draft === draft) this.publish(key, { draft, ready: true, problem: true }); }
    }).finally(() => { if (this.writes.get(key) === write) this.writes.delete(key); });
    this.writes.set(key, write);
    return write;
  }
  async stageHandoff(handoff: Handoff, modelKey: string, { text, fromVoice }: Draft = emptyDraft): Promise<void> {
    const incoming = readHandoff(handoff);
    if (!incoming) throw new Error("摘要格式有误，请重新生成。");
    if (!modelKeySchema.safeParse(modelKey).success) throw new Error("无法确认摘要使用的助手，请重新选择。");
    if (text.length > maxTextPartLength) throw new Error("草稿文字过长，请先缩短后再带入新对话。");
    const key = draftKey(null);
    await this.load(key);
    while (this.writes.has(key)) await this.writesFor(key);
    const previous = this.get(key);
    if (previous.problem) throw new Error("无法确认新对话的草稿，请先检查本机存储。");
    const current = previous.draft;
    const conflict = handoffConflict(current, text, incoming);
    if (conflict) throw new Error(conflict);
    if (current.handoff && current.text === text) return;
    const staged = { ...current, text, fromVoice, handoff: incoming, handoffModelKey: modelKey };
    await this.set(key, staged);
    while (this.writes.has(key)) await this.writesFor(key);
    const saved = this.get(key);
    if (saved.problem) {
      if (saved.draft === staged) this.publish(key, previous);
      throw new Error("摘要保存失败，请检查本机存储后重试。");
    }
    if (!sameHandoff(saved.draft.handoff, incoming)) throw new Error("新对话草稿已更改，请重新确认。");
  }
  async selectHandoffModel(modelKey: string) {
    const key = draftKey(null);
    const previous = this.get(key);
    if (!previous.draft.handoff || previous.draft.handoffModelKey === modelKey) return;
    const updated = { ...previous.draft, handoffModelKey: modelKey };
    await this.set(key, updated);
    if (this.get(key).draft === updated && this.get(key).problem) {
      this.publish(key, previous);
      throw new Error("无法保存摘要所选的助手，请检查本机存储。");
    }
  }
  async addSharedText(key: string, shareId: string, text: string) {
    await this.load(key);
    const current = this.get(key).draft;
    const draft = current.shareId === shareId ? current : {
      ...current, text: [current.text, text].filter(Boolean).join("\n"), fromVoice: false, shareId,
    };
    if (draft.text.length > maxTextPartLength) throw new Error("分享文字超过单条消息上限，请先缩短当前草稿。");
    await this.set(key, draft);
    while (this.writes.has(key)) await this.writesFor(key);
    if (this.get(key).problem) throw new Error("草稿保存失败。请释放设备空间后重试，这次分享仍会保留。");
  }
  async accepted(key: string, sent: Draft, destination: string) {
    const before = this.get(key).draft;
    const current = remainingDraft(before, sent);
    // A different handoff was staged after the user changed conversations.
    if (current.handoff) return;
    const cleanup = current !== before ? this.set(key, current) : undefined;
    if (cleanup && (!current.text || key === destination)) return cleanup;
    // Edits typed while the first upload was running belong to the newly created chat.
    if (key !== destination && current.text) {
      await Promise.all([cleanup, this.set(destination, current)]);
      // A newer edit may have replaced the queued copy. Wait for that write, too,
      // before clearing the only durable fallback in the new-conversation slot.
      while (this.writes.has(destination)) await this.writesFor(destination);
      if (!this.get(destination).problem && this.get(key).draft === current) {
        await this.set(key, emptyDraft);
      }
      return;
    }
    if (current !== sent && current.text === sent.text && current.fromVoice === sent.fromVoice) return this.set(key, current);
  }
  async clearMemory() {
    const keys = new Set([...this.slots.keys(), ...this.reads.keys()]);
    await Promise.all([...keys].map(key => this.set(key, emptyDraft)));
  }
}
