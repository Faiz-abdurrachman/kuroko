import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { api, dismissToast, showToast, storageGet, storageSet, wsUrl } from './api';
import { createLaptopKeyboard, LaptopKeyboardController } from './laptop_kbd';
import { createTermKeyTranslator } from './term_keys';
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
  setPromptText(text: string): void;
  openMenu(): void;
  getCurrentSession(): string;
  focusPrompt(): void;
  toggleLaptopKbd(): void;
  destroy(): void;
}

const FONT_STEPS = [12, 14, 16];
const RECONNECT_DELAYS_MS = [1200, 2000, 3500, 6000, 10000];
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
  const termKeys = createTermKeyTranslator((seq) => {
    sendRaw(seq);
  });

  let cleanupListeners: (() => void) | null = null;

  function stopAllRepeats(): void {
    for (const stop of repeatStoppers) {
      stop();
    }
  }

  function clearEnterTimer(): void {
    window.clearTimeout(enterTimer);
    enterTimer = undefined;
  }

  function sendRaw(data: string): boolean {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', data }));
      return true;
    }
    return false;
  }

  function sendResize(): void {
    if (!term || !fitAddon || !stageEl) return;
    if (stageEl.offsetWidth === 0 || stageEl.offsetHeight === 0) return;
    const buf = term.buffer.active;
    const atBottom = buf.viewportY >= buf.baseY - 1;
    fitAddon.fit();
    if (atBottom) {
      term.scrollToBottom();
    }
    if (termActive && socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    }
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

  function closeLaptopKbd(): void {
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

    if (switchingSession) {
      term.reset();
    }
    opts.onStatus(false, safeName);

    const url = wsUrl(`/ws/term?session=${encodeURIComponent(safeName)}&cols=${cols}&rows=${rows}`);
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    socket = ws;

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
      opts.onStatus(true, safeName);
      sendResize();
      void refreshSessions();
    });

    ws.addEventListener('message', (ev) => {
      if (myGen !== wsGen || socket !== ws || !term) return;
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        term.write(ev.data);
      }
    });

    ws.addEventListener('close', () => {
      if (myGen !== wsGen) return;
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
      title?: string;
      danger?: boolean;
      repeat?: boolean;
      openMove?: boolean;
    }> = [
      { label: 'agy', cmd: 'agy', title: 'Jalankan agy di sesi ini' },
      { label: 'Ctrl+Alt', seq: '\x1b[15~', title: 'F5 / agy voice toggle' },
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
      onClose: closeLaptopKbd,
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
    menu.append(sLabel, popoverListEl, newBtn, showBtn, popoverKbdBtnEl, row);
    popoverBackdropEl.appendChild(menu);
    container.appendChild(popoverBackdropEl);

    term = new Terminal({
      fontFamily: "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize,
      lineHeight: 1.22,
      cursorBlink: true,
      scrollback: 5000,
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

    // Short tap directly on terminal stage focuses xterm's hidden textarea (enables direct mobile typing)
    // without popping the native keyboard during scrolls/pinches or while compact laptop keyboard is open.
    let tapX = 0;
    let tapY = 0;
    let tapTs = 0;
    let tapCancelled = false;
    const onStageTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        tapCancelled = true;
        tapTs = 0;
        return;
      }
      tapCancelled = false;
      tapX = e.touches[0].clientX;
      tapY = e.touches[0].clientY;
      tapTs = Date.now();
    };
    const onStageTouchEnd = (e: TouchEvent) => {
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
    stageEl.addEventListener('touchend', onStageTouchEnd, { passive: true });
    stageEl.addEventListener('click', onStageClick);

    const ro = new ResizeObserver(() => {
      if (
        termActive &&
        document.visibilityState !== 'hidden' &&
        stageEl &&
        stageEl.offsetWidth > 0 &&
        stageEl.offsetHeight > 0
      ) {
        sendResize();
      }
    });
    ro.observe(stageEl);

    renderMenuSessions();

    const handleVisibility = () => {
      if (!termActive) return;
      if (document.visibilityState === 'hidden') {
        opts.voice.stop();
        stopAllRepeats();
        laptopKbd?.resetModifiers();
        termKeys.reset();
        detachSession();
      } else if (
        !socket ||
        socket.readyState === WebSocket.CLOSED ||
        socket.readyState === WebSocket.CLOSING
      ) {
        connectSession(currentSession);
      }
    };
    const handlePageHide = () => {
      if (!termActive) return;
      opts.voice.stop();
      stopAllRepeats();
      laptopKbd?.resetModifiers();
      termKeys.reset();
      detachSession();
    };
    const tryResume = () => {
      if (!termActive || document.visibilityState === 'hidden') return;
      if (
        !socket ||
        socket.readyState === WebSocket.CLOSED ||
        socket.readyState === WebSocket.CLOSING
      ) {
        connectSession(currentSession);
      }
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
      ro.disconnect();
      stageEl?.removeEventListener('touchstart', onStageTouchStart);
      stageEl?.removeEventListener('touchend', onStageTouchEnd);
      stageEl?.removeEventListener('click', onStageClick);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', tryResume);
      window.removeEventListener('online', tryResume);
      window.removeEventListener('blur', handleBlur);
    };
  }

  return {
    mount,
    onActivate() {
      termActive = true;
      requestAnimationFrame(() => {
        if (termActive) sendResize();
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
      opts.voice.stop();
      stopAllRepeats();
      laptopKbd?.resetModifiers();
      termKeys.reset();
      popoverBackdropEl?.classList.add('hidden');
      detachSession();
    },
    fit: sendResize,
    createNewSession,
    sendCommand: (text: string) => {
      sendCommand(text);
    },
    setPromptText,
    openMenu() {
      if (popoverBackdropEl?.classList.contains('hidden')) dismissToast();
      void refreshSessions();
      popoverBackdropEl?.classList.toggle('hidden');
    },
    getCurrentSession: () => currentSession,
    focusPrompt() {
      if (laptopKbd?.isVisible()) closeLaptopKbd();
      if (!promptInputEl) return;
      document.body.classList.add('kbd-open');
      promptInputEl.focus();
    },
    toggleLaptopKbd,
    destroy() {
      termActive = false;
      opts.voice.stop();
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
