import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { androidReleaseSchema, maxApkBytes } from "@kuroneko/protocol/android-release";
import { readGatewayOrigin } from "../gateway-config.mjs";

export const mobileDir = fileURLToPath(new URL("../", import.meta.url));
export const gatewayDir = resolve(mobileDir, "../gateway");
export const defaultOutput = resolve(mobileDir, "../../dist/android");
export const defaultKeystore = join(homedir(), ".kurochat", "android-release.p12");
export const packageName = "party.kuroneko.chat";
const windows = process.platform === "win32";
const requirePackage = createRequire(new URL("../package.json", import.meta.url));

export function packageCli(name, command) {
  const manifest = requirePackage.resolve(name + "/package.json");
  return resolve(dirname(manifest), requirePackage(manifest).bin[command]);
}

export function run(command, args, options = {}) {
  const { capture, signing, ...child } = options;
  const env = { ...process.env, ...child.env };
  if (!signing) {
    delete env.KUROCHAT_KEYSTORE_PASSWORD;
    delete env.KUROCHAT_KEY_PASSWORD;
  }
  const result = spawnSync(command, args, { ...child, env, windowsHide: true, encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || command + " 执行失败").trim());
  return result.stdout;
}

export function javaTool(name) {
  const executable = name + (windows ? ".exe" : "");
  return process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", executable) : executable;
}

export function sdkDirectory() {
  const defaultSdk = windows && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Android", "Sdk")
    : join(homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  return process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || defaultSdk;
}

export function sdkTools() {
  const sdk = sdkDirectory();
  const buildTools = join(sdk, "build-tools");
  const versions = existsSync(buildTools) ? readdirSync(buildTools).filter(name =>
    /^\d+\.\d+\.\d+$/.test(name) && Number.parseInt(name, 10) >= 35) : [];
  versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  const path = versions.map(name => join(buildTools, name)).find(path => existsSync(join(path, "lib", "apksigner.jar")));
  if (!path) throw new Error("请在 Android SDK 安装 Build Tools 36，并设置 ANDROID_HOME。");
  const binary = name => join(path, name + (windows ? ".exe" : ""));
  return { sdk, aapt: binary("aapt"), zipalign: binary("zipalign"), apksigner: join(path, "lib", "apksigner.jar") };
}

export function requiredOrigin() {
  const origin = readGatewayOrigin();
  if (!origin) throw new Error("请在 apps/mobile/.env.production.local 配置 KUROCHAT_GATEWAY_URL。");
  return origin;
}

export function artifactHash(file) {
  const size = statSync(file).size;
  if (size < 1 || size > maxApkBytes) throw new Error("APK 大小超出网关允许范围。");
  return { size, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") };
}

export function checkBundledGateway(config, html, origin, legacy = false) {
  const packedOrigin = config.plugins?.KuroChatUpdater?.gatewayOrigin;
  if (config.appId !== packageName || config.server?.url || config.android?.allowMixedContent ||
      (packedOrigin !== origin && !(legacy && packedOrigin === undefined))) throw new Error("APK 内的正式网关地址与发布配置不符。");
  if (legacy) return;
  const csp = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
  const allowed = csp?.split(";").map(rule => rule.trim()).filter(rule => /^connect-src\s/.test(rule));
  if (allowed?.length !== 1 || allowed[0] !== "connect-src 'self' " + origin) {
    throw new Error("APK 内的网页连接策略与正式网关不符，请重新构建。");
  }
}

export function inspectApk(file, tools, origin, tempDir, expectedSigner) {
  const apk = resolve(file);
  const fingerprint = artifactHash(apk);
  const verify = run(javaTool("java"), ["-jar", tools.apksigner, "verify", "--print-certs", apk], { capture: true });
  const signers = [...verify.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-f]{64})\s*$/gmi)];
  if (signers.length !== 1) throw new Error("需要一个有效的发行签名证书。");
  const signer = signers[0][1].toLowerCase();
  if (expectedSigner && signer !== expectedSigner) throw new Error("新旧 APK 签名证书不同，现有设备无法覆盖升级。");
  const info = run(tools.aapt, ["dump", "badging", apk], { capture: true });
  const version = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m.exec(info);
  if (!version || version[1] !== packageName || /^application-debuggable/m.test(info)) throw new Error("包名或构建类型有误。");
  const extractDir = mkdtempSync(join(tempDir, "apk-config-"));
  try {
    const reader = fileURLToPath(new URL("./ReadApkAssets.java", import.meta.url));
    run(javaTool("java"), [reader, apk], { cwd: extractDir, capture: true });
    const config = JSON.parse(readFileSync(join(extractDir, "config.json"), "utf8"));
    checkBundledGateway(config, readFileSync(join(extractDir, "index.html"), "utf8"), origin, Boolean(expectedSigner));
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
  const release = androidReleaseSchema.parse({ ...fingerprint, versionCode: Number(version[2]), versionName: version[3] });
  return { release, signer };
}

export function sameRelease(first, second) {
  if (!first || !second) return first === second;
  return ["versionCode", "versionName", "size", "sha256", "notes"].every(key => first[key] === second[key]);
}

export function readManifest(file) {
  if (statSync(file).size > 4096) throw new Error("更新清单大于网关允许的 4096 字节。");
  return androidReleaseSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function tempWithin(parent, prefix) {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(parent, prefix));
}
