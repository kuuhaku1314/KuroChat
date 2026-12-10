import type { GatewayEnv } from "./context.ts";

const relayBodyLimit = 4_500_000;
const encoder = new TextEncoder();

export function openAIRelay(env: GatewayEnv["Bindings"]) {
  const origin = env.OPENAI_TEXT_RELAY_ORIGIN?.trim();
  if (!origin) return;
  const base = new URL(origin);
  const token = env.OPENAI_TEXT_RELAY_TOKEN?.trim();
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
      !token || !/^[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw new Error("Invalid OpenAI relay configuration");
  }
  return async (path: string, init?: RequestInit) => {
    const upstreamHeaders = new Headers(init?.headers);
    const size = typeof init?.body === "string" ? encoder.encode(init.body).byteLength : Number(upstreamHeaders.get("Content-Length"));
    if (size > relayBodyLimit) return new Response(null, { status: 413 });

    const endpoint = new URL("/api/openai-responses", base);
    endpoint.searchParams.set("path", path);
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    for (const name of ["Content-Type", "Content-Length", "Accept"]) {
      const value = upstreamHeaders.get(name);
      if (value) headers.set(name, value);
    }
    const response = await fetch(endpoint.href, { ...init, headers, redirect: "manual" });
    if (response.headers.get("X-KuroChat-Upstream") === "openai" || response.status === 413) return response;

    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 502 });
  };
}

export function openAIFetch(env: GatewayEnv["Bindings"]): typeof fetch {
  const relay = openAIRelay(env);
  if (!relay) return fetch;
  return async (input, init) => {
    const upstream = new URL(input instanceof Request ? input.url : input);
    if (upstream.origin !== "https://api.openai.com" || upstream.search || upstream.hash) {
      throw new Error("Invalid OpenAI upstream URL");
    }
    return relay(upstream.pathname, init);
  };
}
