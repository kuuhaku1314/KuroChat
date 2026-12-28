import { openAIHeaders } from "./openai-headers.ts";
import { lunaModel } from "./openai-models.ts";
import { readOpenAIUsage } from "./openai-usage.ts";
import { ProviderError } from "./provider.ts";
import type { ChatProvider } from "./provider.ts";
import { titleInstructions, titleOutputLimit, titleSchema } from "./title-prompt.ts";

type TitleResult = {
  status?: string;
  output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
  usage?: Parameters<typeof readOpenAIUsage>[0];
};

export function createOpenAITitle(apiKey: string, fetcher: typeof fetch): NonNullable<ChatProvider["title"]> {
  const generate: NonNullable<ChatProvider["title"]>["generate"] = async (input, signal) => {
    const response = await fetcher("https://api.openai.com/v1/responses", {
      method: "POST", redirect: "manual", signal,
      headers: openAIHeaders(apiKey, { contentType: "application/json" }),
      body: JSON.stringify({
        model: lunaModel.id,
        instructions: titleInstructions,
        input,
        reasoning: { effort: "none" },
        prompt_cache_options: { mode: "explicit" },
        text: { format: { type: "json_schema", name: "conversation_title", strict: true, schema: titleSchema } },
        max_output_tokens: titleOutputLimit,
        store: false,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const usage = [400, 401, 403, 404, 413, 422, 429].includes(response.status) ? { inputTokens: 0, outputTokens: 0 } : undefined;
      throw new ProviderError("TITLE_FAILED", "暂时无法生成标题。", true, usage);
    }
    const result = await response.json() as TitleResult;
    const text = result.output?.find(({ type }) => type === "message")?.content?.find(({ type }) => type === "output_text")?.text;
    return { title: result.status === "completed" ? text : undefined, usage: readOpenAIUsage(result.usage) };
  };
  return { maxOutputTokens: titleOutputLimit, generate };
}
