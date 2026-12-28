import { chmodSync, constants, copyFileSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { androidReleaseSchema } from "@kuroneko/protocol/android-release";
import { artifactHash, defaultKeystore, defaultOutput, inspectApk, javaTool, mobileDir, packageCli,
  requiredOrigin, run, sdkTools, tempWithin } from "./release-tools.mjs";

const help = [
  "npm run android:release -- [--init-key] [--keystore PATH] [--alias NAME] [--out DIR] [--notes TEXT]",
  "首次用 --init-key 创建签名密钥；后续使用同一密钥签名正式 APK。默认输出 dist/android。",
  "默认密钥 ~/.kurochat/android-release.p12，别名 kurochat。密码由签名工具在终端读取。",
  "CI 可通过 KUROCHAT_KEYSTORE_PASSWORD 及可选的 KUROCHAT_KEY_PASSWORD 提供密码。",
  "版本号优先取自 apps/mobile/version.local.json，缺省使用 apps/mobile/version.json。网关取自 KUROCHAT_GATEWAY_URL。",
].join("\n");

function passwordArgs(tool) {
  if (!process.env.KUROCHAT_KEYSTORE_PASSWORD) {
    if (!process.stdin.isTTY) throw new Error("请在交互终端运行，或设置 KUROCHAT_KEYSTORE_PASSWORD。");
    return [];
  }
  if (tool === "keytool") return ["-storepass:env", "KUROCHAT_KEYSTORE_PASSWORD"];
  return ["--ks-pass", "env:KUROCHAT_KEYSTORE_PASSWORD",
    ...(process.env.KUROCHAT_KEY_PASSWORD ? ["--key-pass", "env:KUROCHAT_KEY_PASSWORD"] : [])];
}

function createKey(path, alias) {
  if (existsSync(path)) throw new Error("密钥文件已存在，请直接使用已有密钥构建。");
  if (process.platform === "win32") console.warn("请将签名文件保存在仅本人可访问的目录中。Windows 会继承目录的访问权限。");
  const temp = tempWithin(dirname(path), ".kurochat-key-");
  try {
    const generated = join(temp, "release.p12");
    run(javaTool("keytool"), ["-genkeypair", "-keystore", generated, "-storetype", "PKCS12",
      "-alias", alias, "-keyalg", "RSA", "-keysize", "3072", "-validity", "10000",
      "-dname", "CN=KuroChat Android Release", ...passwordArgs("keytool")], { signing: true });
    chmodSync(generated, 0o600);
    copyFileSync(generated, path, constants.COPYFILE_EXCL);
    console.log("签名密钥已创建，请备份密钥文件及密码：" + path);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function build(path, alias, out, notes) {
  if (!existsSync(path)) throw new Error("找不到签名密钥。首次使用请先运行 npm run android:release -- --init-key。");
  const passArgs = passwordArgs("sign");
  const origin = requiredOrigin();
  const tools = sdkTools();
  const android = join(mobileDir, "android");
  const env = { ANDROID_HOME: tools.sdk, KURONEKO_ANDROID_LOCAL: "0", KUROCHAT_GATEWAY_URL: origin };
  const temp = tempWithin(out, ".build-");
  try {
    run(process.execPath, [packageCli("vite", "vite"), "build", "--mode", "production"], { cwd: mobileDir, env });
    run(process.execPath, [packageCli("@capacitor/cli", "cap"), "sync", "android"], { cwd: mobileDir, env });
    run(javaTool("java"), ["-jar", join(android, "gradle/wrapper/gradle-wrapper.jar"), ":app:assembleRelease"], { cwd: android, env });
    const unsigned = join(android, "app/build/outputs/apk/release/app-release-unsigned.apk");
    const aligned = join(temp, "aligned.apk");
    const signed = join(temp, "signed.apk");
    run(tools.zipalign, ["-P", "16", "4", unsigned, aligned]);
    run(javaTool("java"), ["-jar", tools.apksigner, "sign", "--ks", path, "--ks-key-alias", alias,
      ...passArgs, "--v4-signing-enabled", "false", "--out", signed, aligned], { signing: true });
    run(tools.zipalign, ["-c", "-P", "16", "4", signed]);
    const { release, signer } = inspectApk(signed, tools, origin, temp);
    const manifest = androidReleaseSchema.parse({ ...release, ...(notes?.trim() ? { notes: notes.trim() } : {}) });
    const json = JSON.stringify(manifest) + "\n";
    if (Buffer.byteLength(json) > 4096) throw new Error("更新说明过长，清单超过 4096 字节。");
    const output = join(out, "KuroChat-" + release.versionName + ".apk");
    try { copyFileSync(signed, output, constants.COPYFILE_EXCL); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (artifactHash(output).sha256 !== release.sha256) throw new Error("输出目录已有同名的不同 APK。递增版本或选择新 --out。");
    }
    const stagedManifest = join(temp, "latest.json");
    writeFileSync(stagedManifest, json);
    renameSync(stagedManifest, join(out, "latest.json"));
    console.log("APK：" + output + "\nSHA-256：" + release.sha256 + "\n签名证书 SHA-256：" + signer);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

try {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" }, "init-key": { type: "boolean" },
    keystore: { type: "string" }, alias: { type: "string", default: "kurochat" },
    out: { type: "string" }, notes: { type: "string" } } });
  if (values.help) console.log(help);
  else {
    if (!values.alias.trim() || values.alias.trimStart().startsWith("-")) throw new Error("签名别名不能为空或以 - 开头。");
    const key = resolve(values.keystore ?? defaultKeystore);
    if (values["init-key"]) createKey(key, values.alias);
    else build(key, values.alias, resolve(values.out ?? defaultOutput), values.notes);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
