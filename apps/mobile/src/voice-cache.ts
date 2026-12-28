import type { Voice } from "@kuroneko/protocol/voice";
import { speechByteLimit } from "@kuroneko/protocol/voice";

export type VoiceReceipt = { id: string; conversationId: string; digest: string; voice: Voice; truncated?: boolean };
const changed = new EventTarget();
let opening: Promise<IDBDatabase> | undefined;

function database() {
  if (!opening) {
    const request = indexedDB.open("kurochat-voice", 1);
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const reset = () => { if (opening === pending) opening = undefined; };
      request.onupgradeneeded = () => {
        const receipts = request.result.createObjectStore("receipts", { keyPath: "id" });
        receipts.createIndex("conversation", "conversationId");
        request.result.createObjectStore("audio");
      };
      request.onsuccess = () => {
        const db = request.result;
        if (opening !== pending) { db.close(); return; }
        db.onversionchange = () => { db.close(); reset(); };
        db.onclose = reset;
        resolve(db);
      };
      request.onerror = () => { reset(); reject(request.error); };
      request.onblocked = () => { reset(); reject(new Error("本机朗读缓存暂时不可用。")); };
    });
    opening = pending;
  }
  return opening;
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(change: (receipts: IDBObjectStore, audio: IDBObjectStore) => void) {
  const transaction = (await database()).transaction(["receipts", "audio"], "readwrite");
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("无法保存朗读。"));
    change(transaction.objectStore("receipts"), transaction.objectStore("audio"));
  });
  changed.dispatchEvent(new Event("change"));
}

export function subscribeVoiceCache(refresh: () => void) {
  changed.addEventListener("change", refresh);
  return () => changed.removeEventListener("change", refresh);
}

export function onVoiceCacheClearing(stop: (conversationId?: string) => void) {
  const listener = (event: Event) => stop((event as CustomEvent<string | null>).detail ?? undefined);
  changed.addEventListener("clearing", listener);
  return () => changed.removeEventListener("clearing", listener);
}

export async function voiceDigest(text: string) {
  if (!globalThis.crypto?.subtle) throw new Error("当前环境无法校验朗读缓存。");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function conversationVoices(conversationId: string): Promise<VoiceReceipt[]> {
  const store = (await database()).transaction("receipts").objectStore("receipts");
  return result(store.index("conversation").getAll(conversationId));
}

export async function recordedAudio(receipt: Omit<VoiceReceipt, "voice"> & { voice?: Voice }) {
  const tx = (await database()).transaction(["receipts", "audio"]);
  const [stored, audio]: [VoiceReceipt | undefined, Blob | undefined] = await Promise.all([
    result(tx.objectStore("receipts").get(receipt.id)), result(tx.objectStore("audio").get(receipt.id)),
  ]);
  if (stored?.digest === receipt.digest && (!receipt.voice || stored.voice === receipt.voice) &&
      stored.conversationId === receipt.conversationId && audio?.size && audio.size <= speechByteLimit(audio.type)) {
    return { audio, truncated: Boolean(stored.truncated) };
  }
}

export async function saveVoice(receipt: VoiceReceipt, blob: Blob, signal: AbortSignal) {
  if (!blob.size || blob.size > speechByteLimit(blob.type)) throw new Error("无法保存这段朗读。");
  return write((receipts, audio) => {
    if (signal.aborted) return;
    receipts.put(receipt);
    audio.put(blob, receipt.id);
  });
}

export function forgetVoiceReply(id: string, expected?: VoiceReceipt) {
  return write((receipts, audio) => {
    const remove = () => { receipts.delete(id); audio.delete(id); };
    if (!expected) return remove();
    // An asynchronous retry may already have replaced the recording for this message.
    const request = receipts.get(id);
    request.onsuccess = () => {
      const current = request.result as VoiceReceipt | undefined;
      if (current?.conversationId === expected.conversationId && current.digest === expected.digest &&
          current.voice === expected.voice) remove();
    };
  });
}

export function clearVoices(conversationId?: string) {
  // Invalidate in-flight synthesis before queuing the IndexedDB delete transaction.
  changed.dispatchEvent(new CustomEvent("clearing", { detail: conversationId ?? null }));
  return write((receipts, audio) => {
    if (conversationId === undefined) { receipts.clear(); audio.clear(); return; }
    const rows = receipts.index("conversation").openKeyCursor(conversationId);
    rows.onsuccess = () => {
      const row = rows.result;
      if (!row) return;
      receipts.delete(row.primaryKey);
      audio.delete(row.primaryKey);
      row.continue();
    };
  });
}
