import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hashCredential } from "../apps/gateway/src/identity.ts";
import { pairProduction } from "../apps/gateway/scripts/pair-production.mjs";
import { deviceCommand } from "../apps/gateway/scripts/devices.mjs";
import { migrations } from "./gateway-fixture.mjs";

function gatewayDatabase(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  for (const sql of migrations) db.exec(sql);
  return db;
}

test("fresh devices and pairing codes receive the daily quota defaults", (t) => {
  const db = gatewayDatabase(t);
  db.exec(`
    INSERT INTO devices (id, label, token_hash, created_at) VALUES ('device', 'test', 'hash', 0);
    INSERT INTO pairing_codes (code_hash, label, expires_at) VALUES ('code', 'test', 1);
  `);
  const rows = db.prepare(`
    SELECT daily_requests, daily_units FROM devices
    UNION ALL
    SELECT daily_requests, daily_units FROM pairing_codes
  `).all();
  assert.deepEqual(rows.map((row) => [row.daily_requests, row.daily_units]), [
    [1_000, 10_000_000],
    [1_000, 10_000_000],
  ]);
});

test("device list omits credentials and revocation targets exactly one UUID even after retry", (t) => {
  const db = gatewayDatabase(t);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const insert = db.prepare("INSERT INTO devices (id, label, token_hash, created_at) VALUES (?, 'same name', ?, 1000)");
  insert.run(first, "first hash");
  insert.run(second, "second hash");
  const execute = (environment, sql) => {
    assert.equal(environment, "local");
    return db.prepare(sql).all();
  };
  t.mock.method(console, "log", () => {});
  const table = t.mock.method(console, "table", () => {});
  deviceCommand(["local", "list"], execute);
  const [rows] = table.mock.calls[0].arguments;
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["id", "label", "status"]);
  for (const id of [first, first.toUpperCase()]) deviceCommand(["local", "revoke", id], execute);
  assert.equal(db.prepare("SELECT id FROM devices WHERE status = 'active'").get().id, second);
  assert.throws(() => deviceCommand(["local", "revoke", crypto.randomUUID()], execute), /找不到设备/);
  for (const args of [["production", "revoke", first.slice(0, 8)], ["production", "revoke", first, second], ["production", "list", "extra"]]) {
    assert.throws(() => deviceCommand(args, () => assert.fail("invalid arguments reached D1")), /用法/);
  }
});

test("production pairing resolves a relative file against the npm caller and preserves an existing file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kurochat-pair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "existing.txt");
  writeFileSync(file, "old codes");
  const script = fileURLToPath(new URL("../apps/gateway/scripts/pair-production.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--output", "existing.txt", "test"], {
    env: { ...process.env, INIT_CWD: dir }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /文件已存在/);
  assert.doesNotMatch(result.stderr, /knp_|\bat (?:async )?main\b/);
  assert.equal(readFileSync(file, "utf8"), "old codes");
});

test("automatic pairing file contains redeemable codes, while SQL and console contain no plaintext codes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kurochat-pair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = t.mock.method(console, "log", () => {});
  const db = gatewayDatabase(t);
  const execute = (mode, sql) => {
    assert.equal(mode, "production");
    assert.doesNotMatch(sql, /knp_/);
    db.exec(sql);
  };
  await pairProduction(["O'Brien"], dir, execute);
  const [name] = readdirSync(dir);
  assert.match(name, /^kurochat-pair-codes-.+\.txt$/);
  const contents = readFileSync(join(dir, name), "utf8");
  const [code] = contents.match(/knp_[0-9a-f]{32}/);
  const row = db.prepare("SELECT label FROM pairing_codes WHERE code_hash = ?").get(await hashCredential(code));
  assert.equal(row.label, "O'Brien");
  assert.doesNotMatch(log.mock.calls[0].arguments.join(" "), /knp_/);
  await assert.rejects(pairProduction(["--output", "failed.txt", "phone"], dir, () => {
    throw new Error("D1 failure");
  }), /D1 failure/);
  assert.deepEqual(readdirSync(dir), [name]);
});
