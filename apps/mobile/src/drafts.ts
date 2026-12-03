import { maxTextPartLength } from "@kuroneko/protocol/context-budget";

export type Draft = Readonly<{ text: string; fromVoice: boolean; shareId?: string }>;
export type SubmittedDraft = { key: string; value: Draft; accepted(conversationId: string): void };
export const emptyDraft: Draft = Object.freeze({ text: "", fromVoice: false });
export const draftKey = (id: string | null) => `composer:${id ?? "new"}`;

type DraftSlot = { draft: Draft; ready: boolean; problem: boolean };
type Persistence = { read(key: string): Promise<Draft>; write(key: string, draft: Draft): Promise<void> };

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
  async addSharedText(key: string, shareId: string, text: string) {
    const current = this.get(key).draft;
    const draft = current.shareId === shareId ? current : {
      text: [current.text, text].filter(Boolean).join("\n"), fromVoice: false, shareId,
    };
    if (draft.text.length > maxTextPartLength) throw new Error("分享文字超过单条消息上限，请先缩短当前草稿。");
    await this.set(key, draft);
    while (this.writes.has(key)) await this.writesFor(key);
    if (this.get(key).problem) throw new Error("草稿保存失败。请释放设备空间后重试，这次分享仍会保留。");
  }
  async accepted(key: string, sent: Draft, destination: string) {
    const current = this.get(key).draft;
    if (current === sent) return this.set(key, emptyDraft);
    // Edits typed while the first upload was running belong to the newly created chat.
    if (key !== destination && current.text) {
      await this.set(destination, current);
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
