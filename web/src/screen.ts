import RFB from '@novnc/novnc';
import { api, dismissToast, showToast, wsUrl } from './api';
import { CameraHudController, createCameraHud } from './cam_hud';
import { installSafeH264, RfbInternals, SafeH264Handle } from './h264_safe';
import { createLaptopKeyboard, LaptopKeyboardController } from './laptop_kbd';
import { createVirtualMicStreamer } from './mic_stream';
import { createSmoothScroller, SmoothScroller } from './scroll_ctrl';
import { MIC_SVG, STOP_SVG } from './voice';

const KBD_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8"/></svg>';

const ZOOM_STEPS = [1.0, 1.5, 2.0, 2.6, 3.2];
const QUALITY_STORAGE_KEY = 'kuroko_stream_quality';

export type DisplayMode = 'mirror' | 'dual';
export type DisplayPreset = 'hd' | 'laptop' | 'portrait';
export type StreamQuality = 'eco' | 'smooth' | 'sharp' | 'compat';

const STREAM_PROFILES: Record<
  StreamQuality,
  { label: string; title: string; rfbQuality: number; rfbCompression: number; fps: number; gpu: boolean }
> = {
  eco: {
    label: 'Hemat',
    title: '~1.3 Mbps · 30fps GPU H.264 (irit kuota & sinyal lemah)',
    rfbQuality: 2,
    rfbCompression: 1,
    fps: 30,
    gpu: true,
  },
  smooth: {
    label: 'Smooth',
    title: '~2.5 Mbps · 60fps GPU H.264 (rekomendasi)',
    rfbQuality: 4,
    rfbCompression: 1,
    fps: 60,
    gpu: true,
  },
  sharp: {
    label: 'Tajam',
    title: '~7.8 Mbps · 60fps GPU H.264 (teks ekstra tajam)',
    rfbQuality: 6,
    rfbCompression: 1,
    fps: 60,
    gpu: true,
  },
  compat: {
    label: 'JPEG',
    title: 'Mode kompatibel CPU Tight JPEG (fallback)',
    rfbQuality: 4,
    rfbCompression: 2,
    fps: 30,
    gpu: false,
  },
};

function loadSavedQuality(): StreamQuality {
  try {
    const raw = localStorage.getItem(QUALITY_STORAGE_KEY);
    if (raw === 'eco' || raw === 'smooth' || raw === 'sharp' || raw === 'compat') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'smooth';
}

interface WorkspaceItem {
  id: number;
  name: string;
  windows: number;
  last_title: string;
}

interface HyprStateResponse {
  active_id: number;
  laptop_ws_id?: number | null;
  laptop_ws_title?: string;
  phone_ws_title?: string;
  dual_active?: boolean;
  active_title: string;
  workspaces: WorkspaceItem[];
}

interface HyprActionResponse {
  ok: boolean;
  label: string;
  active_id: number;
  laptop_ws_id?: number | null;
  laptop_ws_title?: string;
  phone_ws_title?: string;
  dual_active?: boolean;
  workspaces: WorkspaceItem[];
}

interface VncStatusResponse {
  running: boolean;
  port: number;
  mode: DisplayMode;
  preset: DisplayPreset;
  quality: StreamQuality;
  gpu_active: boolean;
  max_fps: number;
  output: string | null;
  width: number;
  height: number;
  exited_dual?: boolean;
}

interface WebsockLike {
  readyState: string;
  sQpush8(num: number): void;
  sQpush16(num: number): void;
  flush(): void;
}

interface InternalRfb extends RFB, RfbInternals {
  _fbWidth?: number;
  _fbHeight?: number;
  _sock?: WebsockLike;
  _display?: RfbInternals['_display'] & { _scale?: number };
  _sendMouse?: (x: number, y: number, mask: number) => void;
}

export type FitMode = 'fit' | 'fill';

export interface ScreenController {
  mount(container: HTMLElement): void;
  onActivate(): void;
  onDeactivate(): void;
  openDisplayMenu(): void;
  refreshWorkspaces(): Promise<void>;
  getFitMode(): FitMode;
  toggleFitMode(): FitMode;
  onCinemaChange(active: boolean): void;
  toggleMediaPlayPause(): void;
  toggleMic(): void;
  isMicRecording(): boolean;
  sendEnter(): void;
  updateWorkspaces(
    activeId: number,
    workspaces: WorkspaceItem[],
    dualActive?: boolean,
    laptopWsId?: number | null,
    laptopWsTitle?: string,
    phoneWsTitle?: string,
  ): void;
}

export function createScreenPanel(opts: {
  onWorkspaceChange: (activeId: number, dualActive: boolean, laptopWsId: number | null) => void;
  onConnectionChange?: (online: boolean) => void;
  onMicChange?: (active: boolean) => void;
  isAutoCinema?: () => boolean;
  onToggleAutoCinema?: () => void;
}): ScreenController {
  let rfb: InternalRfb | null = null;
  let h264Handle: SafeH264Handle | null = null;
  let hostEl: HTMLElement | null = null;
  let touchLayerEl: HTMLElement | null = null;
  let overlayEl: HTMLElement | null = null;
  let overlayTextEl: HTMLElement | null = null;
  let wsStripEl: HTMLElement | null = null;
  let displayMenuBackdropEl: HTMLElement | null = null;
  let renderDisplayMenuFn: (() => void) | null = null;
  let camHud: CameraHudController | null = null;
  let scroller: SmoothScroller | null = null;
  let micBtnEl: HTMLButtonElement | null = null;
  let typeInputEl: HTMLInputElement | null = null;
  let laptopKbd: LaptopKeyboardController | null = null;
  let closeLaptopKbdFn: (() => void) | null = null;
  let toggleMicFn: (() => void) | null = null;

  let activeWs = 1;
  let laptopWsId: number | null = null;
  let laptopWsTitle = '';
  let phoneWsTitle = '';
  let displayMode: DisplayMode = 'mirror';
  let displayPreset: DisplayPreset = 'hd';
  let streamQuality: StreamQuality = loadSavedQuality();
  let fitMode: FitMode = (() => {
    try {
      return localStorage.getItem('kuroko_screen_fit') === 'fill' ? 'fill' : 'fit';
    } catch {
      return 'fit';
    }
  })();
  let serverGpuActive = false;
  let serverMaxFps = 60;
  let workspaces: WorkspaceItem[] = [];
  let isActive = false;
  let connecting = false;
  let connectEpoch = 0;
  let connectAbort: AbortController | null = null;
  let switchingMode = false;
  let refreshTimers: number[] = [];
  let reconnectTimer: number | undefined;
  let reconnectAttempt = 0;
  let lastFallbackScrollTs = 0;
  const repeatStoppers = new Set<() => void>();
  let resetTrackpadFn: (() => void) | null = null;
  const RECONNECT_DELAYS_MS = [450, 900, 1800, 3000, 4500];

  function stopAllRepeats(): void {
    repeatStoppers.forEach((fn) => fn());
  }

  // Virtual Trackpad & Camera Zoom/Pan state
  let fbW = 1366;
  let fbH = 768;
  let cursorX = 683;
  let cursorY = 384;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let panMode = false;

  const virtualMic = createVirtualMicStreamer();

  function sendPointer(x: number, y: number, mask: number): void {
    if (!rfb || !rfb._sendMouse) return;
    if (rfb._fbWidth && rfb._fbHeight) {
      fbW = rfb._fbWidth;
      fbH = rfb._fbHeight;
    }
    cursorX = Math.max(0, Math.min(fbW - 1, x));
    cursorY = Math.max(0, Math.min(fbH - 1, y));
    const scale = rfb._display?._scale || 1;
    rfb._sendMouse(Math.round(cursorX * scale), Math.round(cursorY * scale), mask);
  }

  // Immediate RFB button 0 -> 1 -> 0 transition so rapid scroll ticks never collide or drop
  function emitWheelTick(up: boolean): void {
    if (!rfb) {
      const now = performance.now();
      if (now - lastFallbackScrollTs < 120) return;
      lastFallbackScrollTs = now;
      void dispatchHypr('send_key', up ? 'Prior' : 'Next');
      return;
    }
    sendPointer(cursorX, cursorY, up ? 0x8 : 0x10);
    sendPointer(cursorX, cursorY, 0x0);
  }

  function computePanBounds(targetZoom: number): { maxPanX: number; maxPanY: number } {
    if (!hostEl || targetZoom <= 1.02) return { maxPanX: 0, maxPanY: 0 };
    const stageW = hostEl.clientWidth;
    const stageH = hostEl.clientHeight;
    const aspect = fbW > 0 && fbH > 0 ? fbW / fbH : 16 / 9;
    const fittedW =
      fitMode === 'fill' ? Math.max(stageW, stageH * aspect) : Math.min(stageW, stageH * aspect);
    const fittedH = fittedW / aspect;
    return {
      maxPanX: Math.max(0, (fittedW * targetZoom - stageW) / 2),
      maxPanY: Math.max(0, (fittedH * targetZoom - stageH) / 2),
    };
  }

  function setPanMode(enabled: boolean, notify = false): void {
    panMode = enabled;
    touchLayerEl?.classList.toggle('pan-mode', panMode);
    camHud?.sync(zoom, panMode);
    if (notify) {
      showToast(panMode ? 'Mode geser layar (1 jari)' : 'Mode trackpad mouse');
    }
  }

  function applyZoomTransform(): void {
    if (!hostEl) return;
    if (zoom <= 1.02) {
      zoom = 1;
      panX = 0;
      panY = 0;
      hostEl.style.transform = '';
      camHud?.sync(zoom, panMode);
      return;
    }
    const { maxPanX, maxPanY } = computePanBounds(zoom);
    panX = Math.max(-maxPanX, Math.min(maxPanX, panX));
    panY = Math.max(-maxPanY, Math.min(maxPanY, panY));
    hostEl.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoom.toFixed(3)})`;
    camHud?.sync(zoom, panMode);
  }

  function stepZoom(dir: 1 | -1): void {
    if (dir > 0) {
      const next = ZOOM_STEPS.find((z) => z > zoom + 0.08);
      zoom = next ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
    } else {
      const prev = [...ZOOM_STEPS].reverse().find((z) => z < zoom - 0.08);
      zoom = prev ?? 1;
    }
    applyZoomTransform();
  }

  function resetZoom(): void {
    zoom = 1;
    panX = 0;
    panY = 0;
    applyZoomTransform();
  }

  function snapSide(side: 'left' | 'right'): void {
    if (zoom < 1.8) zoom = 2.0;
    const { maxPanX } = computePanBounds(zoom);
    panX = side === 'left' ? maxPanX : -maxPanX;
    panY = 0;
    applyZoomTransform();
    showToast(side === 'left' ? 'Fokus layar kiri' : 'Fokus layar kanan');
  }

  function analogPan(vx: number, vy: number): void {
    if (zoom <= 1.02) {
      zoom = 1.8;
    }
    const speed = 8.5 * Math.sqrt(zoom);
    panX -= vx * speed;
    panY -= vy * speed;
    applyZoomTransform();
  }

  function mapDelta(dx: number, dy: number): [number, number] {
    if (document.body.classList.contains('force-landscape')) {
      return [dy, -dx];
    }
    return [dx, dy];
  }

  function attachTrackpadGestures(layer: HTMLElement): void {
    let mode: 'none' | 'move' | 'drag' | 'pan' | 'two' = 'none';
    let lastX = 0;
    let lastY = 0;
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let totalMove = 0;
    let lastTapTime = 0;

    // Two-finger state
    let twoStartTime = 0;
    let twoStartDist = 0;
    let twoStartZoom = 1;
    let twoStartMidX = 0;
    let twoStartMidY = 0;
    let twoLastMidX = 0;
    let twoLastMidY = 0;
    let twoMoved = 0;
    let twoScrollReleased = false;
    let twoMode: 'undecided' | 'scroll' | 'pinch' = 'undecided';

    const touchDist = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    layer.addEventListener(
      'touchstart',
      (e) => {
        if (!rfb) return;
        e.preventDefault();
        scroller?.cancel();

        if (e.touches.length === 1) {
          const t = e.touches[0];
          const now = Date.now();
          startX = t.clientX;
          startY = t.clientY;
          lastX = t.clientX;
          lastY = t.clientY;
          startTime = now;
          totalMove = 0;

          if (panMode) {
            mode = 'pan';
          } else if (now - lastTapTime < 260) {
            mode = 'drag';
            sendPointer(cursorX, cursorY, 0x1);
          } else {
            mode = 'move';
          }
        } else if (e.touches.length === 2) {
          if (mode === 'drag') {
            sendPointer(cursorX, cursorY, 0x0);
          }
          mode = 'two';
          const [a, b] = [e.touches[0], e.touches[1]];
          twoStartTime = Date.now();
          twoStartDist = touchDist(a, b);
          twoStartZoom = zoom;
          twoStartMidX = (a.clientX + b.clientX) / 2;
          twoStartMidY = (a.clientY + b.clientY) / 2;
          twoLastMidX = twoStartMidX;
          twoLastMidY = twoStartMidY;
          twoMoved = 0;
          twoScrollReleased = false;
          twoMode = 'undecided';
        }
      },
      { passive: false },
    );

    layer.addEventListener(
      'touchmove',
      (e) => {
        if (!rfb) return;
        e.preventDefault();

        if (mode === 'pan' && e.touches.length === 1) {
          const t = e.touches[0];
          const rawDx = t.clientX - lastX;
          const rawDy = t.clientY - lastY;
          lastX = t.clientX;
          lastY = t.clientY;
          totalMove += Math.hypot(rawDx, rawDy);

          if (zoom <= 1.02 && totalMove > 6) {
            zoom = 1.8;
          }
          const [dx, dy] = mapDelta(rawDx, rawDy);
          panX += dx;
          panY += dy;
          applyZoomTransform();
        } else if ((mode === 'move' || mode === 'drag') && e.touches.length === 1) {
          const t = e.touches[0];
          const rawDx = t.clientX - lastX;
          const rawDy = t.clientY - lastY;
          lastX = t.clientX;
          lastY = t.clientY;
          totalMove += Math.hypot(rawDx, rawDy);

          const [dx, dy] = mapDelta(rawDx, rawDy);
          const speed = Math.hypot(dx, dy);
          const gain = (1.55 + Math.min(speed * 0.045, 1.4)) / Math.sqrt(zoom);
          const mask = mode === 'drag' ? 0x1 : 0x0;
          sendPointer(cursorX + dx * gain, cursorY + dy * gain, mask);
        } else if (mode === 'two' && e.touches.length === 2) {
          const [a, b] = [e.touches[0], e.touches[1]];
          const dist = touchDist(a, b);
          const midX = (a.clientX + b.clientX) / 2;
          const midY = (a.clientY + b.clientY) / 2;
          const rawDx = midX - twoLastMidX;
          const rawDy = midY - twoLastMidY;
          twoLastMidX = midX;
          twoLastMidY = midY;
          twoMoved += Math.hypot(rawDx, rawDy);

          const [mdx, mdy] = mapDelta(rawDx, rawDy);

          // Decide ONCE whether user is scrolling (parallel 2-finger drag) or pinching (spread/pinch)
          if (twoMode === 'undecided') {
            const pinchDelta = Math.abs(dist - twoStartDist);
            const parallelDelta = Math.hypot(midX - twoStartMidX, midY - twoStartMidY);
            if (Math.max(pinchDelta, parallelDelta) > 9) {
              if (pinchDelta > parallelDelta * 1.15 && pinchDelta > 18) {
                twoMode = 'pinch';
              } else {
                twoMode = 'scroll';
              }
            }
          }

          if (twoMode === 'pinch') {
            if (twoStartDist > 10) {
              zoom = Math.max(1, Math.min(3.2, twoStartZoom * (dist / twoStartDist)));
            }
            panX += mdx;
            panY += mdy;
            applyZoomTransform();
          } else if (twoMode === 'scroll') {
            // Natural smooth touch scroll with kinetic inertia
            scroller?.feedGestureDelta(mdy);
            // If zoomed in, also gently pan horizontally when swiping sideways with 2 fingers
            if (zoom > 1.05 && Math.abs(mdx) > Math.abs(mdy) * 1.2) {
              panX += mdx;
              applyZoomTransform();
            }
          }
        }
      },
      { passive: false },
    );

    layer.addEventListener(
      'touchend',
      (e) => {
        if (!rfb) return;
        e.preventDefault();
        const elapsed = Date.now() - startTime;

        if (mode === 'drag' && e.touches.length === 0) {
          sendPointer(cursorX, cursorY, 0x0);
          mode = 'none';
          return;
        }

        if ((mode === 'move' || mode === 'pan') && e.touches.length === 0) {
          if (elapsed < 230 && totalMove < 10) {
            sendPointer(cursorX, cursorY, 0x1);
            window.setTimeout(() => sendPointer(cursorX, cursorY, 0x0), 35);
            lastTapTime = Date.now();
          }
          mode = 'none';
          return;
        }

        if (mode === 'two') {
          if (twoMode === 'scroll' && e.touches.length < 2 && !twoScrollReleased) {
            twoScrollReleased = true;
            scroller?.releaseGestureMomentum();
          }
          if (e.touches.length === 0) {
            const twoElapsed = Date.now() - twoStartTime;
            if (twoMode === 'undecided' && twoElapsed < 250 && twoMoved < 14) {
              sendPointer(cursorX, cursorY, 0x4);
              window.setTimeout(() => sendPointer(cursorX, cursorY, 0x0), 40);
            }
            mode = 'none';
            twoMode = 'undecided';
          }
        }
      },
      { passive: false },
    );

    layer.addEventListener('touchcancel', () => {
      scroller?.cancel();
      if (mode === 'drag') sendPointer(cursorX, cursorY, 0x0);
      mode = 'none';
      twoMode = 'undecided';
    });

    let mouseDragging = false;
    const stopMouse = () => {
      if (!mouseDragging) return;
      mouseDragging = false;
      if (rfb) sendPointer(cursorX, cursorY, 0x0);
    };
    resetTrackpadFn = () => {
      scroller?.cancel();
      if (mode === 'drag' && rfb) sendPointer(cursorX, cursorY, 0x0);
      mode = 'none';
      twoMode = 'undecided';
      stopMouse();
    };

    // Desktop mouse fallback when testing from a laptop browser
    layer.addEventListener('mousedown', (e) => {
      if (!rfb) return;
      const rect = layer.getBoundingClientRect();
      const isRotated = document.body.classList.contains('force-landscape');
      const rx = isRotated
        ? (e.clientY - rect.top) / Math.max(1, rect.height)
        : (e.clientX - rect.left) / Math.max(1, rect.width);
      const ry = isRotated
        ? 1 - (e.clientX - rect.left) / Math.max(1, rect.width)
        : (e.clientY - rect.top) / Math.max(1, rect.height);
      const btn = e.button === 2 ? 0x4 : 0x1;
      mouseDragging = true;
      sendPointer(rx * fbW, ry * fbH, btn);
    });
    window.addEventListener('mouseup', stopMouse);
    window.addEventListener('blur', stopMouse);
    layer.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function renderWorkspaces(): void {
    if (!wsStripEl) return;
    wsStripEl.innerHTML = '';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'ws-pill';
    prevBtn.textContent = '‹';
    prevBtn.setAttribute('aria-label', 'Layar kiri');
    prevBtn.addEventListener('click', () => void dispatchHypr('ws_prev'));
    wsStripEl.appendChild(prevBtn);

    const ids = new Set<number>([activeWs, ...workspaces.map((w) => w.id)]);
    if (laptopWsId !== null && laptopWsId > 0) ids.add(laptopWsId);
    const sorted = Array.from(ids).sort((a, b) => a - b);

    for (const id of sorted) {
      const pill = document.createElement('button');
      pill.type = 'button';
      const isLaptop = displayMode === 'dual' && laptopWsId === id && id !== activeWs;
      pill.className = `ws-pill${id === activeWs ? ' active' : ''}${isLaptop ? ' on-laptop' : ''}`;
      pill.textContent = String(id);
      if (isLaptop) {
        pill.title = `WS ${id} sedang di Laptop`;
        pill.setAttribute('aria-label', `Workspace ${id}, sedang dipakai Laptop`);
      }
      pill.addEventListener('click', () => void dispatchHypr('ws_goto', String(id), isLaptop));
      wsStripEl.appendChild(pill);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'ws-pill';
    addBtn.textContent = '+';
    addBtn.setAttribute('aria-label', 'Layar baru');
    addBtn.addEventListener('click', () => void dispatchHypr('ws_empty'));
    wsStripEl.appendChild(addBtn);

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'ws-pill';
    nextBtn.textContent = '›';
    nextBtn.setAttribute('aria-label', 'Layar kanan');
    nextBtn.addEventListener('click', () => void dispatchHypr('ws_next'));
    wsStripEl.appendChild(nextBtn);
  }

  function applyHyprState(
    nextActiveId: number,
    nextWorkspaces: WorkspaceItem[],
    dualActive?: boolean,
    nextLaptopWs?: number | null,
    nextLaptopTitle?: string,
    nextPhoneTitle?: string,
  ): void {
    activeWs = nextActiveId;
    workspaces = nextWorkspaces;
    if (dualActive !== undefined) {
      displayMode = dualActive ? 'dual' : 'mirror';
    }
    if (nextLaptopWs !== undefined) {
      laptopWsId = nextLaptopWs;
    } else if (displayMode === 'mirror') {
      laptopWsId = null;
    }
    if (nextLaptopTitle !== undefined) {
      laptopWsTitle = nextLaptopTitle;
    } else if (displayMode === 'mirror') {
      laptopWsTitle = '';
    }
    if (nextPhoneTitle !== undefined) {
      phoneWsTitle = nextPhoneTitle;
    } else if (displayMode === 'mirror') {
      phoneWsTitle = '';
    }
    opts.onWorkspaceChange(activeWs, displayMode === 'dual', laptopWsId);
    renderWorkspaces();
    renderDisplayMenuFn?.();
  }

  async function dispatchHypr(
    action: string,
    arg?: string,
    announceLabel = false,
  ): Promise<HyprActionResponse | null> {
    try {
      const res = await api<HyprActionResponse>('/api/hypr/action', {
        method: 'POST',
        body: JSON.stringify({ action, arg }),
      });
      applyHyprState(
        res.active_id,
        res.workspaces,
        res.dual_active,
        res.laptop_ws_id ?? null,
        res.laptop_ws_title ?? '',
        res.phone_ws_title ?? '',
      );
      if (announceLabel && res.label) {
        showToast(res.label);
      }
      if (displayMode === 'dual' && action.startsWith('ws_')) {
        window.setTimeout(() => requestFullRefresh(), 120);
      }
      return res;
    } catch (e) {
      showToast((e as Error).message);
      return null;
    }
  }

  async function refreshWorkspaces(): Promise<void> {
    try {
      const st = await api<HyprStateResponse>('/api/hypr/state');
      applyHyprState(
        st.active_id,
        st.workspaces,
        st.dual_active,
        st.laptop_ws_id ?? null,
        st.laptop_ws_title ?? '',
        st.phone_ws_title ?? '',
      );
    } catch {
      // ignore momentarily
    }
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  }

  function abortConnectFetch(): void {
    if (connectAbort) {
      connectAbort.abort();
      connectAbort = null;
    }
  }

  function scheduleReconnect(): void {
    if (!isActive || switchingMode || rfb || connecting) return;
    if (document.visibilityState === 'hidden') return;
    clearReconnectTimer();
    const delay =
      RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempt += 1;
    overlayEl?.classList.remove('hidden');
    if (overlayTextEl) overlayTextEl.textContent = 'Menghubungkan ulang layar...';
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      if (isActive && !switchingMode && !rfb && !connecting) {
        void connect();
      }
    }, delay);
  }

  function clearRefreshTimers(): void {
    for (const tid of refreshTimers) {
      window.clearTimeout(tid);
    }
    refreshTimers = [];
  }

  function requestFullRefresh(): void {
    const sock = rfb?._sock;
    const w = rfb?._fbWidth || fbW;
    const h = rfb?._fbHeight || fbH;
    if (!sock || sock.readyState !== 'open' || w <= 0 || h <= 0) return;
    try {
      sock.sQpush8(3);
      sock.sQpush8(0);
      sock.sQpush16(0);
      sock.sQpush16(0);
      sock.sQpush16(w);
      sock.sQpush16(h);
      sock.flush();
    } catch {
      // ignore transient socket errors
    }
  }

  function destroyRfb(): void {
    clearRefreshTimers();
    clearReconnectTimer();
    h264Handle?.destroy();
    h264Handle = null;
    if (rfb) {
      const old = rfb;
      rfb = null;
      try {
        old.disconnect();
      } catch {
        // ignore
      }
    }
    opts.onConnectionChange?.(false);
  }

  function disconnect(): void {
    connectEpoch += 1;
    abortConnectFetch();
    connecting = false;
    reconnectAttempt = 0;
    stopAllRepeats();
    virtualMic.stop();
    window.clearTimeout(pendingEnterTimer);
    pendingEnterTimer = undefined;
    laptopKbd?.resetModifiers();
    resetTrackpadFn?.();
    closeLaptopKbdFn?.();
    camHud?.close();
    displayMenuBackdropEl?.classList.add('hidden');
    destroyRfb();
    overlayEl?.classList.remove('hidden');
  }

  async function connect(): Promise<void> {
    if (!isActive || !hostEl || connecting || rfb || switchingMode) return;
    clearReconnectTimer();
    abortConnectFetch();
    const ac = new AbortController();
    connectAbort = ac;
    const myEpoch = ++connectEpoch;
    connecting = true;
    overlayEl?.classList.remove('hidden');
    if (overlayTextEl) {
      overlayTextEl.textContent =
        reconnectAttempt > 0 ? 'Menghubungkan ulang layar...' : 'Menghubungkan layar...';
    }

    try {
      let st = await api<VncStatusResponse>('/api/vnc/start', {
        method: 'POST',
        signal: ac.signal,
      });
      if (!isActive || myEpoch !== connectEpoch) {
        if (myEpoch === connectEpoch) connecting = false;
        return;
      }
      if (st.quality !== streamQuality) {
        st = await api<VncStatusResponse>('/api/vnc/mode', {
          method: 'POST',
          body: JSON.stringify({ quality: streamQuality }),
          signal: ac.signal,
        });
      }
      if (!isActive || myEpoch !== connectEpoch) {
        if (myEpoch === connectEpoch) connecting = false;
        return;
      }
      displayMode = st.mode;
      displayPreset = st.preset;
      streamQuality = st.quality;
      serverGpuActive = st.gpu_active;
      serverMaxFps = st.max_fps;
      opts.onWorkspaceChange(activeWs, displayMode === 'dual', laptopWsId);
      renderDisplayMenuFn?.();
    } catch (e) {
      if (ac.signal.aborted || myEpoch !== connectEpoch) {
        if (myEpoch === connectEpoch) connecting = false;
        return;
      }
      connecting = false;
      opts.onConnectionChange?.(false);
      if (overlayTextEl) overlayTextEl.textContent = (e as Error).message;
      scheduleReconnect();
      return;
    } finally {
      if (connectAbort === ac) connectAbort = null;
    }

    if (!isActive || myEpoch !== connectEpoch || switchingMode) {
      if (myEpoch === connectEpoch) connecting = false;
      return;
    }

    hostEl.innerHTML = '';
    try {
      const prof = STREAM_PROFILES[streamQuality];
      const client = new RFB(hostEl, wsUrl('/ws/vnc'), {
        wsProtocols: ['binary'],
      }) as InternalRfb;
      client.scaleViewport = true;
      client.resizeSession = false;
      client.showDotCursor = true;
      client.qualityLevel = prof.rfbQuality;
      client.compressionLevel = prof.rfbCompression;

      h264Handle?.destroy();
      h264Handle = installSafeH264(client, {
        onFirstH264Frame: () => {
          renderDisplayMenuFn?.();
        },
        onFatalFault: () => {
          if (streamQuality !== 'compat' && isActive) {
            showToast('H.264 bermasalah, beralih ke JPEG...');
            void setStreamQuality('compat', false);
          }
        },
      });

      client.addEventListener('connect', () => {
        if (rfb !== client) return;
        connecting = false;
        reconnectAttempt = 0;
        clearReconnectTimer();
        overlayEl?.classList.add('hidden');
        opts.onConnectionChange?.(true);
        if (client._fbWidth && client._fbHeight) {
          fbW = client._fbWidth;
          fbH = client._fbHeight;
          cursorX = fbW / 2;
          cursorY = fbH / 2;
        }
        clearRefreshTimers();
        refreshTimers.push(
          window.setTimeout(() => requestFullRefresh(), 260),
          window.setTimeout(() => requestFullRefresh(), 820),
        );
        renderDisplayMenuFn?.();
      });

      client.addEventListener('disconnect', () => {
        if (rfb !== client) return;
        clearRefreshTimers();
        connecting = false;
        h264Handle?.destroy();
        h264Handle = null;
        rfb = null;
        opts.onConnectionChange?.(false);
        if (!switchingMode && isActive) {
          scheduleReconnect();
        }
      });

      rfb = client;
    } catch (e) {
      if (myEpoch === connectEpoch) {
        connecting = false;
        destroyRfb();
        if (overlayTextEl) overlayTextEl.textContent = (e as Error).message;
        scheduleReconnect();
      }
    }
  }

  async function setDisplayMode(nextMode: DisplayMode, nextPreset?: DisplayPreset): Promise<void> {
    if (switchingMode) return;
    if (
      nextMode === displayMode &&
      (nextMode === 'mirror' || !nextPreset || nextPreset === displayPreset) &&
      rfb
    ) {
      displayMenuBackdropEl?.classList.add('hidden');
      return;
    }
    switchingMode = true;
    connectEpoch += 1;
    abortConnectFetch();
    reconnectAttempt = 0;
    clearReconnectTimer();
    displayMenuBackdropEl?.classList.add('hidden');
    overlayEl?.classList.remove('hidden');
    if (overlayTextEl) {
      overlayTextEl.textContent =
        nextMode === 'dual' ? 'Menyiapkan layar terpisah...' : 'Mengembalikan semua layar ke Laptop...';
    }

    destroyRfb();
    connecting = false;

    try {
      const st = await api<VncStatusResponse>('/api/vnc/mode', {
        method: 'POST',
        body: JSON.stringify({ mode: nextMode, preset: nextPreset, quality: streamQuality }),
      });
      displayMode = st.mode;
      displayPreset = st.preset;
      streamQuality = st.quality;
      serverGpuActive = st.gpu_active;
      serverMaxFps = st.max_fps;
      resetZoom();
      await refreshWorkspaces();
      switchingMode = false;
      if (isActive && document.visibilityState !== 'hidden') {
        await connect();
      }
      showToast(
        st.mode === 'dual'
          ? `Dual aktif (${st.width}×${st.height}) · Laptop WS ${laptopWsId ?? '?'}`
          : '1 Layar (Mirror) — semua workspace kembali ke Laptop',
      );
    } catch (e) {
      switchingMode = false;
      showToast((e as Error).message);
      if (isActive && document.visibilityState !== 'hidden') {
        await connect();
      }
    }
  }

  async function setStreamQuality(nextQuality: StreamQuality, persist = true): Promise<void> {
    if (switchingMode) return;
    const prevQuality = streamQuality;
    const prevProf = STREAM_PROFILES[prevQuality];
    const nextProf = STREAM_PROFILES[nextQuality];
    streamQuality = nextQuality;

    const persistQuality = (q: StreamQuality) => {
      if (!persist) return;
      try {
        localStorage.setItem(QUALITY_STORAGE_KEY, q);
      } catch {
        // ignore storage errors
      }
    };

    const needsRestart = prevProf.gpu !== nextProf.gpu || prevProf.fps !== nextProf.fps || !rfb;
    displayMenuBackdropEl?.classList.add('hidden');

    if (!needsRestart && rfb) {
      try {
        const st = await api<VncStatusResponse>('/api/vnc/mode', {
          method: 'POST',
          body: JSON.stringify({ quality: nextQuality }),
        });
        serverGpuActive = st.gpu_active;
        serverMaxFps = st.max_fps;
        rfb.qualityLevel = nextProf.rfbQuality;
        rfb.compressionLevel = nextProf.rfbCompression;
        persistQuality(nextQuality);
        renderDisplayMenuFn?.();
        showToast(`Stream: ${nextProf.label} (${st.gpu_active ? 'H.264' : 'JPEG'} · ${st.max_fps}fps)`);
      } catch (e) {
        streamQuality = prevQuality;
        renderDisplayMenuFn?.();
        showToast((e as Error).message);
      }
      return;
    }

    switchingMode = true;
    connectEpoch += 1;
    abortConnectFetch();
    overlayEl?.classList.remove('hidden');
    if (overlayTextEl) overlayTextEl.textContent = `Mengatur stream ${nextProf.label}...`;
    destroyRfb();
    connecting = false;

    try {
      const st = await api<VncStatusResponse>('/api/vnc/mode', {
        method: 'POST',
        body: JSON.stringify({ quality: nextQuality }),
      });
      serverGpuActive = st.gpu_active;
      serverMaxFps = st.max_fps;
      persistQuality(nextQuality);
      switchingMode = false;
      if (isActive && document.visibilityState !== 'hidden') {
        await connect();
      }
      showToast(`Stream: ${nextProf.label} (${st.gpu_active ? 'GPU H.264' : 'JPEG'} · ${st.max_fps}fps)`);
    } catch (e) {
      streamQuality = prevQuality;
      switchingMode = false;
      renderDisplayMenuFn?.();
      showToast((e as Error).message);
      if (isActive && document.visibilityState !== 'hidden') {
        await connect();
      }
    }
  }

  function sendVncKey(keysym: number, code: string, fallbackKey: string): void {
    const client = rfb;
    if (client) {
      client.sendKey(keysym, code, true);
      window.setTimeout(() => {
        if (rfb === client) {
          client.sendKey(keysym, code, false);
        }
      }, 35);
    } else {
      void dispatchHypr('send_key', fallbackKey);
    }
  }

  let pendingEnterTimer: number | undefined;

  function syncMicButton(active: boolean): void {
    micBtnEl?.classList.toggle('recording', active);
    if (micBtnEl) micBtnEl.innerHTML = active ? STOP_SVG : MIC_SVG;
    opts.onMicChange?.(active);
  }

  function fireEnterNow(): void {
    if (displayMode === 'dual') {
      void dispatchHypr('send_key', 'Return');
    } else {
      sendVncKey(0xff0d, 'Enter', 'Return');
    }
    showToast('Enter ↵');
  }

  function sendEnterWithMicStop(): void {
    if (virtualMic.isActive()) {
      virtualMic.stop();
      syncMicButton(false);
      showToast('Stop mic → Enter ↵');
      window.clearTimeout(pendingEnterTimer);
      pendingEnterTimer = window.setTimeout(() => {
        pendingEnterTimer = undefined;
        fireEnterNow();
      }, 700);
      return;
    }
    if (pendingEnterTimer !== undefined) {
      window.clearTimeout(pendingEnterTimer);
      pendingEnterTimer = undefined;
    }
    fireEnterNow();
  }

  async function sendTextToScreen(sendBtn?: HTMLButtonElement): Promise<void> {
    if (!typeInputEl) return;
    const text = typeInputEl.value.trim();

    if (!text) {
      sendEnterWithMicStop();
      return;
    }

    if (sendBtn) sendBtn.disabled = true;
    try {
      const res = await dispatchHypr('type_text', text);
      if (!res) return;
      typeInputEl.value = '';
      if (sendBtn) sendBtn.textContent = '↵';
      typeInputEl.blur();
      window.setTimeout(() => {
        if (displayMode === 'dual') {
          void dispatchHypr('send_key', 'Return');
        } else {
          sendVncKey(0xff0d, 'Enter', 'Return');
        }
      }, 160);
      showToast('Terkirim ↵');
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  function mount(container: HTMLElement): void {
    container.innerHTML = '';

    const stage = document.createElement('div');
    stage.className = 'vnc-stage';

    hostEl = document.createElement('div');
    hostEl.className = `vnc-canvas-host${fitMode === 'fill' ? ' fill-mode' : ''}`;
    stage.appendChild(hostEl);

    scroller = createSmoothScroller({
      emitTick: emitWheelTick,
      mapDelta,
    });

    // Pro Trackpad + Pinch-Zoom touch layer over live VNC stream
    touchLayerEl = document.createElement('div');
    touchLayerEl.className = 'touch-layer';
    attachTrackpadGestures(touchLayerEl);
    stage.appendChild(touchLayerEl);

    camHud = createCameraHud({
      mapDelta,
      onZoomStep: (delta) => stepZoom(delta),
      onZoomReset: () => resetZoom(),
      onSnapSide: (side) => snapSide(side),
      onTogglePanMode: () => setPanMode(!panMode, true),
      onAnalogPan: (vx, vy) => analogPan(vx, vy),
      onCloseHud: () => {
        if (panMode) setPanMode(false);
      },
    });
    stage.append(scroller.railEl, camHud.topEl, camHud.stickEl);

    overlayEl = document.createElement('div');
    overlayEl.className = 'vnc-overlay';

    overlayTextEl = document.createElement('div');
    overlayTextEl.style.color = 'var(--text-muted)';
    overlayTextEl.style.fontSize = '13px';
    overlayTextEl.textContent = 'Layar laptop';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn primary';
    retryBtn.textContent = 'Hubungkan Layar';
    retryBtn.addEventListener('click', () => {
      reconnectAttempt = 0;
      void connect();
    });

    overlayEl.append(overlayTextEl, retryBtn);
    stage.appendChild(overlayEl);
    container.appendChild(stage);

    // Collapsible Hyprland shortcut drawer (hidden by default)
    const scBar = document.createElement('div');
    scBar.className = 'quick-keys hidden';

    // Collapsible Super+Shift+N move-window picker (hidden by default)
    const moveBar = document.createElement('div');
    moveBar.className = 'quick-keys move-keys hidden';

    const renderMoveBar = () => {
      moveBar.innerHTML = '';

      const tag = document.createElement('span');
      tag.className = 'qkey-label';
      tag.textContent = 'Sup+⇧';
      moveBar.appendChild(tag);

      const moveBtn = (
        label: string,
        action: string,
        arg?: string,
        toastMsg?: string,
        extraClass = '',
      ) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `qkey${extraClass ? ` ${extraClass}` : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          moveBar.classList.add('hidden');
          void dispatchHypr(action, arg).then((res) => {
            if (res) showToast(toastMsg || label);
          });
        });
        moveBar.appendChild(b);
      };

      moveBtn('‹', 'move_ws_prev', undefined, 'Pindah jendela → kiri', 'num');
      for (let n = 1; n <= 10; n += 1) {
        moveBtn(
          String(n),
          'move_ws_goto',
          String(n),
          `Sup+⇧+${n} → Layar ${n}`,
          n === activeWs ? 'num active' : 'num',
        );
      }
      moveBtn('+', 'move_ws_empty', undefined, 'Pindah jendela → layar baru', 'num');
      moveBtn('›', 'move_ws_next', undefined, 'Pindah jendela → kanan', 'num');

      const closeMove = document.createElement('button');
      closeMove.type = 'button';
      closeMove.className = 'qkey num';
      closeMove.textContent = '×';
      closeMove.setAttribute('aria-label', 'Tutup pemindah workspace');
      closeMove.addEventListener('click', () => {
        moveBar.classList.add('hidden');
        scBar.classList.remove('hidden');
      });
      moveBar.appendChild(closeMove);
    };

    const scItems: Array<{
      label: string;
      action?: string;
      keysym?: number;
      code?: string;
      fallback?: string;
      repeat?: boolean;
      danger?: boolean;
      openMove?: boolean;
    }> = [
      { label: '⌫', keysym: 0xff08, code: 'Backspace', fallback: 'BackSpace', repeat: true },
      { label: 'Alt+⌫', action: 'send_key', fallback: 'alt_backspace', repeat: true },
      { label: 'Clr', action: 'send_key', fallback: 'clear_prompt', danger: true },
      { label: '←', keysym: 0xff51, code: 'ArrowLeft', fallback: 'Left', repeat: true },
      { label: '↑', keysym: 0xff52, code: 'ArrowUp', fallback: 'Up', repeat: true },
      { label: '↓', keysym: 0xff54, code: 'ArrowDown', fallback: 'Down', repeat: true },
      { label: '→', keysym: 0xff53, code: 'ArrowRight', fallback: 'Right', repeat: true },
      { label: '^Z', action: 'send_key', fallback: 'ctrl_z' },
      { label: '^⇧Z', action: 'send_key', fallback: 'ctrl_shift_z' },
      { label: 'Sup+Q', action: 'close_window', danger: true },
      { label: '^W', action: 'send_key', fallback: 'ctrl_w', danger: true },
      { label: '^T', action: 'send_key', fallback: 'ctrl_t' },
      { label: 'Sup+⇧', openMove: true },
      { label: 'Sup+T', action: 'open_terminal' },
      { label: 'Sup+A', action: 'app_launcher' },
      { label: 'Ctrl+Alt', action: 'agy_voice' },
      { label: 'ESC', keysym: 0xff1b, code: 'Escape', fallback: 'Escape' },
      { label: '^C', action: 'send_key', fallback: 'ctrl_c', danger: true },
      { label: 'Sup+F', action: 'fullscreen' },
      { label: 'Alt+Tab', action: 'cycle_window' },
      { label: '🔉', action: 'vol_down', repeat: true },
      { label: '🔊', action: 'vol_up', repeat: true },
      { label: '🔇', action: 'vol_mute' },
      { label: '⏯', action: 'media_play_pause' },
    ];
    for (const item of scItems) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `qkey${item.danger ? ' danger' : ''}`;
      b.textContent = item.label;

      const fire = (silent = false) => {
        if (item.openMove) {
          renderMoveBar();
          scBar.classList.add('hidden');
          moveBar.classList.remove('hidden');
          return;
        }
        if (item.keysym && item.code) {
          sendVncKey(item.keysym, item.code, item.fallback || item.code);
          if (!silent) showToast(item.label);
        } else if (item.action === 'send_key') {
          void dispatchHypr('send_key', item.fallback).then((res) => {
            if (res && !silent) showToast(item.label);
          });
        } else if (item.action) {
          void dispatchHypr(item.action).then((res) => {
            if (res && !silent) showToast(item.label);
          });
        }
      };

      if (item.repeat) {
        let delayTimer: number | undefined;
        let repTimer: number | undefined;
        let touchActive = false;
        let moved = false;
        let repeated = false;
        let startX = 0;
        let startY = 0;
        let lastTouchTs = 0;
        let mouseHeld = false;

        const clearTimers = () => {
          window.clearTimeout(delayTimer);
          window.clearInterval(repTimer);
          delayTimer = undefined;
          repTimer = undefined;
          touchActive = false;
          mouseHeld = false;
        };
        repeatStoppers.add(clearTimers);

        b.addEventListener(
          'touchstart',
          (e) => {
            const t = e.touches[0];
            if (!t) return;
            lastTouchTs = Date.now();
            touchActive = true;
            moved = false;
            repeated = false;
            startX = t.clientX;
            startY = t.clientY;
            window.clearTimeout(delayTimer);
            window.clearInterval(repTimer);
            delayTimer = window.setTimeout(() => {
              if (!touchActive || moved) return;
              repeated = true;
              fire(true);
              repTimer = window.setInterval(() => fire(true), 85);
            }, 300);
          },
          { passive: true },
        );
        b.addEventListener(
          'touchmove',
          (e) => {
            if (!touchActive) return;
            const t = e.touches[0];
            if (!t) return;
            if (Math.hypot(t.clientX - startX, t.clientY - startY) > 10) {
              moved = true;
              clearTimers();
            }
          },
          { passive: true },
        );
        b.addEventListener('touchend', () => {
          lastTouchTs = Date.now();
          const shouldFire = touchActive && !moved && !repeated;
          clearTimers();
          if (shouldFire) {
            fire(true);
          }
        });
        b.addEventListener('touchcancel', () => {
          lastTouchTs = Date.now();
          clearTimers();
        });

        b.addEventListener('mousedown', (e) => {
          if (Date.now() - lastTouchTs < 500) return;
          e.preventDefault();
          if (mouseHeld) return;
          mouseHeld = true;
          fire(true);
          delayTimer = window.setTimeout(() => {
            if (!mouseHeld) return;
            repTimer = window.setInterval(() => fire(true), 85);
          }, 300);
        });
        b.addEventListener('mouseup', clearTimers);
        b.addEventListener('mouseleave', clearTimers);
      } else {
        b.addEventListener('click', () => fire(false));
      }

      scBar.appendChild(b);
    }
    const closeSc = document.createElement('button');
    closeSc.type = 'button';
    closeSc.className = 'qkey';
    closeSc.textContent = '×';
    closeSc.setAttribute('aria-label', 'Tutup shortcut');
    closeSc.addEventListener('click', () => scBar.classList.add('hidden'));
    scBar.appendChild(closeSc);
    container.append(scBar, moveBar);

    // Compact Workspace + 1-thumb Scroll row: [▲] [▼]  [‹ 2 3 + ›]  [⌨] [⌘]
    const wsRow = document.createElement('div');
    wsRow.className = 'screen-ws-row';

    const scrollUpBtn = document.createElement('button');
    scrollUpBtn.type = 'button';
    scrollUpBtn.className = 'btn sm';
    scrollUpBtn.textContent = '▲';
    scrollUpBtn.title = 'Tap / tahan untuk scroll atas';
    scrollUpBtn.setAttribute('aria-label', 'Scroll atas');
    scroller.bindHoldButton(scrollUpBtn, true);

    const scrollDownBtn = document.createElement('button');
    scrollDownBtn.type = 'button';
    scrollDownBtn.className = 'btn sm';
    scrollDownBtn.textContent = '▼';
    scrollDownBtn.title = 'Tap / tahan untuk scroll bawah';
    scrollDownBtn.setAttribute('aria-label', 'Scroll bawah');
    scroller.bindHoldButton(scrollDownBtn, false);

    wsStripEl = document.createElement('div');
    wsStripEl.className = 'ws-strip';

    const kbdToggleBtn = document.createElement('button');
    kbdToggleBtn.type = 'button';
    kbdToggleBtn.className = 'btn sm';
    kbdToggleBtn.innerHTML = KBD_SVG;
    kbdToggleBtn.title = 'Keyboard full laptop';
    kbdToggleBtn.setAttribute('aria-label', 'Keyboard full laptop');

    const scToggleBtn = document.createElement('button');
    scToggleBtn.type = 'button';
    scToggleBtn.className = 'btn sm';
    scToggleBtn.textContent = '⌘';
    scToggleBtn.title = 'Shortcut Hyprland';
    scToggleBtn.setAttribute('aria-label', 'Shortcut Hyprland');

    wsRow.append(scrollUpBtn, scrollDownBtn, wsStripEl, kbdToggleBtn, scToggleBtn);
    container.appendChild(wsRow);

    // Main Prompt + PipeWire agy Virtual Mic bar: [🎙 agy] [Ketik ke layar...] [↵ / Send]
    const dock = document.createElement('div');
    dock.className = 'prompt-bar';

    const toggleMic = () => {
      void virtualMic.toggle((active) => {
        micBtnEl?.classList.toggle('recording', active);
        if (micBtnEl) micBtnEl.innerHTML = active ? STOP_SVG : MIC_SVG;
        opts.onMicChange?.(active);
      });
    };
    toggleMicFn = toggleMic;

    micBtnEl = document.createElement('button');
    micBtnEl.type = 'button';
    micBtnEl.className = 'btn mic-btn';
    micBtnEl.innerHTML = MIC_SVG;
    micBtnEl.title = 'Mic HP langsung ke agy (Ctrl+Alt / F5)';
    micBtnEl.setAttribute('aria-label', 'agy Virtual Mic');
    micBtnEl.addEventListener('click', toggleMic);

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'btn primary';
    sendBtn.textContent = '↵';
    sendBtn.title = 'Tekan Enter / Kirim teks';
    sendBtn.setAttribute('aria-label', 'Kirim teks atau Enter');

    typeInputEl = document.createElement('input');
    typeInputEl.type = 'text';
    typeInputEl.className = 'prompt-input';
    typeInputEl.placeholder = 'Ketik ke layar / tekan mic...';
    typeInputEl.setAttribute('aria-label', 'Ketik teks ke layar laptop');
    typeInputEl.addEventListener('input', () => {
      sendBtn.textContent = typeInputEl?.value.trim() ? 'Send' : '↵';
    });
    typeInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void sendTextToScreen(sendBtn);
      }
    });

    sendBtn.addEventListener('click', () => void sendTextToScreen(sendBtn));

    dock.append(micBtnEl, typeInputEl, sendBtn);
    container.appendChild(dock);

    const closeLaptopKbd = () => {
      laptopKbd?.hide();
      dock.classList.remove('hidden');
      kbdToggleBtn.classList.remove('active-lock');
    };
    closeLaptopKbdFn = closeLaptopKbd;

    laptopKbd = createLaptopKeyboard({
      sendRawKey: (keysym, code, down) => {
        if (rfb) {
          rfb.sendKey(keysym, code, down);
        }
      },
      onSystemAction: (action) => {
        void dispatchHypr(action, undefined, true);
      },
      onClose: closeLaptopKbd,
    });
    container.appendChild(laptopKbd.element);

    kbdToggleBtn.addEventListener('click', () => {
      if (!laptopKbd) return;
      if (laptopKbd.isVisible()) {
        closeLaptopKbd();
      } else {
        typeInputEl?.blur();
        camHud?.close();
        scBar.classList.add('hidden');
        moveBar.classList.add('hidden');
        dock.classList.add('hidden');
        laptopKbd.show();
        kbdToggleBtn.classList.add('active-lock');
      }
    });

    scToggleBtn.addEventListener('click', () => {
      if (laptopKbd?.isVisible()) {
        closeLaptopKbd();
      }
      if (!moveBar.classList.contains('hidden')) {
        moveBar.classList.add('hidden');
        scBar.classList.add('hidden');
      } else {
        scBar.classList.toggle('hidden');
      }
    });

    // Display Mode Popover (Mirror vs Dual independent virtual screen + resolution presets)
    displayMenuBackdropEl = document.createElement('div');
    displayMenuBackdropEl.className = 'popover-backdrop hidden';
    displayMenuBackdropEl.addEventListener('click', (e) => {
      if (e.target === displayMenuBackdropEl) {
        displayMenuBackdropEl?.classList.add('hidden');
      }
    });

    const menuEl = document.createElement('div');
    menuEl.className = 'popover-menu';
    menuEl.setAttribute('role', 'dialog');
    menuEl.setAttribute('aria-label', 'Pengaturan Layar');
    displayMenuBackdropEl.appendChild(menuEl);
    container.appendChild(displayMenuBackdropEl);

    const renderDisplayMenu = () => {
      menuEl.innerHTML = '';

      if (displayMode === 'dual') {
        const slotLabel = document.createElement('div');
        slotLabel.className = 'popover-label';
        slotLabel.textContent = 'Posisi Layar Sekarang';

        const mapBox = document.createElement('div');
        mapBox.className = 'dual-map';

        const mkSlot = (tag: string, wsNum: string, titleText: string) => {
          const row = document.createElement('div');
          row.className = 'dual-slot';
          const tagEl = document.createElement('span');
          tagEl.className = 'dual-slot-tag';
          tagEl.textContent = tag;
          const valEl = document.createElement('span');
          valEl.className = 'dual-slot-val';
          valEl.textContent = `WS ${wsNum} · ${titleText || 'Kosong'}`;
          row.append(tagEl, valEl);
          return row;
        };

        mapBox.append(
          mkSlot('LAPTOP', String(laptopWsId ?? '?'), laptopWsTitle),
          mkSlot('HP', String(activeWs), phoneWsTitle),
        );
        menuEl.append(slotLabel, mapBox);
      }

      const modeLabel = document.createElement('div');
      modeLabel.className = 'popover-label';
      modeLabel.textContent = 'Mode Layar';

      const modeList = document.createElement('div');
      modeList.className = 'popover-list';

      const mirrorBtn = document.createElement('button');
      mirrorBtn.type = 'button';
      mirrorBtn.className = `popover-item${displayMode === 'mirror' ? ' active' : ''}`;
      mirrorBtn.textContent =
        displayMode === 'mirror' ? '✓ Mirror · 1 Layar Sama' : 'Mirror · Kembalikan ke 1 Layar';
      mirrorBtn.addEventListener('click', () => void setDisplayMode('mirror'));

      const dualBtn = document.createElement('button');
      dualBtn.type = 'button';
      dualBtn.className = `popover-item${displayMode === 'dual' ? ' active' : ''}`;
      dualBtn.textContent =
        displayMode === 'dual' ? '✓ Dual · Layar Terpisah' : 'Dual · Layar Terpisah';
      dualBtn.title = 'HP dan Laptop menampilkan workspace berbeda';
      dualBtn.addEventListener('click', () => void setDisplayMode('dual', displayPreset));

      modeList.append(mirrorBtn, dualBtn);
      menuEl.append(modeLabel, modeList);

      const modeHint = document.createElement('div');
      modeHint.className = 'popover-sub';
      modeHint.textContent =
        displayMode === 'dual'
          ? 'Pindah WS di HP tidak mengganggu layar Laptop.'
          : 'Dual membuat layar HP punya workspace sendiri.';
      menuEl.appendChild(modeHint);

      if (displayMode === 'dual') {
        const actLabel = document.createElement('div');
        actLabel.className = 'popover-label';
        actLabel.textContent = 'Atur Window';

        const actList = document.createElement('div');
        actList.className = 'popover-list';

        const mkAct = (label: string, action: string, extraClass = '') => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `popover-item${extraClass ? ` ${extraClass}` : ''}`;
          b.textContent = label;
          b.addEventListener('click', () => {
            displayMenuBackdropEl?.classList.add('hidden');
            void dispatchHypr(action, undefined, true);
          });
          return b;
        };

        const exitBtn = document.createElement('button');
        exitBtn.type = 'button';
        exitBtn.className = 'popover-item warn-exit';
        exitBtn.textContent = 'Pulihkan Semua ke Laptop (Mirror)';
        exitBtn.addEventListener('click', () => void setDisplayMode('mirror'));

        actList.append(
          mkAct('⇄ Tukar Isi Laptop ↔ HP', 'swap_screens'),
          mkAct('Kirim Window HP → Laptop', 'push_to_laptop'),
          mkAct('Tarik Window Laptop → HP', 'pull_from_laptop'),
          exitBtn,
        );
        menuEl.append(actLabel, actList);
      }

      const presetLabel = document.createElement('div');
      presetLabel.className = 'popover-label';
      presetLabel.textContent = 'Resolusi Layar HP (Dual)';

      const presetRow = document.createElement('div');
      presetRow.className = 'popover-presets';

      const presets: Array<{ id: DisplayPreset; label: string; title: string }> = [
        { id: 'hd', label: 'HD 720p', title: '1280×720 Landscape' },
        { id: 'laptop', label: 'Laptop', title: 'Sama rasio laptop (1366×768)' },
        { id: 'portrait', label: 'Portrait', title: '540×960 layar HP berdiri' },
      ];
      for (const p of presets) {
        const pb = document.createElement('button');
        pb.type = 'button';
        pb.className = `popover-item${displayMode === 'dual' && displayPreset === p.id ? ' active' : ''}`;
        pb.textContent = p.label;
        pb.title = p.title;
        pb.addEventListener('click', () => void setDisplayMode('dual', p.id));
        presetRow.appendChild(pb);
      }
      menuEl.append(presetLabel, presetRow);

      const qualLabel = document.createElement('div');
      qualLabel.className = 'popover-label';
      qualLabel.textContent = 'Kualitas Stream';

      const qualRow = document.createElement('div');
      qualRow.className = 'popover-presets cols-4';

      const qualities: StreamQuality[] = ['eco', 'smooth', 'sharp', 'compat'];
      for (const q of qualities) {
        const info = STREAM_PROFILES[q];
        const qb = document.createElement('button');
        qb.type = 'button';
        qb.className = `popover-item${streamQuality === q ? ' active' : ''}`;
        qb.textContent = info.label;
        qb.title = info.title;
        qb.addEventListener('click', () => void setStreamQuality(q));
        qualRow.appendChild(qb);
      }
      menuEl.append(qualLabel, qualRow);

      if (opts.onToggleAutoCinema && opts.isAutoCinema) {
        const autoBtn = document.createElement('button');
        autoBtn.type = 'button';
        const isOn = opts.isAutoCinema();
        autoBtn.className = `popover-item${isOn ? ' active' : ''}`;
        autoBtn.textContent = isOn
          ? '✓ Auto Fullscreen saat Landscape'
          : 'Auto Fullscreen saat Landscape: Mati';
        autoBtn.addEventListener('click', () => {
          opts.onToggleAutoCinema?.();
          renderDisplayMenu();
        });
        menuEl.appendChild(autoBtn);
      }

      const stats = h264Handle?.getStats();
      const codecText = stats?.h264Active
        ? `H.264 GPU · ${serverMaxFps}fps`
        : serverGpuActive
          ? `GPU Ready · ${serverMaxFps}fps`
          : displayMode === 'dual'
            ? `Dual JPEG · ${serverMaxFps}fps (Anti-Blank)`
            : `Tight JPEG · ${serverMaxFps}fps`;

      const meta = document.createElement('div');
      meta.className = 'popover-meta';
      meta.textContent = codecText;
      menuEl.appendChild(meta);
    };
    renderDisplayMenuFn = renderDisplayMenu;

    renderDisplayMenu();
    renderWorkspaces();

    const onHiddenTeardown = () => {
      stopAllRepeats();
      virtualMic.stop();
      laptopKbd?.resetModifiers();
      resetTrackpadFn?.();
      abortConnectFetch();
      clearReconnectTimer();
      destroyRfb();
      connecting = false;
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (isActive || rfb || connecting) {
          onHiddenTeardown();
        }
        return;
      }
      if (isActive && !switchingMode && !rfb && !connecting) {
        reconnectAttempt = 0;
        void refreshWorkspaces();
        void connect();
      }
    };
    const onResume = () => {
      if (document.visibilityState === 'hidden') return;
      if (isActive && !switchingMode && !rfb && !connecting) {
        reconnectAttempt = 0;
        void refreshWorkspaces();
        void connect();
      }
    };
    const onBlur = () => {
      stopAllRepeats();
      laptopKbd?.resetModifiers();
      resetTrackpadFn?.();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onHiddenTeardown);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pageshow', onResume);
    window.addEventListener('online', onResume);
  }

  return {
    mount,
    onActivate() {
      isActive = true;
      void refreshWorkspaces();
      void connect();
    },
    onDeactivate() {
      isActive = false;
      disconnect();
    },
    openDisplayMenu() {
      if (!displayMenuBackdropEl) return;
      const willOpen = displayMenuBackdropEl.classList.contains('hidden');
      if (willOpen) dismissToast();
      renderDisplayMenuFn?.();
      displayMenuBackdropEl.classList.toggle('hidden');
      if (willOpen) {
        void refreshWorkspaces();
      }
    },
    refreshWorkspaces,
    getFitMode() {
      return fitMode;
    },
    toggleFitMode() {
      fitMode = fitMode === 'fill' ? 'fit' : 'fill';
      try {
        localStorage.setItem('kuroko_screen_fit', fitMode);
      } catch {
        // ignore storage errors
      }
      hostEl?.classList.toggle('fill-mode', fitMode === 'fill');
      return fitMode;
    },
    onCinemaChange(active) {
      if (active) {
        displayMenuBackdropEl?.classList.add('hidden');
        camHud?.close();
        closeLaptopKbdFn?.();
      }
    },
    toggleMediaPlayPause() {
      void dispatchHypr('media_play_pause');
    },
    toggleMic() {
      toggleMicFn?.();
    },
    isMicRecording() {
      return virtualMic.isActive();
    },
    sendEnter() {
      sendEnterWithMicStop();
    },
    updateWorkspaces(activeId, list, dualActive, nextLaptopWs, nextLaptopTitle, nextPhoneTitle) {
      applyHyprState(activeId, list, dualActive, nextLaptopWs, nextLaptopTitle, nextPhoneTitle);
    },
  };
}
