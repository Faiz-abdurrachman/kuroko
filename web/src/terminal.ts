import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { api, dismissToast, showToast, wsUrl } from './api';
import { MIC_SVG, STOP_SVG, VoiceListener } from './voice';

export interface TmuxSession {
  name: string;
  windows: number;
  attached: boolean;
}

export interface TerminalController {
  mount(container: HTMLElement): void;
  onActivate(): void;
  fit(): void;
  createNewSession(): void;
  sendCommand(text: string): void;
  setPromptText(text: string): void;
  openMenu(): void;
  getCurrentSession(): string;
  focusPrompt(): void;
  destroy(): void;
}

const FONT_STEPS = [12, 14, 16];

export function createTerminalPanel(opts: {
  voice: VoiceListener;
  onStatus: (online: boolean, session: string) => void;
  onVoiceTranscript: (text: string) => void;
}): TerminalController {
  let term: Terminal | null = null;
  let fitAddon: FitAddon | null = null;
  let socket: WebSocket | null = null;
  let currentSession = localStorage.getItem('rd_tmux_session') || 'vibe';
  let fontSize = Number(localStorage.getItem('rd_font_size') || 13);
  let reconnectTimer: number | undefined;
  let intentionalClose = false;
  let sessions: TmuxSession[] = [];
  let stageEl: HTMLElement | null = null;
  let quickKeysEl: HTMLElement | null = null;
  let promptInputEl: HTMLTextAreaElement | null = null;
  let micBtnEl: HTMLButtonElement | null = null;
  let popoverBackdropEl: HTMLElement | null = null;
  let popoverListEl: HTMLElement | null = null;

  function sendRaw(data: string): void {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', data }));
    }
  }

  function sendResize(): void {
    if (!term || !fitAddon) return;
    fitAddon.fit();
    term.scrollToBottom();
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    }
  }

  function autoResizeInput(): void {
    if (!promptInputEl) return;
    promptInputEl.style.height = 'auto';
    promptInputEl.style.height = `${Math.min(promptInputEl.scrollHeight, 100)}px`;
  }

  async function refreshSessions(autoSelectAgy = false): Promise<void> {
    try {
      const res = await api<{ sessions: TmuxSession[] }>('/api/tmux');
      sessions = res.sessions;
      if (autoSelectAgy) {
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
      .catch(() => {});
  }

  function createNewSession(): void {
    let idx = sessions.length + 1;
    let candidate = `vibe-${idx}`;
    const existing = new Set(sessions.map((s) => s.name));
    while (existing.has(candidate)) {
      idx += 1;
      candidate = `vibe-${idx}`;
    }
    popoverBackdropEl?.classList.add('hidden');
    connectSession(candidate);
    // Automatically open synced kitty window on Hyprland so it appears in Screen tab too
    openOnLaptopScreen(candidate);
  }

  function connectSession(name: string): void {
    currentSession = name;
    localStorage.setItem('rd_tmux_session', name);
    renderMenuSessions();

    intentionalClose = true;
    window.clearTimeout(reconnectTimer);
    if (socket) {
      socket.close();
      socket = null;
    }

    if (!term || !fitAddon) return;
    fitAddon.fit();
    const cols = term.cols || 80;
    const rows = term.rows || 24;

    term.reset();
    opts.onStatus(false, name);

    intentionalClose = false;
    const url = wsUrl(`/ws/term?session=${encodeURIComponent(name)}&cols=${cols}&rows=${rows}`);
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    socket = ws;

    ws.addEventListener('open', () => {
      opts.onStatus(true, name);
      sendResize();
      void refreshSessions();
    });

    ws.addEventListener('message', (ev) => {
      if (!term) return;
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data));
      } else if (typeof ev.data === 'string') {
        term.write(ev.data);
      }
    });

    ws.addEventListener('close', () => {
      if (socket === ws) socket = null;
      if (!intentionalClose) {
        opts.onStatus(false, currentSession);
        reconnectTimer = window.setTimeout(() => connectSession(currentSession), 1800);
      }
    });

    ws.addEventListener('error', () => {
      opts.onStatus(false, currentSession);
    });
  }

  function sendCommand(text: string): void {
    const clean = text.trim();
    if (!clean) {
      sendRaw('\r');
      return;
    }
    sendRaw(clean);
    window.setTimeout(() => sendRaw('\r'), 45);
  }

  function sendPrompt(): void {
    opts.voice.stop();
    if (!promptInputEl) return;
    sendCommand(promptInputEl.value);
    promptInputEl.value = '';
    promptInputEl.style.height = 'auto';
    promptInputEl.blur();
  }

  function setPromptText(text: string): void {
    if (!promptInputEl) return;
    promptInputEl.value = text;
    autoResizeInput();
  }

  function mount(container: HTMLElement): void {
    container.innerHTML = '';

    stageEl = document.createElement('div');
    stageEl.className = 'term-stage';
    container.appendChild(stageEl);

    // Compact favorite shortcut bar (hideable in 1 tap & remembered in localStorage)
    const keysHidden = localStorage.getItem('rd_keys_hidden') === '1';
    quickKeysEl = document.createElement('div');
    quickKeysEl.className = `quick-keys${keysHidden ? ' hidden' : ''}`;

    const keys: Array<{
      label: string;
      seq?: string;
      cmd?: string;
      hypr?: string;
      danger?: boolean;
    }> = [
      { label: 'agy', cmd: 'agy' },
      { label: 'Ctrl+Alt', seq: '\x1b[15~' },
      { label: '⌫', seq: '\x7f' },
      { label: 'Alt+⌫', seq: '\x1b\x7f' },
      { label: 'Clr', seq: '\x05\x15', danger: true },
      { label: '^Z', seq: '\x1a' },
      { label: 'Sup+T', hypr: 'open_terminal' },
      { label: 'Sup+A', hypr: 'app_launcher' },
      { label: '^C', seq: '\x03', danger: true },
      { label: 'ESC', seq: '\x1b' },
      { label: 'TAB', seq: '\t' },
      { label: '↑', seq: '\x1b[A' },
      { label: '↓', seq: '\x1b[B' },
      { label: '↵', seq: '\r' },
    ];
    for (const k of keys) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `qkey${k.danger ? ' danger' : ''}`;
      b.textContent = k.label;
      b.addEventListener('click', () => {
        if (k.hypr) {
          void api<{ label: string }>('/api/hypr/action', {
            method: 'POST',
            body: JSON.stringify({ action: k.hypr }),
          })
            .then((r) => showToast(r.label))
            .catch((e: Error) => showToast(e.message));
        } else if (k.cmd) {
          sendCommand(k.cmd);
        } else if (k.seq) {
          sendRaw(k.seq);
        }
      });
      quickKeysEl.appendChild(b);
    }

    const hideKeysBtn = document.createElement('button');
    hideKeysBtn.type = 'button';
    hideKeysBtn.className = 'qkey';
    hideKeysBtn.textContent = '×';
    hideKeysBtn.title = 'Sembunyikan shortcut';
    hideKeysBtn.addEventListener('click', () => {
      quickKeysEl?.classList.add('hidden');
      localStorage.setItem('rd_keys_hidden', '1');
      requestAnimationFrame(() => sendResize());
      showToast('Shortcut disembunyikan (buka lagi di menu ▾)');
    });
    quickKeysEl.appendChild(hideKeysBtn);

    container.appendChild(quickKeysEl);

    const promptBarEl = document.createElement('div');
    promptBarEl.className = 'prompt-bar';

    micBtnEl = document.createElement('button');
    micBtnEl.type = 'button';
    micBtnEl.className = 'btn mic-btn';
    micBtnEl.innerHTML = MIC_SVG;
    micBtnEl.setAttribute('aria-label', 'Voice command or dictate');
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
          }
          opts.onVoiceTranscript(text);
        },
      });
    });

    promptInputEl = document.createElement('textarea');
    promptInputEl.className = 'prompt-input';
    promptInputEl.rows = 1;
    promptInputEl.placeholder = 'Ngomong atau ketik...';
    promptInputEl.addEventListener('input', autoResizeInput);
    promptInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendPrompt();
      }
    });

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'btn primary';
    sendBtn.textContent = 'Send';
    sendBtn.addEventListener('click', sendPrompt);

    promptBarEl.append(micBtnEl, promptInputEl, sendBtn);
    container.appendChild(promptBarEl);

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

    const row = document.createElement('div');
    row.className = 'popover-row';

    const keysBtn = document.createElement('button');
    keysBtn.type = 'button';
    keysBtn.className = 'btn sm';
    keysBtn.style.flex = '1';
    keysBtn.textContent = 'Shortcut Bar';
    keysBtn.addEventListener('click', () => {
      const hidden = quickKeysEl?.classList.toggle('hidden') ?? false;
      localStorage.setItem('rd_keys_hidden', hidden ? '1' : '0');
      popoverBackdropEl?.classList.add('hidden');
      requestAnimationFrame(() => sendResize());
    });

    const fontBtn = document.createElement('button');
    fontBtn.type = 'button';
    fontBtn.className = 'btn sm';
    fontBtn.textContent = 'Aa';
    fontBtn.addEventListener('click', () => {
      const idx = FONT_STEPS.indexOf(fontSize);
      fontSize = FONT_STEPS[(idx + 1) % FONT_STEPS.length];
      localStorage.setItem('rd_font_size', String(fontSize));
      if (term) {
        term.options.fontSize = fontSize;
        requestAnimationFrame(() => sendResize());
      }
      showToast(`Font ${fontSize}px`);
    });

    row.append(keysBtn, fontBtn);
    menu.append(sLabel, popoverListEl, newBtn, showBtn, row);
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

    term.onData((data) => sendRaw(data));

    const ro = new ResizeObserver(() => {
      if (stageEl && stageEl.offsetWidth > 0 && stageEl.offsetHeight > 0) {
        sendResize();
      }
    });
    ro.observe(stageEl);

    renderMenuSessions();

    const tryResume = () => {
      if (!activatedOnce || document.visibilityState === 'hidden') return;
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        connectSession(currentSession);
      }
    };
    document.addEventListener('visibilitychange', tryResume);
    window.addEventListener('pageshow', tryResume);
    window.addEventListener('online', tryResume);
  }

  let activatedOnce = false;
  return {
    mount,
    onActivate() {
      requestAnimationFrame(() => sendResize());
      if (!activatedOnce) {
        activatedOnce = true;
        // Fetch live sorted tmux list first so we connect directly to the newest `agy-*` session
        // instead of opening & discarding a dummy session on cellular connections.
        void refreshSessions(true).finally(() => {
          if (!socket && !intentionalClose) {
            connectSession(currentSession);
          }
        });
        return;
      }
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        connectSession(currentSession);
      }
      void refreshSessions(false);
    },
    fit: sendResize,
    createNewSession,
    sendCommand,
    setPromptText,
    openMenu() {
      if (popoverBackdropEl?.classList.contains('hidden')) dismissToast();
      void refreshSessions();
      popoverBackdropEl?.classList.toggle('hidden');
    },
    getCurrentSession: () => currentSession,
    focusPrompt() {
      if (!promptInputEl) return;
      document.body.classList.add('kbd-open');
      promptInputEl.focus();
    },
    destroy() {
      opts.voice.stop();
      intentionalClose = true;
      window.clearTimeout(reconnectTimer);
      socket?.close();
      term?.dispose();
    },
  };
}
