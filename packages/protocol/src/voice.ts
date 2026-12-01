export const voices = ["coral", "alloy", "sage", "verse"] as const;
export type Voice = typeof voices[number];
export const defaultVoice: Voice = "coral";

export const voiceSampleRate = 16_000;
export const voiceMaxSeconds = 45;
export const voiceWavHeaderBytes = 44;
export const voiceMinSamples = voiceSampleRate / 4;
export const voiceMaxSamples = voiceMaxSeconds * voiceSampleRate;
export const voiceMaxRecordingBytes = voiceWavHeaderBytes + 2 * voiceMaxSamples;
export const voiceMaxText = 1200;
export const voiceMaxSpeechBytes = 3 * 1024 * 1024;
