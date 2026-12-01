import { createHash } from "node:crypto";
import { copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { androidReleaseSchema, apkMime } from "@kuroneko/protocol/android-release";
import { artifactHash, defaultOutput, gatewayDir, inspectApk, packageCli, readManifest, requiredOrigin,
  run, sameRelease, sdkTools, tempWithin } from "./release-tools.mjs";

const manifestKey = "android/latest.json";
const apkKey = release => "android/" + release.sha256 + ".apk";
const help = [
  "npm run android:publish -- [--dir DIR] [--config FILE]",
  "读取已签名的 dist/android/KuroChat-<versionName>.apk 与 latest.json。",
  "默认使用 apps/gateway/wrangler.production.json 的 APP_RELEASES 桶。命令会发布强制更新。",
  "使用已有 Wrangler 登录或 CLOUDFLARE_API_TOKEN。一次只从一处发布。",
].join("\n");

export function checkTarget(config, origin) {
  const binding = config.r2_buckets?.find(item => item.binding === "APP_RELEASES");
  if (!binding?.bucket_name) throw new Error("Wrangler 配置缺少 APP_RELEASES 桶。");
  const host = new URL(origin).hostname;
  const routes = config.routes?.length ? config.routes : (config.route ? [config.route] : []);
  const matchesRoute = routes.some(route => {
    const pattern = (typeof route === "string" ? route : route.pattern) ?? "";
    return pattern.replace(/^https?:\/\//, "").split("/")[0].toLowerCase() === host;
  });
  const isWorkersDev = config.workers_dev !== false && host.startsWith(config.name + ".") && host.endsWith(".workers.dev");
  if (!matchesRoute && !isWorkersDev) throw new Error("APK 的网关域名与 Wrangler 的路由或 workers.dev 服务名不匹配，请检查 --config。");
  return binding;
}

function r2Store(configFile, binding, temp) {
  const cli = packageCli("wrangler", "wrangler");
  const options = ["--config", configFile, "--remote",
    ...(binding.jurisdiction ? ["--jurisdiction", binding.jurisdiction] : [])];
  function get(key, file) {
    try {
      run(process.execPath, [cli, "r2", "object", "get", binding.bucket_name + "/" + key, "--file", file, ...options], { capture: true });
    } catch (error) {
      if (error.message.includes("The specified key does not exist.")) return false;
      throw error;
    }
    return true;
  }
  function put(key, file, mime) {
    run(process.execPath, [cli, "r2", "object", "put", binding.bucket_name + "/" + key, "--file", file,
      "--content-type", mime, ...options], { capture: true });
  }
  return {
    manifest() {
      const path = join(temp, "r2-latest.json");
      return get(manifestKey, path) ? readManifest(path) : null;
    },
    apk(release) {
      const path = join(temp, "r2-" + release.sha256 + ".apk");
      if (!get(apkKey(release), path)) throw new Error("R2 中没有清单引用的 APK。");
      assertFile(path, release);
      return path;
    },
    uploadApk(release, path) { put(apkKey(release), path, apkMime); },
    promote(path) { put(manifestKey, path, "application/json; charset=utf-8"); },
  };
}

function assertFile(path, release) {
  const actual = artifactHash(path);
  if (actual.sha256 !== release.sha256 || actual.size !== release.size) throw new Error("APK 大小或 SHA-256 与清单不一致。");
}

function publicGateway(origin) {
  async function request(path) {
    return fetch(origin + "/v1/app-update" + path, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(90_000) });
  }
  return {
    async manifest() {
      const response = await request("");
      if (response.status === 204) return null;
      if (response.status !== 200) throw new Error("更新入口返回 HTTP " + response.status + "，请先检查网关与桶绑定。");
      return androidReleaseSchema.parse(await response.json());
    },
    async verify(release) {
      const response = await request("/" + release.sha256);
      if (response.status !== 200 || !response.body) throw new Error("公开 APK 下载失败：HTTP " + response.status);
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > release.size) throw new Error("公开 APK 超出清单大小。");
        hash.update(chunk);
      }
      if (size !== release.size || hash.digest("hex") !== release.sha256) throw new Error("公开下载的 APK 校验失败。");
    },
  };
}

// A single maintainer owns this bucket. Recheck the release just before promotion so a changed manifest aborts the run.
export async function publish(candidate, files, store, gateway, inspectPrevious) {
  const { release, signer } = candidate;
  const previous = store.manifest();
  if (!sameRelease(previous, await gateway.manifest())) throw new Error("R2 与公开更新接口的清单不一致。");
  if (previous && sameRelease(previous, release)) {
    await gateway.verify(release);
    return "当前正式版已发布，公开 APK 校验通过。";
  }
  if (previous) {
    if (release.versionCode <= previous.versionCode) throw new Error("新 APK 的 versionCode 必须高于线上版本。");
    const old = inspectPrevious(store.apk(previous));
    if (old.signer !== signer) throw new Error("新旧 APK 签名证书不同，现有设备无法覆盖升级。");
    if (!sameRelease({ ...old.release, notes: previous.notes }, previous)) throw new Error("已发布 APK 的版本信息和清单不一致。");
  }
  store.uploadApk(release, files.apk);
  store.apk(release);
  if (!sameRelease(previous, store.manifest())) throw new Error("上传期间已有其他发布更新清单，已停止切换。");
  store.promote(files.manifest);
  if (!sameRelease(release, await gateway.manifest())) throw new Error("已写入清单，公开更新接口尚未确认新版本。请检查后重试同一发布。");
  await gateway.verify(release);
  return "强制更新已发布，公开 APK 校验通过。";
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" }, dir: { type: "string" }, config: { type: "string" } } });
  if (values.help) { console.log(help); return; }
  const dir = resolve(values.dir ?? defaultOutput);
  const configFile = resolve(values.config ?? join(gatewayDir, "wrangler.production.json"));
  const { unstable_readConfig } = await import("wrangler");
  const origin = requiredOrigin();
  const binding = checkTarget(unstable_readConfig({ config: configFile }), origin);
  const tools = sdkTools();
  const temp = tempWithin(tmpdir(), "kurochat-publish-");
  try {
    const files = { manifest: join(temp, "candidate.json"), apk: join(temp, "candidate.apk") };
    copyFileSync(join(dir, "latest.json"), files.manifest);
    const release = readManifest(files.manifest);
    copyFileSync(join(dir, "KuroChat-" + release.versionName + ".apk"), files.apk);
    const inspected = inspectApk(files.apk, tools, origin, temp);
    if (!sameRelease({ ...inspected.release, notes: release.notes }, release)) throw new Error("本地 APK 版本、大小或 SHA-256 与清单不一致。");
    console.log("发布 " + release.versionName + " (" + release.versionCode + ") → " + origin + "，R2 桶 " + binding.bucket_name);
    const result = await publish({ release, signer: inspected.signer }, files, r2Store(configFile, binding, temp),
      publicGateway(origin), path => inspectApk(path, tools, origin, temp, true));
    console.log(result + "\n" + origin + "/v1/app-update/" + release.sha256);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
