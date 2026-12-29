import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { api, dismissToast, showToast, storageGet, storageSet, wsUrl } from './api';
import { createLaptopKeyboard, LaptopKeyboardController } from './laptop_kbd';
import { createTermKeyTranslator } from './term_keys';
import type { VirtualMicStreamer } from './mic_stream';
import { MIC_SVG, STOP_SVG, VoiceListener } from './voice';

const KBD_SVG =
  '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8"/></svg>';

export interface TmuxSession {
  name: string;
  windows: number;
  attached: boolean;
}

export interface TerminalController {
  mount(container: HTMLElement): void;
  onActivate(): void;
  onDeactivate(): void;
  fit(): void;
  createNewSession(): void;
  sendCommand(text: string): void;
  sendEnter(): void;
  toggleVirtualMic(): void;
  isVirtualMicRecording(): boolean;
  setPromptText(text: string): void;
  openMenu(): void;
  getCurrentSession(): string;
  focusPrompt(): void;
  toggleLaptopKbd(): void;
  destroy(): void;
}

const FONT_STEPS = [12, 14, 16];
const RECONNECT_DELAYS_MS = [1200, 2000, 3500, 6000, 10000];
const HEARTBEAT_INTERVAL_MS = 5000;
const HEARTBEAT_TIMEOUT_MS = 12000;
const CONNECT_TIMEOUT_MS = 10000;
const PROBE_STALE_MS = 4000;
const PROBE_TIMEOUT_MS = 3500;
const SESSION_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

function loadFontSize(): number {
  const raw = Number(storageGet('rd_font_size'));
  return FONT_STEPS.includes(raw) ? raw : 14;
}

function loadSessionName(): string {
  const raw = storageGet('rd_tmux_session') || 'vibe';
  return SESSION_NAME_RE.test(raw) ? raw : 'vibe';
}

export function createTerminalPanel(opts: {
  voice: VoiceListener;
  onStatus: (online: boolean, session: string) => void;
  onVoiceTranscript: (text: string) => void;
  onMicChange?: (active: boolean) => void;
  onUnauthorized?: () => void;
}): TerminalController {
  let term: Terminal | null = null;
  let fitAddon: FitAddon | null = null;
  let socket: WebSocket | null = null;
  let wsGen = 0;
  let currentSession = loadSessionName();
  let lastConnectedSession: string | null = null;
  let userPickedSession = false;
  let fontSize = loadFontSize();
  let reconnectTimer: number | undefined;
  let reconnectAttempt = 0;
  let enterTimer: number | undefined;
  let settleResizeTimer: number | undefined;
  let heartbeatTimer: number | undefined;
  let probePendingTimer: number | undefined;
  let connectStartedTs = 0;
  let lastRxTs = 0;
  let sessions: TmuxSession[] = [];
  let stageEl: HTMLElement | null = null;
  let quickKeysEl: HTMLElement | null = null;
  let moveBarEl: HTMLElement | null = null;
  let promptBarEl: HTMLElement | null = null;
  let promptInputEl: HTMLTextAreaElement | null = null;
  let micBtnEl: HTMLButtonElement | null = null;
  let kbdToggleBtnEl: HTMLButtonElement | null = null;
  let scToggleBtnEl: HTMLButtonElement | null = null;
  let sendBtnEl: HTMLButtonElement | null = null;
  let popoverKbdBtnEl: HTMLButtonElement | null = null;
  let laptopKbd: LaptopKeyboardController | null = null;
  let popoverBackdropEl: HTMLElement | null = null;
  let popoverListEl: HTMLElement | null = null;
  let activatedOnce = false;
  let termActive = false;

  const repeatStoppers = new Set<() => void>();
  let stopScrollMomentumFn: (() => void) | null = null;
  let emitScrollFn: ((up: boolean, clientX?: number, clientY?: number) => void) | null = null;
  const termKeys = createTermKeyTranslator((seq) => {
    sendRaw(seq);
  });

  let cleanupListeners: (() => void) | null = null;

  function stopAllRepeats(): void {
    stopScrollMomentumFn?.();
    for (const stop of repeatStoppers) {
      stop();
    }
  }

  function clearEnterTimer(): void {
    window.clearTimeout(enterTimer);
    enterTimer = undefined;
  }

  function clearSettleResizeTimer(): void {
    window.clearTimeout(settleResizeTimer);
    settleResizeTimer = undefined;
  }

  function stopHeartbeat(): void {
    window.clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
    window.clearTimeout(probePendingTimer);
    probePendingTimer = undefined;
  }

  function clearProbeTimer(): void {
    window.clearTimeout(probePendingTimer);
    probePendingTimer = undefined;
  }

  const textEncoder = new TextEncoder();
  let lastSentCols = 0;
  let lastSentRows = 0;
  let resizeRaf = 0;

  function sendRaw(data: string): boolean {
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(textEncoder.encode(data));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function sendPing(ws: WebSocket): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify({ type: 'ping' }));
      return true;
    } catch {
      return false;
    }
  }

  function sendResize(force = false): void {
    if (!term || !fitAddon || !stageEl) return;
    if (stageEl.offsetWidth === 0 || stageEl.offsetHeight === 0) return;
    const prevCols = term.cols;
    const prevRows = term.rows;
    const buf = term.buffer.active;
    const atBottom = buf.viewportY >= buf.baseY - 1;
    fitAddon.fit();
    const fitChanged = term.cols !== prevCols || term.rows !== prevRows;
    if (atBottom && (fitChanged || force)) {
      term.scrollToBottom();
    }
    const wsDelta = term.cols !== lastSentCols || term.rows !== lastSentRows;
    if (term.rows > 0 && (fitChanged || force)) {
      term.refresh(0, term.rows - 1);
    }
    if (termActive && socket && socket.readyState === WebSocket.OPEN && (wsDelta || force)) {
      lastSentCols = term.cols;
      lastSentRows = term.rows;
      socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    }
  }

  function scheduleResize(): void {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      if (
        termActive &&
        document.visibilityState !== 'hidden' &&
        stageEl &&
        stageEl.offsetWidth > 0 &&
        stageEl.offsetHeight > 0
      ) {
        sendResize(false);
      }
    });
  }

  function syncSendBtn(): void {
    if (!sendBtnEl || !promptInputEl) return;
    sendBtnEl.textContent = promptInputEl.value.trim() ? 'Send' : '↵';
  }

  function autoResizeInput(): void {
    if (!promptInputEl) return;
    promptInputEl.style.height = 'auto';
    promptInputEl.style.height = `${Math.min(promptInputEl.scrollHeight, 100)}px`;
    syncSendBtn();
  }

  function syncQuickKeysVisibility(): void {
    if (!quickKeysEl) return;
    const hidePref = storageGet('rd_keys_hidden') === '1';
    const kbdOpen = laptopKbd?.isVisible() ?? false;
    const moveOpen = moveBarEl ? !moveBarEl.classList.contains('hidden') : false;
    if (kbdOpen) {
      quickKeysEl.classList.add('hidden');
      moveBarEl?.classList.add('hidden');
    } else {
      quickKeysEl.classList.toggle('hidden', hidePref || moveOpen);
    }
    scToggleBtnEl?.classList.toggle('active-lock', !kbdOpen && (!hidePref || moveOpen));
  }

  function openLaptopKbd(): void {
    if (!laptopKbd || laptopKbd.isVisible()) return;
    stopAllRepeats();
    opts.voice.stop();
    promptInputEl?.blur();
    if (term?.textarea) {
      term.textarea.setAttribute('inputmode', 'none');
      term.textarea.blur();
    }
    moveBarEl?.classList.add('hidden');
    promptBarEl?.classList.add('hidden');
    laptopKbd.show();
    syncQuickKeysVisibility();
    kbdToggleBtnEl?.classList.add('active-lock');
    if (popoverKbdBtnEl) popoverKbdBtnEl.textContent = 'Tutup Keyboard Laptop';
    requestAnimationFrame(() => sendResize());
  }

  function closeLaptopKbd(focusNative = false): void {
    if (!laptopKbd) return;
    termKeys.reset();
    laptopKbd.hide();
    if (term?.textarea) {
      term.textarea.removeAttribute('inputmode');
    }
    promptBarEl?.classList.remove('hidden');
    syncQuickKeysVisibility();
    kbdToggleBtnEl?.classList.remove('active-lock');
    if (popoverKbdBtnEl) popoverKbdBtnEl.textContent = 'Keyboard Laptop';
    if (focusNative) {
      term?.focus();
    }
    requestAnimationFrame(() => sendResize());
  }

  function toggleQuickKeysBar(): void {
    if (laptopKbd?.isVisible()) {
      storageSet('rd_keys_hidden', '0');
      closeLaptopKbd();
      return;
    }
    if (moveBarEl && !moveBarEl.classList.contains('hidden')) {
      moveBarEl.classList.add('hidden');
      storageSet('rd_keys_hidden', '1');
    } else {
      const nextHidden = storageGet('rd_keys_hidden') !== '1';
      storageSet('rd_keys_hidden', nextHidden ? '1' : '0');
    }
    syncQuickKeysVisibility();
    requestAnimationFrame(() => sendResize());
  }

  function toggleLaptopKbd(): void {
    if (!laptopKbd) return;
    if (laptopKbd.isVisible()) closeLaptopKbd();
    else openLaptopKbd();
  }

  async function refreshSessions(autoSelectAgy = false): Promise<void> {
    try {
      const res = await api<{ sessions: TmuxSession[] }>('/api/tmux');
      sessions = res.sessions;
      if (
        autoSelectAgy &&
        termActive &&
        !socket &&
        !userPickedSession &&
        document.visibilityState !== 'hidden'
      ) {
        const agySess = sessions.find((s) => s.name.startsWith('agy-'));
        if (agySess && agySess.name !== currentSession) {
          connectSession(agySess.name);
          return;
        }
      }
      renderMenuSessions();
    } catch {
      // ignore transient error
    }
  }

  function renderMenuSessions(): void {
    if (!popoverListEl) return;
    popoverListEl.innerHTML = '';

    const names = new Set(sessions.map((s) => s.name));
    names.add(currentSession);

    for (const name of names) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `popover-item${name === currentSession ? ' active' : ''}`;
      btn.textContent = name;
      btn.addEventListener('click', () => {
        userPickedSession = true;
        popoverBackdropEl?.classList.add('hidden');
        if (name !== currentSession) connectSession(name);
      });
      popoverListEl.appendChild(btn);
    }
  }

  function openOnLaptopScreen(sessionName: string): void {
    void api('/api/hypr/action', {
      method: 'POST',
      body: JSON.stringify({ action: 'show_tmux', arg: sessionName }),
    })
      .then(() => showToast(`'${sessionName}' tampil di layar laptop`))
      .catch((e: Error) => showToast(`Gagal tampilkan di laptop: ${e.message}`));
  }

  function createNewSession(): void {
    userPickedSession = true;
    const existing = new Set(sessions.map((s) => s.name));
    let idx = Math.max(1, sessions.length + 1);
    let candidate = `vibe-${idx}`;
    while (existing.has(candidate)) {
      idx += 1;
      candidate = `vibe-${idx}`;
    }
    popoverBackdropEl?.classList.add('hidden');
    connectSession(candidate);
    openOnLaptopScreen(candidate);
  }

  function detachSession(): void {
    wsGen += 1;
    clearEnterTimer();
    clearSettleResizeTimer();
    stopHeartbeat();
    stopAllRepeats();
    window.clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    if (socket) {
      const ws = socket;
      socket = null;
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
    }
    opts.onStatus(false, currentSession);
  }

  function recoverDeadSocket(ws: WebSocket, myGen: number, showNotice: boolean): void {
    if (myGen !== wsGen || socket !== ws) return;
    clearEnterTimer();
    clearSettleResizeTimer();
    stopHeartbeat();
    socket = null;
    try {
      ws.close();
    } catch {
      // ignore close errors
    }
    if (!termActive || document.visibilityState === 'hidden') return;
    opts.onStatus(false, currentSession);
    if (showNotice) {
      showToast('Koneksi terminal macet — menyambung ulang...');
    }
    connectSession(currentSession);
  }

  function startHeartbeat(ws: WebSocket, myGen: number): void {
    stopHeartbeat();
    heartbeatTimer = window.setInterval(() => {
      if (myGen !== wsGen || socket !== ws || !termActive || document.visibilityState === 'hidden') {
        stopHeartbeat();
        return;
      }
      if (ws.readyState === WebSocket.CONNECTING) {
        if (Date.now() - connectStartedTs > CONNECT_TIMEOUT_MS) {
          recoverDeadSocket(ws, myGen, false);
        }
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastRxTs > HEARTBEAT_TIMEOUT_MS) {
        recoverDeadSocket(ws, myGen, true);
        return;
      }
      if (!sendPing(ws)) {
        recoverDeadSocket(ws, myGen, true);
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function probeSocketLiveness(): void {
    if (!termActive || document.visibilityState === 'hidden') return;
    if (term && term.rows > 0) {
      term.refresh(0, term.rows - 1);
    }
    if (
      !socket ||
      socket.readyState === WebSocket.CLOSED ||
      socket.readyState === WebSocket.CLOSING
    ) {
      connectSession(currentSession);
      return;
    }
    if (socket.readyState === WebSocket.CONNECTING) {
      if (Date.now() - connectStartedTs > CONNECT_TIMEOUT_MS) {
        recoverDeadSocket(socket, wsGen, false);
      }
      return;
    }
    if (Date.now() - lastRxTs > PROBE_STALE_MS && probePendingTimer === undefined) {
      const ws = socket;
      const myGen = wsGen;
      const sentAt = Date.now();
      if (!sendPing(ws)) {
        recoverDeadSocket(ws, myGen, true);
        return;
      }
      probePendingTimer = window.setTimeout(() => {
        probePendingTimer = undefined;
        if (myGen !== wsGen || socket !== ws || !termActive || document.visibilityState === 'hidden') {
          return;
        }
        if (lastRxTs < sentAt) {
          recoverDeadSocket(ws, myGen, true);
        }
      }, PROBE_TIMEOUT_MS);
    }
  }

  function scheduleReconnect(gen: number): void {
    window.clearTimeout(reconnectTimer);
    const delay =
      RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      if (gen !== wsGen || !termActive || document.visibilityState === 'hidden' || socket) {
        return;
      }
      if (reconnectAttempt >= 3) {
        void fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((me: { authenticated?: boolean } | null) => {
            if (me && me.authenticated === false) {
              opts.onUnauthorized?.();
              return;
            }
            if (gen === wsGen && termActive && document.visibilityState !== 'hidden' && !socket) {
              connectSession(currentSession);
            }
          })
          .catch(() => {
            if (gen === wsGen && termActive && document.visibilityState !== 'hidden' && !socket) {
              connectSession(currentSession);
            }
          });
        return;
      }
      connectSession(currentSession);
    }, delay);
  }

  function connectSession(name: string): void {
    const safeName = SESSION_NAME_RE.test(name) ? name : 'vibe';
    const switchingSession = lastConnectedSession !== null && lastConnectedSession !== safeName;
    currentSession = safeName;
    storageSet('rd_tmux_session', safeName);
    renderMenuSessions();

    const myGen = ++wsGen;
    clearEnterTimer();
    clearSettleResizeTimer();
    stopHeartbeat();
    window.clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    if (socket) {
      const prev = socket;
      socket = null;
      try {
        prev.close();
      } catch {
        // ignore close errors
      }
    }

    if (!termActive || document.visibilityState === 'hidden') return;
    if (!term || !fitAddon) return;
    if (stageEl && stageEl.offsetWidth > 0 && stageEl.offsetHeight > 0) {
      fitAddon.fit();
    }
    const cols = term.cols || 80;
    const rows = term.rows || 24;
    lastSentCols = cols;
    lastSentRows = rows;

    if (switchingSession) {
      term.reset();
    }
    let needsFreshReset = !switchingSession && lastConnectedSession !== null;
    let needsFirstRefresh = true;

    opts.onStatus(false, safeName);

    const url = wsUrl(`/ws/term?session=${encodeURIComponent(safeName)}&cols=${cols}&rows=${rows}`);
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    socket = ws;
    connectStartedTs = Date.now();
    lastRxTs = connectStartedTs;
    startHeartbeat(ws, myGen);

    ws.addEventListener('open', () => {
      if (myGen !== wsGen || socket !== ws || !termActive || document.visibilityState === 'hidden') {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      reconnectAttempt = 0;
      lastConnectedSession = safeName;
      lastRxTs = Date.now();
      clearProbeTimer();
      opts.onStatus(true, safeName);
      sendResize(false);
      clearSettleResizeTimer();
      settleResizeTimer = window.setTimeout(() => {
        settleResizeTimer = undefined;
        if (myGen === wsGen && socket === ws && termActive && document.visibilityState !== 'hidden') {
          sendResize(false);
        }
      }, 220);
      void refreshSessions();
    });

    ws.addEventListener('message', (ev) => {
      if (myGen !== wsGen || socket !== ws || !term) return;
      lastRxTs = Date.now();
      clearProbeTimer();
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data) as { type?: string };
          if (msg && msg.type === 'pong') return;
        } catch {
          // Not JSON control message; fall through and render raw text
        }
      }
      if (needsFreshReset) {
        needsFreshReset = false;
        term.reset();
      }
      const onDone = needsFirstRefresh
        ? () => {
            if (term && term.rows > 0) {
              term.refresh(0, term.rows - 1);
            }
          }
        : undefined;
      needsFirstRefresh = false;
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data), onDone);
      } else if (typeof ev.data === 'string') {
        term.write(ev.data, onDone);
      }
    });

    ws.addEventListener('close', () => {
      if (myGen !== wsGen) return;
      clearSettleResizeTimer();
      stopHeartbeat();
      socket = null;
      if (!termActive || document.visibilityState === 'hidden') return;
      opts.onStatus(false, currentSession);
      scheduleReconnect(myGen);
    });

    ws.addEventListener('error', () => {
      if (myGen !== wsGen || socket !== ws) return;
      opts.onStatus(false, currentSession);
    });
  }

  function sendCommand(text: string): boolean {
    const clean = text.trim();
    if (!clean) {
      return sendRaw('\r');
    }
    const ok = sendRaw(clean);
    if (!ok) {
      showToast('Terminal terputus — coba lagi sebentar');
      return false;
    }
    const myGen = wsGen;
    clearEnterTimer();
    enterTimer = window.setTimeout(() => {
      enterTimer = undefined;
      if (myGen === wsGen && termActive) {
        sendRaw('\r');
      }
    }, 45);
    return true;
  }

  function sendPrompt(): void {
    opts.voice.stop();
    if (!promptInputEl) return;
    if (!sendCommand(promptInputEl.value)) {
      return;
    }
    promptInputEl.value = '';
    promptInputEl.style.height = 'auto';
    syncSendBtn();
    promptInputEl.blur();
  }

  function setPromptText(text: string): void {
    if (!promptInputEl) return;
    promptInputEl.value = text;
    autoResizeInput();
  }

  function mount(container: HTMLElement): void {
    cleanupListeners?.();
    repeatStoppers.clear();
    laptopKbd?.destroy();
    laptopKbd = null;
    term?.dispose();
    term = null;
    container.innerHTML = '';

    stageEl = document.createElement('div');
    stageEl.className = 'term-stage';
    container.appendChild(stageEl);

    // Full zero-video shortcut bar (Term keys + Screen Hyprland shortcuts, hideable in 1 tap via ⌘ or ×)
    const keysHidden = storageGet('rd_keys_hidden') === '1';
    quickKeysEl = document.createElement('div');
    quickKeysEl.className = `quick-keys${keysHidden ? ' hidden' : ''}`;

    moveBarEl = document.createElement('div');
    moveBarEl.className = 'quick-keys move-keys hidden';

    const dispatchHypr = (action: string, arg?: string, toastMsg?: string, silent = false) => {
      void api<{ label: string }>('/api/hypr/action', {
        method: 'POST',
        body: JSON.stringify(arg ? { action, arg } : { action }),
      })
        .then((r) => {
          if (!silent) showToast(toastMsg || r.label);
        })
        .catch((e: Error) => {
          if (!silent) showToast(e.message);
        });
    };

    const renderMoveBar = () => {
      if (!moveBarEl) return;
      moveBarEl.innerHTML = '';

      const tag = document.createElement('span');
      tag.className = 'qkey-label';
      tag.textContent = 'Sup+⇧';
      moveBarEl.appendChild(tag);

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
          moveBarEl?.classList.add('hidden');
          syncQuickKeysVisibility();
          dispatchHypr(action, arg, toastMsg || label);
        });
        moveBarEl?.appendChild(b);
      };

      moveBtn('‹', 'move_ws_prev', undefined, 'Pindah jendela → kiri', 'num');
      for (let n = 1; n <= 10; n += 1) {
        moveBtn(String(n), 'move_ws_goto', String(n), `Sup+⇧+${n} → Layar ${n}`, 'num');
      }
      moveBtn('+', 'move_ws_empty', undefined, 'Pindah jendela → layar baru', 'num');
      moveBtn('›', 'move_ws_next', undefined, 'Pindah jendela → kanan', 'num');

      const closeMove = document.createElement('button');
      closeMove.type = 'button';
      closeMove.className = 'qkey num';
      closeMove.textContent = '×';
      closeMove.title = 'Kembali ke shortcut';
      closeMove.setAttribute('aria-label', 'Tutup pemilih workspace');
      closeMove.addEventListener('click', () => {
        moveBarEl?.classList.add('hidden');
        storageSet('rd_keys_hidden', '0');
        syncQuickKeysVisibility();
        requestAnimationFrame(() => sendResize());
      });
      moveBarEl.appendChild(closeMove);
    };

    const keys: Array<{
      label: string;
      seq?: string;
      cmd?: string;
      hypr?: string;
      arg?: string;
      scrollDir?: 'up' | 'down';
      title?: string;
      danger?: boolean;
      repeat?: boolean;
      openMove?: boolean;
    }> = [
      { label: 'agy', cmd: 'agy', title: 'Jalankan agy di sesi ini' },
      { label: 'Ctrl+Alt', seq: '\x1b[15~', title: 'F5 / agy voice toggle' },
      { label: '⇞', scrollDir: 'up', repeat: true, title: 'Scroll atas terminal' },
      { label: '⇟', scrollDir: 'down', repeat: true, title: 'Scroll bawah terminal' },
      { label: '⌫', seq: '\x7f', repeat: true, title: 'Backspace' },
      { label: 'Alt+⌫', seq: '\x1b\x7f', repeat: true, title: 'Hapus satu kata' },
      { label: 'Clr', seq: '\x05\x15', danger: true, title: 'Bersihkan baris prompt' },
      { label: '←', seq: '\x1b[D', repeat: true, title: 'Panah kiri' },
      { label: '↑', seq: '\x1b[A', repeat: true, title: 'Panah atas' },
      { label: '↓', seq: '\x1b[B', repeat: true, title: 'Panah bawah' },
      { label: '→', seq: '\x1b[C', repeat: true, title: 'Panah kanan' },
      { label: 'ESC', seq: '\x1b', title: 'Escape' },
      { label: 'TAB', seq: '\t', title: 'Tab' },
      { label: '⇧Tab', seq: '\x1b[Z', title: 'Shift+Tab' },
      { label: '↵', seq: '\r', title: 'Enter' },
      { label: '^C', seq: '\x03', danger: true, title: 'Hentikan proses (Ctrl+C)' },
      { label: '^Z', seq: '\x1a', title: 'Undo / Suspend (Ctrl+Z)' },
      { label: '^⇧Z', hypr: 'send_key', arg: 'ctrl_shift_z', title: 'Redo di laptop (Ctrl+Shift+Z)' },
      { label: '^D', seq: '\x04', danger: true, title: 'EOF / keluar shell (Ctrl+D)' },
      { label: '^L', seq: '\x0c', title: 'Bersihkan layar terminal' },
      { label: 'Sup+Q', hypr: 'close_window', danger: true, title: 'Tutup jendela aktif di laptop' },
      { label: '^W', hypr: 'send_key', arg: 'ctrl_w', danger: true, title: 'Tutup tab di laptop (Ctrl+W)' },
      { label: '^T', hypr: 'send_key', arg: 'ctrl_t', title: 'Tab baru di laptop (Ctrl+T)' },
      { label: 'Sup+⇧', openMove: true, title: 'Pindah jendela ke workspace 1–10' },
      { label: 'Sup+T', hypr: 'open_terminal', title: 'Buka terminal baru di laptop' },
      { label: 'Sup+A', hypr: 'app_launcher', title: 'Buka app launcher di laptop' },
      { label: 'Sup+F', hypr: 'fullscreen', title: 'Fullscreen jendela aktif di laptop' },
      { label: 'Alt+Tab', hypr: 'cycle_window', title: 'Ganti jendela di laptop' },
      { label: '🔉', hypr: 'vol_down', repeat: true, title: 'Volume laptop turun' },
      { label: '🔊', hypr: 'vol_up', repeat: true, title: 'Volume laptop naik' },
      { label: '🔇', hypr: 'vol_mute', title: 'Mute / Unmute laptop' },
      { label: '⏯', hypr: 'media_play_pause', title: 'Play / Pause media laptop' },
    ];

    for (const k of keys) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `qkey${k.danger ? ' danger' : ''}`;
      b.textContent = k.label;
      if (k.title) {
        b.title = k.title;
        b.setAttribute('aria-label', k.title);
      }

      const fire = (silent = false) => {
        if (k.openMove) {
          renderMoveBar();
          moveBarEl?.classList.remove('hidden');
          syncQuickKeysVisibility();
          requestAnimationFrame(() => sendResize());
          return;
        }
        if (k.scrollDir) {
          for (let i = 0; i < 3; i += 1) {
            emitScrollFn?.(k.scrollDir === 'up');
          }
          return;
        }
        if (k.hypr) {
          dispatchHypr(k.hypr, k.arg, k.label, silent);
        } else if (k.cmd) {
          sendCommand(k.cmd);
        } else if (k.seq) {
          sendRaw(k.seq);
        }
      };

      if (k.repeat) {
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

        // Swipe-safe hold-repeat so horizontal scrolling of shortcut bar stays smooth
        b.addEventListener(
          'touchstart',
          (e) => {
            const t = e.touches[0];
            if (!t) return;
            clearTimers();
            touchActive = true;
            moved = false;
            repeated = false;
            startX = t.clientX;
            startY = t.clientY;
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
          const shouldFire = touchActive && !moved && !repeated;
          lastTouchTs = Date.now();
          clearTimers();
          if (shouldFire) fire(true);
        });
        b.addEventListener('touchcancel', () => {
          lastTouchTs = Date.now();
          clearTimers();
        });
        b.addEventListener('mousedown', (e) => {
          if (Date.now() - lastTouchTs < 500) return;
          e.preventDefault();
          if (mouseHeld) return;
          clearTimers();
          mouseHeld = true;
          fire(true);
          delayTimer = window.setTimeout(() => {
            repTimer = window.setInterval(() => fire(true), 85);
          }, 300);
        });
        b.addEventListener('mouseup', clearTimers);
        b.addEventListener('mouseleave', clearTimers);
      } else {
        b.addEventListener('click', () => fire(false));
      }
      quickKeysEl.appendChild(b);
    }

    const hideKeysBtn = document.createElement('button');
    hideKeysBtn.type = 'button';
    hideKeysBtn.className = 'qkey';
    hideKeysBtn.textContent = '×';
    hideKeysBtn.title = 'Sembunyikan shortcut';
    hideKeysBtn.setAttribute('aria-label', 'Sembunyikan shortcut bar');
    hideKeysBtn.addEventListener('click', () => {
      stopAllRepeats();
      storageSet('rd_keys_hidden', '1');
      syncQuickKeysVisibility();
      requestAnimationFrame(() => sendResize());
      showToast('Shortcut disembunyikan (tap ⌘ untuk buka)');
    });
    quickKeysEl.appendChild(hideKeysBtn);

    container.append(quickKeysEl, moveBarEl);

    promptBarEl = document.createElement('div');
    promptBarEl.className = 'prompt-bar term-prompt-bar';

    micBtnEl = document.createElement('button');
    micBtnEl.type = 'button';
    micBtnEl.className = 'btn mic-btn';
    micBtnEl.innerHTML = MIC_SVG;
    micBtnEl.setAttribute('aria-label', 'Voice command atau dikte');
    micBtnEl.addEventListener('click', () => {
      opts.voice.toggle({
        onStateChange: (rec) => {
          micBtnEl?.classList.toggle('recording', rec);
          if (micBtnEl) micBtnEl.innerHTML = rec ? STOP_SVG : MIC_SVG;
        },
        onInterim: (text) => {
          if (promptInputEl) {
            promptInputEl.value = text;
            autoResizeInput();
          }
        },
        onFinal: (text) => {
          if (promptInputEl) {
            promptInputEl.value = '';
            promptInputEl.style.height = 'auto';
            syncSendBtn();
          }
          opts.onVoiceTranscript(text);
        },
      });
    });

    kbdToggleBtnEl = document.createElement('button');
    kbdToggleBtnEl.type = 'button';
    kbdToggleBtnEl.className = 'btn kbd-toggle-btn';
    kbdToggleBtnEl.innerHTML = KBD_SVG;
    kbdToggleBtnEl.title = 'Keyboard laptop compact';
    kbdToggleBtnEl.setAttribute('aria-label', 'Buka keyboard laptop');
    kbdToggleBtnEl.addEventListener('click', toggleLaptopKbd);

    scToggleBtnEl = document.createElement('button');
    scToggleBtnEl.type = 'button';
    scToggleBtnEl.className = `btn sc-toggle-btn${keysHidden ? '' : ' active-lock'}`;
    scToggleBtnEl.textContent = '⌘';
    scToggleBtnEl.title = 'Tampilkan / sembunyikan shortcut';
    scToggleBtnEl.setAttribute('aria-label', 'Toggle shortcut bar');
    scToggleBtnEl.addEventListener('click', toggleQuickKeysBar);

    promptInputEl = document.createElement('textarea');
    promptInputEl.className = 'prompt-input';
    promptInputEl.rows = 1;
    promptInputEl.placeholder = 'Ketik / mic...';
    promptInputEl.setAttribute('aria-label', 'Input perintah terminal');
    promptInputEl.addEventListener('input', autoResizeInput);
    promptInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendPrompt();
      }
    });

    sendBtnEl = document.createElement('button');
    sendBtnEl.type = 'button';
    sendBtnEl.className = 'btn primary term-send-btn';
    sendBtnEl.textContent = '↵';
    sendBtnEl.title = 'Tekan Enter / Kirim teks';
    sendBtnEl.setAttribute('aria-label', 'Kirim perintah atau tekan Enter');
    sendBtnEl.addEventListener('click', sendPrompt);

    promptBarEl.append(micBtnEl, kbdToggleBtnEl, scToggleBtnEl, promptInputEl, sendBtnEl);
    container.appendChild(promptBarEl);

    laptopKbd = createLaptopKeyboard({
      disableCtrlAltChord: true,
      sendRawKey: (keysym, code, down) => termKeys.handleKey(keysym, code, down),
      onClose: () => closeLaptopKbd(false),
      onSwitchNative: () => closeLaptopKbd(true),
      switchNativeLabel: '⌨ HP',
    });
    laptopKbd.element.classList.add('term-kbd');
    container.appendChild(laptopKbd.element);

    // Compact Popover Menu (only shown when user taps the session pill in topbar)
    popoverBackdropEl = document.createElement('div');
    popoverBackdropEl.className = 'popover-backdrop hidden';
    popoverBackdropEl.addEventListener('click', (e) => {
      if (e.target === popoverBackdropEl) popoverBackdropEl?.classList.add('hidden');
    });

    const menu = document.createElement('div');
    menu.className = 'popover-menu';

    const sLabel = document.createElement('div');
    sLabel.className = 'popover-label';
    sLabel.textContent = 'Terminal';

    popoverListEl = document.createElement('div');
    popoverListEl.className = 'popover-list';

    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'btn sm primary';
    newBtn.textContent = '+ Terminal Baru (Sync Layar)';
    newBtn.addEventListener('click', createNewSession);

    const showBtn = document.createElement('button');
    showBtn.type = 'button';
    showBtn.className = 'btn sm';
    showBtn.textContent = 'Tampilkan di Layar Laptop';
    showBtn.addEventListener('click', () => {
      popoverBackdropEl?.classList.add('hidden');
      openOnLaptopScreen(currentSession);
    });

    popoverKbdBtnEl = document.createElement('button');
    popoverKbdBtnEl.type = 'button';
    popoverKbdBtnEl.className = 'btn sm';
    popoverKbdBtnEl.textContent = 'Keyboard Laptop';
    popoverKbdBtnEl.addEventListener('click', () => {
      popoverBackdropEl?.classList.add('hidden');
      toggleLaptopKbd();
    });

    const resyncBtn = document.createElement('button');
    resyncBtn.type = 'button';
    resyncBtn.className = 'btn sm';
    resyncBtn.textContent = 'Re-sync Layar HP';
    resyncBtn.title = 'Sambung ulang & segarkan ukuran terminal ke layar HP';
    resyncBtn.setAttribute('aria-label', 'Segarkan tampilan dan ukuran terminal ke layar HP');
    resyncBtn.addEventListener('click', () => {
      popoverBackdropEl?.classList.add('hidden');
      showToast('Menyegarkan tampilan terminal...');
      connectSession(currentSession);
    });

    const row = document.createElement('div');
    row.className = 'popover-row';

    const keysBtn = document.createElement('button');
    keysBtn.type = 'button';
    keysBtn.className = 'btn sm';
    keysBtn.style.flex = '1';
    keysBtn.textContent = 'Shortcut Bar';
    keysBtn.addEventListener('click', () => {
      popoverBackdropEl?.classList.add('hidden');
      toggleQuickKeysBar();
    });

    const fontBtn = document.createElement('button');
    fontBtn.type = 'button';
    fontBtn.className = 'btn sm';
    fontBtn.textContent = 'Aa';
    fontBtn.setAttribute('aria-label', 'Ubah ukuran font terminal');
    fontBtn.addEventListener('click', () => {
      const idx = FONT_STEPS.indexOf(fontSize);
      fontSize = FONT_STEPS[(idx + 1) % FONT_STEPS.length];
      storageSet('rd_font_size', String(fontSize));
      if (term) {
        term.options.fontSize = fontSize;
        requestAnimationFrame(() => sendResize());
      }
      showToast(`Font ${fontSize}px`);
    });

    row.append(keysBtn, fontBtn);
    menu.append(sLabel, popoverListEl, newBtn, showBtn, resyncBtn, popoverKbdBtnEl, row);
    popoverBackdropEl.appendChild(menu);
    container.appendChild(popoverBackdropEl);

    term = new Terminal({
      fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize,
      lineHeight: 1.22,
      cursorBlink: true,
      scrollback: 1500,
      theme: {
        background: '#07080a',
        foreground: '#eef1f6',
        cursor: '#eef1f6',
        selectionBackground: 'rgba(238, 241, 246, 0.22)',
        black: '#111317',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#facc15',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#67e8f9',
        white: '#eef1f6',
      },
    });
    fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());
    term.open(stageEl);

    term.onData((data) => {
      sendRaw(data);
    });

    // Smooth mobile touch-drag scrolling (works for tmux/agy mouse tracking, alt-screen, AND plain scrollback)
    // while preserving short tap-to-focus on xterm's hidden textarea for direct mobile typing.
    const mapDelta = (rawDx: number, rawDy: number): [number, number] =>
      document.body.classList.contains('force-landscape') ? [rawDy, -rawDx] : [rawDx, rawDy];

    const emitScrollStep = (up: boolean, clientX?: number, clientY?: number): void => {
      if (!term) return;
      if (term.modes.mouseTrackingMode === 'none' && term.buffer.active.type === 'normal') {
        term.scrollLines(up ? -2 : 2);
        return;
      }
      const screenEl = stageEl?.querySelector<HTMLElement>('.xterm-screen') ?? stageEl;
      if (!screenEl) return;
      const rect = screenEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x =
        clientX !== undefined
          ? Math.max(rect.left + 1, Math.min(rect.right - 1, clientX))
          : rect.left + rect.width / 2;
      const y =
        clientY !== undefined
          ? Math.max(rect.top + 1, Math.min(rect.bottom - 1, clientY))
          : rect.top + rect.height / 2;
      screenEl.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          deltaY: up ? -1 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    };
    emitScrollFn = emitScrollStep;

    let tapX = 0;
    let tapY = 0;
    let tapTs = 0;
    let tapCancelled = false;

    let scrollTouchId: number | null = null;
    let scrollActive = false;
    let scrollStartX = 0;
    let scrollStartY = 0;
    let scrollLastX = 0;
    let scrollLastY = 0;
    let scrollAnchorX = 0;
    let scrollAnchorY = 0;
    let scrollAccum = 0;
    let scrollVel = 0;
    let scrollLastTs = 0;
    let momentumRaf = 0;

    const getScrollStepPx = () => Math.max(18, Math.round(fontSize * 1.6));

    const flushScrollTicks = (budget: number) => {
      const stepPx = getScrollStepPx();
      let emitted = 0;
      // Natural phone scroll: drag finger DOWN (+dy) -> scroll UP (see earlier lines)
      while (scrollAccum >= stepPx && emitted < budget) {
        scrollAccum -= stepPx;
        emitScrollStep(true, scrollAnchorX, scrollAnchorY);
        emitted += 1;
      }
      while (scrollAccum <= -stepPx && emitted < budget) {
        scrollAccum += stepPx;
        emitScrollStep(false, scrollAnchorX, scrollAnchorY);
        emitted += 1;
      }
      if (Math.abs(scrollAccum) > stepPx * 3) {
        scrollAccum = Math.sign(scrollAccum) * stepPx * 3;
      }
    };

    const stopScrollMomentum = () => {
      if (momentumRaf) {
        window.cancelAnimationFrame(momentumRaf);
        momentumRaf = 0;
      }
      scrollVel = 0;
      scrollAccum = 0;
    };
    stopScrollMomentumFn = stopScrollMomentum;

    const startScrollMomentum = () => {
      const initialVel = scrollVel;
      stopScrollMomentum();
      if (Math.abs(initialVel) < 0.16) return;
      scrollVel = Math.max(-2.6, Math.min(2.6, initialVel));
      let lastTs = performance.now();

      const step = (ts: number) => {
        const dt = Math.max(4, Math.min(40, ts - lastTs));
        lastTs = ts;
        scrollAccum += scrollVel * dt;
        flushScrollTicks(3);
        scrollVel *= Math.pow(0.89, dt / 16);
        if (Math.abs(scrollVel) < 0.05) {
          stopScrollMomentum();
          return;
        }
        momentumRaf = window.requestAnimationFrame(step);
      };
      momentumRaf = window.requestAnimationFrame(step);
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    const onStageTouchStart = (e: TouchEvent) => {
      stopScrollMomentum();
      if (e.touches.length !== 1) {
        tapCancelled = true;
        tapTs = 0;
        scrollTouchId = null;
        scrollActive = false;
        return;
      }
      const t = e.touches[0];
      tapCancelled = false;
      tapX = t.clientX;
      tapY = t.clientY;
      tapTs = Date.now();

      scrollTouchId = t.identifier;
      scrollActive = false;
      scrollStartX = t.clientX;
      scrollStartY = t.clientY;
      scrollLastX = t.clientX;
      scrollLastY = t.clientY;
      scrollAnchorX = t.clientX;
      scrollAnchorY = t.clientY;
      scrollAccum = 0;
      scrollVel = 0;
      scrollLastTs = performance.now();
    };

    const onStageTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1 || scrollTouchId === null) {
        tapCancelled = true;
        scrollActive = false;
        return;
      }
      const t = findTouch(e.touches, scrollTouchId);
      if (!t) return;

      const rawDx = t.clientX - scrollLastX;
      const rawDy = t.clientY - scrollLastY;
      scrollLastX = t.clientX;
      scrollLastY = t.clientY;

      const [totalDx, totalDy] = mapDelta(t.clientX - scrollStartX, t.clientY - scrollStartY);
      if (Math.hypot(totalDx, totalDy) > 10) {
        tapCancelled = true;
      }

      if (!scrollActive) {
        if (Math.abs(totalDy) >= 8 && Math.abs(totalDy) >= Math.abs(totalDx) * 1.05) {
          scrollActive = true;
          tapCancelled = true;
        } else {
          return;
        }
      }

      e.preventDefault();
      const now = performance.now();
      const dt = Math.max(4, Math.min(80, now - scrollLastTs));
      scrollLastTs = now;

      const [, dy] = mapDelta(rawDx, rawDy);
      if (Math.abs(dy) < 0.05) return;
      const boost = 1 + Math.min(Math.abs(dy) / 28, 1.25);
      const weighted = dy * boost;
      scrollAccum += weighted;
      flushScrollTicks(4);
      scrollVel = scrollVel * 0.55 + (weighted / dt) * 0.45;
    };

    const onStageTouchEnd = (e: TouchEvent) => {
      if (scrollTouchId !== null && !findTouch(e.changedTouches, scrollTouchId)) {
        return;
      }
      const wasScrolling = scrollActive;
      scrollActive = false;
      scrollTouchId = null;

      if (wasScrolling) {
        tapCancelled = true;
        startScrollMomentum();
        return;
      }
      if (tapCancelled || tapTs === 0 || e.changedTouches.length !== 1) {
        tapCancelled = true;
        return;
      }
      const dx = e.changedTouches[0].clientX - tapX;
      const dy = e.changedTouches[0].clientY - tapY;
      if (Math.hypot(dx, dy) > 10 || Date.now() - tapTs > 450) {
        tapCancelled = true;
      }
    };

    const onStageTouchCancel = () => {
      stopScrollMomentum();
      scrollActive = false;
      scrollTouchId = null;
      tapCancelled = true;
      tapTs = 0;
    };

    const onStageClick = (e: MouseEvent) => {
      const wasCancelled = tapCancelled;
      tapCancelled = false;
      tapTs = 0;
      if (wasCancelled) return;
      if (laptopKbd?.isVisible()) return;
      if ((e.target as Element | null)?.closest('a')) return;
      if (term?.hasSelection()) return;
      term?.focus();
    };
    stageEl.addEventListener('touchstart', onStageTouchStart, { passive: true });
    stageEl.addEventListener('touchmove', onStageTouchMove, { passive: false });
    stageEl.addEventListener('touchend', onStageTouchEnd, { passive: true });
    stageEl.addEventListener('touchcancel', onStageTouchCancel, { passive: true });
    stageEl.addEventListener('click', onStageClick);

    const ro = new ResizeObserver(() => {
      scheduleResize();
    });
    ro.observe(stageEl);

    renderMenuSessions();

    const handleVisibility = () => {
      if (!termActive) return;
      if (document.visibilityState === 'hidden') {
        opts.voice.stop();
        virtualMic?.stop();
        stopAllRepeats();
        laptopKbd?.resetModifiers();
        termKeys.reset();
        detachSession();
      } else {
        probeSocketLiveness();
      }
    };
    const handlePageHide = () => {
      if (!termActive) return;
      opts.voice.stop();
      virtualMic?.stop();
      stopAllRepeats();
      laptopKbd?.resetModifiers();
      termKeys.reset();
      detachSession();
    };
    const tryResume = () => {
      probeSocketLiveness();
    };
    const handleBlur = () => {
      stopAllRepeats();
      termKeys.reset();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', tryResume);
    window.addEventListener('online', tryResume);
    window.addEventListener('blur', handleBlur);

    cleanupListeners = () => {
      if (resizeRaf) {
        window.cancelAnimationFrame(resizeRaf);
        resizeRaf = 0;
      }
      stopScrollMomentum();
      stopScrollMomentumFn = null;
      emitScrollFn = null;
      ro.disconnect();
      stageEl?.removeEventListener('touchstart', onStageTouchStart);
      stageEl?.removeEventListener('touchmove', onStageTouchMove);
      stageEl?.removeEventListener('touchend', onStageTouchEnd);
      stageEl?.removeEventListener('touchcancel', onStageTouchCancel);
      stageEl?.removeEventListener('click', onStageClick);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', tryResume);
      window.removeEventListener('online', tryResume);
      window.removeEventListener('blur', handleBlur);
    };
  }

  let virtualMic: VirtualMicStreamer | null = null;
  let virtualMicLoad: Promise<VirtualMicStreamer> | null = null;
  let pendingEnterTimer: number | undefined;

  function ensureVirtualMic(): Promise<VirtualMicStreamer> {
    if (virtualMic) return Promise.resolve(virtualMic);
    if (virtualMicLoad) return virtualMicLoad;
    virtualMicLoad = import('./mic_stream')
      .then(({ createVirtualMicStreamer }) => {
        virtualMic = createVirtualMicStreamer();
        return virtualMic;
      })
      .catch((err) => {
        virtualMicLoad = null;
        throw err;
      });
    return virtualMicLoad;
  }

  function toggleVirtualMic(): void {
    void ensureVirtualMic()
      .then((mic) =>
        mic.toggle((active) => {
          opts.onMicChange?.(active);
        }),
      )
      .catch(() => showToast('Gagal memuat modul mic'));
  }

  function fireEnterNow(): void {
    if (!sendRaw('\r')) {
      showToast('Terminal terputus — coba lagi sebentar');
    }
  }

  function sendEnter(): void {
    if (virtualMic?.isActive()) {
      virtualMic.stop();
      opts.onMicChange?.(false);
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

  return {
    mount,
    onActivate() {
      termActive = true;
      requestAnimationFrame(() => {
        if (termActive) sendResize(false);
      });
      if (!activatedOnce) {
        activatedOnce = true;
        void refreshSessions(true).finally(() => {
          if (termActive && document.visibilityState !== 'hidden' && !socket) {
            connectSession(currentSession);
          }
        });
        return;
      }
      if (
        document.visibilityState !== 'hidden' &&
        (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING)
      ) {
        connectSession(currentSession);
      }
      void refreshSessions(false);
    },
    onDeactivate() {
      termActive = false;
      window.clearTimeout(pendingEnterTimer);
      pendingEnterTimer = undefined;
      opts.voice.stop();
      virtualMic?.stop();
      stopAllRepeats();
      laptopKbd?.resetModifiers();
      termKeys.reset();
      popoverBackdropEl?.classList.add('hidden');
      detachSession();
    },
    fit: () => sendResize(false),
    createNewSession,
    sendCommand: (text: string) => {
      sendCommand(text);
    },
    sendEnter,
    toggleVirtualMic,
    isVirtualMicRecording: () => virtualMic?.isActive() ?? false,
    setPromptText,
    openMenu() {
      if (popoverBackdropEl?.classList.contains('hidden')) dismissToast();
      void refreshSessions();
      popoverBackdropEl?.classList.toggle('hidden');
    },
    getCurrentSession: () => currentSession,
    toggleLaptopKbd,
    focusPrompt() {
      if (laptopKbd?.isVisible()) closeLaptopKbd();
      if (!promptInputEl) return;
      document.body.classList.add('kbd-open');
      promptInputEl.focus();
    },
    destroy() {
      termActive = false;
      window.clearTimeout(pendingEnterTimer);
      pendingEnterTimer = undefined;
      opts.voice.stop();
      virtualMic?.stop();
      stopAllRepeats();
      laptopKbd?.destroy();
      laptopKbd = null;
      termKeys.reset();
      cleanupListeners?.();
      cleanupListeners = null;
      detachSession();
      term?.dispose();
      term = null;
    },
  };
}
