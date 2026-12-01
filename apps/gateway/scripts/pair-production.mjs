import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { hashCredential, randomCredential } from "../src/identity.ts";
import { modelGrants } from "../src/model-access.ts";
import { defaultDeviceDailyRequests, defaultDeviceDailyTokens, pairLifetimeMs } from "../src/repository.ts";
import { executeD1 } from "./d1-cli.mjs";

const usage = "用法：npm run pair:production -- [--output <新文件>] [--models openai,gemini] <设备名称> [更多名称]";

export async function pairProduction(args, directory, execute = executeD1) {
  const { values, positionals } = parseArgs({
    args,
    options: { output: { type: "string" }, models: { type: "string", default: "openai" }, help: { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.help) return console.log(usage);
  const labels = positionals.map((label) => label.trim());
  const models = [...new Set(values.models.split(",").map((model) => model.trim()))];
  if (!labels.length || labels.length > 20 || values.output === "" ||
      models.some((model) => model === "mock" || !modelGrants.includes(model)) ||
      labels.some((label) => !label || Array.from(label).length > 48 || /[\u0000-\u001f\u007f]/.test(label))) {
    throw new Error(usage);
  }

  const now = new Date();
  const expiresAt = now.getTime() + pairLifetimeMs;
  const name = values.output ?? `kurochat-pair-codes-${now.toISOString().replace(/[:.]/g, "-")}.txt`;
  const file = resolve(directory, name);
  const codes = await Promise.all(labels.map(async (label) => {
    const code = randomCredential("pair");
    return { label, code, hash: await hashCredential(code) };
  }));
  const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
  const rows = codes.map(({ label, hash }) =>
    `(${quote(hash)}, ${quote(label)}, ${expiresAt}, ${quote(JSON.stringify(models))}, ${defaultDeviceDailyTokens}, ${defaultDeviceDailyRequests})`);
  let handle;
  try {
    handle = openSync(file, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`文件已存在：${file}。请更换 --output，或省略它以自动使用新文件名。`);
    throw error;
  }
  let registered = false;
  try {
    const expiry = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai", dateStyle: "long", timeStyle: "short",
    }).format(expiresAt);
    writeFileSync(handle, ["KuroChat 生产配对码", `有效期至 ${expiry}（北京时间），每个码可兑换一次。`, "",
      ...codes.flatMap(({ label, code }) => [label, code, ""]),
    ].join("\n"), "utf8");
    execute("production", `INSERT INTO pairing_codes (code_hash,label,expires_at,models_json,daily_units,daily_requests)
      VALUES ${rows.join(", ")}`);
    registered = true;
  } finally {
    closeSync(handle);
    if (!registered) unlinkSync(file);
  }
  console.log(`已生成 ${codes.length} 个生产配对码，保存于 ${file}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  pairProduction(process.argv.slice(2), process.env.INIT_CWD || process.cwd())
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
