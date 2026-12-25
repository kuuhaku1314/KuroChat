import { imageRequestSchema } from "@kuroneko/protocol";
import { inlineImageMime } from "@kuroneko/protocol/images";
import { fail } from "./context.ts";
import type { GatewayContext } from "./context.ts";
import { modelGrant } from "./model-access.ts";
import { ProviderError } from "./provider.ts";
import { availableProviders } from "./providers.ts";
import { reserve, settleMedia } from "./repository.ts";

export async function generateImage(c: GatewayContext) {
  const device = c.get("device");
  const parsed = imageRequestSchema.safeParse(await c.req.json().catch(() => null));
  const modelKey = parsed.success ? parsed.data.modelKey ?? "openai" : "openai";
  const provider = availableProviders(c.env, device.modelKeys).find(({ model }) => model.key === modelKey);
  if (!provider?.generateImage || !device.modelKeys.includes(modelGrant(modelKey))) {
    return fail(c, 403, "IMAGE_FORBIDDEN", "这台设备未开通生图。");
  }
  if (!parsed.success) return fail(c, 400, "INVALID_IMAGE_REQUEST", "请输入 2000 字以内的图片描述。");
  const { requestId, prompt } = parsed.data;
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);
  const globalUnits = Number(c.env.GLOBAL_DAILY_UNITS);
  if (!Number.isSafeInteger(globalUnits) || globalUnits < 1) throw new Error("Invalid gateway quota configuration");
  const db = c.env.DB;
  const result = await reserve(db, {
    requestId, deviceId: device.id, kind: "image", modelKey, capabilityGrant: provider.imageGrant, units: 1, globalUnits, now: Date.now(),
  });
  if (result === "revoked") return fail(c, 401, "DEVICE_UNAUTHORIZED", "请重新配对设备。");
  if (result === "forbidden") return fail(c, 403, "IMAGE_FORBIDDEN", "这台设备未开通生图。");
  if (result === "duplicate") return fail(c, 409, "DUPLICATE_REQUEST", "该请求已提交。");
  if (result === "busy") return fail(c, 409, "GENERATION_IN_PROGRESS", "另一个生成请求仍在进行，请稍后再试。", true);
  if (result !== "reserved") return fail(c, 429, "DAILY_IMAGE_QUOTA", "今日生图次数或设备使用额度已达上限。");

  const deadline = AbortSignal.timeout(140_000);
  const signal = AbortSignal.any([deadline, c.req.raw.signal]);
  let completed = false;
  try {
    const bytes = await provider.generateImage(prompt, signal);
    completed = true;
    return c.body(bytes.buffer, 200, { "Content-Type": inlineImageMime });
  } catch (error) {
    if (deadline.aborted) return fail(c, 502, "IMAGE_GENERATION_TIMEOUT", "等待图片超时，请重试。", true);
    if (error instanceof ProviderError) {
      const rejected = error.code === "IMAGE_PROMPT_REJECTED" || error.code === "IMAGE_CONTENT_REJECTED";
      const status = error.code === "IMAGE_RATE_LIMITED" ? 429 : rejected ? 400 : 502;
      return fail(c, status, error.code, error.message, error.retryable);
    }
    return fail(c, 502, "IMAGE_PROVIDER_FAILED", "生图连接中断，请稍后重试。", true);
  } finally {
    const task = settleMedia(db, device.id, requestId, completed).catch(() => {
      console.error(JSON.stringify({ requestId, code: "IMAGE_SETTLEMENT_FAILED" }));
    });
    c.executionCtx.waitUntil(task);
    await task;
  }
}
