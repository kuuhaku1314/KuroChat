import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { getPlatformProxy } from "wrangler";
import { modelGrants } from "../src/model-access.ts";
import { defaultDeviceDailyRequests, defaultDeviceDailyTokens, issuePairCode } from "../src/repository.ts";

const { values, positionals } = parseArgs({
  options: {
    models: { type: "string" },
    "daily-tokens": { type: "string", default: String(defaultDeviceDailyTokens) },
    "daily-requests": { type: "string", default: String(defaultDeviceDailyRequests) },
    copy: { type: "boolean" },
  },
  allowPositionals: true,
});
const label = positionals.join(" ").trim() || "本地测试设备";
const modelKeys = values.models === undefined ? undefined : [...new Set(values.models.split(",").map((key) => key.trim()))];
const allowedModels = modelGrants;
const positive = (value, max) => /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= max;
if (Array.from(label).length > 48 || /[\u0000-\u001f\u007f]/.test(label)) {
  console.error("设备名称最多 48 字，不能包含控制字符。");
  process.exitCode = 1;
} else if (modelKeys?.some((key) => !allowedModels.includes(key))) {
  console.error(`模型可填写 ${allowedModels.join("、")}，多个模型用英文逗号分隔。`);
  process.exitCode = 1;
} else if (!positive(values["daily-tokens"], defaultDeviceDailyTokens) || !positive(values["daily-requests"], 10_000)) {
  console.error("每日 token 限额需在 1 到 10000000 之间，请求次数需在 1 到 10000 之间。");
  process.exitCode = 1;
} else {
  const platform = await getPlatformProxy({ configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), remoteBindings: false });
  try {
    const openAIEnabled = platform.env.OPENAI_ENABLED === "true" && Boolean(platform.env.OPENAI_API_KEY?.trim());
    const models = modelKeys ?? (openAIEnabled ? ["openai"] : ["mock"]);
    const dailyTokens = Number(values["daily-tokens"]);
    const dailyRequests = Number(values["daily-requests"]);
    const pairing = await issuePairCode(platform.env.DB, label, Date.now(), models, { dailyTokens, dailyRequests });
    console.log(pairing.code);
    const expiry = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
    console.log(`${label} · ${models.join("、")} · ${dailyTokens.toLocaleString("zh-CN")} token / 日 · ${dailyRequests} 次 / 日`);
    console.log(`一次有效，24 小时后过期（本机时间 ${expiry.format(pairing.expiresAt)}）。`);
    if (values.copy) {
      const clipboard = process.platform === "win32" ? "clip.exe" : process.platform === "darwin" ? "pbcopy" : null;
      const copied = clipboard && spawnSync(clipboard, [], { input: pairing.code, windowsHide: true }).status === 0;
      console.log(copied ? "配对码已复制到剪贴板。" : "无法自动复制，请复制上方的配对码。");
    }
  } finally {
    await platform.dispose();
  }
}
