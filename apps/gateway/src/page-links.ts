import type { ChatRequest } from "@kuroneko/protocol";

const maxPages = 3;
const maxLength = 2048;
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const reserved = /\.(?:localhost|local|localdomain|internal|intranet|lan|home|corp|arpa|onion|test|invalid|example)$/;

function sensitiveQuery(url: URL) {
  // Search queries can still contain the original fragment, including OAuth tokens.
  const fields = url.search + "&" + url.hash.slice(1);
  const params = new URLSearchParams(fields.replace(/&amp;|[;?]/gi, "&"));
  for (const [name, value] of params) {
    if (/(?:https?|file):\/\//i.test(value)) return true;
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (/^(?:xamz|xgoog)|(?:token|signature|secret|password|apikey|accesskey|credential)$/.test(key) ||
        /^(?:auth|authorization|bearer|code|key|passwd|pwd|session|sessionid|sid|sig|ticket)$/.test(key)) return true;
  }
  return false;
}

// Only the selected provider retrieves the page. The gateway never fetches user-supplied URLs.
function publicPage(raw: string) {
  if (/[\\\p{Cc}\p{Cf}]/u.test(raw)) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!authority || authority.includes("@")) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  const host = url.hostname.replace(/\.$/, "");
  if (host.length > 253 || !domain.test(host) || reserved.test(host) || url.port || sensitiveQuery(url)) return;
  url.hash = "";
  if (url.href.length <= maxLength) return url.href;
}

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
  const pattern = /(?<![a-z0-9+./-])(?:[a-z][a-z0-9+.-]{0,20}:\/\/|https?:)/gi;
  for (let match; (match = pattern.exec(text));) {
    const end = linkEnd(text, match.index);
    if (end - match.index > maxLength) return false;
    let raw = text.slice(match.index, end).replace(/[.,;:!?'\]}]+$/, "");
    const emphasis = /(?:_{1,2}|\*{1,3}|~~)$/.exec(text.slice(Math.max(0, match.index - 3), match.index))?.[0];
    if (emphasis && raw.endsWith(emphasis)) raw = raw.slice(0, -emphasis.length);
    const href = publicPage(raw);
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
