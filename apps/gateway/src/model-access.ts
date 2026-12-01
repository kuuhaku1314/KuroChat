export const modelGrants = ["mock", "openai", "gemini"] as const;

export function modelGrant(key: string) {
  if (key.startsWith("openai-")) return "openai";
  return key.startsWith("gemini-") ? "gemini" : key;
}
