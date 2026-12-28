import { useCallback, useEffect, useRef, useState } from "react";
import type { Model } from "@kuroneko/protocol";
import { transcriptionProvider, voiceBelongsTo, voiceMaxSeconds } from "@kuroneko/protocol/voice";
import type { Citation } from "@kuroneko/protocol/citations";
import type { Voice } from "@kuroneko/protocol/voice";
import { synthesize, transcribe } from "./api";
import { createId } from "./chat-model";
import { errorText } from "./use-chat";
import { startRecording } from "./voice-recording";
import { conversationVoices, forgetVoiceReply, onVoiceCacheClearing, recordedAudio, saveVoice, subscribeVoiceCache, voiceDigest } from "./voice-cache";
import type { VoiceReceipt } from "./voice-cache";
import { voiceScript } from "./voice-script";

type Recording = {
  controller: AbortController;
  modelKey: string;
  conversationId: string | null;
  timer?: ReturnType<typeof setTimeout>;
  finish?: () => Promise<Blob>;
};
export type Playback = { id: string; truncated: boolean; url?: string; replaying?: boolean; previewVoice?: Voice };
export const voicePreviewId = "voice-preview";

export function useVoice(token: string | null, conversationId: string | null, model: Model | undefined,
  onTranscript: (text: string) => void, onError: (message: string) => void) {
  const modelKey = model?.key;
  const recordingKey = transcriptionProvider(model) ? modelKey : undefined;
  const recording = useRef<Recording | null>(null);
  const speech = useRef<{ id: string; conversationId?: string; abort?: AbortController; url?: string } | null>(null);
  const [capture, setCapture] = useState<"requesting" | "recording" | "transcribing" | null>(null);
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [receipts, setReceipts] = useState<Map<string, VoiceReceipt>>(new Map());

  useEffect(() => {
    let revision = 0;
    setReceipts(new Map());
    if (!conversationId) return;
    const refresh = () => {
      const current = ++revision;
      void conversationVoices(conversationId).then((items) => {
        if (revision === current) setReceipts(new Map(items.map((item) => [item.id, item])));
      }).catch(() => undefined);
    };
    const unsubscribe = subscribeVoiceCache(refresh);
    refresh();
    return () => { revision++; unsubscribe(); };
  }, [conversationId]);

  const cancelRecording = useCallback(() => {
    const run = recording.current;
    recording.current = null;
    if (run) {
      clearTimeout(run.timer);
      run.controller.abort();
    }
    setCapture(null);
  }, []);
  useEffect(() => {
    const run = recording.current;
    if (!run || (token && recordingKey === run.modelKey && conversationId === run.conversationId)) return;
    cancelRecording();
    onError("对话或语音服务已变更，本次录音已取消。");
  }, [token, recordingKey, conversationId, cancelRecording, onError]);
  const stopSpeech = useCallback(() => {
    const run = speech.current;
    speech.current = null;
    run?.abort?.abort();
    if (run?.url?.startsWith("blob:")) URL.revokeObjectURL(run.url);
    setPlayback(null);
  }, []);

  useEffect(() => {
    const unsubscribe = onVoiceCacheClearing(id => {
      if (id === undefined || speech.current?.conversationId === id) stopSpeech();
    });
    const onVisibility = () => {
      if (document.hidden) {
        cancelRecording();
        if (speech.current && !speech.current.url) stopSpeech();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      cancelRecording();
      stopSpeech();
    };
  }, [cancelRecording, stopSpeech, token]);

  async function finish() {
    const run = recording.current;
    if (!run?.finish) return;
    if (!token || recordingKey !== run.modelKey || conversationId !== run.conversationId) {
      cancelRecording();
      onError("对话或语音服务已变更，本次录音已取消。");
      return;
    }
    const collect = run.finish;
    run.finish = undefined;
    clearTimeout(run.timer);
    setCapture("transcribing");
    try {
      const { signal } = run.controller;
      const wav = await collect();
      if (recording.current !== run) return;
      const text = await transcribe(createId(), wav, token, signal, run.modelKey);
      if (recording.current === run) onTranscript(text);
    } catch (error) {
      if (recording.current === run) onError(errorText(error));
    } finally {
      if (recording.current === run) cancelRecording();
    }
  }

  async function record() {
    if (!token || !recordingKey || recording.current) return;
    stopSpeech();
    onError("");
    const run: Recording = { controller: new AbortController(), modelKey: recordingKey, conversationId };
    recording.current = run;
    setCapture("requesting");
    try {
      run.finish = await startRecording(run.controller.signal);
      if (recording.current !== run) return;
      setCapture("recording");
      run.timer = setTimeout(() => { if (recording.current === run) void finish(); }, voiceMaxSeconds * 1000);
    } catch (error) {
      if (recording.current !== run) return;
      cancelRecording();
      onError(errorText(error));
    }
  }

  async function play(threadId: string, id: string, script: string, voice: Voice, allowSynthesis: boolean,
    { saved, citations }: { saved?: VoiceReceipt; citations?: Citation[] } = {}) {
    if (recording.current || document.hidden) return;
    if (!script.trim()) return;
    if (speech.current?.id === id) return;
    stopSpeech();
    onError("");
    const abort = new AbortController();
    const run: NonNullable<typeof speech.current> = { id, conversationId: threadId, abort };
    speech.current = run;
    setPlayback({ id, truncated: false, replaying: Boolean(saved) });
    try {
      const receipt = { id, conversationId: threadId, voice, digest: await voiceDigest(script) };
      // Playback reuses the recorded voice even if the user picked another voice for future replies.
      const cached = await recordedAudio({ ...receipt, voice: saved?.voice }).catch(() => {
        throw new Error("无法读取本机朗读，请检查设备存储后重试。");
      });
      if (speech.current !== run) return;
      let audio = cached?.audio;
      let truncated = cached?.truncated ?? false;
      if (!audio) {
        if (saved) {
          await forgetVoiceReply(id, saved);
          throw new Error("本机录音已失效。可再次点朗读生成。");
        }
        if (!allowSynthesis || !token || !modelKey || !navigator.onLine) throw new Error("本机还没有这段朗读，可在联网后使用支持语音的助手生成。");
        const spoken = voiceScript(script, citations);
        if (!spoken.text) throw new Error("这条回复没有可朗读的文字。");
        truncated = spoken.truncated;
        audio = await synthesize({ requestId: createId(), text: spoken.text, voice }, token, abort.signal, modelKey);
        if (speech.current !== run) return;
        await saveVoice({ ...receipt, truncated }, audio, abort.signal).catch(() => {
          if (speech.current === run) onError("朗读已生成，但未能保存在本机。");
        });
      }
      if (speech.current !== run) return;
      run.url = URL.createObjectURL(audio);
      setPlayback({ id, truncated, url: run.url, replaying: Boolean(cached) });
    } catch (error) {
      if (speech.current !== run) return;
      stopSpeech();
      onError(errorText(error));
    }
  }

  function replay(receipt: VoiceReceipt, text: string) {
    return play(receipt.conversationId, receipt.id, text, receipt.voice, false, { saved: receipt });
  }

  function preview(voice: Voice) {
    if (recording.current) return;
    const file = voiceBelongsTo(voice, "gemini") ? `gemini/${voice}.wav` : `${voice}.mp3`;
    const url = `${import.meta.env.BASE_URL}voice-previews/${file}`;
    const stopping = speech.current?.id === voicePreviewId && speech.current.url === url;
    stopSpeech();
    onError("");
    if (stopping) return;
    speech.current = { id: voicePreviewId, url };
    setPlayback({ id: voicePreviewId, url, truncated: false, previewVoice: voice });
  }

  return { capture, record, finish, cancelRecording, playback, play, preview, stopSpeech, receipts, replay };
}
