import { publicUrl } from "@kuroneko/protocol/public-url";
import type { ChatRequest } from "@kuroneko/protocol";

const maxPages = 3;
const maxLength = 2048;

function linkEnd(text: string, start: number) {
  let depth = 0;
  let end = start;
  for (; end < text.length; end++) {
    const char = text[end];
    if (/[\s<>"`“”‘’「」『』《》【】（），。；：！？、]/u.test(char)) break;
    if (char === "]" && text[end + 1] === "(") break;
    if (char === "(") depth++;
    if (char === ")") {
      if (!depth) break;
      depth--;
    }
    if ((char === "," || char === ";") && /^https?:\/\//i.test(text.slice(end + 1))) break;
  }
  return end;
}

function collectLinks(text: string, links: Set<string>) {
  const pattern = /(?:[a-z][a-z0-9+.-]{0,20}:\/\/|https?:|:\/\/)/gi;
  for (let match; (match = pattern.exec(text));) {
    const end = linkEnd(text, match.index);
    if (end - match.index > maxLength) return false;
    let raw = text.slice(match.index, end).replace(/[.,;:!?'\]}]+$/, "");
    const emphasis = /(?:_{1,2}|\*{1,3}|~~)$/.exec(text.slice(Math.max(0, match.index - 3), match.index))?.[0];
    if (emphasis && raw.endsWith(emphasis)) raw = raw.slice(0, -emphasis.length);
    const href = publicUrl(raw);
    if (!href) return false;
    links.add(href);
    if (links.size > maxPages) return false;
    pattern.lastIndex = end;
  }
  return true;
}

export function hasUnsafePageLink(text: string): boolean {
  return !collectLinks(text, new Set());
}

export function pageLinks(messages: ChatRequest["messages"]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, parts } = messages[i];
    if (role !== "user") continue;
    const links = new Set<string>();
    for (const part of parts) {
      // A rejected link must not renumber other pages or reactivate an older message.
      if (part.type === "text" && !collectLinks(part.text, links)) return [];
    }
    if (links.size) return [...links];
  }
  return [];
}
