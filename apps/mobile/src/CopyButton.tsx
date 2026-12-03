import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { storage } from "./storage";
import type { Citation } from "@kuroneko/protocol/citations";
import { copyReplyMarkdown } from "./citations";

export function CopyButton({ text, citations, variant = "reply" }: { text: string; citations?: Citation[]; variant?: "reply" | "code" | "user" }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    clearTimeout(timer.current);
    try {
      await storage.copy(variant === "reply" ? copyReplyMarkdown(text, citations) : text);
      setState("copied");
    } catch {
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
        <span>{state === "copied" ? "已复制" : "复制"}</span>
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
