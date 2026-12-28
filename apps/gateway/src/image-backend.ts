import type { GatewayEnv } from "./context.ts";
import { createGeminiImage, defaultGeminiImageModel } from "./gemini-image.ts";
import { defaultImageModel, generateOpenAIImage } from "./openai-image.ts";
import { openAIFetch } from "./openai-relay.ts";
import type { ChatProvider } from "./provider.ts";

type ImageGrant = "openai" | "gemini";
type ImageBackend = { grant: ImageGrant; generate: NonNullable<ChatProvider["generateImage"]> };

export function imageBackend(env: GatewayEnv["Bindings"], chat: ImageGrant, grants?: string[]): ImageBackend | undefined {
  const configured = env.IMAGE_PROVIDER?.trim() || "native";
  const grant = configured === "native" ? chat : configured;
  if (grants && !grants.includes(grant)) return;
  if (grant === "openai") {
    const apiKey = env.OPENAI_API_KEY?.trim();
    if (!apiKey || (configured === "native" && env.OPENAI_IMAGE_ENABLED !== "true")) return;
    const model = env.OPENAI_IMAGE_MODEL?.trim() || defaultImageModel;
    const transport = openAIFetch(env);
    return { grant, generate: (prompt, signal, source, options, preview) =>
      generateOpenAIImage({ apiKey, model }, prompt, signal, transport, source, options, preview) };
  }
  if (grant === "gemini") {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey || (configured === "native" && env.GEMINI_IMAGE_ENABLED !== "true")) return;
    // A malformed optional image setting should not hide the chat catalogue.
    try { return { grant, generate: createGeminiImage(apiKey, env.GEMINI_IMAGE_MODEL?.trim() || defaultGeminiImageModel, fetch) }; }
    catch { return; }
  }
}
