import type { Usage } from "@kuroneko/protocol";
import { hashCredential, randomCredential } from "./identity.ts";
import { modelGrant } from "./model-access.ts";

export type Device = {
  id: string;
  label: string;
  dailyRequests: number;
  dailyUnits: number;
  modelKeys: string[];
};

type Reservation = {
  deviceId: string;
  requestId: string;
  kind?: "chat" | "image";
  voice?: boolean;
  modelKey: string;
  capabilityGrant?: string;
  units: number;
  globalUnits: number;
  now: number;
  leaseMs?: number;
};

const defaultLeaseMs = 180_000;
export const dailyImagesPerDevice = 100;
const dailyImagesGlobal = 300;
const dailyVoicePerDevice = 100;
const dailyVoiceGlobal = 300;
const minuteMs = 60_000;
export const pairLifetimeMs = 24 * 60 * minuteMs;
export const defaultDeviceDailyTokens = 10_000_000;
export const defaultDeviceDailyRequests = 1_000;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

export async function issuePairCode(db: D1Database, label: string, now = Date.now(), modelKeys = ["mock"], {
  dailyTokens = defaultDeviceDailyTokens, dailyRequests = defaultDeviceDailyRequests,
} = {}) {
  const code = randomCredential("pair");
  const expiresAt = now + pairLifetimeMs;
  await db.prepare(`
    INSERT INTO pairing_codes (code_hash, label, expires_at, models_json, daily_units, daily_requests)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(await hashCredential(code), label, expiresAt, JSON.stringify(modelKeys), dailyTokens, dailyRequests).run();
  return { code, expiresAt };
}

// Only retain the current and previous short windows. The namespace keeps
// pairing separate from a cancellation which overtakes the original POST.
async function shortWindow(db: D1Database, source: string, now: number) {
  const hash = await hashCredential(source);
  const start = now - now % minuteMs;
  const [, result] = await db.batch([
    db.prepare("DELETE FROM pair_attempts WHERE window_start < ?").bind(start - minuteMs),
    db.prepare(`
    INSERT INTO pair_attempts (source_hash, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT (source_hash, window_start) DO UPDATE SET attempts = attempts + 1
    WHERE attempts < 8
  `).bind(hash, start),
  ]);
  return result.meta.changes > 0 ? 0 : Math.ceil((start + minuteMs - now) / 1_000);
}

export function allowPairAttempt(db: D1Database, source: string, now: number) {
  if (source.includes(":")) {
    try {
      const address = new URL("http://[" + source + "]").hostname.slice(1, -1);
      const [left, right] = address.split("::");
      const front = left ? left.split(":") : [];
      const back = right ? right.split(":") : [];
      source = [...front, ...Array(8 - front.length - back.length).fill("0"), ...back].slice(0, 4).join(":") + "::/64";
    } catch { source = "unavailable"; }
  }
  return shortWindow(db, "pair:" + source, now);
}

export async function allowEarlyCancellation(db: D1Database, deviceId: string, requestId: string) {
  const existing = await db.prepare("SELECT 1 FROM requests WHERE device_id=? AND request_id=?")
    .bind(deviceId, requestId).first();
  return existing ? 0 : shortWindow(db, "cancel:" + deviceId, Date.now());
}

export async function redeemPairCode(db: D1Database, code: string, now: number) {
  const deviceId = crypto.randomUUID();
  const token = randomCredential("device");
  const [codeHash, tokenHash] = await Promise.all([hashCredential(code), hashCredential(token)]);
  const [created] = await db.batch<{ label: string }>([
    db.prepare(`
      INSERT INTO devices (id, label, token_hash, created_at, models_json, daily_units, daily_requests)
      SELECT ?, label, ?, ?, models_json, daily_units, daily_requests FROM pairing_codes
      WHERE code_hash = ? AND redeemed_at IS NULL AND expires_at > ?
      RETURNING label
    `).bind(deviceId, tokenHash, now, codeHash, now),
    db.prepare(`
      UPDATE pairing_codes SET redeemed_at = ?, device_id = ?
      WHERE code_hash = ? AND EXISTS (SELECT 1 FROM devices WHERE id = ?)
    `).bind(now, deviceId, codeHash, deviceId),
  ]);
  const paired = created.results[0];
  return paired ? { deviceId, label: paired.label, token } : null;
}

export async function findDevice(db: D1Database, token: string) {
  const row = await db.prepare(`
    SELECT id, label, daily_requests AS dailyRequests, daily_units AS dailyUnits, models_json AS modelsJson
    FROM devices WHERE token_hash = ? AND status = 'active'
  `).bind(await hashCredential(token)).first<Omit<Device, "modelKeys"> & { modelsJson: string }>();
  if (!row) return null;
  const { modelsJson, ...device } = row;
  const values: unknown[] = JSON.parse(modelsJson);
  return { ...device, modelKeys: values.filter((value): value is string => typeof value === "string") };
}

export async function renameDevice(db: D1Database, deviceId: string, label: string) {
  return db.prepare("UPDATE devices SET label = ? WHERE id = ? AND status = 'active' RETURNING label")
    .bind(label, deviceId).first<{ label: string }>();
}

export async function reserve(db: D1Database, request: Reservation) {
  const { deviceId, requestId, modelKey, units, globalUnits, now, kind = "chat", voice = false } = request;
  const grant = modelGrant(modelKey);
  const capabilityGrant = request.capabilityGrant ?? grant;
  const day = utcDay(now);
  const isTitle = Number(requestId.startsWith("title:"));
  const inserted = await db.prepare(`
    INSERT INTO requests (device_id, request_id, model_key, status, day_utc, reserved_units, lease_expires_at, created_at, kind, image_day_utc, is_voice)
    SELECT d.id, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?
    FROM devices AS d
    WHERE d.id = ? AND d.status = 'active'
      AND EXISTS (SELECT 1 FROM json_each(d.models_json) WHERE type = 'text' AND value = ?)
      AND ? IN (SELECT value FROM json_each(d.models_json))
      AND NOT EXISTS (
        SELECT 1 FROM requests WHERE device_id = d.id AND status = 'running' AND lease_expires_at > ?
          AND (request_id LIKE 'title:%') = ?
      )
      AND (SELECT COUNT(*) < d.daily_requests
             AND COALESCE(SUM(COALESCE(actual_units, reserved_units)), 0) + ? <= d.daily_units
           FROM requests WHERE day_utc = ? AND device_id = d.id)
      AND (SELECT COALESCE(SUM(COALESCE(actual_units, reserved_units)), 0) FROM requests WHERE day_utc = ?) + ? <= ?
      AND (? = 'chat' OR (
        (SELECT COUNT(*) FROM requests WHERE image_day_utc = ? AND device_id = d.id) < ?
        AND (SELECT COUNT(*) FROM requests WHERE image_day_utc = ?) < ?
      ))
      AND (? = 0 OR (
        (SELECT COUNT(*) FROM requests WHERE day_utc = ? AND device_id = d.id AND is_voice = 1) < ?
        AND (SELECT COUNT(*) FROM requests WHERE day_utc = ? AND is_voice = 1) < ?
      ))
    ON CONFLICT (device_id, request_id) DO NOTHING
  `).bind(requestId, modelKey, day, units, now + (request.leaseMs ?? defaultLeaseMs), now, kind, kind === "image" ? day : null, Number(voice),
    deviceId, grant, capabilityGrant, now, isTitle, units, day, day, units, globalUnits,
    kind, day, dailyImagesPerDevice, day, dailyImagesGlobal, Number(voice), day, dailyVoicePerDevice, day, dailyVoiceGlobal).run();
  if (inserted.meta.changes) return "reserved";

  const reason = await db.prepare(`
    SELECT CASE
      WHEN status <> 'active' THEN 'revoked'
      WHEN NOT EXISTS (SELECT 1 FROM json_each(devices.models_json) WHERE type = 'text' AND value = ?) THEN 'forbidden'
      WHEN ? NOT IN (SELECT value FROM json_each(devices.models_json) WHERE type = 'text') THEN 'forbidden'
      WHEN EXISTS (SELECT 1 FROM requests WHERE device_id = devices.id AND request_id = ?) THEN 'duplicate'
      WHEN EXISTS (
        SELECT 1 FROM requests WHERE device_id = devices.id AND status = 'running' AND lease_expires_at > ?
          AND (request_id LIKE 'title:%') = ?
      ) THEN 'busy'
      ELSE 'quota'
    END AS reason FROM devices WHERE id = ?
  `).bind(grant, capabilityGrant, requestId, now, isTitle, deviceId).first<"revoked" | "forbidden" | "duplicate" | "busy" | "quota">("reason");
  return reason ?? "revoked";
}

export async function extendChatReservation(db: D1Database, deviceId: string, requestId: string, modelKey: string,
  originalUnits: number, extraUnits: number, globalUnits: number, now: number) {
  if (!Number.isSafeInteger(extraUnits) || extraUnits < 1 || !Number.isSafeInteger(globalUnits) || globalUnits < 1) return false;
  const result = await db.prepare(`
    UPDATE requests AS r SET reserved_units = reserved_units + ?
    WHERE device_id = ? AND request_id = ? AND model_key = ? AND kind = 'chat' AND is_voice = 0
      AND status = 'running' AND lease_expires_at > ? AND reserved_units = ?
      AND EXISTS (
        SELECT 1 FROM devices AS d
        WHERE d.id = r.device_id AND d.status = 'active'
          AND EXISTS (SELECT 1 FROM json_each(d.models_json) WHERE value = ?)
          AND (SELECT COALESCE(SUM(COALESCE(actual_units, reserved_units)), 0) FROM requests
               WHERE device_id = r.device_id AND day_utc = r.day_utc) + ? <= d.daily_units
      )
      AND (SELECT COALESCE(SUM(COALESCE(actual_units, reserved_units)), 0) FROM requests
           WHERE day_utc = r.day_utc) + ? <= ?
  `).bind(extraUnits, deviceId, requestId, modelKey, now, originalUnits, modelGrant(modelKey),
    extraUnits, extraUnits, globalUnits).run();
  return result.meta.changes > 0;
}

export async function claimChatImage(db: D1Database, deviceId: string, requestId: string, modelKey: string, now: number, imageGrant = modelGrant(modelKey)) {
  const day = utcDay(now);
  const result = await db.prepare(`
    UPDATE requests SET image_day_utc = ?
    WHERE device_id = ? AND request_id = ? AND model_key = ? AND kind = 'chat'
      AND status = 'running' AND lease_expires_at > ? AND image_day_utc IS NULL AND is_voice = 0
      AND EXISTS (
        SELECT 1 FROM devices AS d, json_each(d.models_json) AS model
        WHERE d.id = requests.device_id AND d.status = 'active' AND model.value = ?
          AND ? IN (SELECT value FROM json_each(d.models_json))
      )
      AND (SELECT COUNT(*) FROM requests WHERE image_day_utc = ? AND device_id = ?) < ?
      AND (SELECT COUNT(*) FROM requests WHERE image_day_utc = ?) < ?
  `).bind(day, deviceId, requestId, modelKey, now, modelGrant(modelKey), imageGrant, day, deviceId, dailyImagesPerDevice, day, dailyImagesGlobal).run();
  return result.meta.changes > 0;
}

// Both updates only affect a running request, even if D1 committed before the connection failed.
async function finalizeReservation(statement: D1PreparedStatement) {
  try { await statement.run(); }
  catch { await statement.run(); }
}

export async function settle(db: D1Database, deviceId: string, requestId: string, usage?: Usage) {
  const units = usage ? usage.inputTokens + usage.outputTokens : null;
  const statement = db.prepare(`
    UPDATE requests SET status = ?, actual_units = ?, input_tokens = ?, output_tokens = ?, settled_at = ?
    WHERE device_id = ? AND request_id = ? AND status = 'running'
  `).bind(usage ? "completed" : "unknown", units, usage?.inputTokens ?? null, usage?.outputTokens ?? null,
    Date.now(), deviceId, requestId);
  await finalizeReservation(statement);
}

export async function settleMedia(db: D1Database, deviceId: string, requestId: string, completed: boolean) {
  const statement = db.prepare(`
    UPDATE requests SET status = ?, actual_units = 0, settled_at = ?
    WHERE device_id = ? AND request_id = ? AND status = 'running' AND (kind = 'image' OR is_voice = 1)
  `).bind(completed ? "completed" : "unknown", Date.now(), deviceId, requestId);
  await finalizeReservation(statement);
}

export async function dailyUsage(db: D1Database, deviceId: string, now: number) {
  const dayUtc = utcDay(now);
  const result = await db.prepare(`
    SELECT COUNT(*) AS requestCount,
      (SELECT COUNT(*) FROM requests WHERE image_day_utc = ? AND device_id = ?) AS imageRequestCount,
      COUNT(CASE WHEN is_voice = 1 THEN 1 END) AS voiceRequestCount,
      COALESCE(SUM(CASE WHEN kind = 'chat' AND is_voice = 0 THEN COALESCE(actual_units, reserved_units) ELSE 0 END), 0) AS usedUnits,
      COALESCE(SUM(CASE WHEN kind = 'chat' AND is_voice = 0 AND status <> 'completed' THEN reserved_units ELSE 0 END), 0) AS pendingUnits,
      COALESCE(SUM(CASE WHEN kind = 'chat' AND is_voice = 0 AND status = 'running' AND lease_expires_at > ? THEN reserved_units ELSE 0 END), 0) AS inFlightUnits
    FROM requests WHERE day_utc = ? AND device_id = ?
  `).bind(dayUtc, deviceId, now, dayUtc, deviceId).first<{
    requestCount: number; imageRequestCount: number; voiceRequestCount: number; usedUnits: number; pendingUnits: number; inFlightUnits: number;
  }>();
  if (!result) throw new Error("Usage aggregate was unavailable");
  return { dayUtc, ...result, unconfirmedUnits: result.pendingUnits - result.inFlightUnits,
    dailyImages: dailyImagesPerDevice, dailyVoice: dailyVoicePerDevice };
}
