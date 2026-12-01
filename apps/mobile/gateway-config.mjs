import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const localReleaseSettings = new URL(".env.production.local", import.meta.url);

export function readGatewayOrigin() {
  const configured = process.env.KUROCHAT_GATEWAY_URL ?? (existsSync(localReleaseSettings)
    ? parseEnv(readFileSync(localReleaseSettings, "utf8")).KUROCHAT_GATEWAY_URL : undefined);
  if (!configured?.trim()) return undefined;
  const url = URL.parse(configured.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("KUROCHAT_GATEWAY_URL must be an HTTPS origin, for example https://api.example.com.");
  }
  return url.origin;
}
