import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const os = process.platform;
const windows = os === "win32";
const android = fileURLToPath(new URL("../android", import.meta.url));
const sdk = windows && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Android", "Sdk") : "";
const env = { ...process.env, KURONEKO_ANDROID_LOCAL: "1" };
if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT && sdk && existsSync(sdk)) env.ANDROID_HOME = sdk;

function run(command, args, cwd) {
  const options = { cwd, env, stdio: "inherit" };
  // The Windows commands below are constant npm and Gradle shims.
  const result = windows
    ? spawnSync([command, ...args].join(" "), { ...options, shell: true })
    : spawnSync(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run("vite", ["build", "--mode", "android-local"]);
run("cap", ["sync", "android"]);
run(windows ? "gradlew.bat" : "./gradlew", ["assembleDebug"], android);
