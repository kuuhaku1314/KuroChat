import { unstable_startWorker } from "wrangler";
import { globalAgent as httpAgent } from "node:http";
import { globalAgent as httpsAgent } from "node:https";
import { coupleWebSocket, Response as WorkerResponse, WebSocketPair } from "miniflare";
import WebSocket from "ws";

async function upgrade(request) {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  url.protocol = secure ? "wss:" : "ws:";
  const headers = new Headers(request.headers);
  const protocols = headers.get("sec-websocket-protocol")?.split(",").map(p => p.trim());
  for (const name of [...headers.keys()]) {
    if (name === "connection" || name === "upgrade" || name.startsWith("sec-websocket-")) headers.delete(name);
  }
  // ws supplies a custom createConnection. An explicit Node agent keeps --use-env-proxy effective.
  const socket = new WebSocket(url, protocols ?? [], { agent: secure ? httpsAgent : httpAgent,
    headers: Object.fromEntries(headers), signal: request.signal, handshakeTimeout: 20_000 });
  let rejectedStatus;
  socket.once("unexpected-response", (_req, res) => {
    rejectedStatus = res.statusCode;
    res.destroy();
    socket.terminate();
  });
  const [client, bridge] = Object.values(new WebSocketPair());
  try {
    await coupleWebSocket(socket, bridge);
  } catch (error) {
    if (rejectedStatus) return new Response(null, { status: rejectedStatus });
    throw error;
  }
  return new WorkerResponse(null, { status: 101, webSocket: client,
    headers: socket.protocol ? { "Sec-WebSocket-Protocol": socket.protocol } : {} });
}

const worker = await unstable_startWorker({
  config: "wrangler.jsonc",
  dev: {
    server: { hostname: "127.0.0.1", port: 8788 },
    persist: ".wrangler/state",
    inspector: false,
    outboundService(request) {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        // The Realtime adapter needs a Workers-style 101 response with a WebSocket.
        return upgrade(request);
      }
      return fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        duplex: "half",
        redirect: "manual",
        signal: request.signal,
      });
    },
  },
});

try {
  await worker.ready;
  console.log(`Kuroneko Gateway with environment proxy: ${await worker.url}`);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  await worker.dispose();
}
