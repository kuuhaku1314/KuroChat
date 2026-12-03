import type { GatewayEnv } from "./context.ts";
import { modelGrant } from "./model-access.ts";
import { createGeminiProvider } from "./gemini.ts";
import { createGeminiImage, defaultGeminiImageModel } from "./gemini-image.ts";
import { builtInCatalog, readModelCatalog } from "./model-catalog.ts";
import type { ModelSettings } from "./model-catalog.ts";
import { createOpenAIProvider } from "./openai.ts";
import { openAIModels } from "./openai-models.ts";
import { openAIFetch } from "./openai-relay.ts";
import { generateOpenAIImage, imageSettings } from "./openai-image.ts";
import { createOpenAITitle } from "./openai-title.ts";
import { voiceKey } from "./openai-voice.ts";
import { mockProvider } from "./provider.ts";
import type { ChatProvider } from "./provider.ts";

function applySettings(provider: ChatProvider, settings: ModelSettings) {
  const { model } = provider;
  const { capabilities, description, reasoningEfforts, defaultReasoningEffort } = settings;
  if (settings.label) model.label = settings.label;
  if (description) model.description = description;
  if (reasoningEfforts) {
    provider.supportedReasoningEfforts = model.reasoningEfforts;
    model.reasoningEfforts = [...new Set(reasoningEfforts)].filter((effort) => model.reasoningEfforts.includes(effort));
    if (!model.reasoningEfforts.length) return;
  }
  if (defaultReasoningEffort && model.reasoningEfforts.includes(defaultReasoningEffort)) model.defaultReasoningEffort = defaultReasoningEffort;
  if (capabilities?.search === false) {
    model.searchModes = ["off"];
    delete model.liveSearch;
  }
  if (settings.provider === "openai" && model.searchModes.some(mode => mode !== "off") && capabilities?.imageSearch !== false) {
    model.imageSearch = true;
  }
  if (capabilities?.vision === false) model.vision = false;
  if (settings.provider === "openai" && model.vision && capabilities?.webImageReading !== false) model.webImageReading = true;
  if (capabilities?.voice === false) model.voice = false;
  if (capabilities?.files === false) model.files = false;
  if (capabilities?.imageEditing === false) model.imageEditing = false;
  if (capabilities?.fileOutput === false) model.fileOutput = false;
  if (capabilities?.imageGeneration === false) {
    model.imageGeneration = false;
    model.chatImageGeneration = false;
    model.imageEditing = false;
    provider.generateImage = undefined;
  }
  if (settings.provider === "openai" && model.vision && model.imageEditing && model.chatImageGeneration && provider.generateImage) {
    model.webImageEditRetry = true;
  }
  return provider;
}

export function availableProviders(env: GatewayEnv["Bindings"]): ChatProvider[] {
  const providers: ChatProvider[] = env.MOCK_ENABLED === "false" ? [] : [mockProvider];
  const openAIKey = env.OPENAI_API_KEY?.trim();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const searchProvider = env.WEB_SEARCH_PROVIDER?.trim();
  const openAISearch = !searchProvider || searchProvider === "openai" || searchProvider === "native";
  const geminiSearch = searchProvider === "gemini" || searchProvider === "native" ||
    (!searchProvider && env.GEMINI_SEARCH_ENABLED === "true");
  const models = readModelCatalog(env.MODEL_CATALOG)?.models ?? builtInCatalog(env.GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite");
  const openAIEnabled = env.OPENAI_ENABLED === "true" && openAIKey && models.some(({ provider }) => provider === "openai");
  const openAIImage = openAIEnabled ? imageSettings(env) : undefined;
  const openAITransport = openAIEnabled ? openAIFetch(env) : fetch;
  const openAITitle = openAIEnabled ? createOpenAITitle(openAIKey, openAITransport) : undefined;
  const geminiEnabled = env.GEMINI_ENABLED === "true" && geminiKey && models.some(({ provider }) => provider === "gemini");
  const geminiPython = Boolean(env.ARTIFACTS && env.GEMINI_CODE_EXECUTION_ENABLED === "true");
  const geminiImage = geminiEnabled && env.GEMINI_IMAGE_ENABLED === "true"
      ? createGeminiImage(geminiKey, env.GEMINI_IMAGE_MODEL?.trim() || defaultGeminiImageModel, fetch) : undefined;
  for (const settings of models) {
    let provider: ChatProvider;
    if (settings.provider === "openai" && openAIEnabled) {
      const baseEffort = settings.baseEffort ?? openAIModels.find(({ id }) => id === settings.id)?.baseEffort ?? "low";
      provider = createOpenAIProvider(openAIKey, { ...settings, baseEffort }, openAITransport, env.OPENAI_VISION === "true");
      if (!openAISearch) provider.model.searchModes = ["off"];
      provider.model.imageGeneration = Boolean(openAIImage);
      provider.model.chatImageGeneration = Boolean(openAIImage);
      if (openAIImage) {
        provider.generateImage = (prompt, signal, source) => generateOpenAIImage(openAIImage, prompt, signal, openAITransport, source);
        provider.model.imageEditing = true;
      }
      if (env.ARTIFACTS && env.OPENAI_FILE_OUTPUT_ENABLED === "true") provider.model.fileOutput = true;
      provider.title = openAITitle;
      provider.model.voice = Boolean(voiceKey(env));
    } else if (settings.provider === "gemini" && geminiEnabled) {
      provider = createGeminiProvider(geminiKey, settings.id, fetch, {
        vision: env.GEMINI_VISION !== "false", search: geminiSearch, image: geminiImage,
        codeExecution: geminiPython && settings.capabilities?.fileOutput !== false &&
          (settings.capabilities?.fileOutput === true || /^gemini-(?:3\.1-flash-lite|4-hydrogen|4-neon)(?:-|$)/.test(settings.id)),
      });
      if (geminiImage) provider.model.imageEditing = true;
    } else continue;
    const configured = applySettings(provider, settings);
    if (configured) providers.push(configured);
  }
  return providers;
}

export function modelsForDevice(env: GatewayEnv["Bindings"], grants: string[]) {
  const models = availableProviders(env).map(({ model }) => model).filter(model => grants.includes(modelGrant(model.key)));
  if (!grants.includes("openai") || !voiceKey(env)) return models;
  // Legacy configurations grant voice through an enabled OpenAI chat model.
  const sharedVoice = env.VOICE_PROVIDER?.trim() === "openai" || models.some(model => model.voice);
  return models.map(model => sharedVoice && modelGrant(model.key) === "gemini" && model.voice !== false
    ? { ...model, voice: true } : model);
}
