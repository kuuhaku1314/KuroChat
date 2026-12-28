import { join } from "node:path";
import { javaTool, mobileDir, packageCli, run, sdkDirectory } from "./release-tools.mjs";

const android = join(mobileDir, "android");
const env = { ANDROID_HOME: sdkDirectory(), KURONEKO_ANDROID_LOCAL: "1" };
try {
  run(process.execPath, [packageCli("vite", "vite"), "build", "--mode", "android-local"], { cwd: mobileDir, env });
  run(process.execPath, [packageCli("@capacitor/cli", "cap"), "sync", "android"], { cwd: mobileDir, env });
  run(javaTool("java"), ["-jar", join(android, "gradle/wrapper/gradle-wrapper.jar"), "assembleDebug"], { cwd: android, env });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
