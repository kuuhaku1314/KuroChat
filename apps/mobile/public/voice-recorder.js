class KuronekoRecorder extends AudioWorkletProcessor {
  buffer = new Float32Array(1600);
  used = 0;
  stopped = false;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data !== "stop" || this.stopped) return;
      this.stopped = true;
      this.send();
      this.port.postMessage(null);
    };
  }

  send() {
    if (this.used === 0) return;
    const samples = this.buffer.slice(0, this.used);
    this.port.postMessage(samples, [samples.buffer]);
    this.used = 0;
  }

  process(inputs) {
    if (this.stopped) return false;
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const sample of mono) {
      this.buffer[this.used++] = sample;
      if (this.used === this.buffer.length) this.send();
    }
    return true;
  }
}
registerProcessor("kuroneko-recorder", KuronekoRecorder);
