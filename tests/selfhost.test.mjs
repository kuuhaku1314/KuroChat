import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selfhost } from "../apps/gateway/scripts/selfhost.mjs";
import { modelsForDevice } from "../apps/gateway/src/providers.ts";

const dbId = "61586eab-2e30-4797-af97-3c3b6c0fa321";
const init = ["init", "--name", "family-chat", "--domain", "api.example.org", "--provider", "gemini", "--database-id", dbId];
const setup = ["setup", "--name", "family-chat", "--domain", "api.example.org", "--provider", "gemini"];
const resources = ["resources", "--name", "family-chat"];
const quiet = () => {};
const offline = () => assert.fail("unexpected Wrangler call");

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "kurochat-selfhost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gateway = join(root, "apps/gateway");
  mkdirSync(gateway, { recursive: true });
  mkdirSync(join(root, "apps/mobile"), { recursive: true });
  copyFileSync(new URL("../apps/gateway/wrangler.production.example.json", import.meta.url), join(gateway, "wrangler.production.example.json"));
  return { root, gateway };
}

test("help and resource previews do not invoke Wrangler", () => {
  const logs = [];
  const options = { run: offline, log: (line) => logs.push(line) };
  selfhost(["--help"], options);
  selfhost(resources, options);
  assert.match(logs.join("\n"), /family-chat-releases/);
  assert.throws(() => selfhost(["resources", "--name", "BAD"], options), /--name/);
});

test("local initialization selects provider, database and HTTPS origin without overwriting private files", (t) => {
  const { root, gateway } = workspace(t);
  const mobile = join(root, "apps/mobile/.env.production.local");
  writeFileSync(mobile, "existing mobile config");
  const options = { root, run: offline, log: quiet };
  assert.throws(() => selfhost(init, options), /已存在/);
  assert.equal(readFileSync(mobile, "utf8"), "existing mobile config");
  assert.equal(existsSync(join(gateway, "wrangler.production.json")), false);
  assert.equal(existsSync(join(gateway, ".dev.vars.production")), false);
  rmSync(mobile);
  selfhost(init, options);
  const config = JSON.parse(readFileSync(join(gateway, "wrangler.production.json"), "utf8"));
  assert.deepEqual(config.routes, [{ pattern: "api.example.org", custom_domain: true }]);
  assert.equal(config.vars.GEMINI_ENABLED, "true");
  assert.equal(config.vars.OPENAI_ENABLED, "false");
  assert.equal(config.vars.WEB_SEARCH_PROVIDER, "gemini");
  assert.equal(config.vars.PAGE_READER_PROVIDER, "gemini");
  assert.equal(config.vars.VOICE_PROVIDER, "gemini");
  const models = modelsForDevice({ ...config.vars, GEMINI_API_KEY: "fixture" }, ["gemini"]);
  assert.ok(models.length && models.every(model => model.transcriptionProvider === "gemini" && model.speechProvider === "gemini"));
  assert.equal(config.d1_databases[0].database_id, dbId);
  assert.deepEqual(config.r2_buckets.map((item) => item.bucket_name), ["family-chat-artifacts", "family-chat-releases"]);
  assert.equal(readFileSync(mobile, "utf8"), "KUROCHAT_GATEWAY_URL=https://api.example.org\n");
  assert.deepEqual(JSON.parse(readFileSync(join(root, "apps/mobile/version.local.json"), "utf8")),
    { versionName: "0.1.0", versionCode: 1 });
  assert.equal(readFileSync(join(gateway, ".dev.vars.production"), "utf8"), "GEMINI_API_KEY=\n");
  assert.throws(() => selfhost(init, options), /已存在/);
});

for (const selected of ["openai", "gemini", "both"]) {
  test("new " + selected + " setups enable only the selected providers' native image and file tools", t => {
    const { root, gateway } = workspace(t);
    selfhost(init.map(v => v === "gemini" ? selected : v), { root, run: offline, log: quiet });
    const { vars } = JSON.parse(readFileSync(join(gateway, "wrangler.production.json"), "utf8"));
    const hasOpenAI = selected !== "gemini";
    const hasGemini = selected !== "openai";
    assert.equal(vars.OPENAI_VISION, String(hasOpenAI));
    assert.equal(vars.OPENAI_IMAGE_ENABLED, String(hasOpenAI));
    assert.equal(vars.OPENAI_FILE_OUTPUT_ENABLED, String(hasOpenAI));
    assert.equal(vars.GEMINI_IMAGE_ENABLED, String(hasGemini));
    assert.equal(vars.GEMINI_CODE_EXECUTION_ENABLED, String(hasGemini));
    const models = modelsForDevice({ ...vars, ARTIFACTS: {}, OPENAI_API_KEY: "fixture", GEMINI_API_KEY: "fixture" }, ["gemini", "openai"]);
    assert.equal(models.some(model => model.key.startsWith("openai") && model.fileOutput && model.chatImageGeneration), hasOpenAI);
    assert.equal(models.some(model => model.key.startsWith("gemini") && model.fileOutput && model.chatImageGeneration), hasGemini);
  });
}

test("explicitly selected tool providers and relay settings are validated before deployment", t => {
  const { root, gateway } = workspace(t);
  const options = { root, run: offline, log: quiet };
  selfhost(init, options);
  const path = join(gateway, "wrangler.production.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  const save = overrides => writeFileSync(path, JSON.stringify({ ...config, vars: { ...config.vars, ...overrides } }));
  writeFileSync(join(gateway, ".dev.vars.production"), "GEMINI_API_KEY=fixture\n");
  for (const tool of ["IMAGE_PROVIDER", "TITLE_PROVIDER", "IMAGE_SEARCH_PROVIDER", "PAGE_READER_PROVIDER",
    "SPEECH_PROVIDER", "TRANSCRIPTION_PROVIDER", "WEB_SEARCH_PROVIDER"]) {
    save({ [tool]: tool === "WEB_SEARCH_PROVIDER" ? "shared-openai" : "openai" });
    assert.throws(() => selfhost(["deploy", "--apply"], options), /OPENAI_API_KEY/);
  }
  save({ OPENAI_TEXT_RELAY_ORIGIN: "https://api.example.org" });
  assert.throws(() => selfhost(["deploy", "--apply"], options), /OPENAI_TEXT_RELAY_TOKEN/);
});

test("deploy only runs migrations and deploy after keys are present and apply is explicit", (t) => {
  const { root, gateway } = workspace(t);
  const calls = [];
  const options = { root, run: (args) => calls.push(args), log: quiet };
  selfhost(init, options);
  selfhost(["deploy"], options);
  assert.throws(() => selfhost(["deploy", "--apply"], options), /GEMINI_API_KEY/);
  assert.deepEqual(calls, []);
  writeFileSync(join(gateway, ".dev.vars.production"), "GEMINI_API_KEY=test-only\n");
  selfhost(["deploy", "--apply"], options);
  assert.deepEqual(calls, [
    ["d1", "migrations", "apply", "DB", "--remote", "--config", "wrangler.production.json"],
    ["deploy", "--config", "wrangler.production.json", "--secrets-file", ".dev.vars.production"],
  ]);
});

function cloud() {
  let db = false;
  const buckets = new Set();
  const defaultRule = "Listing lifecycle rules for bucket 'family-chat-artifacts'...\r\n\r\n" +
    "name:     Default Multipart Abort Rule\r\nenabled:  Yes\r\nprefix:   (all prefixes)\r\naction:   Abort incomplete multipart uploads after 7 days";
  let rule = defaultRule;
  const writes = [];
  function run(args) {
    const cmd = args.join(" ");
    if (cmd === "d1 list --json") return JSON.stringify(db ? [{ name: "family-chat", uuid: dbId }] : []);
    if (cmd === "r2 bucket list") return [...buckets].map((name) => "name:  " + name + "\ncreation_date:  yesterday").join("\n\n");
    if (cmd === "r2 bucket lifecycle list family-chat-artifacts") return rule;
    writes.push(args);
    if (cmd === "d1 create family-chat --no-update-config") db = true;
    else if (cmd.startsWith("r2 bucket create ")) buckets.add(args[3]);
    else if (cmd === "r2 bucket lifecycle add family-chat-artifacts kurochat-artifacts-7d --expire-days 7 --force") {
      rule = defaultRule + "\r\n\r\nname:  kurochat-artifacts-7d\nenabled:  Yes\nprefix:  (all prefixes)\naction:  Expire objects after 7 days";
    } else assert.fail("unexpected command " + cmd);
  }
  return { run, buckets, writes, setRule: (text) => { rule = text; } };
}

test("resources creates missing bindings once and reuses the deployed lifecycle", () => {
  const fixture = cloud();
  const options = { run: fixture.run, log: quiet };
  selfhost([...resources, "--apply"], options);
  assert.equal(fixture.writes.length, 4);
  selfhost([...resources, "--apply"], options);
  assert.equal(fixture.writes.length, 4);
});

test("pre-existing buckets never receive a new expiration policy automatically", () => {
  const fixture = cloud();
  fixture.buckets.add("family-chat-artifacts");
  fixture.setRule("name:  existing\nenabled:  Yes\nprefix:  personal/\naction:  Expire objects after 14 days");
  const options = { run: fixture.run, log: quiet };
  assert.throws(() => selfhost([...resources, "--apply"], options), /确认桶只存 KuroChat/);
  fixture.setRule("name:  kurochat-artifacts-7d\nenabled:  No\nprefix:  (all prefixes)\naction:  Expire objects after 7 days");
  assert.throws(() => selfhost([...resources, "--apply"], options), /同名/);
  assert.ok(fixture.writes.every((args) => !args.includes("lifecycle")));
});

test("setup previews offline, then uses the provisioned database UUID and preserves later secret edits", (t) => {
  const { root, gateway } = workspace(t);
  const fixture = cloud();
  const configPath = join(gateway, "wrangler.production.json");
  const logs = [];
  selfhost(setup, { root, run: offline, log: (line) => logs.push(line) });
  assert.equal(existsSync(configPath), false);
  assert.match(logs.join("\n"), /api\.example\.org.*gemini/);
  selfhost([...setup, "--apply"], { root, run: fixture.run, log: quiet });
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).d1_databases[0].database_id, dbId);
  assert.equal(fixture.writes.length, 4);
  const secretsPath = join(gateway, ".dev.vars.production");
  const versionPath = join(root, "apps/mobile/version.local.json");
  assert.deepEqual(JSON.parse(readFileSync(versionPath, "utf8")), { versionName: "0.1.0", versionCode: 1 });
  const ownVersion = JSON.stringify({ versionName: "1.3.0", versionCode: 42 });
  writeFileSync(versionPath, ownVersion);
  writeFileSync(secretsPath, "my saved settings");
  assert.throws(() => selfhost([...setup, "--apply"], { root, run: offline, log: quiet }), /已存在/);
  assert.equal(readFileSync(secretsPath, "utf8"), "my saved settings");
  assert.equal(readFileSync(versionPath, "utf8"), ownVersion);
});

test("setup validates options and each private destination before any remote request", (t) => {
  const { root, gateway } = workspace(t);
  const options = { root, run: offline, log: quiet };
  for (const [flag, invalid] of [["--domain", "https://api.example.org/path"], ["--provider", "other"], ["--name", "../x"]]) {
    const args = [...setup, "--apply"];
    args[args.indexOf(flag) + 1] = invalid;
    assert.throws(() => selfhost(args, options), new RegExp(flag));
  }
  for (const path of [join(gateway, "wrangler.production.json"), join(gateway, ".dev.vars.production"),
    join(root, "apps/mobile/.env.production.local"), join(root, "apps/mobile/version.local.json")]) {
    writeFileSync(path, "preserve");
    assert.throws(() => selfhost([...setup, "--apply"], options), /已存在/);
    assert.equal(readFileSync(path, "utf8"), "preserve");
    rmSync(path);
  }
});

test("setup rolls back local reservations if provisioning fails and reuses cloud progress on retry", (t) => {
  const { root, gateway } = workspace(t);
  const fixture = cloud();
  const args = [...setup, "--apply"];
  const stopOnce = (cmd) => {
    if (cmd.join(" ") === "r2 bucket list") throw new Error("connection failed");
    return fixture.run(cmd);
  };
  assert.throws(() => selfhost(args, { root, run: stopOnce, log: quiet }), /connection failed/);
  assert.equal(existsSync(join(gateway, "wrangler.production.json")), false);
  assert.equal(existsSync(join(gateway, ".dev.vars.production")), false);
  assert.equal(existsSync(join(root, "apps/mobile/.env.production.local")), false);
  assert.equal(existsSync(join(root, "apps/mobile/version.local.json")), false);
  selfhost(args, { root, run: fixture.run, log: quiet });
  assert.equal(fixture.writes.filter((call) => call[0] === "d1").length, 1);
});
