import { LoaderCircle, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { voiceMaxText } from "@kuroneko/protocol/voice";
import type { Playback } from "./use-voice";
import { voiceDigest, type VoiceReceipt } from "./voice-cache";

export function ReplayVoice({ receipt, text, replay }: {
  receipt: VoiceReceipt; text: string; replay(receipt: VoiceReceipt, text: string): void;
}) {
  const [digest, setDigest] = useState("");
  useEffect(() => {
    let active = true;
    setDigest("");
    void voiceDigest(text).then((value) => { if (active) setDigest(value); }).catch(() => undefined);
    return () => { active = false; };
  }, [text]);
  if (digest !== receipt.digest) return null;
  return <button type="button" className="action-chip" onClick={() => replay(receipt, text)}>
    <Volume2 size={15} strokeWidth={1.9} /><span>朗读</span>
  </button>;
}

export function ActiveVoiceAction({ playback, visible, stop }: { playback: Playback; visible: boolean; stop(): void }) {
  const player = useRef<HTMLAudioElement>(null);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const audio = player.current;
    if (!audio || !playback.url) return;
    let active = true;
    const pauseInBackground = () => {
      if (document.hidden) { audio.pause(); setPaused(true); }
    };
    if (document.hidden) pauseInBackground();
    else void audio.play().catch(() => { if (active) setPaused(true); });
    document.addEventListener("visibilitychange", pauseInBackground);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", pauseInBackground);
      audio.pause();
    };
  }, [playback.url]);
  const loading = !playback.url;
  const label = loading ? "取消朗读" : paused ? "朗读" : "停止朗读";
  const Icon = loading ? LoaderCircle : paused ? Volume2 : VolumeX;
  function activate() {
    if (loading || !paused) { stop(); return; }
    void player.current?.play().catch(() => setPaused(true));
  }
  return <>
    <audio hidden ref={player} src={playback.url} onPlaying={() => setPaused(false)}
      onPause={() => setPaused(true)} onEnded={() => setPaused(true)} />
    {visible && <button type="button" className="action-chip" aria-label={label} onClick={activate}>
      <Icon className={loading ? "spin" : undefined} size={15} strokeWidth={1.9} /><span>{label}</span>
    </button>}
  </>;
}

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
          <span>{playback.replaying ? "正在读取本机朗读…" : "正在合成朗读语音…"}</span>
        </div>
      )}
    </div>
  );
}
