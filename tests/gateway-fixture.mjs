import { readdirSync, readFileSync } from "node:fs";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const directory = new URL("../apps/gateway/migrations/", import.meta.url);
export const migrations = readdirSync(directory).filter(name => name.endsWith(".sql")).sort()
  .map(name => readFileSync(new URL(name, directory), "utf8"));

export async function migrate(db) {
  for (const sql of migrations) {
    const statements = sql.split(";").map(s => s.trim()).filter(Boolean);
    await db.batch(statements.map(statement => db.prepare(statement)));
  }
}

export function resetDatabase(db) {
  return db.batch(["requests", "attachments", "pairing_codes", "pair_attempts", "devices"]
    .map(table => db.prepare("DELETE FROM " + table)));
}

// These tests invoke the app directly. Provide just the local persistence
// bindings, independent of a developer's .dev.vars and Worker account.
export async function gatewayFixture() {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "fixture.mjs", contents: "export default {}" }],
    compatibilityDate: "2026-11-27",
    d1Databases: { DB: "test-db" },
    r2Buckets: { ARTIFACTS: "test-artifacts", APP_RELEASES: "test-releases" },
  }));
  const DB = await worker.getD1Database("DB");
  await migrate(DB);
  return { dispose: () => worker.dispose(), env: {
    DB, GLOBAL_DAILY_UNITS: "10000000",
    ARTIFACTS: await worker.getR2Bucket("ARTIFACTS"), APP_RELEASES: await worker.getR2Bucket("APP_RELEASES"),
  } };
}
