import { showToast, wsUrl } from './api';

export interface VirtualMicStreamer {
  toggle(onState: (active: boolean) => void): Promise<void>;
  stop(): void;
  isActive(): boolean;
}

const TARGET_RATE = 16000;

function downsampleToInt16(input: Float32Array, inputRate: number): ArrayBuffer {
  if (inputRate <= TARGET_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i] * 1.4));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out.buffer;
  }

  const ratio = inputRate / TARGET_RATE;
  const outLen = Math.floor(input.length / ratio);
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
  return out.buffer;
}

export function createVirtualMicStreamer(): VirtualMicStreamer {
  let active = false;
  let socket: WebSocket | null = null;
  let mediaStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let stateCb: ((active: boolean) => void) | null = null;

  function teardown(sendStop: boolean): void {
    active = false;
    stateCb?.(false);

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
      mediaStream.getTracks().forEach((t) => t.stop());
      mediaStream = null;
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
        window.setTimeout(() => {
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
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      showToast('Buka via HTTPS (Tailscale Serve) agar Mic virtual aktif');
      return;
    }

    stateCb = onState;

    // CRITICAL FOR iOS SAFARI: Create & resume AudioContext synchronously inside the tap gesture
    // BEFORE any `await`, otherwise Safari suspends AudioContext and captures pure silence.
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioCtx();
    void audioCtx.resume().catch(() => {});

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch {
      showToast('Izin mikrofon ditolak di HP');
      teardown(false);
      return;
    }

    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => {});
    }

    const ws = new WebSocket(wsUrl('/ws/mic?trigger_agy=1'));
    ws.binaryType = 'arraybuffer';
    socket = ws;

    ws.addEventListener('open', () => {
      if (!audioCtx || !mediaStream) return;
      active = true;
      stateCb?.(true);
      showToast('Mic HP → laptop aktif, bicara sekarang...');

      sourceNode = audioCtx.createMediaStreamSource(mediaStream);
      processor = audioCtx.createScriptProcessor(4096, 1, 1);
      const sampleRate = audioCtx.sampleRate;

      processor.onaudioprocess = (ev) => {
        if (!active || !socket || socket.readyState !== WebSocket.OPEN) return;
        const channel = ev.inputBuffer.getChannelData(0);
        const pcm = downsampleToInt16(channel, sampleRate);
        socket.send(pcm);
      };

      const mute = audioCtx.createGain();
      mute.gain.value = 0;
      sourceNode.connect(processor);
      processor.connect(mute);
      mute.connect(audioCtx.destination);
    });

    ws.addEventListener('close', () => {
      if (active) {
        teardown(false);
      }
    });

    ws.addEventListener('error', () => {
      showToast('Gagal hubungkan Mic virtual ke laptop');
      teardown(false);
    });
  }

  return {
    async toggle(onState) {
      if (active) {
        showToast('Memproses suara...');
        teardown(true);
      } else {
        await start(onState);
      }
    },
    stop() {
      if (active) teardown(true);
    },
    isActive: () => active,
  };
}
