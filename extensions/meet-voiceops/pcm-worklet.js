class Pcm16kProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Int16Array(1600); // 100ms @ 16kHz -> 10 WS frames/sec
    this._offset = 0;
    this._phase = 0;
    this._prev = 0;
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch || !ch.length) return true;
    const step = sampleRate / 16000;
    let pos = this._phase;
    while (pos < ch.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 && pos < 1 ? this._prev : ch[idx];
      const s1 = idx + 1 < ch.length ? ch[idx + 1] : ch[ch.length - 1];
      const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
      this._buf[this._offset++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      if (this._offset >= this._buf.length) {
        this.port.postMessage(this._buf.buffer, [this._buf.buffer]);
        this._buf = new Int16Array(1600);
        this._offset = 0;
      }
      pos += step;
    }
    this._phase = pos - ch.length;
    this._prev = ch[ch.length - 1] || 0;
    return true;
  }
}

registerProcessor("pcm-16k-processor", Pcm16kProcessor);
