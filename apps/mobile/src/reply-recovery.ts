import type { Message } from "./chat-model.ts";

// The journal may have been read while an edit was still in flight, even if
// the live run has since committed or rolled back. Always overlay both halves.
export function reconcileAttempt(history: Message[], run: { reply: Message; attemptUser?: Message }) {
  return history.map(message => {
    if (message.id === run.reply.id) return { ...run.reply };
    if (message.id === run.attemptUser?.id) return run.attemptUser;
    return message;
  });
}

export class ReplyBackoff {
  private previous?: string;
  private delay = 0;
  private next = 0;

  defer(requestId: string, now = Date.now()) {
    this.delay = this.previous === requestId ? Math.min(this.delay * 2, 120_000) : 5_000;
    this.previous = requestId;
    this.next = now + this.delay;
  }

  wait(now = Date.now()) {
    return Math.max(80, this.next - now);
  }

  reset() {
    this.previous = undefined;
    this.next = 0;
  }
}
