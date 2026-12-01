export type OpenAIModelProfile = { key: string; id: string; label: string; baseEffort: "none" | "low" };

export const lunaModel = { key: "openai", id: "gpt-6-luna", label: "GPT-6 Luna", baseEffort: "none" } as const;

export const openAIModels = [
  { key: "openai-terra", id: "gpt-6.1-terra", label: "GPT-6.1 Terra", baseEffort: "none" },
  { key: "openai-sol", id: "gpt-6.2-sol", label: "GPT-6.2 Sol", baseEffort: "low" },
  lunaModel,
] as const satisfies readonly OpenAIModelProfile[];

export const defaultOpenAIModelKey = "openai-terra";
