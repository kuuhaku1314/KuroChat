import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkTarget, publicGateway, publish } from "../apps/mobile/scripts/android-publish.mjs";
import { checkBundledGateway, packageName, readManifest, run } from "../apps/mobile/scripts/release-tools.mjs";
import { apkMime } from "@kuroneko/protocol/android-release";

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
    restore(previous) { steps.push("restore manifest"); current = previous; },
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
  for (const route of ["https://chat.example.org/*", "chat.example.org/v1/app-update*",
    { pattern: "chat.example.org", custom_domain: true }]) {
    assert.equal(checkTarget({ ...config, routes: [route] }, "https://chat.example.org"), bucket);
  }
  for (const route of ["chat.example.org/docs/*", "chat.example.org/v1/app-update/*", "http://chat.example.org/*"]) {
    assert.throws(() => checkTarget({ ...config, routes: [route] }, "https://chat.example.org"), /不匹配/);
  }
  assert.throws(() => checkTarget(config, "https://gateway.other.home.workers.dev"), /不匹配/);
});

test("the published APK must have the MIME, length and bytes understood by existing devices", async ({ mock }) => {
  const bytes = Buffer.from("release bytes");
  const release = { ...latest, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const origin = "https://chat.example.org";
  const gateway = publicGateway(origin);
  const headers = { "content-type": apkMime, "content-length": String(bytes.length) };
  let response;
  mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, origin + "/v1/app-update/" + release.sha256);
    assert.equal(init.redirect, "error");
    return response;
  });
  response = new Response(bytes, { headers });
  await gateway.verify(release);
  for (const invalid of [{ "content-type": apkMime }, { ...headers, "content-type": "application/octet-stream" },
    { ...headers, "content-length": String(bytes.length + 1) }]) {
    response = new Response(bytes, { headers: invalid });
    await assert.rejects(gateway.verify(release), /Content-Type|Content-Length/);
    assert.ok(response.bodyUsed);
  }
  response = new Response(Buffer.alloc(bytes.length), { headers });
  await assert.rejects(gateway.verify(release), /校验失败/);
});

test("an incompatible new download restores only the manifest promoted by the current publisher", async ({ mock }) => {
  const gateway = publicGateway("https://chat.example.org");
  mock.method(globalThis, "fetch", async () => new Response("bad gateway headers"));
  for (const previous of [old, null]) {
    const f = fixture(previous);
    f.gateway.verify = gateway.verify;
    await assert.rejects(f.send(), /已恢复/);
    assert.deepEqual(f.store.manifest(), previous);
  }
  const other = fixture();
  other.gateway.verify = async release => {
    other.store.manifest = () => ({ ...latest, versionCode: 15 });
    return gateway.verify(release);
  };
  await assert.rejects(other.send(), /Content-Type/);
  assert.ok(!other.steps.includes("restore manifest"));
  const interrupted = fixture();
  interrupted.gateway.verify = async () => { throw new Error("network"); };
  await assert.rejects(interrupted.send(), /network/);
  assert.ok(!interrupted.steps.includes("restore manifest"));
});

test("bundled native and web gateways must agree and local debug assets cannot be published", () => {
  const origin = "https://chat.example.org";
  const config = { appId: packageName, plugins: { KuroChatUpdater: { gatewayOrigin: origin } } };
  const html = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'self' ${origin};">`;
  checkBundledGateway(config, html, origin);
  for (const bad of ["", html.replace(origin, "http://127.0.0.1:8788"), html.replace(origin, origin + " *")]) {
    assert.throws(() => checkBundledGateway(config, bad, origin), /连接策略/);
  }
  assert.throws(() => checkBundledGateway({ ...config, android: { allowMixedContent: true } }, html, origin), /网关地址/);
  checkBundledGateway({ appId: packageName }, "", origin, true);
});

test("build processes do not inherit signing passwords", () => {
  const env = { KUROCHAT_KEYSTORE_PASSWORD: "fixture", KUROCHAT_KEY_PASSWORD: "fixture" };
  const output = run(process.execPath, ["-e",
    'console.log(Boolean(process.env.KUROCHAT_KEYSTORE_PASSWORD || process.env.KUROCHAT_KEY_PASSWORD))'], { env, capture: true });
  assert.equal(output.trim(), "false");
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
  assert.match(command("android-release", ["--alias=-invalid", "--keystore", key]).stderr, /别名/);
  const manifest = join(temp, "manifest.json");
  writeFileSync(manifest, JSON.stringify(latest));
  assert.deepEqual(readManifest(manifest), latest);
  writeFileSync(manifest, " ".repeat(4097));
  assert.throws(() => readManifest(manifest), /4096/);
});
