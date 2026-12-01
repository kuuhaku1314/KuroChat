import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const gatewayDir = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const wrangler = join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");

export function initLocal() {
  console.log("正在初始化本地 D1…");
  const result = spawnSync(process.execPath, [wrangler, "d1", "migrations", "apply", "DB", "--local",
    "--config", "wrangler.jsonc"], { cwd: gatewayDir, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
  if (result.status !== 0) throw new Error("本地 D1 初始化失败。修复上方错误后，再次运行同一命令即可。");
}

export function executeD1(environment, sql) {
  if (!["production", "local"].includes(environment)) throw new Error("请选择 local 或 production。");
  const remote = environment === "production";
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", "DB", remote ? "--remote" : "--local",
    "--config", remote ? "wrangler.production.json" : "wrangler.jsonc", "--command", sql, "--json"],
    { cwd: gatewayDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  if (result.status !== 0) {
    throw new Error(remote
      ? "生产 D1 操作未能确认，请检查 wrangler.production.json、Cloudflare 登录和网络后重试。"
      : "本地 D1 操作失败，请先运行 npm run db:init:local。");
  }
  const response = JSON.parse(result.stdout);
  if (!Array.isArray(response) || response.length !== 1 || response[0]?.success !== true ||
      !Array.isArray(response[0].results)) throw new Error("D1 未确认操作结果。");
  return response[0].results;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "init-local") throw new Error("用法：npm run db:init:local");
    initLocal();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
