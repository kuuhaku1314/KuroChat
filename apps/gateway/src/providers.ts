import type { AudioProvider } from "@kuroneko/protocol/voice";
import type { GatewayEnv } from "./context.ts";
import { modelGrant } from "./model-access.ts";
import { createOpenAISearch, type SearchService } from "./search-service.ts";
import { createGeminiSearch } from "./gemini-search-service.ts";
import { createGeminiPageReader } from "./gemini-page-reader.ts";
import { createOpenAIPageReader } from "./openai-page-reader.ts";
import type { PageReader } from "./page-reader.ts";
import { createGeminiProvider } from "./gemini.ts";
import { imageBackend } from "./image-backend.ts";
import { builtInCatalog, readModelCatalog } from "./model-catalog.ts";
import type { ModelSettings } from "./model-catalog.ts";
import { createOpenAIProvider } from "./openai.ts";
import { openAIModels } from "./openai-models.ts";
import { openAIFetch } from "./openai-relay.ts";
import { createOpenAITitle } from "./openai-title.ts";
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
  if (provider.outputBudget) model.maxOutputTokens = provider.outputBudget(model.defaultReasoningEffort ?? model.reasoningEfforts[0]);
  if (capabilities?.search === false) {
    model.searchModes = capabilities.imageSearch === true && model.imageSearch ? ["off", "auto"] : ["off"];
    delete model.liveSearch;
  }
  if (capabilities?.imageSearch === false || (capabilities?.search === false && capabilities.imageSearch !== true)) delete model.imageSearch;
  if (capabilities?.vision === false) model.vision = false;
  const supportsImageTools = settings.provider === "openai" || /^gemini-[34][.-]/.test(settings.id);
  if (supportsImageTools && model.vision && capabilities?.webImageReading !== false) model.webImageReading = true;
  if (capabilities?.voice === false) model.voice = false;
  provider.voiceCapabilities = capabilities;
  if (capabilities?.files === false) model.files = false;
  if (capabilities?.imageEditing === false) model.imageEditing = false;
  if (capabilities?.fileOutput === false) model.fileOutput = false;
  if (capabilities?.imageGeneration === false) {
    model.imageGeneration = false;
    model.chatImageGeneration = false;
    model.imageEditing = false;
    provider.generateImage = undefined;
  }
  if (model.imageEditing && model.chatImageGeneration && provider.generateImage) {
    model.webImageEditRetry = true;
  }
  return provider;
}

export function availableProviders(env: GatewayEnv["Bindings"], grants?: string[],
  authorizeSearch?: (grant: string, signal: AbortSignal) => Promise<void>): ChatProvider[] {
  const providers: ChatProvider[] = env.MOCK_ENABLED === "false" ? [] : [mockProvider];
  const openAIKey = env.OPENAI_API_KEY?.trim();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const searchProvider = env.WEB_SEARCH_PROVIDER?.trim();
  const openAISearch = !searchProvider || searchProvider === "openai" || searchProvider === "native";
  const geminiSearch = searchProvider === "gemini" || searchProvider === "native" ||
    (!searchProvider && env.GEMINI_SEARCH_ENABLED === "true");
  const imageSearchProvider = env.IMAGE_SEARCH_PROVIDER?.trim() || "native";
  function checked(service: SearchService, grant: string): SearchService {
    return async (query, kind, signal) => {
      await authorizeSearch?.(grant, signal);
      signal.throwIfAborted();
      return service(query, kind, signal);
    };
  }
  const openAISearchService = (searchProvider === "shared-openai" || imageSearchProvider === "openai") &&
    openAIKey && (!grants || grants.includes("openai"))
    ? checked(createOpenAISearch(openAIKey, env.OPENAI_SEARCH_MODEL?.trim() || "gpt-6.1-terra", openAIFetch(env)), "openai") : undefined;
  const sharedGoogle = searchProvider === "shared-gemini" && geminiKey && (!grants || grants.includes("gemini"))
    ? createGeminiSearch(geminiKey, env.GEMINI_SEARCH_MODEL?.trim() || "gemini-3.1-flash-lite", fetch) : undefined;
  const googleSearchService = sharedGoogle && checked(sharedGoogle, "gemini");
  const webSearchService = searchProvider === "shared-openai" ? openAISearchService : googleSearchService;
  const imageSearchService = imageSearchProvider === "openai" ? openAISearchService : undefined;
  const pageGrant = env.PAGE_READER_PROVIDER?.trim();
  const pageModel = env.PAGE_READER_MODEL?.trim();
  let reader: PageReader | undefined;
  if (pageGrant === "gemini" && geminiKey && (!grants || grants.includes(pageGrant))) {
    reader = createGeminiPageReader(geminiKey, pageModel || "gemini-3.1-flash-lite", fetch);
  } else if (pageGrant === "openai" && openAIKey && (!grants || grants.includes(pageGrant))) {
    reader = createOpenAIPageReader(openAIKey, pageModel || "gpt-6.1-terra", openAIFetch(env));
  }
  const models = readModelCatalog(env.MODEL_CATALOG)?.models ?? builtInCatalog(env.GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite");
  const openAIEnabled = env.OPENAI_ENABLED === "true" && openAIKey && models.some(({ provider }) => provider === "openai");
  const openAITransport = openAIEnabled ? openAIFetch(env) : fetch;
  const openAITitle = openAIEnabled ? createOpenAITitle(openAIKey, openAITransport) : undefined;
  const geminiEnabled = env.GEMINI_ENABLED === "true" && geminiKey && models.some(({ provider }) => provider === "gemini");
  const geminiPython = Boolean(env.ARTIFACTS && env.GEMINI_CODE_EXECUTION_ENABLED === "true");
  const images = {
    openai: openAIEnabled ? imageBackend(env, "openai", grants) : undefined,
    gemini: geminiEnabled ? imageBackend(env, "gemini", grants) : undefined,
  };
  for (const settings of models) {
    const image = images[settings.provider];
    const allowWeb = settings.capabilities?.search !== false;
    let provider: ChatProvider;
    if (settings.provider === "openai" && openAIEnabled) {
      const baseEffort = settings.baseEffort ?? openAIModels.find(({ id }) => id === settings.id)?.baseEffort ?? "low";
      provider = createOpenAIProvider(openAIKey, { ...settings, baseEffort }, openAITransport, env.OPENAI_VISION === "true" && settings.capabilities?.vision !== false, {
        webSearchService: allowWeb ? webSearchService : undefined, imageSearchService,
        groundedSearch: allowWeb && Boolean(googleSearchService), webEnabled: allowWeb && Boolean(openAISearch || webSearchService),
      });
      const nativeImageSearch = imageSearchProvider === "native" && openAISearch;
      if (imageSearchService || nativeImageSearch) provider.model.imageSearch = true;
      if (googleSearchService) provider.model.liveSearch = true;
      if (!openAISearch && !webSearchService) provider.model.searchModes = imageSearchService ? ["off", "auto"] : ["off"];
      if (env.ARTIFACTS && env.OPENAI_FILE_OUTPUT_ENABLED === "true") provider.model.fileOutput = true;
      provider.title = openAITitle;
    } else if (settings.provider === "gemini" && geminiEnabled) {
      provider = createGeminiProvider(geminiKey, settings.id, fetch, {
        vision: env.GEMINI_VISION !== "false" && settings.capabilities?.vision !== false, search: allowWeb && geminiSearch, image: image?.generate,
        webSearchService: allowWeb ? webSearchService : undefined, imageSearchService, groundedSearch: allowWeb && Boolean(googleSearchService),
        codeExecution: geminiPython && settings.capabilities?.fileOutput !== false &&
          (settings.capabilities?.fileOutput === true || /^gemini-(?:3\.1-flash-lite|4-hydrogen|4-neon)(?:-|$)/.test(settings.id)),
      });
    } else continue;
    provider.model.summary = true;
    provider.imageGrant = image?.grant;
    provider.generateImage = image?.generate;
    provider.model.imageGeneration = Boolean(image);
    provider.model.chatImageGeneration = Boolean(image);
    if (image) provider.model.imageEditing = true;
    const configured = applySettings(provider, settings);
    if (configured && reader && pageGrant && (settings.capabilities?.pageReading ?? allowWeb)) {
      configured.model.pageReading = true;
      if (!configured.model.searchModes.includes("auto")) configured.model.searchModes = ["off", "auto"];
      configured.pageReader = async (urls, question, signal) => {
        await authorizeSearch?.(pageGrant, signal);
        signal.throwIfAborted();
        return reader(urls, question, signal);
      };
    }
    if (configured?.model.liveSearch && geminiKey && (!grants || grants.includes("gemini"))) {
      const google = sharedGoogle ?? createGeminiSearch(geminiKey, settings.id, fetch);
      configured.refineGoogleSearch = async (query, previousAnswer, signal) => {
        await authorizeSearch?.("gemini", signal);
        signal.throwIfAborted();
        return google(query, "web", signal, previousAnswer);
      };
    }
    if (configured) providers.push(configured);
  }
  return providers;
}

export function modelsForDevice(env: GatewayEnv["Bindings"], grants: string[]) {
  const providers = availableProviders(env, grants).filter(({ model }) => grants.includes(modelGrant(model.key)));
  const hasOpenAIChat = providers.some(({ model }) => modelGrant(model.key) === "openai" && model.voice !== false);
  function audioService(selection: string | undefined): AudioProvider | undefined {
    const choice = selection?.trim() || env.VOICE_PROVIDER?.trim();
    if (choice === "gemini") return grants.includes("gemini") && env.GEMINI_API_KEY?.trim() ? "gemini" : undefined;
    if (!grants.includes("openai") || !env.OPENAI_API_KEY?.trim()) return;
    if (choice) return choice === "openai" ? "openai" : undefined;
    if (hasOpenAIChat && env.OPENAI_ENABLED === "true" && env.OPENAI_VOICE_ENABLED === "true") return "openai";
  }
  const transcriptionProvider = audioService(env.TRANSCRIPTION_PROVIDER);
  const speechProvider = audioService(env.SPEECH_PROVIDER);
  return providers.map(({ model, voiceCapabilities }) => {
    if (model.key === "mock" || model.voice === false) return model;
    const input = voiceCapabilities?.transcription === false ? undefined : transcriptionProvider;
    const output = voiceCapabilities?.speech === false ? undefined : speechProvider;
    // Older clients use one flag and offer only OpenAI output voices.
    return { ...model, transcriptionProvider: input, speechProvider: output,
      voice: input || output || modelGrant(model.key) === "openai" ? Boolean(input && output === "openai") : undefined };
  });
}
