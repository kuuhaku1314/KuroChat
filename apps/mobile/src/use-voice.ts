import { useCallback, useEffect, useRef, useState } from "react";
import { defaultVoice, voiceMaxSeconds, voiceMaxText, voices } from "@kuroneko/protocol/voice";
import type { Voice } from "@kuroneko/protocol/voice";
import { synthesize, transcribe } from "./api";
import { createId } from "./chat-model";
import { errorText } from "./use-chat";
import { startRecording } from "./voice-recording";

type Recording = { controller: AbortController; timer?: ReturnType<typeof setTimeout>; finish?: () => Promise<Blob> };
export type Playback = { id: string; truncated: boolean; url?: string };
export const voicePreviewId = "voice-preview";

export function useVoice(token: string | null, onTranscript: (text: string) => void, onError: (message: string) => void) {
  const recording = useRef<Recording | null>(null);
  const speech = useRef<{ id: string; abort?: AbortController; url?: string } | null>(null);
  const [capture, setCapture] = useState<"requesting" | "recording" | "transcribing" | null>(null);
  const [playback, setPlayback] = useState<Playback | null>(null);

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
    const onVisibility = () => {
      if (document.hidden) {
        cancelRecording();
        if (speech.current && !speech.current.url) stopSpeech();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cancelRecording();
      stopSpeech();
    };
  }, [cancelRecording, stopSpeech, token]);

  async function finish() {
    const run = recording.current;
    if (!run?.finish || !token) return;
    const collect = run.finish;
    run.finish = undefined;
    clearTimeout(run.timer);
    setCapture("transcribing");
    try {
      const { signal } = run.controller;
      const wav = await collect();
      const text = await transcribe(createId(), wav, token, signal);
      if (recording.current === run) onTranscript(text);
    } catch (error) {
      if (recording.current === run) onError(errorText(error));
    } finally {
      if (recording.current === run) cancelRecording();
    }
  }

  async function record() {
    if (!token || recording.current) return;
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

  async function play(id: string, script: string, voice: Voice) {
    if (!token || recording.current) return;
    const text = script.trim();
    if (!text) return;
    if (speech.current?.id === id) { stopSpeech(); return; }
    stopSpeech();
    onError("");
    const abort = new AbortController();
    const run: NonNullable<typeof speech.current> = { id, abort };
    const truncated = text.length > voiceMaxText;
    speech.current = run;
    setPlayback({ id, truncated });
    try {
      const limit = text.slice(0, voiceMaxText).replace(/[\uD800-\uDBFF]$/, "");
      const audio = await synthesize({ requestId: createId(), text: limit, voice }, token, abort.signal);
      if (speech.current !== run) return;
      run.url = URL.createObjectURL(audio);
      setPlayback({ id, truncated, url: run.url });
    } catch (error) {
      if (speech.current !== run) return;
      stopSpeech();
      onError(errorText(error));
    }
  }

  function preview(voice: Voice) {
    if (recording.current) return;
    const stopping = speech.current?.id === voicePreviewId;
    stopSpeech();
    onError("");
    if (stopping) return;
    const file = voices.includes(voice) ? voice : defaultVoice;
    const url = `${import.meta.env.BASE_URL}voice-previews/${file}.mp3`;
    speech.current = { id: voicePreviewId, url };
    setPlayback({ id: voicePreviewId, url, truncated: false });
  }

  return { capture, record, finish, cancelRecording, playback, play, preview, stopSpeech };
}
