import { voiceMaxSamples, voiceMinSamples, voiceSampleRate, voiceWavHeaderBytes } from "@kuroneko/protocol/voice";

function wavFrom(chunks: Float32Array[], length: number) {
  const wav = new ArrayBuffer(voiceWavHeaderBytes + length * 2);
  const view = new DataView(wav);
  view.setUint32(0, 0x52494646);
  view.setUint32(4, wav.byteLength - 8, true);
  view.setUint32(8, 0x57415645);
  view.setUint32(12, 0x666d7420);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, voiceSampleRate, true);
  view.setUint32(28, voiceSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461);
  view.setUint32(40, length * 2, true);
  let offset = voiceWavHeaderBytes;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      view.setInt16(offset, Math.max(-1, Math.min(1, sample)) * 32767, true);
      offset += 2;
    }
  }
  return new Blob([wav], { type: "audio/wav" });
}

export async function startRecording(signal: AbortSignal) {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode !== "function") {
    throw new Error("当前设备无法录音，请使用系统键盘语音输入。");
  }
  const context = new AudioContext({ sampleRate: voiceSampleRate });
  const ready = context.resume().catch(() => undefined);
  let stream: MediaStream | undefined;
  let node: AudioWorkletNode | undefined;
  const close = () => {
    stream?.getTracks().forEach((track) => track.stop());
    node?.disconnect();
    node?.port.close();
    if (context.state !== "closed") void context.close().catch(() => undefined);
    signal.removeEventListener("abort", close);
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    if (signal.aborted) throw new DOMException("Recording canceled", "AbortError");
    await ready;
    if (context.sampleRate !== voiceSampleRate || !context.audioWorklet) throw new Error("当前设备不支持录音格式。");
    await context.audioWorklet.addModule(import.meta.env.BASE_URL + "voice-recorder.js");
    if (signal.aborted) throw new DOMException("Recording canceled", "AbortError");
    node = new AudioWorkletNode(context, "kuroneko-recorder", { channelCount: 1, channelCountMode: "explicit" });
    const chunks: Float32Array[] = [];
    let count = 0;
    let flushed: (() => void) | undefined;
    node.port.onmessage = ({ data }) => {
      if (data === null) return flushed?.();
      if (!(data instanceof Float32Array) || count >= voiceMaxSamples) return;
      const chunk = data.subarray(0, voiceMaxSamples - count);
      chunks.push(chunk);
      count += chunk.length;
    };
    context.createMediaStreamSource(stream).connect(node).connect(context.destination);
    const port = node.port;
    return async () => {
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 400);
          flushed = () => { clearTimeout(timer); resolve(); };
          port.postMessage("stop");
        });
        if (signal.aborted) throw new DOMException("Recording canceled", "AbortError");
        if (count < voiceMinSamples) throw new Error("录音太短，请重试。");
        return wavFrom(chunks, count);
      } finally {
        close();
      }
    };
  } catch (error) {
    close();
    if (error instanceof Error && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
      throw new Error("请在系统设置中允许 KuroChat 使用麦克风。");
    }
    if (error instanceof Error && (error.name === "NotFoundError" || error.name === "NotReadableError")) {
      throw new Error("麦克风暂不可用，请检查设备。");
    }
    throw error;
  }
}
