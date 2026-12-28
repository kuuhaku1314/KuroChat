import { durations, sample } from "../public/protocol.js";
import metadata from "../package.json" with { type: "json" };

type Env = {
  ASSETS: Fetcher;
  PROBE_LOCAL_MODE?: string;
  PROBE_ACCESS_TOKEN?: string;
};

const encoder = new TextEncoder();
const maxEchoBytes = 512;
const assetPaths = new Set(["/", "/probe.css", "/page.js", "/probe.js", "/protocol.js", "/sse.js"]);
const headers = {
  "Cache-Control": "no-store, no-transform",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return Response.json(data, { status, headers: { ...headers, ...extra } });
}

async function checkAccess(request: Request, url: URL, env: Env, requestId: string) {
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (env.PROBE_LOCAL_MODE === "true" && loopback) return;

  const token = env.PROBE_ACCESS_TOKEN;
  if (!token || !/^[\w-]{32,128}$/.test(token)) {
    return json({ code: "PROBE_DISABLED", requestId }, 503);
  }

  const credential = request.headers.get("Authorization");
  if (credential?.startsWith("Bearer ") && credential.length <= 512) {
    const [actual, expected] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(credential.slice(7))),
      crypto.subtle.digest("SHA-256", encoder.encode(token)),
    ]);
    if (crypto.subtle.timingSafeEqual(actual, expected)) return;
  }
  return json({ code: "PROBE_UNAUTHORIZED", requestId }, 401, {
    "WWW-Authenticate": 'Bearer realm="kuroneko-probe"',
  });
}

async function echo(request: Request, requestId: string) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ code: "EXPECTED_JSON", requestId }, 415);
  }
  const claimedSize = request.headers.get("Content-Length");
  if (claimedSize !== null && Number(claimedSize) > maxEchoBytes) {
    return json({ code: "PAYLOAD_TOO_LARGE", requestId }, 413);
  }

  const reader = request.body?.getReader();
  if (!reader) return json({ code: "INVALID_SAMPLE", requestId }, 400);
  const buffer = new Uint8Array(maxEchoBytes);
  let size = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel("Timed out reading probe body").catch(() => {});
  }, 10_000);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > buffer.length) {
        void reader.cancel().catch(() => {});
        return json({ code: "PAYLOAD_TOO_LARGE", requestId }, 413);
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    if (timedOut) return json({ code: "BODY_TIMEOUT", requestId }, 408);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buffer.subarray(0, size));
    const data = JSON.parse(text);
    if (!data || data.sample !== sample || Object.keys(data).length !== 1) {
      return json({ code: "INVALID_SAMPLE", requestId }, 400);
    }
    const input = encoder.encode(sample);
    const hash = await crypto.subtle.digest("SHA-256", input);
    const sha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return json({ requestId, bytes: input.byteLength, sha256 });
  } catch {
    if (timedOut) return json({ code: "BODY_TIMEOUT", requestId }, 408);
    return json({ code: "INVALID_SAMPLE", requestId }, 400);
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

function streamProbe(seconds: number, requestId: string) {
  let sequence = 0;
  let stopTimer: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`: connected ${requestId}\n\n`));
    },
    pull(controller) {
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          stopTimer = undefined;
          sequence += 1;
          const tick = JSON.stringify({ sequence, timestamp: Date.now(), sample });
          let frame = `event: tick\ndata: ${tick}\n\n`;
          if (sequence === seconds) {
            frame += `event: done\ndata: ${JSON.stringify({ count: sequence, requestId })}\n\n`;
          }
          controller.enqueue(encoder.encode(frame));
          if (sequence === seconds) controller.close();
          resolve();
        }, 1_000);
        stopTimer = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    cancel() {
      stopTimer?.();
    },
  });

  return new Response(body, {
    headers: {
      ...headers,
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Request-Id": requestId,
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const requestId = crypto.randomUUID();

    if (assetPaths.has(url.pathname) && ["GET", "HEAD"].includes(request.method)) {
      const asset = await env.ASSETS.fetch(request);
      const response = new Response(asset.body, asset);
      for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
      return response;
    }

    if (url.pathname === "/health") {
      if (request.method !== "GET") return json({ code: "METHOD_NOT_ALLOWED", requestId }, 405, { Allow: "GET" });
      const colo = typeof request.cf?.colo === "string" ? request.cf.colo : undefined;
      return json({ ok: true, version: metadata.version, timestamp: new Date().toISOString(), requestId, colo });
    }

    const isEcho = url.pathname === "/probe/echo";
    const isStream = url.pathname === "/probe/stream";
    if (!isEcho && !isStream) return json({ code: "NOT_FOUND", requestId }, 404);

    const method = isEcho ? "POST" : "GET";
    if (request.method !== method) return json({ code: "METHOD_NOT_ALLOWED", requestId }, 405, { Allow: method });
    const denied = await checkAccess(request, url, env, requestId);
    if (denied) return denied;
    if (isEcho) return echo(request, requestId);

    const values = url.searchParams.getAll("seconds");
    const duration = values.length === 0 ? "120" : values[0];
    if (values.length > 1 || !durations.some((seconds) => String(seconds) === duration)) {
      return json({ code: "INVALID_DURATION", requestId }, 400);
    }
    return streamProbe(Number(duration), requestId);
  },
};
