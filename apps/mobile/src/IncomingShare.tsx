import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { useEffect, useRef, useState } from "react";
import { Share2, X } from "lucide-react";
import { maxOriginalImageBytes } from "@kuroneko/protocol/images";
import { maxDocumentBytes } from "@kuroneko/protocol/documents";

export type SharedItem = { id: string; text?: string; name?: string; mime?: string; uri?: string; error?: string };
const bridge = registerPlugin<{
  pending(): Promise<{ item: SharedItem | null }>;
  finish(input: { id: string }): Promise<void>;
  addListener(name: "changed", event: () => void): Promise<PluginListenerHandle>;
}>("KuroChatShare");

export async function sharedFile(item: SharedItem) {
  if (!item.name) return;
  if (!item.uri || !item.uri.startsWith("file:///")) throw new Error("分享文件已过期，请重新分享。");
  const response = await fetch(Capacitor.convertFileSrc(item.uri));
  if (!response.ok || !response.body) throw new Error("无法读取分享文件，请重新分享。");
  const image = item.mime?.startsWith("image/") || /\.(?:jpe?g|png|webp|gif|heic|heif)$/i.test(item.name);
  const limit = image ? maxOriginalImageBytes : maxDocumentBytes;
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("分享文件过大，请压缩后再试。");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!size) throw new Error("分享文件内容为空。");
  return new File(chunks, item.name, { type: item.mime });
}

export function IncomingShare({ receive, disabled, hasAttachment }: {
  receive(item: SharedItem): Promise<void>; disabled: boolean; hasAttachment: boolean;
}) {
  const [item, setItem] = useState<SharedItem | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const consumed = useRef("");
  const locked = useRef(false);
  useEffect(() => {
    if (Capacitor.getPlatform() !== "android") return;
    let active = true;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void bridge.pending().then((result) => {
        if (active && revision === current) setItem(result.item);
      }).catch(() => { if (active) setError("无法读取系统分享。"); });
    };
    const listener = bridge.addListener("changed", refresh);
    void listener.then(() => { if (active) refresh(); }).catch(() => undefined);
    return () => { active = false; void listener.then((sub) => sub.remove()).catch(() => undefined); };
  }, []);
  useEffect(() => { setError(""); }, [item?.id]);

  async function finish(add: boolean) {
    if (!item || locked.current) return;
    locked.current = true;
    setWorking(true);
    setError("");
    try {
      if (add && consumed.current !== item.id) {
        await receive(item);
        consumed.current = item.id;
      }
      await bridge.finish({ id: item.id });
    } catch (e) { setError(e instanceof Error ? e.message : "未能处理这次分享。"); }
    finally { locked.current = false; setWorking(false); }
  }
  if (!item) return null;
  const conflict = hasAttachment && Boolean(item.name);
  return <div className="composer-banner shared-item" role="status">
    <Share2 size={16} aria-hidden="true" />
    <div className="banner-text">
      <strong>{item.error ? "无法接收分享" : "来自其他应用"}</strong>
      <div>{error || item.error || (conflict ? "请先发送或移除草稿中的附件。" : item.name || item.text)}</div>
    </div>
    {!item.error && <button type="button" className="banner-action" disabled={disabled || conflict || working}
      onClick={() => void finish(true)}>{working ? "处理中…" : "加入草稿"}</button>}
    <button type="button" className="banner-dismiss" disabled={working} aria-label="忽略这次分享" onClick={() => void finish(false)}>
      <X size={14} />
    </button>
  </div>;
}
