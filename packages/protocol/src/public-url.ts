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

// Validate and normalize public links before passing them to another service.
export function publicUrl(raw: string, { httpsOnly = false, keepHash = false, maxLength = 2048 } = {}) {
  if (typeof raw !== "string" || raw.length > maxLength || (httpsOnly && !/^https:\/\//i.test(raw))) return;
  if (/[\\\p{Cc}\p{Cf}]/u.test(raw)) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (!authority || authority.includes("@")) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  const host = url.hostname.replace(/\.$/, "");
  if (host.length > 253 || !domain.test(host) || reserved.test(host) || url.port || sensitiveQuery(url)) return;
  if (!keepHash) url.hash = "";
  if (url.href.length <= maxLength) return url.href;
}
