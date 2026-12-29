import { showToast, wsUrl } from './api';

export type AudioOutputMode = 'laptop' | 'phone' | 'both';
export type AudioCodecMode = 'opus' | 'pcm48' | 'pcm24';

export interface AudioOutState {
  mode: AudioOutputMode;
  codec: AudioCodecMode;
  activeCodec: AudioCodecMode;
  status: 'idle' | 'connecting' | 'streaming' | 'error';
  latencyMs: number;
  bitrateKbps: number;
  sampleRate: number;
  channels: number;
  error: string | null;
  opusSupported: boolean | null;
}

export interface AudioOutController {
  getState(): AudioOutState;
  setMode(mode: AudioOutputMode): Promise<void>;
  setCodec(codec: AudioCodecMode): Promise<void>;
  togglePhone(): Promise<void>;
  syncBuffer(): void;
  stop(sendApiStop?: boolean): void;
  destroy(): void;
  onChange(listener: (state: AudioOutState) => void): () => void;
}

const CODEC_KEY = 'kuroko_audio_codec';
const PKT_OPUS = 0x01;
const PKT_PCM_S16 = 0x02;
const READY_TIMEOUT_MS = 10_000;

interface AudioReadyMsg {
  status?: string;
  mode?: 'phone' | 'both';
  codec?: AudioCodecMode;
  sample_rate?: number;
  channels?: number;
  frame_ms?: number;
  bitrate_kbps?: number;
  error?: string;
}

const WORKLET_CODE = `
class KurokoRingPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = Math.max(48000, Math.round(sampleRate * 1.1));
    this.left = new Float32Array(this.cap);
    this.right = new Float32Array(this.cap);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.buffered = 0;
    this.started = false;
    this.basePrebufferMs = 180;
    this.prebufferMs = this.basePrebufferMs;
    this.applyThresholds();
    this.lastL = 0;
    this.lastR = 0;
    this.fadeInLeft = 0;
    this.fadeInLen = 48;
    this.underruns = 0;
    this.overflows = 0;
    this.cleanSamples = 0;
    this.statsCounter = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'reset') {
        this.readIdx = this.writeIdx;
        this.buffered = 0;
        this.started = false;
        this.prebufferMs = this.basePrebufferMs;
        this.cleanSamples = 0;
        this.applyThresholds();
        this.lastL = 0;
        this.lastR = 0;
        this.fadeInLeft = this.fadeInLen;
        return;
      }
      if (msg.type === 'push') {
        const l = msg.left;
        const r = msg.right;
        const len = l.length;
        for (let i = 0; i < len; i++) {
          this.left[this.writeIdx] = l[i];
          this.right[this.writeIdx] = r[i];
          this.writeIdx = (this.writeIdx + 1) % this.cap;
          if (this.buffered < this.cap) {
            this.buffered++;
          } else {
            this.readIdx = (this.readIdx + 1) % this.cap;
          }
        }
        if (this.buffered > this.maxCap) {
          const drop = this.buffered - this.targetCap;
          this.readIdx = (this.readIdx + drop) % this.cap;
          this.buffered = this.targetCap;
          this.fadeInLeft = this.fadeInLen;
          this.overflows++;
        }
        if (!this.started && this.buffered >= this.prebuffer) {
          this.started = true;
          this.fadeInLeft = this.fadeInLen;
        }
      }
    };
  }

  applyThresholds() {
    this.prebuffer = Math.round(sampleRate * (this.prebufferMs / 1000));
    this.targetCap = Math.round(sampleRate * ((this.prebufferMs + 25) / 1000));
    this.maxCap = Math.round(sampleRate * ((this.prebufferMs + 240) / 1000));
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : out[0];
    const n = outL.length;

    if (!this.started) {
      for (let i = 0; i < n; i++) {
        this.lastL *= 0.94;
        this.lastR *= 0.94;
        outL[i] = this.lastL;
        if (out.length > 1) outR[i] = this.lastR;
      }
    } else if (this.buffered < n) {
      let i = 0;
      for (; i < this.buffered; i++) {
        const sl = this.left[this.readIdx];
        const sr = this.right[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.cap;
        this.lastL = sl;
        this.lastR = sr;
        outL[i] = sl;
        if (out.length > 1) outR[i] = sr;
      }
      this.buffered = 0;
      this.started = false;
      this.underruns++;
      this.cleanSamples = 0;
      if (this.prebufferMs < 320) {
        this.prebufferMs = Math.min(320, this.prebufferMs + 50);
        this.applyThresholds();
      }
      for (; i < n; i++) {
        this.lastL *= 0.94;
        this.lastR *= 0.94;
        outL[i] = this.lastL;
        if (out.length > 1) outR[i] = this.lastR;
      }
    } else {
      for (let i = 0; i < n; i++) {
        let sl = this.left[this.readIdx];
        let sr = this.right[this.readIdx];
        if (this.fadeInLeft > 0) {
          const g = 1 - this.fadeInLeft / this.fadeInLen;
          sl *= g;
          sr *= g;
          this.fadeInLeft--;
        }
        this.readIdx = (this.readIdx + 1) % this.cap;
        this.lastL = sl;
        this.lastR = sr;
        outL[i] = sl;
        if (out.length > 1) outR[i] = sr;
      }
      this.buffered -= n;
      // Decay jitter prebuffer back toward 180 ms after 8s of clean playback
      if (this.prebufferMs > this.basePrebufferMs) {
        this.cleanSamples += n;
        if (this.cleanSamples >= sampleRate * 8) {
          this.cleanSamples = 0;
          this.prebufferMs = Math.max(this.basePrebufferMs, this.prebufferMs - 20);
          this.applyThresholds();
        }
      }
    }

    this.statsCounter += n;
    if (this.statsCounter >= 4096) {
      this.statsCounter = 0;
      this.port.postMessage({
        type: 'stats',
        latencyMs: Math.round((this.buffered / sampleRate) * 1000),
        targetMs: this.prebufferMs,
        underruns: this.underruns,
        overflows: this.overflows,
      });
    }
    return true;
  }
}

registerProcessor('kuroko-ring-player', KurokoRingPlayer);
`;

function loadSavedCodec(): AudioCodecMode {
  try {
    const val = localStorage.getItem(CODEC_KEY);
    if (val === 'opus' || val === 'pcm48' || val === 'pcm24') return val;
  } catch {
    // ignore storage errors
  }
  return 'opus';
}

function saveCodec(codec: AudioCodecMode): void {
  try {
    localStorage.setItem(CODEC_KEY, codec);
  } catch {
    // ignore storage errors
  }
}

function setIosAudioSession(type: 'playback' | 'auto'): void {
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession) {
      nav.audioSession.type = type;
    }
  } catch {
    // unsupported or restricted
  }
}

let cachedOpusSupport: Promise<boolean> | null = null;
function checkOpusWebCodecs(): Promise<boolean> {
  if (cachedOpusSupport) return cachedOpusSupport;
  cachedOpusSupport = (async () => {
    const dec = (globalThis as { AudioDecoder?: typeof AudioDecoder }).AudioDecoder;
    const chunk = (globalThis as { EncodedAudioChunk?: typeof EncodedAudioChunk }).EncodedAudioChunk;
    if (!dec || !chunk || typeof dec.isConfigSupported !== 'function') {
      return false;
    }
    try {
      const res = await dec.isConfigSupported({
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: 2,
      });
      return Boolean(res.supported);
    } catch {
      return false;
    }
  })();
  return cachedOpusSupport;
}

class LinearResampler {
  private frac = 0;
  private prevL = 0;
  private prevR = 0;
  private initialized = false;

  reset(): void {
    this.frac = 0;
    this.prevL = 0;
    this.prevR = 0;
    this.initialized = false;
  }

  process(
    inL: Float32Array,
    inR: Float32Array,
    inRate: number,
    outRate: number,
  ): [Float32Array, Float32Array] {
    if (inRate === outRate || inRate <= 0 || outRate <= 0) {
      return [inL, inR];
    }
    const step = inRate / outRate;
    const n = inL.length;
    if (n === 0) return [new Float32Array(0), new Float32Array(0)];

    if (!this.initialized) {
      this.prevL = inL[0];
      this.prevR = inR[0];
      this.frac = 0;
      this.initialized = true;
    }

    const est = Math.ceil((n - this.frac) / step) + 2;
    const outL = new Float32Array(Math.max(0, est));
    const outR = new Float32Array(Math.max(0, est));
    let pos = this.frac;
    let outLen = 0;

    // Interpolate strictly through [prev .. in[n-1]] so chunk boundaries never duplicate the tail sample
    while (pos < n - 1) {
      const i0 = Math.floor(pos);
      const t = pos - i0;
      const l0 = i0 < 0 ? this.prevL : inL[i0];
      const r0 = i0 < 0 ? this.prevR : inR[i0];
      const i1 = i0 + 1;
      const l1 = i1 < 0 ? this.prevL : inL[i1];
      const r1 = i1 < 0 ? this.prevR : inR[i1];
      outL[outLen] = l0 + (l1 - l0) * t;
      outR[outLen] = r0 + (r1 - r0) * t;
      outLen++;
      pos += step;
    }

    this.prevL = inL[n - 1];
    this.prevR = inR[n - 1];
    this.frac = pos - n;

    return [outL.subarray(0, outLen), outR.subarray(0, outLen)];
  }
}

export function createAudioOutController(): AudioOutController {
  const listeners = new Set<(state: AudioOutState) => void>();
  let state: AudioOutState = {
    mode: 'laptop',
    codec: loadSavedCodec(),
    activeCodec: loadSavedCodec(),
    status: 'idle',
    latencyMs: 0,
    bitrateKbps: 0,
    sampleRate: 48000,
    channels: 2,
    error: null,
    opusSupported: null,
  };

  let ctx: AudioContext | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletReadyCtx: AudioContext | null = null;
  let workletLoadPromise: Promise<void> | null = null;
  let ws: WebSocket | null = null;
  let decoder: AudioDecoder | null = null;
  let readyTimer: number | null = null;
  let decodeErrors = 0;
  let fallbackUsed = false;
  let changedAudioSession = false;
  let connectSeq = 0;
  let currentSr = 48000;
  let currentCh = 2;
  let chunkTimestampUs = 0;
  let opusSupportDone = false;
  const resampler = new LinearResampler();

  const emit = () => {
    const snap = { ...state };
    listeners.forEach((fn) => fn(snap));
  };

  function clearReadyTimer(): void {
    if (readyTimer !== null) {
      window.clearTimeout(readyTimer);
      readyTimer = null;
    }
  }

  function closeDecoder(): void {
    if (decoder) {
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {
        // ignore
      }
      decoder = null;
    }
    decodeErrors = 0;
    chunkTimestampUs = 0;
  }

  function closeWs(sendStopCmd: boolean): boolean {
    let sentStop = false;
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        if (sendStopCmd && sock.readyState === WebSocket.OPEN) {
          sock.send('stop');
          sentStop = true;
        }
        sock.close();
      } catch {
        // ignore
      }
    }
    return sentStop;
  }

  function pushStereoFrames(l: Float32Array, r: Float32Array, srcRate: number): void {
    if (!workletNode || !ctx) return;
    const [outL, outR] = resampler.process(l, r, srcRate, ctx.sampleRate);
    if (outL.length === 0) return;
    const copyL = new Float32Array(outL);
    const copyR = new Float32Array(outR);
    workletNode.port.postMessage(
      { type: 'push', left: copyL, right: copyR },
      [copyL.buffer, copyR.buffer],
    );
  }

  async function ensureAudioGraph(): Promise<AudioContext> {
    setIosAudioSession('playback');
    changedAudioSession = true;
    if (!ctx || ctx.state === 'closed') {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new Ctx({ latencyHint: 'interactive' });
      workletReadyCtx = null;
      workletLoadPromise = null;
    }
    const localCtx = ctx;
    const resumePromise = localCtx.state === 'suspended' ? localCtx.resume() : Promise.resolve();
    if (workletReadyCtx !== localCtx || !workletNode) {
      if (!localCtx.audioWorklet) {
        await resumePromise;
        throw new Error('Browser tidak mendukung AudioWorklet untuk audio streaming');
      }
      if (!workletLoadPromise) {
        workletLoadPromise = (async () => {
          const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          try {
            await localCtx.audioWorklet.addModule(url);
          } finally {
            URL.revokeObjectURL(url);
          }
        })().catch((err) => {
          workletLoadPromise = null;
          throw err;
        });
      }
      await workletLoadPromise;
      if (ctx !== localCtx) {
        await resumePromise;
        throw new Error('AudioContext berubah saat inisialisasi');
      }
      if (!workletNode) {
        workletNode = new AudioWorkletNode(localCtx, 'kuroko-ring-player', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        workletNode.port.onmessage = (ev) => {
          const msg = ev.data as { type?: string; latencyMs?: number } | null;
          if (msg?.type === 'stats' && typeof msg.latencyMs === 'number' && state.status === 'streaming') {
            if (state.latencyMs !== msg.latencyMs) {
              state.latencyMs = msg.latencyMs;
              emit();
            }
          }
        };
        workletNode.connect(localCtx.destination);
      }
      workletReadyCtx = localCtx;
    }
    await resumePromise;
    return localCtx;
  }

  function handleOpusFallback(mode: AudioOutputMode, mySeq: number, reason: string): void {
    if (mySeq !== connectSeq || fallbackUsed) return;
    fallbackUsed = true;
    showToast(reason);
    void startStream(mode, 'pcm24', true);
  }

  function setupOpusDecoder(mode: AudioOutputMode, mySeq: number, sr: number, ch: number): boolean {
    closeDecoder();
    const DecCtor = (globalThis as { AudioDecoder?: typeof AudioDecoder }).AudioDecoder;
    if (!DecCtor) return false;

    try {
      const dec = new DecCtor({
        output: (audioData: AudioData) => {
          try {
            if (mySeq !== connectSeq) return;
            decodeErrors = 0;
            const frames = audioData.numberOfFrames;
            const channels = audioData.numberOfChannels;
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);
            const fmt = audioData.format ?? '';

            if (fmt === 'f32-planar') {
              audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
              if (channels > 1) {
                audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
              } else {
                right.set(left);
              }
            } else if (fmt === 'f32') {
              const inter = new Float32Array(frames * channels);
              audioData.copyTo(inter, { planeIndex: 0, format: 'f32' });
              for (let i = 0; i < frames; i++) {
                left[i] = inter[i * channels];
                right[i] = channels > 1 ? inter[i * channels + 1] : left[i];
              }
            } else {
              audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
              if (channels > 1) {
                audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
              } else {
                right.set(left);
              }
            }
            pushStereoFrames(left, right, audioData.sampleRate || sr);
          } catch {
            decodeErrors++;
            if (decodeErrors >= 3) {
              handleOpusFallback(mode, mySeq, 'Opus decode gagal — pindah ke Mono Hemat');
            }
          } finally {
            audioData.close();
          }
        },
        error: () => {
          if (mySeq !== connectSeq) return;
          handleOpusFallback(mode, mySeq, 'Opus tidak cocok di browser — pakai Mono Hemat');
        },
      });
      dec.configure({
        codec: 'opus',
        sampleRate: sr,
        numberOfChannels: ch,
      });
      decoder = dec;
      return true;
    } catch {
      return false;
    }
  }

  function decodePcmPacket(buf: ArrayBuffer): void {
    if (buf.byteLength <= 5) return;
    const view = new DataView(buf, 5);
    const totalSamples = Math.floor(view.byteLength / 2);
    const ch = currentCh === 1 ? 1 : 2;
    const frames = Math.floor(totalSamples / ch);
    if (frames <= 0) return;

    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    if (ch === 1) {
      for (let i = 0; i < frames; i++) {
        const s = view.getInt16(i * 2, true) / 32768;
        left[i] = s;
        right[i] = s;
      }
    } else {
      for (let i = 0; i < frames; i++) {
        left[i] = view.getInt16(i * 4, true) / 32768;
        right[i] = view.getInt16(i * 4 + 2, true) / 32768;
      }
    }
    pushStereoFrames(left, right, currentSr);
  }

  function resetAudioRuntime(): void {
    clearReadyTimer();
    closeDecoder();
    resampler.reset();
    workletNode?.port.postMessage({ type: 'reset' });
    if (ctx && ctx.state === 'running') {
      void ctx.suspend().catch(() => {});
    }
    if (changedAudioSession) {
      changedAudioSession = false;
      setIosAudioSession('auto');
    }
  }

  function stop(sendApiStop = true, forceKeepaliveApi = false): void {
    connectSeq++;
    fallbackUsed = false;
    const sentWsStop = closeWs(true);
    resetAudioRuntime();

    const wasActive = state.mode !== 'laptop' || state.status !== 'idle';
    state.mode = 'laptop';
    state.status = 'idle';
    state.latencyMs = 0;
    state.bitrateKbps = 0;
    state.error = null;
    emit();

    if (sendApiStop && wasActive && (!sentWsStop || forceKeepaliveApi)) {
      void fetch('/api/audio/stop', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
      }).catch(() => {});
    }
  }

  async function startStream(
    mode: AudioOutputMode,
    requestedCodec: AudioCodecMode,
    isFallback = false,
  ): Promise<void> {
    if (mode === 'laptop') {
      stop(true);
      return;
    }

    const mySeq = ++connectSeq;
    if (!isFallback) fallbackUsed = false;

    clearReadyTimer();
    closeWs(false);
    closeDecoder();
    resampler.reset();

    state.mode = mode;
    state.status = 'connecting';
    state.error = null;
    state.latencyMs = 0;
    emit();

    try {
      await ensureAudioGraph();
    } catch (err) {
      if (mySeq !== connectSeq) return;
      const msg = (err as Error).message || 'Gagal menyiapkan audio HP';
      state.mode = 'laptop';
      state.status = 'error';
      state.error = msg;
      resetAudioRuntime();
      emit();
      showToast(msg);
      return;
    }

    if (mySeq !== connectSeq) return;

    let codecToRequest: AudioCodecMode = requestedCodec;
    if (requestedCodec === 'opus') {
      const supported = await checkOpusWebCodecs();
      opusSupportDone = true;
      state.opusSupported = supported;
      if (mySeq !== connectSeq) return;
      if (!supported) {
        codecToRequest = 'pcm24';
        if (!isFallback) {
          showToast('Browser belum support Opus → pakai Mono Hemat');
        }
      }
    } else if (!opusSupportDone) {
      void checkOpusWebCodecs().then((ok) => {
        opusSupportDone = true;
        state.opusSupported = ok;
        emit();
      });
    }

    workletNode?.port.postMessage({ type: 'reset' });
    state.activeCodec = codecToRequest;
    emit();

    const sock = new WebSocket(wsUrl(`/ws/audio?mode=${mode}&codec=${codecToRequest}`));
    sock.binaryType = 'arraybuffer';
    ws = sock;

    readyTimer = window.setTimeout(() => {
      readyTimer = null;
      if (mySeq !== connectSeq || ws !== sock || state.status !== 'connecting') return;
      state.error = 'Server audio tidak merespons (timeout)';
      state.status = 'error';
      state.mode = 'laptop';
      closeWs(false);
      resetAudioRuntime();
      emit();
      showToast(state.error);
    }, READY_TIMEOUT_MS);

    sock.addEventListener('message', (ev) => {
      if (mySeq !== connectSeq || ws !== sock) return;

      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data) as AudioReadyMsg;
          if (msg.error) {
            state.status = 'error';
            state.error = msg.error;
            state.mode = 'laptop';
            closeWs(false);
            resetAudioRuntime();
            emit();
            showToast(msg.error);
            return;
          }
          if (msg.status === 'ready') {
            clearReadyTimer();
            currentSr = msg.sample_rate ?? 48000;
            currentCh = msg.channels ?? 2;
            const actualCodec: AudioCodecMode =
              msg.codec === 'opus' || msg.codec === 'pcm48' || msg.codec === 'pcm24'
                ? msg.codec
                : codecToRequest;
            state.activeCodec = actualCodec;
            state.sampleRate = currentSr;
            state.channels = currentCh;
            state.bitrateKbps = msg.bitrate_kbps ?? 0;
            state.status = 'streaming';
            state.error = null;
            if (actualCodec === 'opus') {
              const ok = setupOpusDecoder(mode, mySeq, currentSr, currentCh);
              if (!ok) {
                handleOpusFallback(mode, mySeq, 'Opus decoder tidak tersedia — pakai Mono Hemat');
                return;
              }
            }
            emit();
          }
        } catch {
          // ignore malformed control text
        }
        return;
      }

      if (!(ev.data instanceof ArrayBuffer) || ev.data.byteLength < 6) return;
      const bytes = new Uint8Array(ev.data);
      const pktType = bytes[0];
      if (pktType === PKT_OPUS && decoder && decoder.state === 'configured') {
        try {
          const EncChunk = (globalThis as { EncodedAudioChunk?: typeof EncodedAudioChunk }).EncodedAudioChunk;
          if (!EncChunk) return;
          const payload = bytes.subarray(5);
          const chunk = new EncChunk({
            type: 'key',
            timestamp: chunkTimestampUs,
            duration: 20_000,
            data: payload,
          });
          chunkTimestampUs += 20_000;
          decoder.decode(chunk);
        } catch {
          decodeErrors++;
          if (decodeErrors >= 3) {
            handleOpusFallback(mode, mySeq, 'Opus error — pindah ke Mono Hemat');
          }
        }
      } else if (pktType === PKT_PCM_S16) {
        decodePcmPacket(ev.data);
      }
    });

    sock.addEventListener('close', () => {
      if (mySeq !== connectSeq || ws !== sock) return;
      const wasActive = state.status === 'streaming' || state.status === 'connecting';
      ws = null;
      resetAudioRuntime();
      if (state.status !== 'error') {
        state.mode = 'laptop';
        state.status = 'idle';
        state.latencyMs = 0;
        state.bitrateKbps = 0;
        emit();
        if (wasActive) {
          showToast('Koneksi audio terputus — kembali ke Laptop');
        }
      }
    });

    sock.addEventListener('error', () => {
      if (mySeq !== connectSeq || ws !== sock) return;
      state.error = 'Koneksi audio terputus';
      state.status = 'error';
      state.mode = 'laptop';
      resetAudioRuntime();
      emit();
      showToast('Koneksi audio terputus');
      try {
        sock.close();
      } catch {
        // ignore
      }
    });
  }

  const onPageLeave = () => {
    if (state.mode !== 'laptop' || state.status === 'streaming' || state.status === 'connecting') {
      stop(true, true);
    }
  };
  window.addEventListener('pagehide', onPageLeave);
  window.addEventListener('beforeunload', onPageLeave);

  void checkOpusWebCodecs().then((ok) => {
    opusSupportDone = true;
    state.opusSupported = ok;
    emit();
  });

  return {
    getState() {
      return { ...state };
    },
    async setMode(mode: AudioOutputMode) {
      if (mode === 'laptop') {
        stop(true);
        showToast('Suara kembali ke Laptop');
        return;
      }
      await startStream(mode, state.codec);
    },
    async setCodec(codec: AudioCodecMode) {
      state.codec = codec;
      saveCodec(codec);
      emit();
      if (state.mode !== 'laptop') {
        await startStream(state.mode, codec);
      }
    },
    async togglePhone() {
      if (state.mode === 'laptop') {
        await startStream('phone', state.codec);
      } else {
        stop(true);
        showToast('Suara kembali ke Laptop');
      }
    },
    syncBuffer() {
      workletNode?.port.postMessage({ type: 'reset' });
      resampler.reset();
      state.latencyMs = 0;
      emit();
      showToast('Buffer audio di-sync');
    },
    stop: (sendApiStop = true) => stop(sendApiStop, false),
    destroy() {
      window.removeEventListener('pagehide', onPageLeave);
      window.removeEventListener('beforeunload', onPageLeave);
      stop(true, true);
      if (workletNode) {
        try {
          workletNode.disconnect();
        } catch {
          // ignore
        }
        workletNode = null;
      }
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
      workletReadyCtx = null;
      workletLoadPromise = null;
      listeners.clear();
    },
    onChange(listener) {
      listeners.add(listener);
      listener({ ...state });
      return () => listeners.delete(listener);
    },
  };
}
