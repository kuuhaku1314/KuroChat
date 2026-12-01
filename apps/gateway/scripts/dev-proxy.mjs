import { unstable_startWorker } from "wrangler";

const worker = await unstable_startWorker({
  config: "wrangler.jsonc",
  dev: {
    server: { hostname: "127.0.0.1", port: 8788 },
    persist: ".wrangler/state",
    inspector: false,
    outboundService(request) {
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
