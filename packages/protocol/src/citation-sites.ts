import names from "./citation-sites.json" with { type: "json" };

const sites = new Map<string, string>(Object.entries(names));

export function knownCitationSite(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  const exact = sites.get(host);
  if (exact) return exact;
  // Wikipedia language editions can also have a mobile subdomain.
  if (/^[a-z]{2,3}(?:-[a-z0-9]+)*(?:\.m)?\.wikipedia\.org$/.test(host)) return sites.get("wikipedia.org");
}
