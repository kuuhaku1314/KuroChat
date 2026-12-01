import { createHash, timingSafeEqual } from "node:crypto";

const postTypes = new Map([
  ["/v1/responses", "application/json"],
  ["/v1/responses/input_tokens", "application/json"],
  ["/v1/files", "multipart/form-data"],
  ["/v1/images/generations", "application/json"],
  ["/v1/images/edits", "application/json"],
  ["/v1/containers", "application/json"],
  ["/v1/audio/transcriptions", "multipart/form-data"],
  ["/v1/audio/speech", "application/json"],
]);
const maxPayloadBytes = 4_500_000;
const containerFileContent = /^\/v1\/containers\/(?:cntr|container)_[A-Za-z0-9_-]{1,120}\/files\/cfile_[A-Za-z0-9_-]{1,120}\/content$/;
const deletableResource = /^\/v1\/(?:files\/file-|containers\/(?:cntr|container)_)[A-Za-z0-9_-]{1,120}$/;

function digest(value) {
  return createHash("sha256").update(value).digest();
}

export default {
  async fetch(request) {
    if (!["POST", "DELETE", "GET"].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: "POST, DELETE, GET" } });
    }

    const token = process.env.OPENAI_TEXT_RELAY_TOKEN?.trim();
    const key = process.env.OPENAI_API_KEY?.trim();
    if (!key || !token || !/^[A-Za-z0-9_-]{32,}$/.test(token)) return new Response(null, { status: 503 });

    const authorization = request.headers.get("Authorization");
    if (!authorization || !timingSafeEqual(digest(authorization), digest(`Bearer ${token}`))) {
      return new Response(null, { status: 401 });
    }

    const path = new URL(request.url).searchParams.get("path") ?? "/v1/responses";
    const expectedType = postTypes.get(path);
    const headers = new Headers({ Authorization: `Bearer ${key}` });
    if (request.method === "POST") {
      if (!expectedType) return new Response(null, { status: 404 });
      const contentType = request.headers.get("Content-Type");
      const type = contentType?.split(";", 1)[0].trim().toLowerCase();
      if (type !== expectedType || !request.body) return new Response(null, { status: 415 });
      headers.set("Content-Type", contentType);
    } else if (request.method === "GET" ? !containerFileContent.test(path) : !deletableResource.test(path)) {
      return new Response(null, { status: 404 });
    }
    const accept = request.headers.get("Accept");
    if (["text/event-stream", "audio/mpeg"].includes(accept)) headers.set("Accept", accept);

    let upstream;
    try {
      if (Number(request.headers.get("Content-Length")) > maxPayloadBytes) return new Response(null, { status: 413 });
      const body = request.method === "POST" ? await request.arrayBuffer() : undefined;
      if (body && body.byteLength > maxPayloadBytes) return new Response(null, { status: 413 });
      upstream = await fetch("https://api.openai.com" + path, {
        method: request.method,
        headers,
        body,
        signal: request.signal,
        redirect: "manual",
      });
    } catch {
      return new Response(null, { status: 502 });
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 502 });
    }

    const responseHeaders = new Headers({ "Cache-Control": "no-store", "X-KuroChat-Upstream": "openai" });
    for (const name of ["Content-Type", "X-Request-Id", "Retry-After"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  },
};
