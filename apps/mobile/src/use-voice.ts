import { useCallback, useEffect, useRef, useState } from "react";
import { voiceBelongsTo, voiceMaxSeconds, voiceMaxText } from "@kuroneko/protocol/voice";
import type { Voice } from "@kuroneko/protocol/voice";
import { synthesize, transcribe } from "./api";
import { createId } from "./chat-model";
import { errorText } from "./use-chat";
import { startRecording } from "./voice-recording";
import { conversationVoices, onVoiceCacheClearing, recordedAudio, saveVoice, subscribeVoiceCache, voiceDigest } from "./voice-cache";
import type { VoiceReceipt } from "./voice-cache";

type Recording = { controller: AbortController; timer?: ReturnType<typeof setTimeout>; finish?: () => Promise<Blob> };
export type Playback = { id: string; truncated: boolean; url?: string; replaying?: boolean; previewVoice?: Voice };
export const voicePreviewId = "voice-preview";

export function useVoice(token: string | null, conversationId: string | null, modelKey: string | undefined, onTranscript: (text: string) => void, onError: (message: string) => void) {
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
    if (!run?.finish || !token || !modelKey) return;
    const collect = run.finish;
    run.finish = undefined;
    clearTimeout(run.timer);
    setCapture("transcribing");
    try {
      const { signal } = run.controller;
      const wav = await collect();
      const text = await transcribe(createId(), wav, token, signal, modelKey);
      if (recording.current === run) onTranscript(text);
    } catch (error) {
      if (recording.current === run) onError(errorText(error));
    } finally {
      if (recording.current === run) cancelRecording();
    }
  }

  async function record() {
    if (!token || !modelKey || recording.current) return;
    stopSpeech();
    onError("");
    const run = { controller: new AbortController() } as Recording;
    recording.current = run;
    setCapture("requesting");
    try {
      run.finish = await startRecording(run.controller.signal);
      if (recording.current !== run) return;
      setCapture("recording");
      run.timer = setTimeout(() => { void finish(); }, voiceMaxSeconds * 1000);
    } catch (error) {
      if (recording.current !== run) return;
      cancelRecording();
      onError(errorText(error));
    }
  }

  async function play(threadId: string, id: string, script: string, voice: Voice, allowSynthesis: boolean, saved?: VoiceReceipt) {
    if (recording.current || document.hidden) return;
    const text = script.trim();
    if (!text) return;
    if (speech.current?.id === id) return;
    stopSpeech();
    onError("");
    const abort = new AbortController();
    const run: NonNullable<typeof speech.current> = { id, conversationId: threadId, abort };
    const truncated = text.length > voiceMaxText;
    speech.current = run;
    setPlayback({ id, truncated, replaying: Boolean(saved) });
    try {
      const limit = text.slice(0, voiceMaxText).replace(/[\uD800-\uDBFF]$/, "");
      const receipt = { id, conversationId: threadId, voice, digest: await voiceDigest(script) };
      if (saved && (receipt.digest !== saved.digest || threadId !== saved.conversationId)) {
        throw new Error("这条回复已更新。");
      }
      // Playback reuses the recorded voice even if the user picked another voice for future replies.
      let audio = await recordedAudio({ ...receipt, voice: saved?.voice }).catch(() => {
        throw new Error("无法读取本机朗读，请检查设备存储后重试。");
      });
      if (speech.current !== run) return;
      if (!audio) {
        if (saved || !allowSynthesis || !token || !modelKey || !navigator.onLine) throw new Error("本机还没有这段朗读，可在联网后使用支持语音的助手生成。");
        audio = await synthesize({ requestId: createId(), text: limit, voice }, token, abort.signal, modelKey);
        if (speech.current !== run) return;
        await saveVoice(receipt, audio, abort.signal).catch(() => {
          if (speech.current === run) onError("朗读已生成，但未能保存在本机。");
        });
      }
      if (speech.current !== run) return;
      run.url = URL.createObjectURL(audio);
      setPlayback({ id, truncated, url: run.url, replaying: Boolean(saved) });
    } catch (error) {
      if (speech.current !== run) return;
      stopSpeech();
      onError(errorText(error));
    }
  }

  function replay(receipt: VoiceReceipt, text: string) {
    return play(receipt.conversationId, receipt.id, text, receipt.voice, false, receipt);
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
