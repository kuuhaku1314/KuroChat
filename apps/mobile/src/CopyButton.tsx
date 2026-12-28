import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { storage } from "./storage";
import type { Message } from "./chat-model";
import { replyMarkdown } from "./reply-parts";

export function CopyButton({ text, reply, variant = "reply" }: { text: string; reply?: Message; variant?: "reply" | "code" | "user" }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const revision = useRef(0);
  useEffect(() => () => { revision.current++; clearTimeout(timer.current); }, []);

  async function copy() {
    const id = ++revision.current;
    clearTimeout(timer.current);
    try {
      await storage.copy(reply ? replyMarkdown(reply) : text);
      if (revision.current !== id) return;
      setState("copied");
    } catch {
      if (revision.current !== id) return;
      setState("error");
    }
    timer.current = setTimeout(() => setState("idle"), 2000);
  }

  const label = state === "copied"
    ? "已复制"
    : state === "error"
      ? "复制失败"
      : variant === "code"
        ? "复制代码"
        : "复制";

  if (variant === "code") {
    return (
      <button className={state === "copied" ? "code-copy copied" : "code-copy"} type="button"
        title={label} aria-label={label} onClick={() => void copy()}>
        {state === "copied" ? <Check size={14} strokeWidth={2.2} /> : <Copy size={14} strokeWidth={1.9} />}
        <span>{label}</span>
      </button>
    );
  }

  if (variant === "user") {
    return (
      <button className={state === "copied" ? "user-copy copied" : "user-copy"} type="button"
        title={label} aria-label={state === "copied" ? "已复制消息" : "复制这条消息"} onClick={() => void copy()}>
        {state === "copied" ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.9} />}
        <span>{label}</span>
      </button>
    );
  }

  return (
    <button className={state === "copied" ? "action-chip copied" : "action-chip"} type="button"
      title={label} aria-label={state === "copied" ? "已复制回复" : "复制回复"} onClick={() => void copy()}>
      {state === "copied" ? <Check size={15} strokeWidth={2.2} /> : <Copy size={15} strokeWidth={1.9} />}
      <span>{label}</span>
    </button>
  );
}
