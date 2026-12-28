import { documentRefPattern, isDocumentMime, maxDocumentBytes, maxDocumentMiB, maxDocumentsPerDevice } from "@kuroneko/protocol/documents";
import type { DocumentMime } from "@kuroneko/protocol/documents";
import type { GatewayContext } from "./context.ts";
import { fail } from "./context.ts";
import { modelGrant } from "./model-access.ts";
import { ProviderError } from "./provider.ts";
import { availableProviders } from "./providers.ts";
import { createGeminiFiles } from "./gemini-files.ts";
import { createOpenAIFiles } from "./openai-files.ts";
import { openAIFetch } from "./openai-relay.ts";
import { reserve, settle } from "./repository.ts";

type Attachment = {
  providerId: string | null; mimeType: DocumentMime; size: number; inputTokens: number; expiresAt: number; leaseUntil: number;
  modelKey: string;
};
const leaseMs = 120_000;
const concurrentUploads = 64;

function getAttachment(db: D1Database, deviceId: string, id: string) {
  return db.prepare(`
    SELECT provider_id AS providerId, mime_type AS mimeType, byte_length AS size, input_tokens AS inputTokens,
           expires_at AS expiresAt, lease_until AS leaseUntil, token_model_key AS modelKey
    FROM attachments WHERE device_id=? AND id=?
  `).bind(deviceId, id).first<Attachment>();
}

export async function resolveAttachment(db: D1Database, deviceId: string, id: string, modelKey: string, now = Date.now()) {
  const item = await getAttachment(db, deviceId, id);
  if (item?.providerId && item.modelKey === modelKey && item.expiresAt > now && item.leaseUntil <= now) {
    return { providerId: item.providerId, mimeType: item.mimeType, inputTokens: item.inputTokens, expiresAt: item.expiresAt };
  }
}

const providerFor = (c: GatewayContext, modelKey: string) => availableProviders(c.env).find(({ model }) => model.key === modelKey);

export async function attachmentStatus(c: GatewayContext) {
  const id = c.req.param("id") ?? "";
  const modelKey = c.req.query("modelKey") ?? "openai";
  const device = c.get("device");
  if (!documentRefPattern.test(id) || !device.modelKeys.includes(modelGrant(modelKey)) || !providerFor(c, modelKey)?.model.files) {
    return fail(c, 404, "ATTACHMENT_UNAVAILABLE", "找不到可用的附件。");
  }
  const attachment = await resolveAttachment(c.env.DB, device.id, id, modelKey);
  if (!attachment) return fail(c, 404, "ATTACHMENT_UNAVAILABLE", "附件需要重新上传。");
  return c.json({ attachmentId: id, expiresAt: attachment.expiresAt, inputTokens: attachment.inputTokens });
}

export async function uploadAttachment(c: GatewayContext) {
  const modelKey = c.req.query("modelKey") ?? "openai";
  const provider = providerFor(c, modelKey);
  const files = provider?.files;
  const device = c.get("device");
  const grant = modelGrant(modelKey);
  if (!provider?.model.files || !files || !device.modelKeys.includes(grant)) {
    return fail(c, 403, "FILES_FORBIDDEN", "这台设备未开通文件问答。");
  }
  const id = c.req.query("id") ?? "";
  if (!documentRefPattern.test(id)) return fail(c, 400, "INVALID_ATTACHMENT_ID", "附件编号格式有误。");
  const mimeType = c.req.header("Content-Type") ?? "";
  if (!isDocumentMime(mimeType)) return fail(c, 415, "INVALID_DOCUMENT_TYPE", "支持 PDF、TXT、CSV 和 Markdown 文件。");
  const body = c.req.raw.body;
  const declared = c.req.header("Content-Length");
  const size = declared && /^\d{1,9}$/.test(declared) ? Number(declared) : 0;
  if (!body || size < 1) return fail(c, 400, "INVALID_DOCUMENT_SIZE", "请选择有内容的文件。");
  if (size > maxDocumentBytes) return fail(c, 413, "DOCUMENT_TOO_LARGE", `文件大小不得超过 ${maxDocumentMiB} MiB。`);

  const db = c.env.DB;
  const now = Date.now();
  await db.prepare("DELETE FROM attachments WHERE expires_at<=? AND lease_until<=?").bind(now, now).run();
  const existing = await getAttachment(db, device.id, id);
  if (existing?.providerId && existing.expiresAt > now && existing.leaseUntil <= now) {
    if (existing.modelKey !== modelKey) return fail(c, 409, "ATTACHMENT_MODEL_MISMATCH", "此文件已为其他模型上传，请重新选择。");
    if (existing.size !== size || existing.mimeType !== mimeType) return fail(c, 409, "ATTACHMENT_CONFLICT", "附件已改变，请重新选择文件。");
    return c.json({ attachmentId: id, expiresAt: existing.expiresAt, inputTokens: existing.inputTokens });
  }
  const lease = crypto.randomUUID();
  const claimed = await db.prepare(`
    INSERT OR IGNORE INTO attachments (device_id,id,mime_type,byte_length,lease_token,lease_until,token_model_key)
    SELECT d.id,?,?,?,?,?,? FROM devices d
    WHERE d.id=? AND d.status='active'
      AND EXISTS (SELECT 1 FROM json_each(d.models_json) WHERE value=?)
      AND NOT EXISTS (SELECT 1 FROM attachments WHERE device_id=d.id AND lease_until>?)
      AND (SELECT COUNT(*) FROM attachments WHERE device_id=d.id AND expires_at>?) < ?
      AND (SELECT COUNT(*) FROM attachments WHERE lease_until>?) < ?
  `).bind(id, mimeType, size, lease, now + leaseMs, modelKey, device.id, grant, now, now, maxDocumentsPerDevice, now, concurrentUploads).run();
  if (!claimed.meta.changes) return fail(c, 429, "ATTACHMENT_LIMIT", "正在处理另一个附件，或已达到文件数量上限。", true);

  const finishUpload = async () => {
    const requestId = "upload:" + lease;
    const release = () => db.prepare("DELETE FROM attachments WHERE device_id=? AND id=? AND lease_token=?")
      .bind(device.id, id, lease).run();
    let reserved = false;
    let uploaded;
    try {
      const result = await reserve(db, { deviceId: device.id, requestId, modelKey, units: 1, leaseMs,
        globalUnits: Number(c.env.GLOBAL_DAILY_UNITS), now });
      if (result !== "reserved") {
        await release();
        if (result === "busy") return fail(c, 409, "ATTACHMENT_BUSY", "另一个请求正在处理，请稍后重试。", true);
        if (result === "revoked" || result === "forbidden") return fail(c, 403, "FILES_FORBIDDEN", "设备未开通文件问答。");
        return fail(c, 429, "DAILY_QUOTA", "今日额度已达上限。");
      }
      reserved = true;
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(90_000)]);
      uploaded = await files.upload(body, mimeType, size, signal);
      const ready = await db.prepare(`
        UPDATE attachments SET provider_id=?,input_tokens=?,expires_at=?,lease_token=NULL,lease_until=0
        WHERE device_id=? AND id=? AND lease_token=?
      `).bind(uploaded.providerId, uploaded.inputTokens, uploaded.expiresAt, device.id, id, lease).run();
      if (!ready.meta.changes) throw new Error("Attachment lease expired");
      return c.json({ attachmentId: id, expiresAt: uploaded.expiresAt, inputTokens: uploaded.inputTokens }, 201);
    } catch (error) {
      if (uploaded) await files.remove(uploaded.providerId, AbortSignal.timeout(5_000)).catch(() => undefined);
      await release();
      if (error instanceof ProviderError) {
        const status = error.code === "FILE_CONTEXT_LIMIT" ? 413
          : error.code === "FILE_UNREADABLE" || error.code === "INVALID_DOCUMENT" ? 400 : 502;
        return fail(c, status, error.code, error.message, error.retryable);
      }
      return fail(c, 502, "FILE_UPLOAD_FAILED", "附件上传未完成，请重试。", true);
    } finally {
      // Counting a new upload consumes a request, not the document's tokens.
      if (reserved) await settle(db, device.id, requestId, { inputTokens: 0, outputTokens: 0 })
        .catch(() => console.error(JSON.stringify({ requestId, code: "FILE_SETTLEMENT_FAILED" })));
    }
  };
  const result = finishUpload();
  c.executionCtx.waitUntil(result.then(() => undefined));
  return result;
}

function deletionService(c: GatewayContext, modelKey: string) {
  const grant = modelGrant(modelKey);
  if (grant === "gemini" && c.env.GEMINI_API_KEY?.trim()) return createGeminiFiles(c.env.GEMINI_API_KEY.trim(), modelKey, fetch);
  if (grant === "openai" && c.env.OPENAI_API_KEY?.trim()) return createOpenAIFiles(c.env.OPENAI_API_KEY.trim(), modelKey, openAIFetch(c.env));
}

export async function removeAttachment(c: GatewayContext) {
  const id = c.req.param("id") ?? "";
  const { id: deviceId } = c.get("device");
  if (!documentRefPattern.test(id)) return fail(c, 400, "INVALID_ATTACHMENT_ID", "附件编号格式有误。");
  const db = c.env.DB;
  const current = await getAttachment(db, deviceId, id);
  const now = Date.now();
  if (!current) return c.body(null, 204);
  if (current.leaseUntil > now) return fail(c, 409, "ATTACHMENT_BUSY", "附件正在处理中，请稍后重试。", true);
  if (!current.providerId || current.expiresAt <= now) {
    await db.prepare("DELETE FROM attachments WHERE device_id=? AND id=? AND lease_until<=? AND expires_at<=?")
      .bind(deviceId, id, now, now).run();
    return c.body(null, 204);
  }
  const files = deletionService(c, current.modelKey);
  if (!files) return fail(c, 502, "FILE_DELETE_FAILED", "供应商暂不可用，附件将在到期后清理。", true);
  const lease = crypto.randomUUID();
  const claimed = await db.prepare(`
    UPDATE attachments SET lease_token=?,lease_until=? WHERE device_id=? AND id=? AND provider_id=? AND lease_until<=?
  `).bind(lease, now + leaseMs, deviceId, id, current.providerId, now).run();
  if (!claimed.meta.changes) return fail(c, 409, "ATTACHMENT_BUSY", "附件正在处理中，请稍后重试。", true);
  const providerId = current.providerId;
  const removal = (async () => {
    try {
      await files.remove(providerId, AbortSignal.timeout(10_000));
      await db.prepare("DELETE FROM attachments WHERE device_id=? AND id=? AND lease_token=?").bind(deviceId, id, lease).run();
      return c.body(null, 204);
    } catch {
      await db.prepare("UPDATE attachments SET lease_token=NULL,lease_until=0 WHERE device_id=? AND id=? AND lease_token=?")
        .bind(deviceId, id, lease).run();
      return fail(c, 502, "FILE_DELETE_FAILED", "暂时无法删除服务器上的附件。", true);
    }
  })();
  c.executionCtx.waitUntil(removal.then(() => undefined));
  return removal;
}
