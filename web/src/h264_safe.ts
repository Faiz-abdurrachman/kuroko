// Deadlock-free, iOS-Safari-hardened WebCodecs H.264 decoder for noVNC.
// Replaces @novnc/novnc 1.6.0's built-in H264Decoder to fix:
// 1. Upstream `self._profileIdc` typo leaking SPS fields across contexts.
// 2. Missing `VideoDecoder.close()` on reset/evict/disconnect (exhausts iOS hardware decoder slots).
// 3. Render-queue deadlocks on timestamp drops, WebCodecs errors, or silent WebKit frame swallows.

const ENCODING_H264 = 50;
const RESET_CONTEXT_FLAG = 1;
const RESET_ALL_CONTEXTS_FLAG = 2;
const FRAME_TIMEOUT_MS = 2500;
const MAX_CONTEXTS = 16;

interface PendingVideoFrame {
  timestamp: number;
  promise: Promise<void>;
  resolve: () => void;
  frame: VideoFrame | null;
  ready: boolean;
  keep: boolean;
  timer: number | null;
}

interface RfbSocketLike {
  rQwait(msg: string, num: number, goback?: number): boolean;
  rQshift32(): number;
  rQshiftBytes(len: number, copy?: boolean): Uint8Array;
}

interface DisplayRenderItem {
  type: string;
  frame?: PendingVideoFrame;
}

interface RfbDisplayLike {
  videoFrame(x: number, y: number, w: number, h: number, frame: PendingVideoFrame): void;
  _renderQ?: DisplayRenderItem[];
  _scanRenderQ?: () => void;
  _kurokoSafeScanPatched?: boolean;
}

export interface RfbInternals {
  _decoders?: Record<number, unknown>;
  _display?: RfbDisplayLike;
}

export interface SafeH264Stats {
  h264Active: boolean;
  decodedFrames: number;
  fps: number;
  faults: number;
}

export interface SafeH264Handle {
  getStats(): SafeH264Stats;
  destroy(): void;
}

interface SafeH264Options {
  onFirstH264Frame?: () => void;
  onFatalFault?: () => void;
}

class AnnexBParser {
  private readonly data: Uint8Array;
  private index = 0;
  profileIdc: number | null = null;
  constraintSet: number | null = null;
  levelIdc: number | null = null;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  private startSeqLen(i: number): number {
    const d = this.data;
    if (i + 3 < d.length && d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 0 && d[i + 3] === 1) {
      return 4;
    }
    if (i + 2 < d.length && d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
      return 3;
    }
    return 0;
  }

  private nextNalIndex(from: number): number {
    for (let i = from; i < this.data.length; i++) {
      if (this.startSeqLen(i) !== 0) return i;
    }
    return -1;
  }

  private parseNalHeader(i: number): { slice: boolean; key: boolean } {
    if (i >= this.data.length) return { slice: false, key: false };
    const first = this.data[i];
    if ((first & 0x80) !== 0) return { slice: false, key: false };
    const unitType = first & 0x1f;
    if (unitType === 5) return { slice: true, key: true };
    if (unitType === 1) return { slice: true, key: false };
    if (unitType === 7 && i + 3 < this.data.length) {
      this.profileIdc = this.data[i + 1];
      this.constraintSet = this.data[i + 2];
      this.levelIdc = this.data[i + 3];
    }
    return { slice: false, key: false };
  }

  nextFrame(): { frame: Uint8Array; key: boolean } | null {
    let start = this.index;
    let isKey = false;
    let sawSlice = false;

    while (this.index < this.data.length) {
      const seqLen = this.startSeqLen(this.index);
      if (seqLen === 0) {
        const next = this.nextNalIndex(this.index + 1);
        if (next === -1) return null;
        this.index = next;
        start = next;
        continue;
      }

      const { slice, key } = this.parseNalHeader(this.index + seqLen);
      const next = this.nextNalIndex(this.index + seqLen);
      this.index = next === -1 ? this.data.length : next;

      if (key) isKey = true;
      if (slice) {
        sawSlice = true;
        break;
      }
    }

    if (!sawSlice || start >= this.index) return null;
    return {
      frame: this.data.subarray(start, this.index),
      key: isKey,
    };
  }
}

class SafeH264Context {
  lastUsed = 0;
  private readonly width: number;
  private readonly height: number;
  private profileIdc: number | null = null;
  private constraintSet: number | null = null;
  private levelIdc: number | null = null;
  private decoder: VideoDecoder | null = null;
  private pendingFrames: PendingVideoFrame[] = [];
  private lastTs = 0;
  private destroyed = false;
  private readonly onDecoded: () => void;
  private readonly onError: () => void;

  constructor(width: number, height: number, onDecoded: () => void, onError: () => void) {
    this.width = width;
    this.height = height;
    this.onDecoded = onDecoded;
    this.onError = onError;
  }

  private finishPending(item: PendingVideoFrame, frame: VideoFrame | null): void {
    if (item.timer !== null) {
      window.clearTimeout(item.timer);
      item.timer = null;
    }
    if (item.ready) {
      if (frame) {
        try { frame.close(); } catch { /* ignore */ }
      }
      return;
    }
    item.frame = item.keep ? frame : null;
    item.ready = true;
    item.resolve();
    if (frame && !item.keep) {
      try { frame.close(); } catch { /* ignore */ }
    }
  }

  private drainAllPending(): void {
    while (this.pendingFrames.length > 0) {
      const item = this.pendingFrames.shift();
      if (item) this.finishPending(item, null);
    }
  }

  private closeDecoderOnly(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // ignore close errors on already-failed decoders
      }
      this.decoder = null;
    }
  }

  private handleOutput(frame: VideoFrame): void {
    if (this.destroyed) {
      try { frame.close(); } catch { /* ignore */ }
      return;
    }
    this.onDecoded();
    if (this.pendingFrames.length === 0) {
      try { frame.close(); } catch { /* ignore */ }
      return;
    }

    const idx = this.pendingFrames.findIndex((p) => p.timestamp === frame.timestamp);
    if (idx === -1) {
      const first = this.pendingFrames.shift();
      if (first) this.finishPending(first, frame);
      else {
        try { frame.close(); } catch { /* ignore */ }
      }
      return;
    }

    for (let i = 0; i < idx; i++) {
      const stale = this.pendingFrames.shift();
      if (stale) this.finishPending(stale, null);
    }
    const target = this.pendingFrames.shift();
    if (target) {
      this.finishPending(target, frame);
    } else {
      try { frame.close(); } catch { /* ignore */ }
    }
  }

  private handleDecoderError(): void {
    if (this.destroyed) return;
    this.closeDecoderOnly();
    this.drainAllPending();
    this.onError();
  }

  private configureDecoder(profileIdc: number, constraintSet: number, levelIdc: number): boolean {
    if (typeof VideoDecoder === 'undefined') {
      this.onError();
      return false;
    }
    try {
      if (!this.decoder || this.decoder.state === 'closed') {
        this.decoder = new VideoDecoder({
          output: (frame) => this.handleOutput(frame),
          error: () => this.handleDecoderError(),
        });
      }
      const codec =
        'avc1.' +
        profileIdc.toString(16).padStart(2, '0') +
        constraintSet.toString(16).padStart(2, '0') +
        levelIdc.toString(16).padStart(2, '0');
      this.decoder.configure({
        codec,
        codedWidth: this.width,
        codedHeight: this.height,
        optimizeForLatency: true,
      });
      return true;
    } catch {
      this.handleDecoderError();
      return false;
    }
  }

  private enqueuePending(timestamp: number): PendingVideoFrame {
    let resolveFn = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    const pending: PendingVideoFrame = {
      timestamp,
      promise,
      resolve: resolveFn,
      frame: null,
      ready: false,
      keep: false,
      timer: null,
    };
    pending.timer = window.setTimeout(() => {
      const i = this.pendingFrames.indexOf(pending);
      if (i !== -1) this.pendingFrames.splice(i, 1);
      this.finishPending(pending, null);
    }, FRAME_TIMEOUT_MS);
    this.pendingFrames.push(pending);
    return pending;
  }

  decode(payload: Uint8Array): PendingVideoFrame | null {
    if (this.destroyed) return null;
    const parser = new AnnexBParser(payload);
    let result: PendingVideoFrame | null = null;

    while (true) {
      const encoded = parser.nextFrame();
      if (parser.profileIdc !== null && parser.constraintSet !== null && parser.levelIdc !== null) {
        this.profileIdc = parser.profileIdc;
        this.constraintSet = parser.constraintSet;
        this.levelIdc = parser.levelIdc;
      }
      if (!encoded) break;

      if (!this.decoder || this.decoder.state !== 'configured') {
        if (!encoded.key) continue;
        if (this.profileIdc === null || this.constraintSet === null || this.levelIdc === null) {
          continue;
        }
        if (!this.configureDecoder(this.profileIdc, this.constraintSet, this.levelIdc)) {
          continue;
        }
      }

      const nowUs = Math.round(performance.now() * 1e3);
      const ts = nowUs > this.lastTs ? nowUs : this.lastTs + 1;
      this.lastTs = ts;

      const pending = this.enqueuePending(ts);
      try {
        const chunk = new EncodedVideoChunk({
          timestamp: ts,
          type: encoded.key ? 'key' : 'delta',
          data: encoded.frame,
        });
        this.decoder!.decode(chunk);
        result = pending;
      } catch {
        const i = this.pendingFrames.indexOf(pending);
        if (i !== -1) this.pendingFrames.splice(i, 1);
        this.finishPending(pending, null);
        this.handleDecoderError();
        return null;
      }
    }

    if (result) {
      result.keep = true;
    }
    return result;
  }

  destroy(): void {
    this.destroyed = true;
    this.closeDecoderOnly();
    this.drainAllPending();
  }
}

class SafeH264Decoder {
  private tick = 0;
  private contexts = new Map<string, SafeH264Context>();
  private decodedFrames = 0;
  private recentFrameTimes: number[] = [];
  private faultTimes: number[] = [];
  private totalFaults = 0;
  private reportedActive = false;
  private reportedFatal = false;
  private readonly opts: SafeH264Options;
  private readonly display: RfbDisplayLike | undefined;

  constructor(opts: SafeH264Options, display?: RfbDisplayLike) {
    this.opts = opts;
    this.display = display;
  }

  private contextKey(x: number, y: number, w: number, h: number): string {
    return `${x},${y},${w},${h}`;
  }

  private resetContext(key: string): void {
    const existing = this.contexts.get(key);
    if (existing) {
      existing.destroy();
      this.contexts.delete(key);
    }
  }

  private resetAllContexts(): void {
    for (const ctx of this.contexts.values()) {
      ctx.destroy();
    }
    this.contexts.clear();
  }

  private evictOldestIfNeeded(): void {
    if (this.contexts.size < MAX_CONTEXTS) return;
    let oldestKey: string | null = null;
    let oldestTick = Number.MAX_VALUE;
    for (const [key, ctx] of this.contexts) {
      if (ctx.lastUsed < oldestTick) {
        oldestTick = ctx.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      this.resetContext(oldestKey);
    }
  }

  private recordDecoded(): void {
    this.decodedFrames += 1;
    const now = performance.now();
    this.recentFrameTimes.push(now);
    const cutoff = now - 1500;
    while (this.recentFrameTimes.length > 0 && this.recentFrameTimes[0] < cutoff) {
      this.recentFrameTimes.shift();
    }
    if (!this.reportedActive) {
      this.reportedActive = true;
      this.opts.onFirstH264Frame?.();
    }
  }

  private recordFault(): void {
    this.totalFaults += 1;
    const now = performance.now();
    this.faultTimes.push(now);
    const cutoff = now - 6000;
    while (this.faultTimes.length > 0 && this.faultTimes[0] < cutoff) {
      this.faultTimes.shift();
    }
    if (this.faultTimes.length >= 3 && !this.reportedFatal) {
      this.reportedFatal = true;
      this.opts.onFatalFault?.();
    }
  }

  decodeRect(
    x: number,
    y: number,
    width: number,
    height: number,
    sock: RfbSocketLike,
    display: RfbDisplayLike,
  ): boolean {
    if (sock.rQwait('h264 header', 8)) return false;
    const length = sock.rQshift32();
    const flags = sock.rQshift32();
    if (sock.rQwait('h264 payload', length, 8)) return false;

    const key = this.contextKey(x, y, width, height);
    if ((flags & RESET_ALL_CONTEXTS_FLAG) !== 0) {
      this.resetAllContexts();
    } else if ((flags & RESET_CONTEXT_FLAG) !== 0) {
      this.resetContext(key);
    }

    let ctx = this.contexts.get(key);
    if (!ctx) {
      this.evictOldestIfNeeded();
      ctx = new SafeH264Context(
        width,
        height,
        () => this.recordDecoded(),
        () => this.recordFault(),
      );
      this.contexts.set(key, ctx);
    }
    ctx.lastUsed = this.tick++;

    if (length > 0) {
      const payload = sock.rQshiftBytes(length, false);
      const frame = ctx.decode(payload);
      if (frame !== null) {
        display.videoFrame(x, y, width, height, frame);
      }
    }

    return true;
  }

  getStats(): SafeH264Stats {
    const now = performance.now();
    const cutoff = now - 1500;
    while (this.recentFrameTimes.length > 0 && this.recentFrameTimes[0] < cutoff) {
      this.recentFrameTimes.shift();
    }
    const fps = Math.round(this.recentFrameTimes.length / 1.5);
    return {
      h264Active: this.decodedFrames > 0,
      decodedFrames: this.decodedFrames,
      fps,
      faults: this.totalFaults,
    };
  }

  destroy(): void {
    this.resetAllContexts();
    const q = this.display?._renderQ;
    if (q) {
      for (const item of q) {
        if (item.type === 'frame' && item.frame?.frame) {
          try { item.frame.frame.close(); } catch { /* ignore */ }
          item.frame.frame = null;
        }
      }
    }
  }
}

export function installSafeH264(
  client: RfbInternals,
  opts: SafeH264Options = {},
): SafeH264Handle {
  const display = client._display;
  const decoder = new SafeH264Decoder(opts, display);

  if (client._decoders) {
    client._decoders[ENCODING_H264] = decoder;
  }

  // Guard Display._scanRenderQ against recovered/timed-out null VideoFrames across the whole queue
  if (display && typeof display._scanRenderQ === 'function' && !display._kurokoSafeScanPatched) {
    const origScan = display._scanRenderQ.bind(display);
    display._scanRenderQ = () => {
      const q = display._renderQ;
      if (q) {
        for (let i = q.length - 1; i >= 0; i--) {
          const item = q[i];
          if (item.type === 'frame' && item.frame?.ready && !item.frame.frame) {
            q.splice(i, 1);
          }
        }
      }
      origScan();
    };
    display._kurokoSafeScanPatched = true;
  }

  return {
    getStats: () => decoder.getStats(),
    destroy: () => decoder.destroy(),
  };
}
