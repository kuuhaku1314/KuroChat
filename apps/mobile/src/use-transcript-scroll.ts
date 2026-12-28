import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Message } from "./chat-model";

type Target = { conversationId: string; messageId: string };

export function useTranscriptScroll(conversationId: string | null, last: Message | undefined, target: Target | null) {
  const element = useRef<HTMLElement>(null);
  const [showJump, setShowJump] = useState(false);
  const scroll = useMemo(() => transcriptScroll(conversationId, element, setShowJump), [conversationId]);
  const reply = last?.role === "assistant" ? last : undefined;
  const turn = reply && reply.id + ":" + (reply.details?.requestId ?? "");
  const streaming = reply?.status === "streaming";
  useLayoutEffect(() => scroll.observe(turn, streaming, target), [scroll, turn, streaming, target]);
  return { element, showJump, jump: scroll.jump, update: scroll.update };
}

// History opens at the bottom. A new answer starts in reading mode. Only
// the jump button opts into following the tail of a streaming answer.
export function transcriptScroll(conversationId: string | null, element: { current: HTMLElement | null },
  setShowJump: (visible: boolean) => void) {
  let follow = true;
  let previous: string | undefined;
  let lastJump: Target | null = null;

  function update() {
    const box = element.current;
    if (!box) return;
    const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (distance > 4) follow = false;
    setShowJump(distance > 40);
  }

  function jump() {
    follow = true;
    const box = element.current;
    if (box) box.scrollTop = box.scrollHeight;
    setShowJump(false);
  }

  function observe(turn: string | undefined, streaming: boolean, target: Target | null) {
    const box = element.current;
    if (!box) return;
    const thread = box.querySelector<HTMLElement>(".thread");
    if (!thread) {
      previous = undefined;
      setShowJump(false);
      return;
    }
    const answer = thread.lastElementChild;
    const question = answer?.previousElementSibling;
    const changed = previous !== turn;
    const newTurn = changed && streaming;
    previous = turn;

    // Reserve the space once, including for a short reply, so the first
    // paragraph never scrolls away while the text is arriving. A long user
    // prompt still leaves room for the beginning of the answer.
    const reserveSpace = () => {
      if (!question || !answer) return;
      const height = box.clientHeight;
      const questionHeight = Math.min(height * 0.35, answer.getBoundingClientRect().top - question.getBoundingClientRect().top);
      const padding = getComputedStyle(thread);
      const space = height - questionHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom)
        - parseFloat(getComputedStyle(answer).marginBottom);
      thread.style.setProperty("--reply-space", Math.max(0, Math.floor(space)) + "px");
    };
    if (changed) thread.style.removeProperty("--reply-space");
    if (newTurn) reserveSpace();
    const row = target?.conversationId === conversationId && lastJump !== target
      ? document.getElementById("message-" + target.messageId) : null;
    if (row && box.contains(row)) {
      lastJump = target;
      follow = false;
      row.classList.remove("search-target");
      row.scrollIntoView({ block: "start", behavior: "auto" });
      row.classList.add("search-target");
    } else if (newTurn && question && answer) {
      follow = false;
      const top = box.getBoundingClientRect().top + parseFloat(getComputedStyle(thread).paddingTop);
      box.scrollTop += Math.max(question.getBoundingClientRect().top, answer.getBoundingClientRect().top - box.clientHeight * 0.35) - top;
    } else if (follow) {
      box.scrollTop = box.scrollHeight;
    }
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      if (thread.style.getPropertyValue("--reply-space") && entries.some(e => e.target !== thread)) reserveSpace();
      if (follow) box.scrollTop = box.scrollHeight;
      update();
    });
    observer.observe(box);
    observer.observe(thread);
    if (question) observer.observe(question);
    return () => observer.disconnect();
  }

  return { observe, jump, update };
}
