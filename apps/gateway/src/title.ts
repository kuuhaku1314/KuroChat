import { titleRequestSchema, titleResponseSchema } from "@kuroneko/protocol";
import type { Usage } from "@kuroneko/protocol";
import { fail } from "./context.ts";
import type { GatewayContext } from "./context.ts";
import { modelGrant } from "./model-access.ts";
import { lunaModel } from "./openai-models.ts";
import { createOpenAITitle } from "./openai-title.ts";
import { openAIFetch } from "./openai-relay.ts";
import { createGeminiProvider } from "./gemini.ts";
import { ProviderError } from "./provider.ts";
import { availableProviders } from "./providers.ts";
import { reserve, settle } from "./repository.ts";
import { titleInstructions } from "./title-prompt.ts";

function titleService(c: GatewayContext, chatKey: string | undefined) {
  const grants = c.get("device").modelKeys;
  const models = availableProviders(c.env).filter(({ model }) => grants.includes(modelGrant(model.key)));
  if (chatKey && !models.some(({ model }) => model.key === chatKey)) return;
  const selected = c.env.TITLE_PROVIDER?.trim() || "native";
  if (selected === "openai" && grants.includes("openai") && c.env.OPENAI_API_KEY?.trim()) {
    return { key: lunaModel.key, service: createOpenAITitle(c.env.OPENAI_API_KEY.trim(), openAIFetch(c.env)) };
  }
  if (selected === "gemini" && grants.includes("gemini") && c.env.GEMINI_API_KEY?.trim()) {
    const provider = createGeminiProvider(c.env.GEMINI_API_KEY.trim(), "gemini-3.1-flash-lite");
    return { key: provider.model.key, service: provider.title };
  }
  if (selected !== "native") return;
  const key = chatKey && modelGrant(chatKey) !== "openai" ? chatKey : lunaModel.key;
  const provider = models.find(({ model }) => model.key === key)
    ?? models.find(({ model, title }) => title && (!chatKey || model.key === chatKey));
  if (provider?.title) return { key: provider.model.key, service: provider.title };
}

export async function generateTitle(c: GatewayContext) {
  const parsed = titleRequestSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return fail(c, 400, "INVALID_TITLE_REQUEST", "标题请求格式有误。");
  const device = c.get("device");
  const { conversationId, modelKey, ...exchange } = parsed.data;
  const selected = titleService(c, modelKey);
  if (!selected?.service) {
    return fail(c, 403, "TITLE_FORBIDDEN", "这台设备暂时无法生成标题。");
  }
  const input = JSON.stringify(exchange);
  const requestId = "title:" + conversationId;
  const db = c.env.DB;
  const globalUnits = Number(c.env.GLOBAL_DAILY_UNITS);
  if (!Number.isSafeInteger(globalUnits) || globalUnits < 1) throw new Error("Invalid gateway quota configuration");
  const units = new TextEncoder().encode(titleInstructions + input).byteLength + selected.service.maxOutputTokens + 256;
  const reserved = await reserve(db, {
    deviceId: device.id, requestId, modelKey: selected.key, capabilityGrant: modelKey ? modelGrant(modelKey) : undefined,
    units, globalUnits, now: Date.now(),
  });
  if (reserved === "revoked") return fail(c, 401, "DEVICE_UNAUTHORIZED", "请重新配对设备。");
  if (reserved === "forbidden") return fail(c, 403, "TITLE_FORBIDDEN", "这台设备暂时无法生成标题。");
  if (reserved === "duplicate") return fail(c, 409, "DUPLICATE_REQUEST", "已为这段对话请求过标题。");
  if (reserved === "busy") return fail(c, 409, "TITLE_IN_PROGRESS", "另一个标题正在生成。", true);
  if (reserved !== "reserved") return fail(c, 429, "DAILY_QUOTA", "今日额度已达上限。");

  const deadline = AbortSignal.timeout(10_000);
  let usage: Usage | undefined;
  try {
    const result = await selected.service.generate(input, AbortSignal.any([deadline, c.req.raw.signal]));
    usage = result.usage;
    if (typeof result.title !== "string") return fail(c, 502, "TITLE_FAILED", "暂时无法生成标题。");
    const checked = titleResponseSchema.safeParse(JSON.parse(result.title));
    if (!checked.success) return fail(c, 502, "TITLE_FAILED", "暂时无法生成标题。");
    return c.json(checked.data);
  } catch (error) {
    if (error instanceof ProviderError) usage ??= error.usage;
    return fail(c, 502, "TITLE_FAILED", "暂时无法生成标题。");
  } finally {
    const settlement = settle(db, device.id, requestId, usage).catch(() => {
      console.error(JSON.stringify({ requestId: c.get("requestId"), code: "TITLE_SETTLEMENT_FAILED" }));
    });
    c.executionCtx.waitUntil(settlement);
    await settlement;
  }
}
