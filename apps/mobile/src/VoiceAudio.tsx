import { LoaderCircle, Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
    <audio hidden ref={player} src={playback.url} onPlaying={() => setPaused(false)} onError={stop}
      onPause={() => setPaused(true)} onEnded={stop} />
    {visible && <button type="button" className="action-chip" aria-label={label} onClick={activate}>
      <Icon className={loading ? "spin" : undefined} size={15} strokeWidth={1.9} /><span>{label}{playback.truncated && "（仅前段）"}</span>
    </button>}
  </>;
}

export function VoicePreviewAudio({ playback, stop, onError }: { playback: Playback; stop(): void; onError(message: string): void }) {
  const player = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = player.current;
    if (!audio || !playback.url) return;
    let active = true;
    const pauseInBackground = () => {
      if (document.hidden) stop();
    };
    if (document.hidden) stop();
    else void audio.play().catch(() => {
      if (active) { onError("试听播放失败，请重试。"); stop(); }
    });
    document.addEventListener("visibilitychange", pauseInBackground);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", pauseInBackground);
      audio.pause();
    };
  }, [stop, playback.url, onError]);
  return <audio ref={player} key={playback.url} hidden src={playback.url} onEnded={stop}
    onError={() => { onError("试听播放失败，请重试。"); stop(); }} />;
}
