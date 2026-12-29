import { api, dismissToast, showToast, wsUrl } from './api';
import { AudioCodecMode, AudioOutputMode, AudioOutState, createAudioOutController } from './audio_out';
import { CODE_TO_EVDEV, createLaptopKeyboard, LaptopKeyboardController } from './laptop_kbd';
import { createVirtualMicStreamer } from './mic_stream';
import { MIC_SVG, STOP_SVG } from './voice';

const KBD_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8"/></svg>';

const MEDIA_SVG =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="6" x2="20" y2="6"/><circle cx="9" cy="6" r="2" fill="currentColor"/><line x1="4" y1="12" x2="20" y2="12"/><circle cx="15" cy="12" r="2" fill="currentColor"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="11" cy="18" r="2" fill="currentColor"/></svg>';

const HEADPHONES_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>';

const SETTINGS_KEY = 'kuroko_remote_settings';

type RemoteSubMode = 'touchpad' | 'keyboard' | 'media';
type FourFingerMode = 'move' | 'media_ws';

interface RemoteSettings {
  sensitivity: number;
  naturalScroll: boolean;
  fourFingerMode: FourFingerMode;
  hideMediaBar: boolean;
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

interface RemoteStatusResponse {
  media_title: string;
  media_artist: string;
  media_status: string;
  volume: number;
  muted: boolean;
  brightness: number | null;
  active_ws: number;
  active_title: string;
}

export interface RemoteController {
  mount(container: HTMLElement): void;
  onActivate(): void;
  onDeactivate(): void;
  openSettingsMenu(): void;
  refreshState(): Promise<void>;
  toggleMic(): void;
  isMicRecording(): boolean;
  sendEnter(): void;
  updateWorkspaces(activeId: number, workspaces: WorkspaceItem[]): void;
}

const WIRE_MOD_SHIFT = 1 << 0;
const WIRE_MOD_CTRL = 1 << 1;
const WIRE_MOD_ALT = 1 << 2;
const WIRE_MOD_SUPER = 1 << 3;
const WIRE_MOD_CAPS = 1 << 4;

function clampI16(v: number): number {
  const n = Math.round(v);
  return Math.max(-32767, Math.min(32767, n));
}

function loadSettings(): RemoteSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<RemoteSettings>;
      return {
        sensitivity: typeof p.sensitivity === 'number' ? p.sensitivity : 1.0,
        naturalScroll: Boolean(p.naturalScroll),
        fourFingerMode: p.fourFingerMode === 'media_ws' ? 'media_ws' : 'move',
        hideMediaBar: Boolean(p.hideMediaBar),
      };
    }
  } catch {
    // ignore storage errors
  }
  return {
    sensitivity: 1.0,
    naturalScroll: false,
    fourFingerMode: 'move',
    hideMediaBar: false,
  };
}

function saveSettings(s: RemoteSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // ignore storage errors
  }
}

export function createRemotePanel(opts: {
  onStatusChange: (connected: boolean) => void;
  onMicChange?: (active: boolean) => void;
  onWorkspaceChange: (
    activeId: number,
    workspaces: WorkspaceItem[],
    dualActive?: boolean,
    laptopWsId?: number | null,
    laptopWsTitle?: string,
    phoneWsTitle?: string,
  ) => void;
  onToggleLandscape: () => void;
}): RemoteController {
  let settings = loadSettings();
  let subMode: RemoteSubMode = 'touchpad';
  let active = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: number | undefined;
  let reconnectAttempt = 0;
  let statusPollTimer: number | undefined;
  let pillTimer: number | undefined;
  let wireMods = 0;
  let volDragging = false;
  let brightDragging = false;
  let scBarEl: HTMLElement | null = null;
  let moveBarEl: HTMLElement | null = null;
  let wsRowEl: HTMLElement | null = null;
  let resetGestureFn: (() => void) | null = null;
  const holdStoppers = new Set<() => void>();
  const RECONNECT_DELAYS_MS = [800, 1500, 3000, 5000];

  function stopAllHolds(): void {
    holdStoppers.forEach((fn) => fn());
  }

  let activeWs = 1;
  let workspaces: WorkspaceItem[] = [];
  let remoteStatus: RemoteStatusResponse = {
    media_title: '',
    media_artist: '',
    media_status: 'Stopped',
    volume: 50,
    muted: false,
    brightness: 70,
    active_ws: 1,
    active_title: '',
  };

  // DOM refs
  let stripEl: HTMLElement | null = null;
  let stripTitleEl: HTMLButtonElement | null = null;
  let stripPlayBtn: HTMLButtonElement | null = null;
  let padWrapEl: HTMLElement | null = null;
  let padPillEl: HTMLElement | null = null;
  let padConnEl: HTMLElement | null = null;
  let kbdWrapEl: HTMLElement | null = null;
  let mediaPanelEl: HTMLElement | null = null;
  let mediaTitleEl: HTMLElement | null = null;
  let mediaSubEl: HTMLElement | null = null;
  let mediaPlayBtn: HTMLButtonElement | null = null;
  let volSliderEl: HTMLInputElement | null = null;
  let volLabelEl: HTMLElement | null = null;
  let volMuteBtn: HTMLButtonElement | null = null;
  let brightRowEl: HTMLElement | null = null;
  let brightSliderEl: HTMLInputElement | null = null;
  let brightLabelEl: HTMLElement | null = null;
  let wsStripEl: HTMLElement | null = null;
  let dockEl: HTMLElement | null = null;
  let typeInputEl: HTMLInputElement | null = null;
  let micBtnDock: HTMLButtonElement | null = null;
  let micBtnKbd: HTMLButtonElement | null = null;
  let kbdToggleBtn: HTMLButtonElement | null = null;
  let mediaToggleBtn: HTMLButtonElement | null = null;
  let settingsBackdropEl: HTMLElement | null = null;
  let renderSettingsFn: (() => void) | null = null;
  let laptopKbd: LaptopKeyboardController | null = null;
  let audioStripBtn: HTMLButtonElement | null = null;
  let audioBadgeEl: HTMLElement | null = null;
  let audioMetaEl: HTMLElement | null = null;
  let audioSyncBtn: HTMLButtonElement | null = null;
  const audioModeBtns = new Map<AudioOutputMode, HTMLButtonElement>();
  const audioCodecBtns = new Map<AudioCodecMode, HTMLButtonElement>();

  // Scroll inertia state
  let scrollRaf = 0;
  let scrollVelX = 0;
  let scrollVelY = 0;
  let scrollLastTs = 0;

  function showPadConn(text: string, withRetry = false): void {
    if (!padConnEl) return;
    padConnEl.innerHTML = '';
    const msg = document.createElement('div');
    msg.textContent = text;
    padConnEl.appendChild(msg);
    if (withRetry) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn sm primary remote-conn-retry';
      btn.textContent = 'Coba lagi';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        reconnectAttempt = 0;
        connectWs();
      });
      padConnEl.appendChild(btn);
    }
    padConnEl.classList.remove('hidden');
  }

  function cancelScrollInertia(sendStop = false): void {
    if (scrollRaf) {
      window.cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    scrollVelX = 0;
    scrollVelY = 0;
    if (sendStop) sendScroll(0, 0, true);
  }

  function sendBin(buf: Uint8Array): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(buf);
      } catch {
        // ignore transient close
      }
    }
  }

  function sendMove(dx: number, dy: number): void {
    const b = new ArrayBuffer(5);
    const v = new DataView(b);
    v.setUint8(0, 0x01);
    v.setInt16(1, clampI16(dx * 16), true);
    v.setInt16(3, clampI16(dy * 16), true);
    sendBin(new Uint8Array(b));
  }

  function sendButton(btn: 1 | 2 | 3, down: boolean): void {
    sendBin(new Uint8Array([0x02, btn, down ? 1 : 0]));
  }

  function sendScroll(dx: number, dy: number, stop = false): void {
    const b = new ArrayBuffer(6);
    const v = new DataView(b);
    v.setUint8(0, 0x03);
    v.setInt16(1, clampI16(dx * 16), true);
    v.setInt16(3, clampI16(dy * 16), true);
    v.setUint8(5, stop ? 1 : 0);
    sendBin(new Uint8Array(b));
  }

  function sendPinchZoom(delta: number): void {
    const b = new ArrayBuffer(3);
    const v = new DataView(b);
    v.setUint8(0, 0x04);
    v.setInt16(1, clampI16(delta * 16), true);
    sendBin(new Uint8Array(b));
  }

  function sendRawKey(code: string, down: boolean): void {
    const evdev = CODE_TO_EVDEV[code];
    if (!evdev) return;

    if (code === 'ShiftLeft' || code === 'ShiftRight') {
      wireMods = down ? wireMods | WIRE_MOD_SHIFT : wireMods & ~WIRE_MOD_SHIFT;
    } else if (code === 'ControlLeft' || code === 'ControlRight') {
      wireMods = down ? wireMods | WIRE_MOD_CTRL : wireMods & ~WIRE_MOD_CTRL;
    } else if (code === 'AltLeft' || code === 'AltRight') {
      wireMods = down ? wireMods | WIRE_MOD_ALT : wireMods & ~WIRE_MOD_ALT;
    } else if (code === 'MetaLeft' || code === 'MetaRight') {
      wireMods = down ? wireMods | WIRE_MOD_SUPER : wireMods & ~WIRE_MOD_SUPER;
    } else if (code === 'CapsLock' && down) {
      wireMods ^= WIRE_MOD_CAPS;
    }

    const b = new ArrayBuffer(5);
    const v = new DataView(b);
    v.setUint8(0, 0x05);
    v.setUint16(1, evdev, true);
    v.setUint8(3, down ? 1 : 0);
    v.setUint8(4, wireMods);
    sendBin(new Uint8Array(b));
  }

  function sendWindowDrag(phase: 0 | 1 | 2, dx = 0, dy = 0): void {
    const b = new ArrayBuffer(6);
    const v = new DataView(b);
    v.setUint8(0, 0x06);
    v.setUint8(1, phase);
    v.setInt16(2, clampI16(dx * 16), true);
    v.setInt16(4, clampI16(dy * 16), true);
    sendBin(new Uint8Array(b));
  }

  function sendReleaseAll(): void {
    wireMods = 0;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send('release');
      } catch {
        // ignore
      }
    }
  }

  function flashPill(text: string, sticky = false): void {
    if (!padPillEl) return;
    padPillEl.textContent = text;
    padPillEl.classList.add('show');
    window.clearTimeout(pillTimer);
    if (!sticky) {
      pillTimer = window.setTimeout(() => {
        padPillEl?.classList.remove('show');
      }, 950);
    }
  }

  function hidePill(): void {
    window.clearTimeout(pillTimer);
    padPillEl?.classList.remove('show');
  }

  function startScrollInertia(vx: number, vy: number): void {
    cancelScrollInertia(false);
    if (Math.hypot(vx, vy) < 0.08) {
      sendScroll(0, 0, true);
      return;
    }
    scrollVelX = vx;
    scrollVelY = vy;
    scrollLastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(32, Math.max(4, now - scrollLastTs));
      scrollLastTs = now;
      const decay = Math.pow(0.91, dt / 16);
      scrollVelX *= decay;
      scrollVelY *= decay;

      const dx = scrollVelX * dt;
      const dy = scrollVelY * dt;
      if (Math.hypot(dx, dy) < 0.25) {
        scrollRaf = 0;
        sendScroll(0, 0, true);
        return;
      }
      sendScroll(dx, dy, false);
      scrollRaf = window.requestAnimationFrame(step);
    };
    scrollRaf = window.requestAnimationFrame(step);
  }

  function startPolling(): void {
    window.clearInterval(statusPollTimer);
    if (!active || document.visibilityState === 'hidden') return;
    statusPollTimer = window.setInterval(() => {
      if (active && document.visibilityState !== 'hidden') {
        void refreshRemoteStatus();
      }
    }, 4500);
  }

  function stopPolling(): void {
    window.clearInterval(statusPollTimer);
    statusPollTimer = undefined;
  }

  function connectWs(): void {
    if (!active || document.visibilityState === 'hidden') return;
    window.clearTimeout(reconnectTimer);
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    showPadConn(reconnectAttempt > 0 ? 'Menghubungkan ulang touchpad...' : 'Menghubungkan touchpad...');

    const sock = new WebSocket(wsUrl('/ws/remote'));
    sock.binaryType = 'arraybuffer';
    ws = sock;

    sock.addEventListener('open', () => {
      if (ws !== sock) return;
      reconnectAttempt = 0;
      opts.onStatusChange(true);
      if (padConnEl) padConnEl.classList.add('hidden');
    });

    sock.addEventListener('message', (ev) => {
      if (ws !== sock || typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as { status?: string; error?: string };
        if (msg.error) {
          showToast(msg.error);
          showPadConn(msg.error, true);
        }
      } catch {
        // ignore
      }
    });

    sock.addEventListener('close', () => {
      if (ws === sock) {
        ws = null;
        wireMods = 0;
        opts.onStatusChange(false);
        if (active && document.visibilityState !== 'hidden') {
          const delay =
            RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
          reconnectAttempt += 1;
          showPadConn('Touchpad terputus — menghubungkan ulang...', true);
          reconnectTimer = window.setTimeout(connectWs, delay);
        }
      }
    });

    sock.addEventListener('error', () => {
      if (ws !== sock) return;
      try {
        sock.close();
      } catch {
        // ignore
      }
    });
  }

  function disconnectWs(): void {
    window.clearTimeout(reconnectTimer);
    cancelScrollInertia(false);
    sendReleaseAll();
    if (ws) {
      const old = ws;
      ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }

  const virtualMic = createVirtualMicStreamer();
  const audioOut = createAudioOutController();

  const CODEC_LABELS: Record<AudioCodecMode, string> = {
    opus: 'Opus 96k',
    pcm48: 'Wi-Fi PCM',
    pcm24: 'Mono 24k',
  };

  function renderAudioUi(st: AudioOutState): void {
    const isActive = st.mode !== 'laptop' && (st.status === 'streaming' || st.status === 'connecting');
    if (audioStripBtn) {
      audioStripBtn.classList.toggle('audio-active', isActive);
      audioStripBtn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      audioStripBtn.title = isActive
        ? 'Suara aktif di HP/Keduanya — tap untuk kembali ke Laptop'
        : 'Pindahkan suara laptop ke HP';
    }
    audioModeBtns.forEach((btn, mode) => {
      btn.classList.toggle('active', st.mode === mode && st.status !== 'error');
      if (mode === 'laptop' && st.status === 'error') {
        btn.classList.add('active');
      }
      btn.setAttribute('aria-pressed', st.mode === mode ? 'true' : 'false');
    });
    audioCodecBtns.forEach((btn, codec) => {
      btn.classList.toggle('active', st.codec === codec);
      btn.setAttribute('aria-pressed', st.codec === codec ? 'true' : 'false');
    });
    if (audioBadgeEl) {
      audioBadgeEl.classList.toggle('live', st.status === 'streaming');
      audioBadgeEl.classList.toggle('err', st.status === 'error');
      if (st.status === 'connecting') {
        audioBadgeEl.textContent = 'Menghubungkan...';
      } else if (st.status === 'streaming') {
        const who = st.mode === 'phone' ? 'HP' : 'Keduanya';
        audioBadgeEl.textContent = st.latencyMs > 0 ? `${who} · ~${st.latencyMs} ms` : `${who} · Aktif`;
      } else if (st.status === 'error') {
        audioBadgeEl.textContent = 'Gagal';
      } else {
        audioBadgeEl.textContent = 'Laptop';
      }
    }
    if (audioMetaEl) {
      if (st.status === 'error' && st.error) {
        audioMetaEl.textContent = st.error;
      } else if (st.status === 'connecting') {
        audioMetaEl.textContent = `Menyiapkan ${CODEC_LABELS[st.activeCodec]}...`;
      } else if (st.status === 'streaming') {
        const ch = st.channels === 1 ? 'mono' : 'stereo';
        const kbps = st.bitrateKbps > 0 ? `${st.bitrateKbps} kbps` : CODEC_LABELS[st.activeCodec];
        const fallbackNote =
          st.codec === 'opus' && st.activeCodec !== 'opus' ? ' (fallback)' : '';
        audioMetaEl.textContent = `${CODEC_LABELS[st.activeCodec]}${fallbackNote} · ${kbps} · ${Math.round(st.sampleRate / 1000)} kHz ${ch}`;
      } else if (st.codec === 'opus' && st.opusSupported === false) {
        audioMetaEl.textContent = 'Mati · Browser pakai fallback Mono 24k';
      } else {
        audioMetaEl.textContent = 'Mati · Suara keluar dari Laptop';
      }
    }
    if (audioSyncBtn) {
      audioSyncBtn.classList.toggle('hidden', st.status !== 'streaming');
    }
  }

  function syncMicButtons(recording: boolean): void {
    if (micBtnDock) {
      micBtnDock.classList.toggle('recording', recording);
      micBtnDock.innerHTML = recording ? STOP_SVG : MIC_SVG;
      micBtnDock.setAttribute('aria-label', recording ? 'Hentikan VN Mic' : 'Mulai VN Mic');
    }
    if (micBtnKbd) {
      micBtnKbd.classList.toggle('recording', recording);
      micBtnKbd.innerHTML = recording ? `${STOP_SVG}<span>Stop</span>` : `${MIC_SVG}<span>VN</span>`;
      micBtnKbd.setAttribute('aria-label', recording ? 'Hentikan VN Mic' : 'Mulai VN Mic');
    }
    opts.onMicChange?.(recording);
  }

  function toggleMic(): void {
    void virtualMic.toggle((recording) => syncMicButtons(recording));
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
    const sorted = Array.from(ids).sort((a, b) => a - b);

    for (const id of sorted) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `ws-pill${id === activeWs ? ' active' : ''}`;
      pill.textContent = String(id);
      pill.setAttribute('aria-label', `Workspace ${id}`);
      pill.addEventListener('click', () => void dispatchHypr('ws_goto', String(id)));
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

  function renderStatusUi(): void {
    const playing = remoteStatus.media_status === 'Playing';
    const title =
      remoteStatus.media_title ||
      remoteStatus.active_title ||
      `Workspace ${remoteStatus.active_ws}`;

    if (stripEl) {
      stripEl.classList.toggle('hidden', subMode !== 'touchpad' || settings.hideMediaBar);
    }
    if (stripTitleEl) {
      stripTitleEl.textContent = title;
    }
    if (stripPlayBtn) {
      stripPlayBtn.textContent = playing ? '⏸' : '▶';
    }
    if (mediaTitleEl) {
      mediaTitleEl.textContent = remoteStatus.media_title || 'Tidak ada media aktif';
    }
    if (mediaSubEl) {
      mediaSubEl.textContent = remoteStatus.media_artist
        ? `${remoteStatus.media_artist} · ${remoteStatus.media_status}`
        : remoteStatus.active_title || `Workspace ${remoteStatus.active_ws}`;
    }
    if (mediaPlayBtn) {
      mediaPlayBtn.textContent = playing ? '⏸' : '▶';
    }
    if (volSliderEl && !volDragging && document.activeElement !== volSliderEl) {
      volSliderEl.value = String(Math.min(120, remoteStatus.volume));
    }
    if (volLabelEl) {
      volLabelEl.textContent = remoteStatus.muted ? 'Muted' : `${remoteStatus.volume}%`;
    }
    if (volMuteBtn) {
      volMuteBtn.classList.toggle('active-lock', remoteStatus.muted);
    }
    if (brightRowEl) {
      brightRowEl.classList.toggle('hidden', remoteStatus.brightness === null);
    }
    if (remoteStatus.brightness !== null) {
      if (brightSliderEl && !brightDragging && document.activeElement !== brightSliderEl) {
        brightSliderEl.value = String(remoteStatus.brightness);
      }
      if (brightLabelEl) {
        brightLabelEl.textContent = `${remoteStatus.brightness}%`;
      }
    }
  }

  function setSubMode(next: RemoteSubMode): void {
    subMode = next;
    resetGestureFn?.();
    stopAllHolds();
    cancelScrollInertia(false);
    if (next !== 'keyboard') {
      laptopKbd?.hide();
    } else {
      typeInputEl?.blur();
      scBarEl?.classList.add('hidden');
      moveBarEl?.classList.add('hidden');
      laptopKbd?.show();
    }

    padWrapEl?.classList.toggle('hidden', next !== 'touchpad');
    kbdWrapEl?.classList.toggle('hidden', next !== 'keyboard');
    mediaPanelEl?.classList.toggle('hidden', next !== 'media');
    wsRowEl?.classList.toggle('hidden', next === 'keyboard');
    dockEl?.classList.toggle('hidden', next === 'keyboard');
    kbdToggleBtn?.classList.toggle('active-lock', next === 'keyboard');
    mediaToggleBtn?.classList.toggle('active-lock', next === 'media');
    renderStatusUi();

    if (next === 'media') {
      void refreshRemoteStatus();
    }
  }

  async function refreshWorkspaces(): Promise<void> {
    try {
      const st = await api<HyprStateResponse>('/api/hypr/state');
      activeWs = st.active_id;
      workspaces = st.workspaces;
      opts.onWorkspaceChange(
        activeWs,
        workspaces,
        st.dual_active,
        st.laptop_ws_id ?? null,
        st.laptop_ws_title ?? '',
        st.phone_ws_title ?? '',
      );
      renderWorkspaces();
    } catch {
      // ignore transiently
    }
  }

  async function refreshRemoteStatus(): Promise<void> {
    try {
      const st = await api<RemoteStatusResponse>('/api/remote/status');
      remoteStatus = st;
      renderStatusUi();
    } catch {
      // ignore transiently
    }
  }

  async function dispatchHypr(action: string, arg?: string, notify = false): Promise<void> {
    try {
      const res = await api<HyprActionResponse>('/api/hypr/action', {
        method: 'POST',
        body: JSON.stringify({ action, arg }),
      });
      activeWs = res.active_id;
      workspaces = res.workspaces;
      opts.onWorkspaceChange(
        activeWs,
        workspaces,
        res.dual_active,
        res.laptop_ws_id ?? null,
        res.laptop_ws_title ?? '',
        res.phone_ws_title ?? '',
      );
      renderWorkspaces();
      if (notify) showToast(res.label);
      if (
        action.startsWith('vol_') ||
        action.startsWith('bright_') ||
        action.startsWith('media_')
      ) {
        window.setTimeout(() => void refreshRemoteStatus(), 180);
      }
    } catch (e) {
      showToast((e as Error).message);
    }
  }

  let pendingEnterTimer: number | undefined;

  function fireEnterNow(): void {
    sendRawKey('Enter', true);
    window.setTimeout(() => sendRawKey('Enter', false), 35);
  }

  function sendEnterWithMicStop(): void {
    if (virtualMic.isActive()) {
      virtualMic.stop();
      syncMicButtons(false);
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

  async function sendTextOrEnter(sendBtn?: HTMLButtonElement): Promise<void> {
    if (!typeInputEl) return;
    const text = typeInputEl.value.trim();
    if (!text) {
      sendEnterWithMicStop();
      return;
    }
    if (sendBtn) sendBtn.disabled = true;
    try {
      await dispatchHypr('type_text', text);
      typeInputEl.value = '';
      if (sendBtn) sendBtn.textContent = '↵';
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  function mapDelta(rawDx: number, rawDy: number): [number, number] {
    if (document.body.classList.contains('force-landscape')) {
      return [rawDy, -rawDx];
    }
    return [rawDx, rawDy];
  }

  function mount(container: HTMLElement): void {
    container.innerHTML = '';
    container.classList.add('remote-panel');

    // 1. Slim top Media / Window quick strip (shown in touchpad mode unless hidden)
    stripEl = document.createElement('div');
    stripEl.className = 'remote-strip';

    stripTitleEl = document.createElement('button');
    stripTitleEl.type = 'button';
    stripTitleEl.className = 'remote-strip-title';
    stripTitleEl.textContent = 'Remote siap';
    stripTitleEl.title = 'Buka panel Media & Volume';
    stripTitleEl.addEventListener('click', () => setSubMode('media'));

    const stripActions = document.createElement('div');
    stripActions.className = 'remote-strip-actions';

    const mkStripBtn = (label: string, title: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn sm remote-mini-btn';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', onClick);
      return b;
    };

    const back10Btn = mkStripBtn('⏪', 'Mundur 10 detik', () => void dispatchHypr('media_seek_back'));
    stripPlayBtn = mkStripBtn('▶', 'Play / Pause', () => void dispatchHypr('media_play_pause'));
    const fwd10Btn = mkStripBtn('⏩', 'Maju 10 detik', () => void dispatchHypr('media_seek_fwd'));
    const vDownMini = mkStripBtn('🔉', 'Volume turun', () => void dispatchHypr('vol_down'));
    const vUpMini = mkStripBtn('🔊', 'Volume naik', () => void dispatchHypr('vol_up'));
    audioStripBtn = mkStripBtn('', 'Pindahkan suara laptop ke HP', () => void audioOut.togglePhone());
    audioStripBtn.innerHTML = HEADPHONES_SVG;
    audioStripBtn.setAttribute('aria-label', 'Output suara HP');

    stripActions.append(back10Btn, stripPlayBtn, fwd10Btn, vDownMini, vUpMini, audioStripBtn);
    stripEl.append(stripTitleEl, stripActions);
    container.appendChild(stripEl);

    // 2. Full Precision Multi-Touch Trackpad Mode
    padWrapEl = document.createElement('div');
    padWrapEl.className = 'remote-pad-wrap';

    const padEl = document.createElement('div');
    padEl.className = 'remote-pad';
    padEl.setAttribute('role', 'application');
    padEl.setAttribute('aria-label', 'Touchpad multi-sentuh 1 sampai 4 jari');

    const padHint = document.createElement('div');
    padHint.className = 'remote-pad-hint';
    padHint.textContent = '1F Gerak/Tap · 2F Scroll/Zoom/Klik Kanan · 3F WS · 4F Window/Play';

    padPillEl = document.createElement('div');
    padPillEl.className = 'remote-pad-pill';

    padConnEl = document.createElement('div');
    padConnEl.className = 'remote-pad-conn hidden';
    padConnEl.textContent = 'Menghubungkan touchpad...';

    padEl.append(padHint, padPillEl, padConnEl);

    // Multi-touch 1F / 2F / 3F / 4F gesture engine
    let peakFingers = 0;
    let gestureStartTs = 0;
    let startCenterX = 0;
    let startCenterY = 0;
    let lastCenterX = 0;
    let lastCenterY = 0;
    let totalTravel = 0;
    let lastTapTs = 0;
    let oneDragging = false;
    let twoMode: 'none' | 'scroll' | 'pinch' = 'none';
    let lastPinchDist = 0;
    let startPinchDist = 0;
    let lastMoveTs = 0;
    let lastScrollVx = 0;
    let lastScrollVy = 0;
    let multiFired = false;
    let fourDragging = false;
    let fourMode: 'none' | 'ws' | 'vol' = 'none';
    let fourVolAccum = 0;
    let threeAccX = 0;
    let threeAccY = 0;
    let threeMode: 'none' | 'horiz' | 'vert' = 'none';
    let lastThreeSwipeTs = 0;
    let lastThreeDir: -1 | 0 | 1 = 0;
    let pinchAccum = 0;
    const prevTouches = new Map<number, [number, number]>();
    let recentDeltas: Array<{ ts: number; dx: number; dy: number }> = [];

    const pushRecentDelta = (now: number, dx: number, dy: number): void => {
      recentDeltas.push({ ts: now, dx, dy });
      const cutoff = now - 160;
      while (recentDeltas.length > 0 && recentDeltas[0].ts < cutoff) {
        recentDeltas.shift();
      }
    };

    const sumRecentDeltas = (now: number): [number, number] => {
      const cutoff = now - 160;
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < recentDeltas.length; i++) {
        if (recentDeltas[i].ts >= cutoff) {
          sx += recentDeltas[i].dx;
          sy += recentDeltas[i].dy;
        }
      }
      return [sx, sy];
    };

    const getCenter = (touches: TouchList): [number, number] => {
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < touches.length; i++) {
        sx += touches[i].clientX;
        sy += touches[i].clientY;
      }
      const n = Math.max(1, touches.length);
      return [sx / n, sy / n];
    };

    const getSharedDelta = (touches: TouchList): [number, number] => {
      let sumX = 0;
      let sumY = 0;
      let matched = 0;
      for (let i = 0; i < touches.length; i++) {
        const t = touches[i];
        const prev = prevTouches.get(t.identifier);
        if (prev) {
          sumX += t.clientX - prev[0];
          sumY += t.clientY - prev[1];
          matched += 1;
        }
      }
      if (matched === 0) return [0, 0];
      return [sumX / matched, sumY / matched];
    };

    const syncPrevTouches = (touches: TouchList): void => {
      prevTouches.clear();
      for (let i = 0; i < touches.length; i++) {
        const t = touches[i];
        prevTouches.set(t.identifier, [t.clientX, t.clientY]);
      }
    };

    const tryFireThreeFingerSwipe = (
      isRelease: boolean,
      now = performance.now(),
      horizOnly = false,
    ): boolean => {
      if (threeMode === 'vert') return true;
      const hThresh = isRelease ? 18 : 22;
      const vThresh = isRelease ? 28 : 34;
      const absX = Math.abs(threeAccX);
      const absY = Math.abs(threeAccY);

      if (absX >= hThresh && (threeMode === 'horiz' || absX >= absY * (horizOnly ? 1.15 : 0.95))) {
        const dir: -1 | 1 = threeAccX > 0 ? 1 : -1;
        const cooldownMs = lastThreeDir !== 0 && dir !== lastThreeDir ? 140 : 260;
        if (lastThreeSwipeTs > 0 && now - lastThreeSwipeTs < cooldownMs) {
          threeAccX = 0;
          threeAccY = 0;
          return true;
        }
        multiFired = true;
        threeMode = 'horiz';
        lastThreeSwipeTs = now;
        lastThreeDir = dir;
        threeAccX = 0;
        threeAccY = 0;
        recentDeltas = [];
        try {
          navigator.vibrate?.(10);
        } catch {
          // ignore unsupported vibrate
        }
        if (dir === 1) {
          flashPill('3F → Layar Kanan');
          void dispatchHypr('ws_next');
        } else {
          flashPill('3F ← Layar Kiri');
          void dispatchHypr('ws_prev');
        }
        return true;
      }

      if (!horizOnly && threeMode === 'none' && !multiFired && absY >= vThresh && absY > absX * 1.25) {
        multiFired = true;
        threeMode = 'vert';
        threeAccX = 0;
        threeAccY = 0;
        recentDeltas = [];
        if (threeAccY < 0) {
          flashPill('3F ↑ App Launcher');
          void dispatchHypr('app_launcher');
        } else {
          flashPill('3F ↓ Fullscreen');
          void dispatchHypr('fullscreen');
        }
        return true;
      }
      return false;
    };

    const getDist2 = (touches: TouchList): number => {
      if (touches.length < 2) return 0;
      return Math.hypot(
        touches[0].clientX - touches[1].clientX,
        touches[0].clientY - touches[1].clientY,
      );
    };

    const resetGestureState = () => {
      cancelScrollInertia(true);
      if (fourDragging) {
        fourDragging = false;
        sendWindowDrag(2);
      }
      if (oneDragging) {
        oneDragging = false;
        sendButton(1, false);
      }
      peakFingers = 0;
      gestureStartTs = 0;
      twoMode = 'none';
      fourMode = 'none';
      multiFired = false;
      fourVolAccum = 0;
      threeAccX = 0;
      threeAccY = 0;
      threeMode = 'none';
      lastThreeSwipeTs = 0;
      lastThreeDir = 0;
      pinchAccum = 0;
      prevTouches.clear();
      recentDeltas = [];
      hidePill();
    };
    resetGestureFn = resetGestureState;

    padEl.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        cancelScrollInertia(false);
        const count = e.touches.length;
        const now = performance.now();
        const prevPeak = peakFingers;

        if (peakFingers === 0 || gestureStartTs === 0) {
          gestureStartTs = now;
        }
        if (count > peakFingers) {
          // Ignore a stray 4th touch/palm landing while a 3F swipe is already underway
          const lockThree =
            peakFingers === 3 &&
            (multiFired || threeMode === 'horiz' || Math.hypot(threeAccX, threeAccY) >= 12);
          if (!lockThree) {
            peakFingers = count;
          }
        }
        const [cx, cy] = getCenter(e.touches);

        if (count === 1 && peakFingers === 1) {
          gestureStartTs = now;
          startCenterX = cx;
          startCenterY = cy;
          lastCenterX = cx;
          lastCenterY = cy;
          totalTravel = 0;
          twoMode = 'none';
          fourMode = 'none';
          multiFired = false;
          fourDragging = false;
          fourVolAccum = 0;
          threeAccX = 0;
          threeAccY = 0;
          threeMode = 'none';
          lastThreeSwipeTs = 0;
          lastThreeDir = 0;
          pinchAccum = 0;
          recentDeltas = [];

          if (now - lastTapTs < 270) {
            oneDragging = true;
            sendButton(1, true);
            flashPill('Drag', true);
          } else {
            oneDragging = false;
          }
        } else {
          if (oneDragging) {
            oneDragging = false;
            sendButton(1, false);
          }
          startCenterX = cx;
          startCenterY = cy;
          lastCenterX = cx;
          lastCenterY = cy;
          totalTravel = 0;
          lastMoveTs = now;
          fourMode = 'none';
          fourVolAccum = 0;
          if (count === 2 && peakFingers === 2) {
            twoMode = 'none';
            startPinchDist = getDist2(e.touches);
            lastPinchDist = startPinchDist;
            pinchAccum = 0;
            lastScrollVx = 0;
            lastScrollVy = 0;
          } else if (prevPeak < 3 && peakFingers === 3) {
            // Preserve the initial horizontal drag made while the 3rd finger was landing mid-flick
            const [rx, ry] = sumRecentDeltas(now);
            const carry = Math.abs(rx) >= Math.abs(ry) * 1.15;
            twoMode = 'none';
            multiFired = false;
            threeMode = 'none';
            lastThreeSwipeTs = 0;
            lastThreeDir = 0;
            threeAccX = carry ? rx : 0;
            threeAccY = carry ? ry : 0;
            if (!tryFireThreeFingerSwipe(false, now, true)) {
              flashPill('3 Jari', true);
            }
          } else if (prevPeak < 4 && peakFingers >= 4) {
            twoMode = 'none';
            flashPill('4 Jari', true);
          }
        }
        syncPrevTouches(e.touches);
      },
      { passive: false },
    );

    padEl.addEventListener(
      'touchmove',
      (e) => {
        e.preventDefault();
        const count = e.touches.length;
        const now = performance.now();
        const dt = Math.max(4, now - lastMoveTs);
        lastMoveTs = now;

        const [cx, cy] = getCenter(e.touches);
        const [rawDx, rawDy] = getSharedDelta(e.touches);
        syncPrevTouches(e.touches);
        lastCenterX = cx;
        lastCenterY = cy;

        const [dx, dy] = mapDelta(rawDx, rawDy);
        totalTravel += Math.hypot(dx, dy);
        if (peakFingers < 3) {
          pushRecentDelta(now, dx, dy);
        }

        if (peakFingers === 1 && count === 1) {
          const speed = Math.hypot(dx, dy);
          const gain = (1.15 + Math.min(2.35, speed * 0.085)) * settings.sensitivity;
          sendMove(dx * gain, dy * gain);
          return;
        }

        if (peakFingers === 2 && count === 2) {
          const dist = getDist2(e.touches);
          const pinchDelta = dist - lastPinchDist;
          lastPinchDist = dist;

          const wasTwoModeNone = twoMode === 'none';
          if (twoMode === 'none') {
            const totalPinch = Math.abs(dist - startPinchDist);
            const [cdx, cdy] = mapDelta(cx - startCenterX, cy - startCenterY);
            const totalMid = Math.hypot(cdx, cdy);
            if (totalPinch > 10 && totalPinch >= totalMid * 0.9) {
              twoMode = 'pinch';
              pinchAccum = dist - startPinchDist;
              flashPill('2F · Zoom', true);
            } else if (totalMid > 11 && totalMid > totalPinch * 1.25) {
              twoMode = 'scroll';
              flashPill('2F · Scroll', true);
            }
          }

          if (twoMode === 'scroll') {
            const sign = settings.naturalScroll ? -1 : 1;
            const sdx = dx * 1.45 * sign;
            const sdy = dy * 1.45 * sign;
            sendScroll(sdx, sdy, false);
            lastScrollVx = sdx / dt;
            lastScrollVy = sdy / dt;
          } else if (twoMode === 'pinch') {
            if (!wasTwoModeNone) pinchAccum += pinchDelta;
            const STEP = 18;
            while (pinchAccum >= STEP) {
              pinchAccum -= STEP;
              sendPinchZoom(-15);
            }
            while (pinchAccum <= -STEP) {
              pinchAccum += STEP;
              sendPinchZoom(15);
            }
          }
          return;
        }

        // Keep tracking even if one finger lifts early or reverses back-and-forth during a 3F swipe
        if (peakFingers === 3 && count >= 1) {
          if (threeMode !== 'vert') {
            threeAccX += dx;
            threeAccY += dy;
            tryFireThreeFingerSwipe(false, now);
          }
          return;
        }

        if (peakFingers >= 4 && count >= 4) {
          if (settings.fourFingerMode === 'move') {
            if (!fourDragging && totalTravel >= 14) {
              fourDragging = true;
              multiFired = true;
              sendWindowDrag(0);
              flashPill('4F · Geser Window', true);
            }
            if (fourDragging) {
              const gain = 1.6 * settings.sensitivity;
              sendWindowDrag(1, dx * gain, dy * gain);
            }
          } else {
            const [tdx, tdy] = mapDelta(cx - startCenterX, cy - startCenterY);
            if (fourMode === 'none') {
              if (Math.abs(tdx) >= 34 && Math.abs(tdx) > Math.abs(tdy) * 1.2) {
                fourMode = 'ws';
                multiFired = true;
                if (tdx > 0) {
                  flashPill('4F → Pindah Window Kanan');
                  void dispatchHypr('move_ws_next');
                } else {
                  flashPill('4F ← Pindah Window Kiri');
                  void dispatchHypr('move_ws_prev');
                }
              } else if (Math.abs(tdy) >= 16 && Math.abs(tdy) > Math.abs(tdx) * 1.2) {
                fourMode = 'vol';
                multiFired = true;
                fourVolAccum = tdy;
              }
            } else if (fourMode === 'vol') {
              fourVolAccum += dy;
              if (fourVolAccum <= -26) {
                fourVolAccum = 0;
                flashPill('4F ↑ Volume +');
                void dispatchHypr('vol_up');
              } else if (fourVolAccum >= 26) {
                fourVolAccum = 0;
                flashPill('4F ↓ Volume −');
                void dispatchHypr('vol_down');
              }
            }
          }
        }
      },
      { passive: false },
    );

    const endTouch = (e: TouchEvent) => {
      e.preventDefault();
      syncPrevTouches(e.touches);
      if (e.touches.length > 0) {
        if (fourDragging && e.touches.length < 4) {
          fourDragging = false;
          sendWindowDrag(2);
          hidePill();
        }
        const [cx, cy] = getCenter(e.touches);
        lastCenterX = cx;
        lastCenterY = cy;
        return;
      }

      const elapsed = gestureStartTs > 0 ? performance.now() - gestureStartTs : 9999;

      if (fourDragging) {
        fourDragging = false;
        sendWindowDrag(2);
        hidePill();
      } else if (oneDragging) {
        oneDragging = false;
        sendButton(1, false);
        hidePill();
      } else if (peakFingers === 1 && elapsed < 220 && totalTravel < 10) {
        sendButton(1, true);
        window.setTimeout(() => sendButton(1, false), 28);
        lastTapTs = performance.now();
      } else if (peakFingers === 2) {
        if (twoMode === 'scroll') {
          startScrollInertia(lastScrollVx, lastScrollVy);
          hidePill();
        } else if (twoMode === 'pinch') {
          hidePill();
        } else if (elapsed < 260 && totalTravel < 14) {
          sendButton(2, true);
          window.setTimeout(() => sendButton(2, false), 28);
          flashPill('Klik Kanan');
        }
      } else if (peakFingers === 3) {
        if (!tryFireThreeFingerSwipe(true) && !multiFired) {
          if (threeMode === 'none' && elapsed < 260 && Math.hypot(threeAccX, threeAccY) < 12 && totalTravel < 15) {
            sendButton(3, true);
            window.setTimeout(() => sendButton(3, false), 28);
            flashPill('Middle Click');
          } else {
            hidePill();
          }
        }
      } else if (peakFingers >= 4) {
        if (!multiFired && elapsed < 300 && totalTravel < 18) {
          flashPill('4F · Play / Pause');
          void dispatchHypr('media_play_pause');
        } else {
          hidePill();
        }
      }

      peakFingers = 0;
      gestureStartTs = 0;
      twoMode = 'none';
      fourMode = 'none';
      multiFired = false;
      fourVolAccum = 0;
      threeAccX = 0;
      threeAccY = 0;
      threeMode = 'none';
      lastThreeSwipeTs = 0;
      lastThreeDir = 0;
      pinchAccum = 0;
      prevTouches.clear();
      recentDeltas = [];
    };

    padEl.addEventListener('touchend', endTouch, { passive: false });
    padEl.addEventListener(
      'touchcancel',
      (e) => {
        e.preventDefault();
        if (peakFingers === 3 && threeMode !== 'vert') {
          tryFireThreeFingerSwipe(true);
        }
        resetGestureState();
      },
      { passive: false },
    );

    // Desktop mouse testing support on touchpad surface
    let mouseDown = false;
    let mouseX = 0;
    let mouseY = 0;
    padEl.addEventListener('mousedown', (e) => {
      mouseDown = true;
      mouseX = e.clientX;
      mouseY = e.clientY;
    });
    window.addEventListener('mousemove', (e) => {
      if (!mouseDown || !active) return;
      const [dx, dy] = mapDelta(
        (e.clientX - mouseX) * settings.sensitivity,
        (e.clientY - mouseY) * settings.sensitivity,
      );
      mouseX = e.clientX;
      mouseY = e.clientY;
      sendMove(dx, dy);
    });
    const stopPadMouse = () => {
      mouseDown = false;
    };
    window.addEventListener('mouseup', stopPadMouse);
    window.addEventListener('blur', stopPadMouse);

    // Dedicated tactile Left / Right click bar at bottom edge of touchpad (1-hand friendly)
    const clickBar = document.createElement('div');
    clickBar.className = 'remote-click-bar';

    const buildClickKey = (label: string, btnId: 1 | 2) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'remote-click-btn';
      b.textContent = label;
      let held = false;
      let lastT = 0;
      const down = (e: Event, isTouch: boolean) => {
        if (!isTouch && Date.now() - lastT < 450) return;
        e.preventDefault();
        if (isTouch) lastT = Date.now();
        if (held) return;
        held = true;
        b.classList.add('pressed');
        sendButton(btnId, true);
      };
      const release = () => {
        if (!held) return;
        held = false;
        b.classList.remove('pressed');
        sendButton(btnId, false);
      };
      holdStoppers.add(release);
      b.addEventListener('touchstart', (e) => down(e, true), { passive: false });
      b.addEventListener(
        'touchend',
        (e) => {
          e.preventDefault();
          lastT = Date.now();
          release();
        },
        { passive: false },
      );
      b.addEventListener(
        'touchcancel',
        (e) => {
          e.preventDefault();
          lastT = Date.now();
          release();
        },
        { passive: false },
      );
      b.addEventListener('mousedown', (e) => down(e, false));
      b.addEventListener('mouseup', release);
      b.addEventListener('mouseleave', release);
      return b;
    };

    clickBar.append(buildClickKey('Klik Kiri', 1), buildClickKey('Klik Kanan', 2));
    padWrapEl.append(padEl, clickBar);
    container.appendChild(padWrapEl);

    // 3. Full Big Laptop Keyboard Mode (fills viewport with tall, readable keys)
    kbdWrapEl = document.createElement('div');
    kbdWrapEl.className = 'remote-kbd-wrap hidden';

    const kbdHead = document.createElement('div');
    kbdHead.className = 'remote-kbd-head';

    const backPadBtn = document.createElement('button');
    backPadBtn.type = 'button';
    backPadBtn.className = 'btn sm';
    backPadBtn.textContent = '← Touchpad';
    backPadBtn.addEventListener('click', () => setSubMode('touchpad'));

    micBtnKbd = document.createElement('button');
    micBtnKbd.type = 'button';
    micBtnKbd.className = 'btn sm remote-vn-pill';
    micBtnKbd.innerHTML = `${MIC_SVG}<span>VN</span>`;
    micBtnKbd.title = 'Voice Note / Mic langsung ke laptop';
    micBtnKbd.setAttribute('aria-label', 'Mulai VN Mic');
    micBtnKbd.addEventListener('click', () => toggleMic());

    const kbdMediaBtn = document.createElement('button');
    kbdMediaBtn.type = 'button';
    kbdMediaBtn.className = 'btn sm';
    kbdMediaBtn.textContent = '🎛 Media';
    kbdMediaBtn.addEventListener('click', () => setSubMode('media'));

    const kbdWideBtn = document.createElement('button');
    kbdWideBtn.type = 'button';
    kbdWideBtn.className = 'btn sm';
    kbdWideBtn.textContent = '⤢ Lebar';
    kbdWideBtn.title = 'Putar Landscape agar keyboard super lebar';
    kbdWideBtn.addEventListener('click', () => opts.onToggleLandscape());

    kbdHead.append(backPadBtn, micBtnKbd, kbdMediaBtn, kbdWideBtn);

    // Compact live touchpad strip above Big Keyboard (visible in portrait, auto-hidden in landscape)
    const miniPad = document.createElement('div');
    miniPad.className = 'remote-mini-pad';
    miniPad.textContent = 'Mini Touchpad · Geser kursor / tap klik';
    let mpActive = false;
    let mpX = 0;
    let mpY = 0;
    let mpStart = 0;
    let mpTravel = 0;
    miniPad.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        if (e.touches.length !== 1) {
          mpActive = false;
          return;
        }
        const t = e.touches[0];
        mpActive = true;
        mpX = t.clientX;
        mpY = t.clientY;
        mpStart = performance.now();
        mpTravel = 0;
      },
      { passive: false },
    );
    miniPad.addEventListener(
      'touchmove',
      (e) => {
        e.preventDefault();
        if (!mpActive || e.touches.length !== 1) return;
        const t = e.touches[0];
        const [dx, dy] = mapDelta(t.clientX - mpX, t.clientY - mpY);
        mpX = t.clientX;
        mpY = t.clientY;
        mpTravel += Math.hypot(dx, dy);
        const gain = (1.15 + Math.min(2.2, Math.hypot(dx, dy) * 0.08)) * settings.sensitivity;
        sendMove(dx * gain, dy * gain);
      },
      { passive: false },
    );
    miniPad.addEventListener(
      'touchend',
      (e) => {
        e.preventDefault();
        if (mpActive && e.touches.length === 0 && performance.now() - mpStart < 210 && mpTravel < 10) {
          sendButton(1, true);
          window.setTimeout(() => sendButton(1, false), 28);
        }
        mpActive = false;
      },
      { passive: false },
    );
    miniPad.addEventListener(
      'touchcancel',
      (e) => {
        e.preventDefault();
        mpActive = false;
      },
      { passive: false },
    );

    laptopKbd = createLaptopKeyboard({
      layout: 'full',
      sendRawKey: (_keysym, code, down) => sendRawKey(code, down),
      onSystemAction: (action) => void dispatchHypr(action, undefined, true),
      onClose: () => setSubMode('touchpad'),
      onSwitchNative: () => {
        setSubMode('touchpad');
        document.body.classList.add('kbd-open');
        typeInputEl?.focus();
      },
      switchNativeLabel: '⌨ HP',
    });

    kbdWrapEl.append(kbdHead, miniPad, laptopKbd.element);
    container.appendChild(kbdWrapEl);

    // 4. Big Thumb-Friendly Media, Volume, Brightness & System Panel
    mediaPanelEl = document.createElement('div');
    mediaPanelEl.className = 'remote-media-panel hidden';

    const mediaTop = document.createElement('div');
    mediaTop.className = 'remote-media-top';
    const mediaBackBtn = document.createElement('button');
    mediaBackBtn.type = 'button';
    mediaBackBtn.className = 'btn sm';
    mediaBackBtn.textContent = '← Touchpad';
    mediaBackBtn.addEventListener('click', () => setSubMode('touchpad'));

    const mediaKbdBtn = document.createElement('button');
    mediaKbdBtn.type = 'button';
    mediaKbdBtn.className = 'btn sm';
    mediaKbdBtn.textContent = '⌨ Keyboard';
    mediaKbdBtn.addEventListener('click', () => setSubMode('keyboard'));

    mediaTop.append(mediaBackBtn, mediaKbdBtn);

    const nowCard = document.createElement('div');
    nowCard.className = 'remote-card';
    mediaTitleEl = document.createElement('div');
    mediaTitleEl.className = 'remote-now-title';
    mediaTitleEl.textContent = 'Tidak ada media aktif';
    mediaSubEl = document.createElement('div');
    mediaSubEl.className = 'remote-now-sub';
    mediaSubEl.textContent = 'Workspace 1';

    const transportRow = document.createElement('div');
    transportRow.className = 'remote-transport';
    const mkTr = (label: string, title: string, action: string, primary = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn remote-tr-btn${primary ? ' primary' : ''}`;
      b.textContent = label;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.addEventListener('click', () => void dispatchHypr(action));
      return b;
    };
    mediaPlayBtn = mkTr('▶', 'Play / Pause', 'media_play_pause', true);
    transportRow.append(
      mkTr('⏮', 'Sebelumnya', 'media_prev'),
      mkTr('−10s', 'Mundur 10 detik', 'media_seek_back'),
      mediaPlayBtn,
      mkTr('+10s', 'Maju 10 detik', 'media_seek_fwd'),
      mkTr('⏭', 'Berikutnya', 'media_next'),
    );
    nowCard.append(mediaTitleEl, mediaSubEl, transportRow);

    // Volume slider card
    const volCard = document.createElement('div');
    volCard.className = 'remote-card';
    const volHead = document.createElement('div');
    volHead.className = 'remote-slider-head';
    const volTitle = document.createElement('span');
    volTitle.textContent = 'Volume';
    volLabelEl = document.createElement('span');
    volLabelEl.className = 'mono';
    volLabelEl.textContent = '50%';
    volHead.append(volTitle, volLabelEl);

    const volCtrlRow = document.createElement('div');
    volCtrlRow.className = 'remote-slider-row';
    volMuteBtn = document.createElement('button');
    volMuteBtn.type = 'button';
    volMuteBtn.className = 'btn sm';
    volMuteBtn.textContent = '🔇';
    volMuteBtn.title = 'Mute / Unmute';
    volMuteBtn.setAttribute('aria-label', 'Mute atau Unmute');
    volMuteBtn.addEventListener('click', async () => {
      try {
        const res = await api<{ volume: number; muted: boolean }>('/api/remote/volume', {
          method: 'POST',
          body: JSON.stringify({ toggle_mute: true }),
        });
        remoteStatus.volume = res.volume;
        remoteStatus.muted = res.muted;
        renderStatusUi();
      } catch (e) {
        showToast((e as Error).message);
      }
    });

    const volMinus = document.createElement('button');
    volMinus.type = 'button';
    volMinus.className = 'btn sm';
    volMinus.textContent = '−';
    volMinus.setAttribute('aria-label', 'Volume turun');
    volMinus.addEventListener('click', () => void dispatchHypr('vol_down'));

    volSliderEl = document.createElement('input');
    volSliderEl.type = 'range';
    volSliderEl.min = '0';
    volSliderEl.max = '120';
    volSliderEl.step = '2';
    volSliderEl.value = '50';
    volSliderEl.className = 'remote-range';
    volSliderEl.setAttribute('aria-label', 'Slider Volume');
    let volTimer: number | undefined;
    const endVolDrag = () => {
      volDragging = false;
    };
    volSliderEl.addEventListener('pointerdown', () => {
      volDragging = true;
    });
    volSliderEl.addEventListener('touchstart', () => {
      volDragging = true;
    }, { passive: true });
    volSliderEl.addEventListener('mousedown', () => {
      volDragging = true;
    });
    volSliderEl.addEventListener('pointerup', endVolDrag);
    volSliderEl.addEventListener('pointercancel', endVolDrag);
    volSliderEl.addEventListener('touchend', endVolDrag);
    volSliderEl.addEventListener('touchcancel', endVolDrag);
    volSliderEl.addEventListener('mouseup', endVolDrag);
    volSliderEl.addEventListener('change', endVolDrag);
    volSliderEl.addEventListener('input', () => {
      const val = Number(volSliderEl!.value);
      remoteStatus.volume = val;
      if (volLabelEl) volLabelEl.textContent = `${val}%`;
      window.clearTimeout(volTimer);
      volTimer = window.setTimeout(() => {
        void api<{ volume: number; muted: boolean }>('/api/remote/volume', {
          method: 'POST',
          body: JSON.stringify({ percent: val }),
        })
          .then((r) => {
            remoteStatus.volume = r.volume;
            remoteStatus.muted = r.muted;
            renderStatusUi();
          })
          .catch((e) => showToast((e as Error).message));
      }, 65);
    });

    const volPlus = document.createElement('button');
    volPlus.type = 'button';
    volPlus.className = 'btn sm';
    volPlus.textContent = '+';
    volPlus.setAttribute('aria-label', 'Volume naik');
    volPlus.addEventListener('click', () => void dispatchHypr('vol_up'));

    volCtrlRow.append(volMuteBtn, volMinus, volSliderEl, volPlus);
    volCard.append(volHead, volCtrlRow);

    // Output Suara (Laptop -> HP audio streaming) card
    const audioCard = document.createElement('div');
    audioCard.className = 'remote-card audio-card';

    const audioHead = document.createElement('div');
    audioHead.className = 'remote-slider-head';
    const audioTitle = document.createElement('span');
    audioTitle.textContent = 'Output Suara';
    audioBadgeEl = document.createElement('span');
    audioBadgeEl.className = 'audio-badge';
    audioBadgeEl.textContent = 'Laptop';
    audioHead.append(audioTitle, audioBadgeEl);

    const modeRow = document.createElement('div');
    modeRow.className = 'audio-pill-row';
    const modes: Array<{ id: AudioOutputMode; label: string }> = [
      { id: 'laptop', label: 'Laptop' },
      { id: 'phone', label: 'HP' },
      { id: 'both', label: 'Keduanya' },
    ];
    for (const m of modes) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'audio-pill';
      btn.textContent = m.label;
      btn.addEventListener('click', () => void audioOut.setMode(m.id));
      audioModeBtns.set(m.id, btn);
      modeRow.appendChild(btn);
    }

    const codecRow = document.createElement('div');
    codecRow.className = 'audio-pill-row';
    const codecs: Array<{ id: AudioCodecMode; label: string }> = [
      { id: 'opus', label: 'Opus ★' },
      { id: 'pcm48', label: 'Wi-Fi PCM' },
      { id: 'pcm24', label: 'Mono 24k' },
    ];
    for (const c of codecs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'audio-pill codec';
      btn.textContent = c.label;
      btn.addEventListener('click', () => void audioOut.setCodec(c.id));
      audioCodecBtns.set(c.id, btn);
      codecRow.appendChild(btn);
    }

    const metaRow = document.createElement('div');
    metaRow.className = 'audio-meta-row';
    audioMetaEl = document.createElement('span');
    audioMetaEl.className = 'audio-meta-text';
    audioMetaEl.textContent = 'Mati · Suara keluar dari Laptop';

    audioSyncBtn = document.createElement('button');
    audioSyncBtn.type = 'button';
    audioSyncBtn.className = 'btn sm audio-sync-btn hidden';
    audioSyncBtn.textContent = 'Sync';
    audioSyncBtn.title = 'Reset buffer agar suara pas dengan video';
    audioSyncBtn.addEventListener('click', () => audioOut.syncBuffer());
    metaRow.append(audioMetaEl, audioSyncBtn);

    audioCard.append(audioHead, modeRow, codecRow, metaRow);

    // Brightness slider card
    brightRowEl = document.createElement('div');
    brightRowEl.className = 'remote-card';
    const bHead = document.createElement('div');
    bHead.className = 'remote-slider-head';
    const bTitle = document.createElement('span');
    bTitle.textContent = 'Kecerahan Layar';
    brightLabelEl = document.createElement('span');
    brightLabelEl.className = 'mono';
    brightLabelEl.textContent = '70%';
    bHead.append(bTitle, brightLabelEl);

    const bCtrlRow = document.createElement('div');
    bCtrlRow.className = 'remote-slider-row';
    const bMinus = document.createElement('button');
    bMinus.type = 'button';
    bMinus.className = 'btn sm';
    bMinus.textContent = '☀−';
    bMinus.setAttribute('aria-label', 'Kurangi kecerahan');
    bMinus.addEventListener('click', () => void dispatchHypr('bright_down'));

    brightSliderEl = document.createElement('input');
    brightSliderEl.type = 'range';
    brightSliderEl.min = '2';
    brightSliderEl.max = '100';
    brightSliderEl.step = '2';
    brightSliderEl.value = '70';
    brightSliderEl.className = 'remote-range';
    brightSliderEl.setAttribute('aria-label', 'Slider Kecerahan');
    let brightTimer: number | undefined;
    const endBrightDrag = () => {
      brightDragging = false;
    };
    brightSliderEl.addEventListener('pointerdown', () => {
      brightDragging = true;
    });
    brightSliderEl.addEventListener('touchstart', () => {
      brightDragging = true;
    }, { passive: true });
    brightSliderEl.addEventListener('mousedown', () => {
      brightDragging = true;
    });
    brightSliderEl.addEventListener('pointerup', endBrightDrag);
    brightSliderEl.addEventListener('pointercancel', endBrightDrag);
    brightSliderEl.addEventListener('touchend', endBrightDrag);
    brightSliderEl.addEventListener('touchcancel', endBrightDrag);
    brightSliderEl.addEventListener('mouseup', endBrightDrag);
    brightSliderEl.addEventListener('change', endBrightDrag);
    brightSliderEl.addEventListener('input', () => {
      const val = Number(brightSliderEl!.value);
      remoteStatus.brightness = val;
      if (brightLabelEl) brightLabelEl.textContent = `${val}%`;
      window.clearTimeout(brightTimer);
      brightTimer = window.setTimeout(() => {
        void api<{ brightness: number }>('/api/remote/brightness', {
          method: 'POST',
          body: JSON.stringify({ percent: val }),
        })
          .then((r) => {
            remoteStatus.brightness = r.brightness;
            renderStatusUi();
          })
          .catch((e) => showToast((e as Error).message));
      }, 65);
    });

    const bPlus = document.createElement('button');
    bPlus.type = 'button';
    bPlus.className = 'btn sm';
    bPlus.textContent = '☀+';
    bPlus.setAttribute('aria-label', 'Tambah kecerahan');
    bPlus.addEventListener('click', () => void dispatchHypr('bright_up'));

    bCtrlRow.append(bMinus, brightSliderEl, bPlus);
    brightRowEl.append(bHead, bCtrlRow);

    // Quick Rebahan Action Tiles
    const quickGrid = document.createElement('div');
    quickGrid.className = 'remote-quick-grid';
    const mkTile = (label: string, action: string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn remote-tile';
      b.textContent = label;
      b.addEventListener('click', () => void dispatchHypr(action, undefined, true));
      return b;
    };
    quickGrid.append(
      mkTile('⛶ Fullscreen', 'fullscreen'),
      mkTile('◰ Fake Fullscreen', 'fake_fullscreen'),
      mkTile('⏻ Layar Off/On', 'dpms_toggle'),
      mkTile('🔒 Lock Laptop', 'lock'),
    );

    mediaPanelEl.append(mediaTop, nowCard, volCard, audioCard, brightRowEl, quickGrid);
    container.appendChild(mediaPanelEl);

    // 5. Collapsible Hyprland Shortcut Drawer + Sup+Shift Move Picker (identical to Screen!)
    const scBar = document.createElement('div');
    scBar.className = 'quick-keys hidden';
    scBarEl = scBar;

    const moveBar = document.createElement('div');
    moveBar.className = 'quick-keys move-keys hidden';
    moveBarEl = moveBar;

    const renderMoveBar = () => {
      moveBar.innerHTML = '';
      const tag = document.createElement('span');
      tag.className = 'qkey-label';
      tag.textContent = 'Sup+⇧';
      moveBar.appendChild(tag);

      const mkMv = (label: string, action: string, arg?: string) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'qkey num';
        b.textContent = label;
        b.addEventListener('click', () => void dispatchHypr(action, arg, true));
        moveBar.appendChild(b);
      };

      mkMv('‹', 'move_ws_prev');
      for (let i = 1; i <= 10; i++) {
        mkMv(String(i), 'move_ws_goto', String(i));
      }
      mkMv('+', 'move_ws_empty');
      mkMv('›', 'move_ws_next');

      const closeMv = document.createElement('button');
      closeMv.type = 'button';
      closeMv.className = 'qkey num';
      closeMv.textContent = '×';
      closeMv.setAttribute('aria-label', 'Tutup pemindah workspace');
      closeMv.addEventListener('click', () => {
        moveBar.classList.add('hidden');
        scBar.classList.remove('hidden');
      });
      moveBar.appendChild(closeMv);
    };

    const scItems: Array<{
      label: string;
      action?: string;
      code?: string;
      arg?: string;
      danger?: boolean;
      openMove?: boolean;
    }> = [
      { label: '⌫', code: 'Backspace' },
      { label: 'Alt+⌫', action: 'send_key', arg: 'alt_backspace' },
      { label: 'Clr', action: 'send_key', arg: 'clear_prompt', danger: true },
      { label: '←', code: 'ArrowLeft' },
      { label: '↑', code: 'ArrowUp' },
      { label: '↓', code: 'ArrowDown' },
      { label: '→', code: 'ArrowRight' },
      { label: '^Z', action: 'send_key', arg: 'ctrl_z' },
      { label: '^⇧Z', action: 'send_key', arg: 'ctrl_shift_z' },
      { label: 'Sup+Q', action: 'close_window', danger: true },
      { label: '^W', action: 'send_key', arg: 'ctrl_w', danger: true },
      { label: '^T', action: 'send_key', arg: 'ctrl_t' },
      { label: 'Sup+⇧', openMove: true },
      { label: 'Sup+T', action: 'open_terminal' },
      { label: 'Sup+A', action: 'app_launcher' },
      { label: 'Ctrl+Alt', action: 'agy_voice' },
      { label: 'ESC', code: 'Escape' },
      { label: '^C', action: 'send_key', arg: 'ctrl_c', danger: true },
      { label: 'Sup+F', action: 'fullscreen' },
      { label: '◰ WinFS', action: 'fake_fullscreen' },
      { label: 'Alt+Tab', action: 'cycle_window' },
      { label: '🔇', action: 'vol_mute' },
      { label: '🔉', action: 'vol_down' },
      { label: '🔊', action: 'vol_up' },
      { label: '☀−', action: 'bright_down' },
      { label: '☀+', action: 'bright_up' },
      { label: '⏯', action: 'media_play_pause' },
      { label: '⏻ Layar', action: 'dpms_toggle' },
    ];

    for (const item of scItems) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `qkey${item.danger ? ' danger' : ''}`;
      b.textContent = item.label;
      b.addEventListener('click', () => {
        if (item.openMove) {
          renderMoveBar();
          scBar.classList.add('hidden');
          moveBar.classList.remove('hidden');
          return;
        }
        if (item.code) {
          sendRawKey(item.code, true);
          window.setTimeout(() => sendRawKey(item.code!, false), 32);
        } else if (item.action) {
          void dispatchHypr(item.action, item.arg, true);
        }
      });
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

    // 6. Workspace & Navigation Row (consistent with Screen!)
    const wsRow = document.createElement('div');
    wsRow.className = 'screen-ws-row';
    wsRowEl = wsRow;

    const mkScrollHold = (label: string, dir: -1 | 1) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn sm';
      b.textContent = label;
      b.title = dir < 0 ? 'Scroll ke atas' : 'Scroll ke bawah';
      b.setAttribute('aria-label', dir < 0 ? 'Scroll atas' : 'Scroll bawah');
      let timer: number | undefined;
      let lastTouchTs = 0;
      const fire = () => sendScroll(0, dir * 32, false);
      const stop = () => {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
          sendScroll(0, 0, true);
        }
      };
      holdStoppers.add(stop);
      b.addEventListener(
        'touchstart',
        (e) => {
          e.preventDefault();
          lastTouchTs = Date.now();
          stop();
          fire();
          timer = window.setInterval(fire, 65);
        },
        { passive: false },
      );
      b.addEventListener('touchend', () => {
        lastTouchTs = Date.now();
        stop();
      });
      b.addEventListener('touchcancel', () => {
        lastTouchTs = Date.now();
        stop();
      });
      b.addEventListener('mousedown', (e) => {
        if (Date.now() - lastTouchTs < 500) return;
        e.preventDefault();
        stop();
        fire();
        timer = window.setInterval(fire, 65);
      });
      b.addEventListener('mouseup', stop);
      b.addEventListener('mouseleave', stop);
      return b;
    };

    wsStripEl = document.createElement('div');
    wsStripEl.className = 'ws-strip';

    mediaToggleBtn = document.createElement('button');
    mediaToggleBtn.type = 'button';
    mediaToggleBtn.className = 'btn sm';
    mediaToggleBtn.innerHTML = MEDIA_SVG;
    mediaToggleBtn.title = 'Panel Media, Volume & Kecerahan';
    mediaToggleBtn.setAttribute('aria-label', 'Panel Media, Volume & Kecerahan');
    mediaToggleBtn.addEventListener('click', () => {
      setSubMode(subMode === 'media' ? 'touchpad' : 'media');
    });

    kbdToggleBtn = document.createElement('button');
    kbdToggleBtn.type = 'button';
    kbdToggleBtn.className = 'btn sm';
    kbdToggleBtn.innerHTML = KBD_SVG;
    kbdToggleBtn.title = 'Full Laptop Keyboard Besar';
    kbdToggleBtn.setAttribute('aria-label', 'Full Laptop Keyboard Besar');
    kbdToggleBtn.addEventListener('click', () => {
      setSubMode(subMode === 'keyboard' ? 'touchpad' : 'keyboard');
    });

    const scToggleBtn = document.createElement('button');
    scToggleBtn.type = 'button';
    scToggleBtn.className = 'btn sm';
    scToggleBtn.textContent = '⌘';
    scToggleBtn.title = 'Shortcut Hyprland';
    scToggleBtn.setAttribute('aria-label', 'Shortcut Hyprland');
    scToggleBtn.addEventListener('click', () => {
      if (!moveBar.classList.contains('hidden')) {
        moveBar.classList.add('hidden');
      } else {
        scBar.classList.toggle('hidden');
      }
    });

    wsRow.append(
      mkScrollHold('▲', -1),
      mkScrollHold('▼', 1),
      wsStripEl,
      mediaToggleBtn,
      kbdToggleBtn,
      scToggleBtn,
    );
    container.appendChild(wsRow);

    // 7. Bottom Dock: VN Mic + Fast Native Keyboard Input + Real Enter
    dockEl = document.createElement('div');
    dockEl.className = 'screen-dock';

    micBtnDock = document.createElement('button');
    micBtnDock.type = 'button';
    micBtnDock.className = 'mic-btn';
    micBtnDock.innerHTML = MIC_SVG;
    micBtnDock.title = 'VN / Mic HP langsung ke laptop';
    micBtnDock.setAttribute('aria-label', 'Mulai VN Mic');
    micBtnDock.addEventListener('click', () => toggleMic());

    typeInputEl = document.createElement('input');
    typeInputEl.type = 'text';
    typeInputEl.className = 'prompt-input';
    typeInputEl.placeholder = 'Ketik cepat / tekan mic VN...';
    typeInputEl.autocomplete = 'off';
    typeInputEl.setAttribute('aria-label', 'Ketik teks ke laptop');
    typeInputEl.setAttribute('enterkeyhint', 'send');

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'btn primary';
    sendBtn.style.minWidth = '44px';
    sendBtn.textContent = '↵';
    sendBtn.title = 'Kirim teks / Enter';
    sendBtn.setAttribute('aria-label', 'Kirim teks atau Enter');

    typeInputEl.addEventListener('input', () => {
      sendBtn.textContent = typeInputEl?.value.trim() ? 'Kirim' : '↵';
    });
    typeInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void sendTextOrEnter(sendBtn);
      }
    });
    sendBtn.addEventListener('click', () => void sendTextOrEnter(sendBtn));

    dockEl.append(micBtnDock, typeInputEl, sendBtn);
    container.appendChild(dockEl);

    // 8. Remote Settings & Gesture Guide Popover (triggered by ⚙ Remote in topbar)
    settingsBackdropEl = document.createElement('div');
    settingsBackdropEl.className = 'popover-backdrop hidden';
    settingsBackdropEl.addEventListener('click', (e) => {
      if (e.target === settingsBackdropEl) {
        settingsBackdropEl?.classList.add('hidden');
      }
    });

    const menuEl = document.createElement('div');
    menuEl.className = 'popover-menu';
    menuEl.setAttribute('role', 'dialog');
    menuEl.setAttribute('aria-label', 'Pengaturan Remote');
    settingsBackdropEl.appendChild(menuEl);
    container.appendChild(settingsBackdropEl);

    const renderSettings = () => {
      menuEl.innerHTML = '';

      const sensLabel = document.createElement('div');
      sensLabel.className = 'popover-label';
      sensLabel.textContent = 'Sensitivitas Touchpad';

      const sensRow = document.createElement('div');
      sensRow.className = 'popover-presets cols-4';
      for (const val of [0.7, 1.0, 1.4, 1.8]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `popover-item${Math.abs(settings.sensitivity - val) < 0.05 ? ' active' : ''}`;
        b.textContent = `${val}×`;
        b.addEventListener('click', () => {
          settings.sensitivity = val;
          saveSettings(settings);
          renderSettings();
          showToast(`Sensitivitas ${val}×`);
        });
        sensRow.appendChild(b);
      }
      menuEl.append(sensLabel, sensRow);

      const optLabel = document.createElement('div');
      optLabel.className = 'popover-label';
      optLabel.textContent = 'Opsi Touchpad';

      const optList = document.createElement('div');
      optList.className = 'popover-list';

      const natBtn = document.createElement('button');
      natBtn.type = 'button';
      natBtn.className = `popover-item${settings.naturalScroll ? ' active' : ''}`;
      natBtn.textContent = settings.naturalScroll
        ? '✓ Natural Scroll (Arah HP)'
        : 'Scroll Standar (Laptop)';
      natBtn.addEventListener('click', () => {
        settings.naturalScroll = !settings.naturalScroll;
        saveSettings(settings);
        renderSettings();
      });

      const fourBtn = document.createElement('button');
      fourBtn.type = 'button';
      fourBtn.className = 'popover-item';
      fourBtn.textContent =
        settings.fourFingerMode === 'move'
          ? '4 Jari: Geser Window Live'
          : '4 Jari: Pindah WS + Volume';
      fourBtn.addEventListener('click', () => {
        settings.fourFingerMode = settings.fourFingerMode === 'move' ? 'media_ws' : 'move';
        saveSettings(settings);
        renderSettings();
        showToast(
          settings.fourFingerMode === 'move'
            ? '4 Jari → Geser Window Live'
            : '4 Jari → Pindah WS & Volume',
        );
      });

      const fullPadBtn = document.createElement('button');
      fullPadBtn.type = 'button';
      fullPadBtn.className = `popover-item${settings.hideMediaBar ? ' active' : ''}`;
      fullPadBtn.textContent = settings.hideMediaBar
        ? '✓ Full Touchpad (Bar Atas Sembunyi)'
        : 'Tampilkan Bar Media Atas';
      fullPadBtn.addEventListener('click', () => {
        settings.hideMediaBar = !settings.hideMediaBar;
        saveSettings(settings);
        renderSettings();
        renderStatusUi();
      });

      optList.append(natBtn, fourBtn, fullPadBtn);
      menuEl.append(optLabel, optList);

      const guideLabel = document.createElement('div');
      guideLabel.className = 'popover-label';
      guideLabel.textContent = 'Panduan Gestur';

      const fourDesc =
        settings.fourFingerMode === 'move'
          ? '4F: Tap Play/Pause · Geser Window Live'
          : '4F: Tap Play/Pause · ◄► Pindah WS · ▲▼ Vol';
      const guideBox = document.createElement('div');
      guideBox.className = 'popover-meta remote-guide';
      guideBox.innerHTML =
        '1F: Gerak · Tap Klik · 2×Tap Drag<br>' +
        '2F: Tap Kanan · Scroll 2D · Cubit Zoom<br>' +
        '3F: Tap Tengah · ◄► WS · ▲ App · ▼ FS<br>' +
        fourDesc;
      menuEl.append(guideLabel, guideBox);
    };
    renderSettingsFn = renderSettings;

    renderSettings();
    renderWorkspaces();
    renderStatusUi();
    audioOut.onChange(renderAudioUi);
    setSubMode('touchpad');

    window.addEventListener('blur', () => {
      stopAllHolds();
      resetGestureState();
      laptopKbd?.resetModifiers();
      if (active) sendReleaseAll();
    });
    document.addEventListener('visibilitychange', () => {
      if (!active) return;
      if (document.visibilityState === 'hidden') {
        stopPolling();
        window.clearTimeout(reconnectTimer);
        stopAllHolds();
        resetGestureState();
        laptopKbd?.resetModifiers();
        sendReleaseAll();
        disconnectWs();
      } else {
        reconnectAttempt = 0;
        connectWs();
        void refreshRemoteStatus();
        startPolling();
      }
    });
  }

  return {
    mount,
    onActivate() {
      active = true;
      reconnectAttempt = 0;
      void api<{ exited_dual?: boolean }>('/api/vnc/stop', { method: 'POST' })
        .then((res) => {
          if (res?.exited_dual) {
            showToast('Dual dimatikan — semua layar kembali ke Laptop');
          }
          if (active) {
            void refreshWorkspaces();
          }
        })
        .catch(() => {});
      connectWs();
      void refreshWorkspaces();
      void refreshRemoteStatus();
      startPolling();
    },
    onDeactivate() {
      active = false;
      stopPolling();
      stopAllHolds();
      resetGestureFn?.();
      virtualMic.stop();
      window.clearTimeout(pendingEnterTimer);
      pendingEnterTimer = undefined;
      laptopKbd?.resetModifiers();
      settingsBackdropEl?.classList.add('hidden');
      disconnectWs();
    },
    openSettingsMenu() {
      if (!settingsBackdropEl) return;
      if (settingsBackdropEl.classList.contains('hidden')) dismissToast();
      renderSettingsFn?.();
      settingsBackdropEl.classList.toggle('hidden');
    },
    async refreshState() {
      await Promise.all([refreshWorkspaces(), refreshRemoteStatus()]);
    },
    toggleMic,
    isMicRecording: () => virtualMic.isActive(),
    sendEnter() {
      sendEnterWithMicStop();
    },
    updateWorkspaces(activeId, list) {
      activeWs = activeId;
      workspaces = list;
      renderWorkspaces();
    },
  };
}
