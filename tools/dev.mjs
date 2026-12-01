import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gatewayDir, initLocal } from "../apps/gateway/scripts/d1-cli.mjs";
import { issuePairCode } from "../apps/gateway/src/repository.ts";

const host = "127.0.0.1";
const mobileDir = fileURLToPath(new URL("../apps/mobile/", import.meta.url));
const config = join(gatewayDir, "wrangler.jsonc");

async function checkPort(port) {
  const probe = createTcpServer();
  await new Promise((resolve, reject) => {
    probe.once("error", () => reject(new Error(`无法监听 ${host}:${port}，可通过 --port 和 --gateway-port 指定空闲端口。`)));
    probe.listen(port, host, () => probe.close(resolve));
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, port: { type: "string", default: "5179" }, "gateway-port": { type: "string", default: "8788" },
  } });
  if (values.help) {
    console.log("用法：npm run dev -- [--port 5179] [--gateway-port 8788]。启动本地模拟聊天，按 Ctrl+C 关闭。");
    return;
  }
  function portNumber(value) {
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("端口号须为 1 到 65535 的整数。");
    return Number(value);
  }
  const mobilePort = portNumber(values.port);
  const gatewayPort = portNumber(values["gateway-port"]);
  if (mobilePort === gatewayPort) throw new Error("前端和网关需使用两个不同的端口。");
  await Promise.all([checkPort(gatewayPort), checkPort(mobilePort)]);
  const { getPlatformProxy, unstable_startWorker: startWorker } = await import("wrangler");
  const state = join(gatewayDir, ".wrangler", "state");
  initLocal();

  let worker, frontend, stopping = false;
  const stopped = Promise.withResolvers();
  const stop = () => { stopping = true; stopped.resolve(); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (process.platform === "win32") process.on("SIGBREAK", stop);
  try {
    const platform = await getPlatformProxy({ configPath: config, persist: { path: join(state, "v3") }, remoteBindings: false });
    let pairing;
    try {
      pairing = await issuePairCode(platform.env.DB, "本地预览", Date.now(), ["mock"]);
    } finally {
      await platform.dispose();
    }
    if (stopping) return;
    worker = await startWorker({
      config,
      bindings: {
        MOCK_ENABLED: { type: "plain_text", value: "true" },
        OPENAI_ENABLED: { type: "plain_text", value: "false" },
        GEMINI_ENABLED: { type: "plain_text", value: "false" },
      },
      dev: {
        remote: false, server: { hostname: host, port: gatewayPort }, inspector: false,
        persist: state,
      },
    });
    await Promise.race([worker.ready, stopped.promise]);
    if (stopping) return;
    const mobileModules = createRequire(join(mobileDir, "package.json"));
    const { createServer } = await import(pathToFileURL(mobileModules.resolve("vite")).href);
    frontend = await createServer({
      root: mobileDir,
      server: { host, port: mobilePort, strictPort: true, proxy: { "/v1": `http://${host}:${gatewayPort}` } },
    });
    if (stopping) return;
    await frontend.listen();
    console.log(`\n本地聊天 http://${host}:${mobilePort}/\n一次性模拟配对码（24 小时有效）：${pairing.code}\n已配对的浏览器可直接访问；按 Ctrl+C 关闭两个服务。`);
    await stopped.promise;
  } finally {
    try {
      await Promise.allSettled([frontend?.close(), worker?.dispose()]);
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      if (process.platform === "win32") process.removeListener("SIGBREAK", stop);
    }
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
