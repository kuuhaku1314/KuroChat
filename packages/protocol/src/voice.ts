export const openAIVoices = ["coral", "alloy", "sage", "verse"] as const;
export const geminiVoices = ["Sulafat", "Kore", "Achird", "Puck"] as const;
export const voicesByProvider = { openai: openAIVoices, gemini: geminiVoices } as const;
export type AudioProvider = keyof typeof voicesByProvider;
export const voices = [...openAIVoices, ...geminiVoices] as const;
export type Voice = typeof voices[number];
// Stored preferences use the original four IDs as stable style keys.
export type VoiceStyle = typeof openAIVoices[number];
export const defaultVoice: VoiceStyle = "coral";
const geminiStyleVoices = { coral: "Sulafat", alloy: "Kore", sage: "Achird", verse: "Puck" } as const;

type VoiceCapabilities = { voice?: boolean; transcriptionProvider?: AudioProvider; speechProvider?: AudioProvider };

export function transcriptionProvider(model?: VoiceCapabilities) {
  return model?.transcriptionProvider ?? (model?.voice ? "openai" : undefined);
}

export function speechProvider(model?: VoiceCapabilities) {
  return model?.speechProvider ?? (model?.voice ? "openai" : undefined);
}

export function voiceBelongsTo(voice: unknown, provider: AudioProvider): voice is Voice {
  return voicesByProvider[provider].some(tone => tone === voice);
}

export function preferredVoice(provider: AudioProvider, style: VoiceStyle): Voice {
  const selected = openAIVoices.some(key => key === style) ? style : defaultVoice;
  return provider === "gemini" ? geminiStyleVoices[selected] : selected;
}

export const voiceSampleRate = 16_000;
export const voiceMaxSeconds = 45;
export const voiceWavHeaderBytes = 44;
export const voiceMinSamples = voiceSampleRate / 4;
export const voiceMaxSamples = voiceMaxSeconds * voiceSampleRate;
export const voiceMaxRecordingBytes = voiceWavHeaderBytes + 2 * voiceMaxSamples;
export const voiceMaxText = 1200;
export const voiceMaxSpeechBytes = 3 * 1024 * 1024;
export const voiceMaxWavSpeechBytes = 12 * 1024 * 1024;

export function speechByteLimit(mime: string) {
  if (mime === "audio/mpeg") return voiceMaxSpeechBytes;
  if (mime === "audio/wav") return voiceMaxWavSpeechBytes;
  return 0;
}
