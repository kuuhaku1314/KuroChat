import { deviceNameSchema, deviceTokenSchema, maxSummaryInputBytes, pairRequestSchema, protocolVersion } from "@kuroneko/protocol";
import { maxContextImages, maxInlineBase64Length } from "@kuroneko/protocol/images";
import { voiceMaxRecordingBytes } from "@kuroneko/protocol/voice";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { androidUpdate } from "./android-update.ts";
import { attachmentStatus, removeAttachment, uploadAttachment } from "./attachments.ts";
import { downloadArtifact } from "./artifacts.ts";
import { chat, chatReply } from "./chat.ts";
import { fail } from "./context.ts";
import type { GatewayEnv } from "./context.ts";
import { generateImage } from "./image-generation.ts";
import { readModelCatalog } from "./model-catalog.ts";
import { defaultOpenAIModelKey } from "./openai-models.ts";
import { modelsForDevice } from "./providers.ts";
import { allowPairAttempt, dailyUsage, findDevice, redeemPairCode, renameDevice } from "./repository.ts";
import { generateSummary } from "./summary.ts";
import { generateTitle } from "./title.ts";
import { speak, transcribe } from "./voice.ts";

const app = new Hono<GatewayEnv>();

const requireJson = createMiddleware<GatewayEnv>(async (c, next) => {
  if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(c, 415, "EXPECTED_JSON", "此接口需要 JSON 请求。");
  }
  await next();
});

const requireDevice = createMiddleware<GatewayEnv>(async (c, next) => {
  const header = c.req.header("Authorization");
  const token = deviceTokenSchema.safeParse(header?.match(/^Bearer (\S+)$/i)?.[1]);
  const device = token.success ? await findDevice(c.env.DB, token.data) : null;
  if (!device) {
    c.header("WWW-Authenticate", 'Bearer realm="kuroneko-chat"');
    return fail(c, 401, "DEVICE_UNAUTHORIZED", "请先配对设备。");
  }
  c.set("device", device);
  await next();
});

app.use("*", async (c, next) => {
  const id = crypto.randomUUID();
  c.set("requestId", id);
  c.header("X-Request-Id", id);
  c.header("Cache-Control", "no-store, no-transform");
  c.header("X-Content-Type-Options", "nosniff");
  await next();
});

app.use("/v1/*", cors({
  origin: (origin, c) => {
    if (origin === "https://localhost") return origin;
    return c.env.DEV_WEB_ENABLED === "true" && origin === "http://127.0.0.1:5179" ? origin : null;
  },
  allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization"],
  exposeHeaders: ["X-Request-Id", "Retry-After"],
  maxAge: 600,
}));

app.get("/health", (c) => c.json({ ok: true, protocolVersion, requestId: c.get("requestId") }));
app.get("/v1/app-update", androidUpdate);
app.get("/v1/app-update/:sha256", androidUpdate);

app.post("/v1/pair", requireJson, bodyLimit({
  maxSize: 512,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "配对请求过大。"),
}), async (c) => {
  const now = Date.now();
  const retry = await allowPairAttempt(c.env.DB, c.req.header("CF-Connecting-IP") ?? "unavailable", now);
  if (retry > 0) {
    c.header("Retry-After", String(retry));
    return fail(c, 429, "PAIR_RATE_LIMITED", "尝试次数过多，请稍后再试。", true);
  }
  const parsed = pairRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return fail(c, 400, "INVALID_PAIR_CODE", "请检查配对码。");
  const pairing = await redeemPairCode(c.env.DB, parsed.data.code, now);
  if (!pairing) return fail(c, 400, "INVALID_PAIR_CODE", "配对码无效、已使用或已过期。");
  return c.json(pairing, 201);
});

app.get("/v1/config", requireDevice, (c) => {
  const { id, label, modelKeys } = c.get("device");
  const supportsGrounding = c.req.query("grounding") === "1";
  const supportsArtifacts = c.req.query("artifacts") === "1";
  const models = modelsForDevice(c.env, modelKeys).map((model) => ({
    ...model,
    ...(!supportsGrounding && model.liveSearch ? { searchModes: ["off"], liveSearch: undefined } : {}),
    ...(!supportsArtifacts ? { fileOutput: undefined, imageEditing: undefined, webImageEditRetry: undefined } : {}),
  }));
  const preferredKey = readModelCatalog(c.env.MODEL_CATALOG)?.defaultModelKey ?? defaultOpenAIModelKey;
  const defaultModelKey = models.find(({ key }) => key === preferredKey)?.key
    ?? models.find(({ key }) => key === defaultOpenAIModelKey)?.key ?? models[0]?.key ?? "";
  return c.json({ protocolVersion, resumableChat: Boolean(c.env.REPLIES) && c.env.RESUMABLE_CHAT !== "false",
    device: { id, label }, models, defaultModelKey });
});

app.post("/v1/device/name", requireDevice, requireJson, bodyLimit({
  maxSize: 1024,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "用户名请求过大。"),
}), async (c) => {
  const parsed = deviceNameSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return fail(c, 400, "INVALID_DEVICE_NAME", "请输入 1 至 48 个字符的用户名。");
  const updated = await renameDevice(c.env.DB, c.get("device").id, parsed.data.label);
  if (!updated) return fail(c, 401, "DEVICE_UNAUTHORIZED", "请重新配对设备。");
  return c.json(updated);
});

app.get("/v1/usage", requireDevice, async (c) => {
  const device = c.get("device");
  const usage = await dailyUsage(c.env.DB, device.id, Date.now());
  return c.json({ ...usage, dailyRequests: device.dailyRequests, dailyUnits: device.dailyUnits });
});

app.post("/v1/attachments", requireDevice, uploadAttachment);
app.get("/v1/attachments/:id", requireDevice, attachmentStatus);
app.delete("/v1/attachments/:id", requireDevice, removeAttachment);
app.get("/v1/artifacts/:id", requireDevice, downloadArtifact);

app.post("/v1/audio/transcribe", requireDevice, bodyLimit({
  maxSize: voiceMaxRecordingBytes,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "录音超过 45 秒。"),
}), transcribe);
app.post("/v1/audio/speech", requireDevice, requireJson, bodyLimit({
  maxSize: 8192,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "朗读文字过长。"),
}), speak);

app.post("/v1/images/generate", requireDevice, requireJson, bodyLimit({
  maxSize: 16 * 1024,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "图片描述过长。"),
}), generateImage);

app.post("/v1/chat/title", requireDevice, requireJson, bodyLimit({
  maxSize: 8192,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "标题素材过长。"),
}), generateTitle);

app.post("/v1/chat/summary", requireDevice, requireJson, bodyLimit({
  // JSON can encode each control character as six bytes. Leave room for turn metadata too.
  maxSize: 6 * maxSummaryInputBytes + 256 * 1024,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "总结请求过大。"),
}), generateSummary);

app.post("/v1/chat/stream", requireDevice, requireJson, bodyLimit({
  // Reserve room for JSON escaping, message metadata and live search history.
  maxSize: (maxContextImages + 1) * maxInlineBase64Length + 1024 * 1024,
  onError: (c) => fail(c, 413, "BODY_TOO_LARGE", "聊天请求过大。"),
}), chat);
app.get("/v1/chat/stream/:id", requireDevice, chatReply);
app.delete("/v1/chat/stream/:id", requireDevice, chatReply);

app.notFound((c) => fail(c, 404, "NOT_FOUND", "没有找到此接口。"));
app.onError((_error, c) => {
  console.error(JSON.stringify({ requestId: c.get("requestId"), code: "GATEWAY_ERROR" }));
  return fail(c, 500, "GATEWAY_ERROR", "服务暂时不可用，请稍后重试。", true);
});

export default app;
