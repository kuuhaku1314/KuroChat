import { ArrowUpRight, FileText, LoaderCircle, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { maxSummaryLength, type SummaryRequest, type SummaryResponse } from "@kuroneko/protocol";
import { fetchSummary } from "./api";
import { createId, type Conversation, type Message } from "./chat-model";
import { CopyButton } from "./CopyButton";
import { summarySource, type Handoff } from "./handoff";
import { draftKey, handoffConflict } from "./drafts";
import { drafts } from "./storage";
import { Panel } from "./Panels";
import { errorText } from "./use-chat";

type Source = {
  token: string;
  conversation: Conversation;
  label: string;
  messages: Message[];
  draftText: string;
  openDraft(): void;
  session: Omit<SummaryRequest, "turns" | "requestId">;
};

// The conversation survives a detour to the other draft, but is replaced on
// each send. Keep unfinished edits in memory only for this version of the chat.
const previews = new WeakMap<Conversation, SummaryResponse>();
const destinationKey = draftKey(null);
const destination = () => drafts.get(destinationKey);

export function HandoffPanel({ source, draft, close, save, onBusyChange }: {
  onBusyChange?(busy: boolean): void;
  source?: Source;
  draft?: Handoff;
  close(): void;
  save(value: Handoff): Promise<void>;
}) {
  const cached = source && previews.get(source.conversation);
  const [text, setText] = useState<string | undefined>(draft?.summary ?? cached?.summary);
  const [usage, setUsage] = useState<SummaryResponse["usage"]>(cached?.usage);
  const slot = useSyncExternalStore(drafts.subscribe, destination, destination);
  const creating = Boolean(source);
  useEffect(() => { if (creating) void drafts.load(destinationKey); }, [creating]);
  const conflict = source && handoffConflict(slot.draft, source.draftText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const title = (draft?.title ?? source?.conversation.title ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .slice(0, 80).replace(/[\uD800-\uDBFF]$/, "").trim() || "上一段对话";
  const [content] = useState(() => {
    if (!source) return;
    try { return summarySource(source.messages); }
    catch (cause) { return { problem: errorText(cause) }; }
  });
  const preview = text !== undefined;

  function editText(value: string) {
    setText(value);
    setError("");
    if (!source) return;
    if (value.trim()) previews.set(source.conversation, { summary: value, usage });
    else previews.delete(source.conversation);
  }

  async function submit() {
    if (controller.current) return;
    const operation = new AbortController();
    controller.current = operation;
    if (preview) onBusyChange?.(true);
    setBusy(true);
    setError("");
    try {
      if (source) {
        await drafts.load(destinationKey);
        if (operation.signal.aborted) return;
        const target = destination();
        if (target.problem) throw new Error("无法读取新对话的草稿，请检查本机存储。");
        if (handoffConflict(target.draft, source.draftText)) return;
      }
      if (text !== undefined) {
        if (!text.trim()) return;
        await save({ title, summary: text.trim() });
        if (source) previews.delete(source.conversation);
      } else if (source && content && "turns" in content) {
        const result = await fetchSummary({ ...source.session, requestId: createId(), turns: content.turns },
          source.token, operation.signal);
        if (operation.signal.aborted) return;
        previews.set(source.conversation, result);
        setText(result.summary);
        setUsage(result.usage);
      }
    } catch (cause) {
      if (!operation.signal.aborted) setError(errorText(cause));
    } finally {
      controller.current = null;
      if (preview) onBusyChange?.(false);
      if (!operation.signal.aborted) setBusy(false);
    }
  }

  return (
    <Panel title={draft ? "编辑摘要" : preview ? "确认对话摘要" : "带摘要开启新对话"}
      subtitle={title} close={() => { if (!preview) controller.current?.abort(); if (!preview || !controller.current) close(); }}>
      <div className="handoff-panel">
        {preview ? <>
          <p>摘要会随新对话的第一条消息发送。可以先核对或修改。</p>
          <textarea rows={9} value={text} aria-label="对话摘要" maxLength={maxSummaryLength}
            onChange={event => editText(event.target.value)} disabled={busy} />
          <div className="textarea-footer">
            <span className="quiet">{text.length} / {maxSummaryLength} 字</span>
            <CopyButton text={text} />
          </div>
          {usage && <details className="handoff-usage">
            <summary>本次摘要用量</summary>
            <p>输入 {usage.inputTokens.toLocaleString()} · 输出 {usage.outputTokens.toLocaleString()} token</p>
            {usage.cachedInputTokens !== undefined && <p>其中命中缓存 {usage.cachedInputTokens.toLocaleString()} token</p>}
          </details>}
        </> : source && content && ("problem" in content ? <p role="alert">{content.problem}</p> : <>
          <p>用 {source.label} 整理这 {content.turns.length} 轮对话的重点、已确定的事项和下一步。原对话保持不变。</p>
          <p className="quiet">生成摘要会调用一次模型，整理对话文字和工具结果。草稿不会发给模型。
            {content.excludedMedia && "图片和文件原件不会带过去，需要时可重新添加。"}
            {content.omittedGrounding && "Google 搜索轮次仅保留提问。"}
          </p>
        </>)}
        {conflict && source && !busy ? <>
          <p className="form-error" role="alert">{conflict}</p>
          <button type="button" className="secondary-button" onClick={source.openDraft}>查看已有草稿</button>
        </> : <>
          {error && <p className="form-error" role="alert">{error}</p>}
          {(preview || content && "turns" in content) &&
          <button className="primary-button" type="button" disabled={busy || creating && !slot.ready || preview && !text.trim()} onClick={() => void submit()}>
            {busy ? <LoaderCircle size={17} className="spin" /> : preview ? <ArrowUpRight size={17} /> : <FileText size={17} />}
            {busy ? preview ? "正在保存…" : "正在整理摘要…" : draft ? "保存修改" : preview ? "带到新对话" : "生成摘要"}
          </button>}
          {!busy && !preview && <button type="button" className="text-link-button" disabled={!slot.ready} onClick={() => editText("")}>自己填写摘要</button>}
        </>}
      </div>
    </Panel>
  );
}

export function HandoffChip({ value, disabled, edit, remove }: {
  value: Handoff; disabled?: boolean; edit(): void; remove(): void;
}) {
  return (
    <div className="draft-chip handoff-chip">
      <button className="draft-image-btn" type="button" aria-label="查看或编辑对话摘要" disabled={disabled} onClick={edit}>
        <FileText size={16} /><span className="draft-chip-name">摘要 · {value.title}</span>
      </button>
      <button className="draft-remove" type="button" aria-label="移除对话摘要" disabled={disabled} onClick={remove}><X size={15} /></button>
    </div>
  );
}
