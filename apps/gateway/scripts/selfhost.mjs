import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv, stripVTControlCharacters } from "node:util";

const project = fileURLToPath(new URL("../../../", import.meta.url));
const gateway = "apps/gateway";
const privateConfig = "wrangler.production.json";
const privateSecrets = ".dev.vars.production";
const expiryRule = "kurochat-artifacts-7d";

const help = [
  "KuroChat 自托管（所有命令均从仓库根目录运行）",
  "  npm run selfhost -- setup --name <部署名> --domain <专用域名> --provider <openai|gemini|both> [--apply]",
  "  npm run selfhost -- resources --name <部署名> [--apply]",
  "  npm run selfhost -- init --name <部署名> --domain <专用域名> --provider <openai|gemini|both> --database-id <D1 UUID>",
  "  npm run selfhost -- deploy [--apply]",
  "",
  "setup 预览资源、供应商和本地配置；--apply 在当前账户准备资源并自动写入 D1 ID。",
  "resources 预览 D1、私有 R2 和文件产物的 7 天过期规则；--apply 使用当前 Wrangler 账户。",
  "init 创建本机 Worker 配置、密钥占位文件、Android 网关地址和发行版本配置。任一目标已存在时退出。",
  "deploy 预览生产网关和资源；--apply 先初始化 D1，再发布 Worker 和供应商密钥。",
].join("\n");

function deploymentNames(name) {
  if (!name || !/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(name)) {
    throw new Error("--name 需要 3 到 40 个小写英文字母、数字或连字符，以字母开头、字母或数字结尾。");
  }
  return { worker: name, database: name, artifacts: name + "-artifacts", releases: name + "-releases" };
}

function runWrangler(args, capture = false) {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("wrangler/package.json");
  const cli = resolve(dirname(manifest), require(manifest).bin.wrangler);
  const result = spawnSync(process.execPath, ["--use-env-proxy", cli, ...args], {
    cwd: join(project, gateway), windowsHide: true, encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Wrangler 执行失败：" + args.join(" "));
  return capture ? stripVTControlCharacters(result.stdout) : "";
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function listDatabases(run) {
  const list = JSON.parse(run(["d1", "list", "--json"], true));
  if (!Array.isArray(list)) throw new Error("Wrangler 没有返回 D1 列表。");
  return list;
}

function labelledRows(output) {
  // A new "name:" starts a row in Wrangler's bucket and lifecycle listings.
  const rows = [];
  for (const match of output.matchAll(/^[ \t]*(name|enabled|prefix|action):[ \t]*(.*?)[ \t]*\r?$/gm)) {
    const [, field, value] = match;
    if (field === "name") rows.push({ name: value });
    else if (rows.length) rows.at(-1)[field] = value;
  }
  // These two R2 commands do not currently offer a JSON format. Unknown
  // output must not be mistaken for a fresh account with no buckets/rules.
  if (!rows.length && output.trim() && !/(?:Listing buckets\.\.\.\s*$|There are no lifecycle rules for bucket)/.test(output)) {
    throw new Error("无法确认 Wrangler 返回的 R2 列表，已停止创建资源。");
  }
  return rows;
}

function provision(names, run) {
  let db = listDatabases(run).find((item) => item.name === names.database);
  if (!db) {
    run(["d1", "create", names.database, "--no-update-config"]);
    db = listDatabases(run).find((item) => item.name === names.database);
  }
  if (!uuid.test(db?.uuid ?? "")) throw new Error("未取得 D1 数据库 ID，请检查当前 Cloudflare 账户后重试。");
  const buckets = labelledRows(run(["r2", "bucket", "list"], true));
  const existingArtifacts = buckets.some((bucket) => bucket.name === names.artifacts);
  for (const name of [names.artifacts, names.releases]) {
    if (!buckets.some((bucket) => bucket.name === name)) run(["r2", "bucket", "create", name, "--no-update-config"]);
  }
  const rules = labelledRows(run(["r2", "bucket", "lifecycle", "list", names.artifacts], true));
  const sevenDays = rules.some((rule) => rule.enabled === "Yes" && rule.prefix === "(all prefixes)" &&
    rule.action?.split(", ").includes("Expire objects after 7 days"));
  if (!sevenDays) {
    if (rules.some((rule) => rule.name === expiryRule)) {
      throw new Error("已有同名生命周期规则，条件与预期不符。请在 Cloudflare 控制台核对文件产物桶的规则后重试。");
    }
    const addRule = ["r2", "bucket", "lifecycle", "add", names.artifacts, expiryRule, "--expire-days", "7"];
    if (existingArtifacts) {
      throw new Error("已有文件产物桶缺少覆盖全部对象的 7 天过期规则。确认桶只存 KuroChat 临时文件后运行 npx wrangler " +
        addRule.join(" ") + "，再重试原命令。");
    }
    // Only the bucket created by this invocation can receive a whole-bucket expiration without a prompt.
    run([...addRule, "--force"]);
  }
  return db.uuid;
}

function initialize(root, names, args, databaseId, preview = false) {
  const domain = args.domain?.toLowerCase();
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!domain || domain.length > 253 || !domain.includes(".") || !domain.split(".").every((part) => dnsLabel.test(part)) ||
      !/[a-z]/.test(domain.split(".").at(-1))) throw new Error("--domain 需要专用 DNS 主机名，例如 chat.example.org。");
  if (!["openai", "gemini", "both"].includes(args.provider)) throw new Error("--provider 可选 openai、gemini 或 both。");
  const openai = args.provider !== "gemini";
  const gemini = args.provider !== "openai";
  const directory = join(root, gateway);
  const config = JSON.parse(readFileSync(join(directory, "wrangler.production.example.json"), "utf8"));
  config.name = names.worker;
  config.routes = [{ pattern: domain, custom_domain: true }];
  config.d1_databases[0].database_name = names.database;
  for (const r2 of config.r2_buckets) r2.bucket_name = { ARTIFACTS: names.artifacts, APP_RELEASES: names.releases }[r2.binding];
  Object.assign(config.vars, {
    OPENAI_ENABLED: String(openai), GEMINI_ENABLED: String(gemini), WEB_SEARCH_PROVIDER: openai ? "openai" : "gemini",
    OPENAI_IMAGE_ENABLED: String(openai), OPENAI_FILE_OUTPUT_ENABLED: String(openai), OPENAI_VISION: String(openai),
    GEMINI_IMAGE_ENABLED: String(gemini), GEMINI_CODE_EXECUTION_ENABLED: String(gemini),
    VOICE_PROVIDER: openai ? "openai" : "gemini",
    PAGE_READER_PROVIDER: gemini ? "gemini" : "openai",
  });
  const keys = [openai && "OPENAI_API_KEY=", gemini && "GEMINI_API_KEY="].filter(Boolean).join("\n");
  const targets = [join(directory, privateConfig), join(directory, privateSecrets),
    join(root, "apps/mobile/.env.production.local"), join(root, "apps/mobile/version.local.json")];
  for (const path of targets) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("已存在私有配置，已保留原文件：" + path);
  }
  if (preview) return;
  const opened = [];
  try {
    // Reserve all private files before provisioning any remote resource.
    for (const path of targets) opened.push({ path, handle: openSync(path, "wx", 0o600) });
    config.d1_databases[0].database_id = databaseId();
    writeFileSync(opened[0].handle, JSON.stringify(config, null, 2) + "\n", "utf8");
    writeFileSync(opened[1].handle, keys + "\n", "utf8");
    writeFileSync(opened[2].handle, "KUROCHAT_GATEWAY_URL=https://" + domain + "\n", "utf8");
    writeFileSync(opened[3].handle, JSON.stringify({ versionName: "0.1.0", versionCode: 1 }, null, 2) + "\n", "utf8");
  } catch (error) {
    for (const { handle, path } of opened.splice(0)) { closeSync(handle); unlinkSync(path); }
    if (error.code === "EEXIST") throw new Error("已存在私有配置，已保留原文件：" + error.path);
    throw error;
  } finally {
    for (const { handle } of opened) closeSync(handle);
  }
}

function checkProviderSecrets(vars, secrets) {
  // Explicit tool overrides may require a second API key even if that
  // provider does not serve any chat models.
  const selections = [vars.IMAGE_PROVIDER, vars.IMAGE_SEARCH_PROVIDER, vars.PAGE_READER_PROVIDER,
    vars.WEB_SEARCH_PROVIDER, vars.TITLE_PROVIDER, vars.TRANSCRIPTION_PROVIDER || vars.VOICE_PROVIDER,
    vars.SPEECH_PROVIDER || vars.VOICE_PROVIDER].map(value => value?.trim().replace(/^shared-/, ""));
  for (const provider of ["OPENAI", "GEMINI"]) {
    const key = provider + "_API_KEY";
    if ((vars[provider + "_ENABLED"] === "true" || selections.includes(provider.toLowerCase())) && !secrets[key]?.trim()) {
      throw new Error("请先在 apps/gateway/" + privateSecrets + " 填写 " + key + "。");
    }
  }
  if (vars.OPENAI_TEXT_RELAY_ORIGIN?.trim()) {
    const relay = URL.parse(vars.OPENAI_TEXT_RELAY_ORIGIN.trim());
    if (!relay || relay.protocol !== "https:" || relay.username || relay.password || relay.pathname !== "/" || relay.search || relay.hash) {
      throw new Error("OPENAI_TEXT_RELAY_ORIGIN 需要 HTTPS 源地址。");
    }
    if (!/^[A-Za-z0-9_-]{32,}$/.test(secrets.OPENAI_TEXT_RELAY_TOKEN?.trim() ?? "")) {
      throw new Error("请先在 apps/gateway/" + privateSecrets + " 填写有效的 OPENAI_TEXT_RELAY_TOKEN。");
    }
  }
}

export function selfhost(argv, { root = project, run = runWrangler, log = console.log } = {}) {
  const [command, ...rest] = argv;
  if (!command || argv.includes("--help") || argv.includes("-h")) { log(help); return; }
  const string = { type: "string" };
  const apply = { type: "boolean" };
  const options = {
    setup: { name: string, domain: string, provider: string, apply },
    resources: { name: string, apply },
    init: { name: string, domain: string, provider: string, "database-id": string },
    deploy: { apply },
  };
  if (!Object.hasOwn(options, command)) throw new Error("未知命令，请运行 npm run selfhost -- --help。");
  const { values } = parseArgs({ args: rest, options: options[command] });
  if (command === "deploy") {
    const directory = join(root, gateway);
    const config = JSON.parse(readFileSync(join(directory, privateConfig), "utf8"));
    log("发布计划：初始化 D1 " + config.d1_databases[0].database_name + "，更新 Worker " + config.name +
      "，绑定 " + (config.routes ?? []).map((route) => route.pattern ?? route).join(", "));
    if (!values.apply) { log("添加 --apply 初始化生产数据库并部署网关。"); return; }
    const secrets = parseEnv(readFileSync(join(directory, privateSecrets), "utf8"));
    checkProviderSecrets(config.vars ?? {}, secrets);
    run(["d1", "migrations", "apply", "DB", "--remote", "--config", privateConfig]);
    run(["deploy", "--config", privateConfig, "--secrets-file", privateSecrets]);
    return;
  }
  const names = deploymentNames(values.name);
  if (command !== "init") {
    log("资源计划：创建或复用 D1 " + names.database + "、私有 R2 " + names.artifacts + " 和 " + names.releases +
      "。文件产物在 7 天后过期。");
  }
  if (command === "resources") {
    if (values.apply) log("资源已就绪。生成本地配置时使用 --database-id " + provision(names, run));
    else log("添加 --apply 在当前 Wrangler 账户执行。");
    return;
  }
  const setup = command === "setup";
  if (!setup && !uuid.test(values["database-id"] ?? "")) throw new Error("--database-id 需要 D1 的 UUID。");
  initialize(root, names, values, () => setup ? provision(names, run) : values["database-id"], setup && !values.apply);
  if (setup && !values.apply) {
    log("本地配置计划：使用 https://" + values.domain + " 和 " + values.provider +
      " 生成 Worker、密钥占位文件和 Android 配置。添加 --apply 执行。");
  } else {
    if (process.platform === "win32") log("Windows 会继承目录权限，请确认只有授权用户可读取本机密钥文件。");
    log("已生成 Worker 配置、供应商密钥占位文件、Android 网关地址和发行版本配置。请在 apps/gateway/" + privateSecrets + " 填入选定的 Key。");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { selfhost(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
