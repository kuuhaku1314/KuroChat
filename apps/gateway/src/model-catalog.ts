import { modelKeySchema, reasoningEffort } from "@kuroneko/protocol";
import { z } from "zod";
import { openAIModels } from "./openai-models.ts";

const fields = {
  key: modelKeySchema,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(240).optional(),
  reasoningEfforts: z.array(reasoningEffort).min(1).max(6).optional(),
  defaultReasoningEffort: reasoningEffort.optional(),
  capabilities: z.strictObject({
    vision: z.boolean().optional(), files: z.boolean().optional(), search: z.boolean().optional(), imageSearch: z.boolean().optional(),
    pageReading: z.boolean().optional(), webImageReading: z.boolean().optional(), imageGeneration: z.boolean().optional(), voice: z.boolean().optional(),
    transcription: z.boolean().optional(), speech: z.boolean().optional(),
    imageEditing: z.boolean().optional(), fileOutput: z.boolean().optional(),
  }).optional(),
};
const catalogSchema = z.strictObject({
  defaultModelKey: modelKeySchema.optional(),
  models: z.array(z.discriminatedUnion("provider", [
    z.strictObject({
      ...fields, provider: z.literal("openai"),
      id: z.string().regex(/^gpt-6(?:[.-][a-z0-9]+)+$/).max(80), baseEffort: z.enum(["none", "low"]).optional(),
    }),
    z.strictObject({
      ...fields, provider: z.literal("gemini"),
      id: z.string().regex(/^gemini-[a-z0-9][a-z0-9.-]{0,40}$/),
    }),
  ])).max(16),
}).refine(({ models, defaultModelKey }) => {
  const keys = new Set(models.map(({ key }) => key));
  return keys.size === models.length && (!defaultModelKey || keys.has(defaultModelKey)) && models.every(({ key, id, provider }) =>
    provider === "gemini" ? key === id.replaceAll(".", "-") : key === "openai" || key.startsWith("openai-"));
});

export type ModelSettings = z.infer<typeof catalogSchema>["models"][number];
type ModelCatalog = z.infer<typeof catalogSchema>;

let previous: { input: unknown; value?: ModelCatalog } | undefined;

export function readModelCatalog(input: unknown): ModelCatalog | undefined {
  if (input === undefined) return;
  if (previous?.input === input) return previous?.value;
  let parsed: unknown;
  try { parsed = typeof input === "string" ? JSON.parse(input) : input; }
  catch { parsed = null; }
  const result = catalogSchema.safeParse(parsed);
  if (!result.success) {
    console.warn("Invalid MODEL_CATALOG. Using built-in models.");
    previous = { input };
    return;
  }
  previous = { input, value: result.data };
  return result.data;
}

export function builtInCatalog(geminiId: string): ModelSettings[] {
  const gemini = geminiId.replaceAll(".", "-");
  return [
    ...openAIModels.map((profile) => ({ ...profile, provider: "openai" as const })),
    { provider: "gemini", key: gemini, id: geminiId, label: "" },
  ];
}
