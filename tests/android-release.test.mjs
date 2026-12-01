import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkTarget, publish } from "../apps/mobile/scripts/android-publish.mjs";
import { readManifest } from "../apps/mobile/scripts/release-tools.mjs";

const old = { versionCode: 11, versionName: "0.1.10", sha256: "a".repeat(64), size: 4000 };
const latest = { versionCode: 12, versionName: "0.1.11", sha256: "b".repeat(64), size: 4200, notes: "修复更新" };
const files = { apk: "candidate.apk", manifest: "latest.json" };

function fixture(initial = old) {
  let current = initial;
  const steps = [];
  const store = {
    manifest() { steps.push("read manifest"); return current; },
    apk(release) { steps.push("verify APK " + release.versionCode); return "old.apk"; },
    uploadApk() { steps.push("upload APK"); },
    promote() { steps.push("publish manifest"); current = latest; },
  };
  const gateway = {
    async manifest() { return current; },
    async verify(release) { assert.deepEqual(release, current); steps.push("verify public APK"); },
  };
  return { store, gateway, steps,
    send: (release = latest, signer = "my cert") => publish({ release, signer }, files, store, gateway,
      () => ({ release: old, signer: "my cert" })) };
}

test("publishing verifies bytes before promoting, checks the old signer and verifies the public download", async () => {
  const existing = fixture();
  await existing.send();
  assert.deepEqual(existing.steps, ["read manifest", "verify APK 11", "upload APK", "verify APK 12",
    "read manifest", "publish manifest", "verify public APK"]);
  const first = fixture(null);
  await first.send();
  assert.equal(first.steps.includes("verify APK 11"), false);
  const completed = fixture(latest);
  await completed.send();
  assert.deepEqual(completed.steps, ["read manifest", "verify public APK"]);
});

test("a wrong key, downgrade, failed upload verification or changed release preserves the active manifest", async () => {
  const wrong = fixture();
  await assert.rejects(wrong.send(latest, "different cert"), /签名证书/);
  assert.equal(wrong.steps.includes("upload APK"), false);
  const sameCode = fixture();
  await assert.rejects(sameCode.send({ ...latest, versionCode: old.versionCode }), /versionCode/);
  const corrupt = fixture(null);
  corrupt.store.apk = () => { throw new Error("hash mismatch"); };
  await assert.rejects(corrupt.send(), /hash mismatch/);
  assert.equal(corrupt.steps.includes("publish manifest"), false);
  const changed = fixture();
  changed.store.uploadApk = () => { changed.store.manifest = () => ({ ...old, notes: "changed" }); };
  await assert.rejects(changed.send(), /其他发布/);
  assert.equal(changed.steps.includes("publish manifest"), false);
  const differentTarget = fixture(null);
  differentTarget.gateway.manifest = () => old;
  await assert.rejects(differentTarget.send(), /清单不一致/);
  assert.equal(differentTarget.steps.includes("upload APK"), false);
});

test("a publishing target must match the APK gateway and explicitly bind APP_RELEASES", () => {
  const bucket = { binding: "APP_RELEASES", bucket_name: "my-updates" };
  const config = { name: "gateway", routes: [{ pattern: "chat.example.org/v1/*" }], r2_buckets: [bucket] };
  assert.equal(checkTarget(config, "https://chat.example.org"), bucket);
  assert.equal(checkTarget(config, "https://gateway.home.workers.dev"), bucket);
  assert.throws(() => checkTarget({ ...config, workers_dev: false }, "https://gateway.home.workers.dev"), /不匹配/);
  assert.throws(() => checkTarget(config, "https://other.example.org"), /不匹配/);
  assert.throws(() => checkTarget({ ...config, r2_buckets: [] }, "https://chat.example.org"), /APP_RELEASES/);
});

test("release commands display help offline and key initialization preserves an existing key", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "kurochat-key-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const command = (script, args) => spawnSync(process.execPath,
    [fileURLToPath(new URL("../apps/mobile/scripts/" + script + ".mjs", import.meta.url)), ...args], { encoding: "utf8" });
  for (const script of ["android-release", "android-publish"]) assert.equal(command(script, ["--help"]).status, 0);
  const key = join(temp, "existing.p12");
  writeFileSync(key, "existing key fixture");
  const init = command("android-release", ["--init-key", "--keystore", key]);
  assert.notEqual(init.status, 0);
  assert.match(init.stderr, /已存在/);
  assert.equal(readFileSync(key, "utf8"), "existing key fixture");
  const manifest = join(temp, "manifest.json");
  writeFileSync(manifest, JSON.stringify(latest));
  assert.deepEqual(readManifest(manifest), latest);
  writeFileSync(manifest, " ".repeat(4097));
  assert.throws(() => readManifest(manifest), /4096/);
});
