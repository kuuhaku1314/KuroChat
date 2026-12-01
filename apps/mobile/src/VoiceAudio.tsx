import { LoaderCircle, Volume2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { voiceMaxText } from "@kuroneko/protocol/voice";
import type { Playback } from "./use-voice";

export function VoiceAudio({ playback }: { playback: Playback }) {
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (!playback.url) return;
    const pauseInBackground = () => {
      if (!document.hidden || !audio.current) return;
      audio.current.autoplay = false;
      audio.current.pause();
    };
    pauseInBackground();
    document.addEventListener("visibilitychange", pauseInBackground);
    return () => document.removeEventListener("visibilitychange", pauseInBackground);
  }, [playback.url]);

  return (
    <div className="voice-audio">
      {playback.url ? (
        <>
          <div className="voice-audio-meta">
            <Volume2 size={14} strokeWidth={2} aria-hidden="true" />
            <span>语音朗读{playback.truncated ? ` · 前 ${voiceMaxText} 字` : ""}</span>
          </div>
          <audio ref={audio} controls autoPlay={!document.hidden} src={playback.url} aria-label="语音朗读播放器" />
        </>
      ) : (
        <div className="voice-audio-loading" role="status">
          <LoaderCircle size={15} className="spin" aria-hidden="true" />
          <span>正在合成朗读语音…</span>
        </div>
      )}
    </div>
  );
}
