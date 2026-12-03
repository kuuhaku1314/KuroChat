import type { Message } from "./chat-model";

export type MessageHit = { conversationId: string; messageId: string; role: Message["role"]; snippet: string };
export const messageHitLimit = 30;
export const searchMessagesSql = `
  SELECT conversation_id AS conversationId, id AS messageId, role,
    (CASE WHEN pos > 25 THEN '…' ELSE '' END)
    || substr(text, max(1, pos - 24), 100)
    || (CASE WHEN length(text) >= max(1, pos - 24) + 100 THEN '…' ELSE '' END) AS snippet
  FROM (SELECT conversation_id, id, role, text, created_at, instr(lower(text), lower(?)) AS pos FROM messages)
  WHERE pos > 0 ORDER BY created_at DESC, id DESC LIMIT ?
`;

// Match SQLite's built-in lower() while keeping character offsets stable.
const fold = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

export function searchBrowserMessages(history: Record<string, Message[]>, term: string): MessageHit[] {
  const needle = fold(term.trim());
  if (!needle) return [];
  const hits: { conversationId: string; message: Message; offset: number }[] = [];
  for (const [conversationId, messages] of Object.entries(history)) {
    for (const message of messages) {
      const offset = fold(message.text).indexOf(needle);
      if (offset >= 0) hits.push({ conversationId, message, offset });
    }
  }
  hits.sort((a, b) => b.message.createdAt - a.message.createdAt || b.message.id.localeCompare(a.message.id));
  return hits.slice(0, messageHitLimit).map(({ conversationId, message, offset }) => {
    const preceding = Array.from(message.text.slice(Math.max(0, offset - 48), offset)).slice(-24).join("");
    const start = offset - preceding.length;
    const excerpt = Array.from(message.text.slice(start, start + 200)).slice(0, 100).join("");
    const snippet = (start ? "…" : "") + excerpt + (start + excerpt.length < message.text.length ? "…" : "");
    return { conversationId, messageId: message.id, role: message.role, snippet };
  });
}
