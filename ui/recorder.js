// Records from an audio input device or from the computer's own output
// (system loopback via getDisplayMedia). Produces a stereo AudioBuffer at the
// capture's own sample rate, with no voice processing.

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch.length) {
      const l = ch[0].slice();
      const r = (ch[1] || ch[0]).slice();
      this.port.postMessage([l, r], [l.buffer, r.buffer]);
    }
    return true;
  }
}
registerProcessor('tap', Tap);
`;

// Music, not a phone call: switch off all of Chromium's voice processing.
const CLEAN = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  voiceIsolation: false,
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 48000 },
  sampleSize: { ideal: 24 },
};

export async function listDevices() {
  // Labels are only exposed after mic permission has been granted once.
  let devices = await navigator.mediaDevices.enumerateDevices();
  if (devices.some((d) => d.kind === 'audioinput' && !d.label)) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch {}
  }
  return {
    inputs: devices.filter((d) => d.kind === 'audioinput'),
    outputs: devices.filter((d) => d.kind === 'audiooutput'),
  };
}

export class Recorder {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.chunks = [];
    this.length = 0;
    this.level = 0;
    this.recording = false;
  }

  async start({ source, deviceId }) {
    if (source === 'system') {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: { ...CLEAN, suppressLocalAudioPlayback: false },
          systemAudio: 'include',
        });
      } catch (e) {
        throw new Error('SYSTEM_AUDIO_DENIED');
      }
      stream.getVideoTracks().forEach((t) => t.stop());
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('SYSTEM_AUDIO_DENIED');
      }
      this.stream = new MediaStream(stream.getAudioTracks());
      // Some Chromium builds ignore the request above; enforce it on the track.
      await this.stream.getAudioTracks()[0].applyConstraints(CLEAN).catch(() => {});
    } else {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId && deviceId !== 'default' ? { exact: deviceId } : undefined,
          ...CLEAN,
        },
      });
    }
    // Run the context at the capture rate so nothing gets resampled on the way in.
    const rate = this.stream.getAudioTracks()[0].getSettings().sampleRate;
    try { this.ctx = new AudioContext(rate ? { sampleRate: rate } : {}); }
    catch { this.ctx = new AudioContext(); }
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = this.ctx.createMediaStreamSource(this.stream);
    const tap = new AudioWorkletNode(this.ctx, 'tap', {
      numberOfInputs: 1, numberOfOutputs: 0,
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    });
    this.chunks = [];
    this.length = 0;
    tap.port.onmessage = (e) => {
      if (!this.recording) return;
      const [l, r] = e.data;
      this.chunks.push(e.data);
      this.length += l.length;
      let peak = 0;
      for (let i = 0; i < l.length; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
      this.level = Math.max(peak, this.level * 0.92);
    };
    src.connect(tap);
    this.recording = true;
    // The stream can end on its own (device unplugged, capture revoked).
    this.stream.getAudioTracks()[0].onended = () => { this.endedExternally = true; };
  }

  get seconds() { return this.ctx ? this.length / this.ctx.sampleRate : 0; }

  async stop() {
    this.recording = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    const sr = this.ctx?.sampleRate || 48000;
    const L = new Float32Array(this.length);
    const R = new Float32Array(this.length);
    let o = 0;
    for (const [l, r] of this.chunks) { L.set(l, o); R.set(r, o); o += l.length; }
    await this.ctx?.close();
    this.ctx = null;
    this.chunks = [];
    if (!L.length) return null;
    const buf = new AudioBuffer({ length: L.length, numberOfChannels: 2, sampleRate: sr });
    buf.copyToChannel(L, 0);
    buf.copyToChannel(R, 1);
    return buf;
  }

  async cancel() {
    this.recording = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.ctx?.close();
    this.ctx = null;
    this.chunks = [];
  }
}
