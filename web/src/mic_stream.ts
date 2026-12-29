import { showToast, wsUrl } from './api';

export interface VirtualMicStreamer {
  toggle(onState: (active: boolean) => void): Promise<void>;
  stop(): void;
  isActive(): boolean;
}

const TARGET_RATE = 16000;

class Int16Downsampler {
  private carry = new Float32Array(0);

  reset(): void {
    this.carry = new Float32Array(0);
  }

  process(chunk: Float32Array, inputRate: number): ArrayBuffer | null {
    if (chunk.length === 0) return null;
    if (inputRate <= TARGET_RATE) {
      const out = new Int16Array(chunk.length);
      for (let i = 0; i < chunk.length; i += 1) {
        const s = Math.max(-1, Math.min(1, chunk[i] * 1.4));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return out.buffer;
    }

    const input = this.carry.length > 0 ? new Float32Array(this.carry.length + chunk.length) : chunk;
    if (this.carry.length > 0) {
      input.set(this.carry, 0);
      input.set(chunk, this.carry.length);
    }

    const ratio = inputRate / TARGET_RATE;
    const outLen = Math.floor(input.length / ratio);
    if (outLen <= 0) {
      this.carry = new Float32Array(input);
      return null;
    }

    const out = new Int16Array(outLen);
    let pos = 0;
    for (let i = 0; i < outLen; i += 1) {
      const nextPos = Math.min(input.length, Math.round((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = pos; j < nextPos; j += 1) {
        sum += input[j];
        count += 1;
      }
      const avg = (count > 0 ? sum / count : 0) * 1.4;
      const clamped = Math.max(-1, Math.min(1, avg));
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      pos = nextPos;
    }

    this.carry = pos < input.length ? new Float32Array(input.subarray(pos)) : new Float32Array(0);
    return out.buffer;
  }
}

function setIosAudioSession(type: 'play-and-record' | 'auto'): void {
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession) {
      nav.audioSession.type = type;
    }
  } catch {
    // unsupported or restricted
  }
}

function micErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Izin mikrofon ditolak di HP';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Mikrofon tidak ditemukan di perangkat';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Mikrofon sedang dipakai aplikasi lain';
  }
  return 'Gagal mengakses mikrofon di HP';
}

export function createVirtualMicStreamer(): VirtualMicStreamer {
  let active = false;
  let starting = false;
  let seq = 0;
  let changedAudioSession = false;
  let socket: WebSocket | null = null;
  let mediaStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let stateCb: ((active: boolean) => void) | null = null;
  let closeTimer: number | null = null;
  let pendingCloseWs: WebSocket | null = null;
  const downsampler = new Int16Downsampler();

  const onVisibilityChange = () => {
    if (document.hidden && (active || starting)) {
      teardown(true);
    }
  };
  const onPageHide = () => {
    if (active || starting) {
      teardown(true);
    }
  };

  function detachLifecycleListeners(): void {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
  }

  function clearCloseTimer(): void {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (pendingCloseWs) {
      const old = pendingCloseWs;
      pendingCloseWs = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }

  function teardown(sendStop: boolean): void {
    seq += 1;
    const wasBusy = active || starting;
    active = false;
    starting = false;
    downsampler.reset();
    detachLifecycleListeners();
    clearCloseTimer();
    if (wasBusy) {
      stateCb?.(false);
    }

    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // ignore
      }
      processor = null;
    }

    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // ignore
      }
      sourceNode = null;
    }

    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }

    if (mediaStream) {
      mediaStream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      mediaStream = null;
    }

    if (changedAudioSession) {
      changedAudioSession = false;
      setIosAudioSession('auto');
    }

    if (socket) {
      const ws = socket;
      socket = null;
      if (sendStop && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send('stop');
        } catch {
          // ignore
        }
        pendingCloseWs = ws;
        closeTimer = window.setTimeout(() => {
          closeTimer = null;
          pendingCloseWs = null;
          try {
            ws.close();
          } catch {
            // ignore
          }
        }, 700);
      } else {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    }
  }

  async function start(onState: (active: boolean) => void): Promise<void> {
    if (active || starting) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      showToast('Buka via HTTPS (Tailscale Serve) agar Mic virtual aktif');
      return;
    }

    const mySeq = ++seq;
    starting = true;
    stateCb = onState;
    downsampler.reset();
    clearCloseTimer();

    // CRITICAL FOR iOS SAFARI: Configure audioSession & resume AudioContext synchronously inside tap
    setIosAudioSession('play-and-record');
    changedAudioSession = true;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const localCtx = new AudioCtx();
    audioCtx = localCtx;
    void localCtx.resume().catch(() => {});

    let localStream: MediaStream;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (err) {
      if (mySeq !== seq) {
        void localCtx.close().catch(() => {});
        return;
      }
      showToast(micErrorMessage(err));
      teardown(false);
      return;
    }

    if (mySeq !== seq) {
      localStream.getTracks().forEach((t) => t.stop());
      void localCtx.close().catch(() => {});
      return;
    }

    mediaStream = localStream;
    localStream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        if (mySeq === seq && (active || starting)) {
          showToast('Mikrofon terputus');
          teardown(true);
        }
      };
    });

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);

    if (localCtx.state === 'suspended') {
      await localCtx.resume().catch(() => {});
      if (mySeq !== seq) return;
    }

    const ws = new WebSocket(wsUrl('/ws/mic?trigger_agy=1'));
    ws.binaryType = 'arraybuffer';
    socket = ws;

    ws.addEventListener('open', () => {
      if (socket !== ws || mySeq !== seq || !audioCtx || !mediaStream) return;
      starting = false;
      active = true;
      stateCb?.(true);

      sourceNode = audioCtx.createMediaStreamSource(mediaStream);
      processor = audioCtx.createScriptProcessor(4096, 1, 1);
      const sampleRate = audioCtx.sampleRate;

      processor.onaudioprocess = (ev) => {
        if (mySeq !== seq || !active || socket !== ws || ws.readyState !== WebSocket.OPEN) return;
        const channel = ev.inputBuffer.getChannelData(0);
        const pcm = downsampler.process(channel, sampleRate);
        if (!pcm) return;
        try {
          ws.send(pcm);
        } catch {
          teardown(false);
        }
      };

      const mute = audioCtx.createGain();
      mute.gain.value = 0;
      sourceNode.connect(processor);
      processor.connect(mute);
      mute.connect(audioCtx.destination);
    });

    ws.addEventListener('message', (ev) => {
      if (socket !== ws || mySeq !== seq || typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as { status?: string; error?: string };
        if (msg.error) {
          showToast(msg.error);
          teardown(false);
        } else if (msg.status === 'recording') {
          showToast('Mic HP → laptop aktif, bicara sekarang...');
        }
      } catch {
        // ignore malformed control text
      }
    });

    ws.addEventListener('close', () => {
      if (socket !== ws || mySeq !== seq) return;
      if (active || starting) {
        teardown(false);
      }
    });

    ws.addEventListener('error', () => {
      if (socket !== ws || mySeq !== seq) return;
      showToast('Gagal hubungkan Mic virtual ke laptop');
      teardown(false);
    });
  }

  return {
    async toggle(onState) {
      if (active || starting) {
        showToast('Memproses suara...');
        teardown(true);
      } else {
        await start(onState);
      }
    },
    stop() {
      if (active || starting) teardown(true);
    },
    isActive: () => active || starting,
  };
}
