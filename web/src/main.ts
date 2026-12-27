import './styles.css';
import { api, HttpError, showToast } from './api';
import { createRemotePanel, RemoteController } from './remote';
import { createScreenPanel, ScreenController } from './screen';
import { createTerminalPanel, TerminalController } from './terminal';
import { ActiveTab, createVoiceListener, parseVoiceCommand } from './voice';

interface MeResponse {
  authenticated: boolean;
  hostname: string;
}

interface HyprActionResponse {
  ok: boolean;
  label: string;
  active_id: number;
  workspaces: Array<{ id: number; name: string; windows: number; last_title: string }>;
}

const appEl = document.getElementById('app')!;
let lockedLandscape = false;
let syncRaf = 0;

function isTextEditable(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

function resetFullViewport(onResize?: () => void): void {
  window.scrollTo(0, 0);
  document.body.classList.remove('kbd-open');
  document.documentElement.style.removeProperty('--app-height');
  document.documentElement.style.setProperty('--app-top', '0px');
  onResize?.();
}

function syncViewportHeight(onResize?: () => void): void {
  window.cancelAnimationFrame(syncRaf);
  syncRaf = window.requestAnimationFrame(() => {
    const vv = window.visualViewport;
    const focused = isTextEditable(document.activeElement);
    const vvHeight = vv ? vv.height : window.innerHeight;
    const kbdOpen = focused && window.innerHeight - vvHeight > 110;

    if (!kbdOpen) {
      resetFullViewport(onResize);
      return;
    }

    // Keep landscape untouched if user locked it; compact chrome cleanly above keyboard
    window.scrollTo(0, 0);
    document.body.classList.add('kbd-open');

    const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
    document.documentElement.style.setProperty('--app-height', `${Math.round(vvHeight)}px`);
    document.documentElement.style.setProperty('--app-top', `${offsetTop}px`);
    onResize?.();
  });
}

function setupViewportSync(onResize?: () => void): void {
  const sync = () => syncViewportHeight(onResize);
  const settleReset = () => {
    window.setTimeout(sync, 60);
    window.setTimeout(sync, 220);
    window.setTimeout(sync, 450);
  };

  document.addEventListener(
    'gesturestart',
    (e) => {
      e.preventDefault();
    },
    { passive: false },
  );

  document.addEventListener(
    'dblclick',
    (e) => {
      e.preventDefault();
    },
    { passive: false },
  );

  resetFullViewport(onResize);

  window.visualViewport?.addEventListener('resize', sync);
  window.visualViewport?.addEventListener('scroll', sync);
  window.addEventListener('resize', sync);

  document.addEventListener('focusin', (e) => {
    if (isTextEditable(e.target as Element | null)) {
      window.scrollTo(0, 0);
      settleReset();
    }
  });

  document.addEventListener('focusout', () => {
    settleReset();
  });

  window.addEventListener('orientationchange', () => {
    if (window.innerWidth > window.innerHeight && lockedLandscape) {
      lockedLandscape = false;
      document.body.classList.remove('force-landscape');
    }
    settleReset();
  });
}

async function setLandscapeLock(
  enable: boolean,
  rotateBtn: HTMLButtonElement | null,
  onAfterResize: () => void,
): Promise<void> {
  const orientation = screen.orientation as ScreenOrientation & {
    lock?: (mode: string) => Promise<void>;
    unlock?: () => void;
  };

  if (enable) {
    if (document.documentElement.requestFullscreen && orientation?.lock) {
      try {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen();
        }
        await orientation.lock('landscape');
        lockedLandscape = true;
        rotateBtn?.classList.add('active-lock');
        window.setTimeout(onAfterResize, 160);
        return;
      } catch {
        // Fallback for iPhone Safari
      }
    }

    if (window.innerWidth < window.innerHeight) {
      lockedLandscape = true;
      document.body.classList.add('force-landscape');
      rotateBtn?.classList.add('active-lock');
      window.setTimeout(onAfterResize, 120);
      showToast('Landscape terkunci');
    } else {
      showToast('Sudah di mode Landscape');
    }
  } else {
    lockedLandscape = false;
    document.body.classList.remove('force-landscape');
    rotateBtn?.classList.remove('active-lock');
    try {
      orientation?.unlock?.();
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // ignore
    }
    window.setTimeout(onAfterResize, 120);
    showToast('Portrait');
  }
}

function renderLogin(hostname: string): void {
  appEl.innerHTML = `
    <div class="auth-screen">
      <form class="auth-card" id="login-form">
        <div class="auth-head">
          <img src="/icon.svg" alt="Kuroko" />
          <div>
            <h1>Kuroko</h1>
            <span>${hostname || 'laptop'}</span>
          </div>
        </div>
        <input
          id="pin-input"
          class="pin-input"
          type="password"
          inputmode="numeric"
          autocomplete="one-time-code"
          placeholder="••••"
          autofocus
          required
        />
        <div class="auth-error" id="auth-error"></div>
        <button type="submit" class="btn primary">Unlock</button>
      </form>
    </div>
  `;

  const form = document.getElementById('login-form') as HTMLFormElement;
  const input = document.getElementById('pin-input') as HTMLInputElement;
  const errEl = document.getElementById('auth-error') as HTMLElement;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.textContent = '';
    try {
      await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ pin: input.value.trim() }),
      });
      void boot();
    } catch (err) {
      errEl.textContent = err instanceof HttpError ? err.message : 'PIN salah';
      input.select();
    }
  });
}

function renderShell(): void {
  // Screen-First default
  let activeTab: ActiveTab = 'screen';
  let activeWsId = 1;
  let dualActive = false;
  let screenOnline = true;
  let termOnline = true;
  let remoteOnline = false;
  let termCtrl: TerminalController | null = null;
  let screenCtrl: ScreenController | null = null;
  let remoteCtrl: RemoteController | null = null;
  const voice = createVoiceListener();

  const REFRESH_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';

  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="topbar-left">
          <span class="status-dot online" id="top-dot"></span>
          <div class="tab-switch" role="tablist">
            <button type="button" class="tab-btn active" data-tab="screen">Screen</button>
            <button type="button" class="tab-btn" data-tab="term">Term</button>
            <button type="button" class="tab-btn" data-tab="remote">Remote</button>
          </div>
        </div>
        <div class="topbar-right">
          <button id="top-context" type="button" class="btn sm mono" title="Mode layar Mirror / Dual">WS 1 ▾</button>
          <button id="top-refresh" type="button" class="btn sm" title="Refresh" aria-label="Refresh">${REFRESH_SVG}</button>
          <button id="top-rotate" type="button" class="btn sm" title="Landscape / Portrait">⤢</button>
        </div>
      </header>
      <main class="workspace">
        <section class="panel active" id="panel-screen"></section>
        <section class="panel" id="panel-term"></section>
        <section class="panel" id="panel-remote"></section>
      </main>
    </div>
  `;

  const dotEl = document.getElementById('top-dot')!;
  const contextBtn = document.getElementById('top-context') as HTMLButtonElement;
  const refreshBtn = document.getElementById('top-refresh') as HTMLButtonElement;
  const rotateBtn = document.getElementById('top-rotate') as HTMLButtonElement;
  const tabBtns = appEl.querySelectorAll<HTMLButtonElement>('.tab-btn');

  function syncTopDot(): void {
    const online =
      activeTab === 'screen' ? screenOnline : activeTab === 'term' ? termOnline : remoteOnline;
    dotEl.className = `status-dot ${online ? 'online' : 'offline'}`;
  }

  function updateContextButton(wsId?: number, isDual?: boolean): void {
    if (wsId !== undefined) activeWsId = wsId;
    if (isDual !== undefined) dualActive = isDual;
    if (activeTab === 'term') {
      contextBtn.textContent = `${termCtrl?.getCurrentSession() || 'vibe'} ▾`;
      contextBtn.title = 'Pilih sesi tmux';
      contextBtn.classList.remove('dual-pill');
      contextBtn.disabled = false;
    } else if (activeTab === 'remote') {
      contextBtn.textContent = '⚙';
      contextBtn.title = 'Pengaturan Touchpad & Gestur';
      contextBtn.classList.remove('dual-pill');
      contextBtn.disabled = false;
    } else {
      contextBtn.textContent = dualActive ? `Dual ${activeWsId}▾` : `WS ${activeWsId}▾`;
      contextBtn.title = 'Mode layar Mirror / Dual & Kualitas Stream';
      contextBtn.classList.toggle('dual-pill', dualActive);
      contextBtn.disabled = false;
    }
  }

  function switchTab(next: ActiveTab): void {
    if (next === activeTab) return;
    if (activeTab === 'screen') screenCtrl?.onDeactivate();
    if (activeTab === 'remote') remoteCtrl?.onDeactivate();

    document.getElementById(`panel-${activeTab}`)?.classList.remove('active');
    document.getElementById(`panel-${next}`)?.classList.add('active');
    tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === next));

    activeTab = next;
    updateContextButton();
    syncTopDot();
    if (next === 'term') termCtrl?.onActivate();
    if (next === 'screen') screenCtrl?.onActivate();
    if (next === 'remote') remoteCtrl?.onActivate();
  }

  async function handleVoiceTranscript(text: string): Promise<void> {
    const intent = parseVoiceCommand(text, activeTab);

    switch (intent.type) {
      case 'tab':
        switchTab(intent.tab);
        showToast(
          intent.tab === 'screen' ? '→ Screen' : intent.tab === 'remote' ? '→ Remote' : '→ Terminal',
        );
        return;

      case 'landscape':
        await setLandscapeLock(intent.enable, rotateBtn, () => termCtrl?.fit());
        return;

      case 'new_tmux':
        termCtrl?.createNewSession();
        return;

      case 'send_term':
        termCtrl?.sendCommand(intent.text);
        showToast(`Kirim: ${intent.text}`);
        return;

      case 'dictate':
        termCtrl?.setPromptText(intent.text);
        return;

      case 'hypr':
        try {
          const res = await api<
            HyprActionResponse & {
              dual_active?: boolean;
              laptop_ws_id?: number | null;
              laptop_ws_title?: string;
              phone_ws_title?: string;
            }
          >('/api/hypr/action', {
            method: 'POST',
            body: JSON.stringify({ action: intent.action, arg: intent.arg }),
          });
          screenCtrl?.updateWorkspaces(
            res.active_id,
            res.workspaces,
            res.dual_active,
            res.laptop_ws_id,
            res.laptop_ws_title,
            res.phone_ws_title,
          );
          remoteCtrl?.updateWorkspaces(res.active_id, res.workspaces);
          showToast(res.label);
        } catch (e) {
          showToast(`"${text}" — ${(e as Error).message}`);
        }
        return;
    }
  }

  screenCtrl = createScreenPanel({
    onWorkspaceChange: (wsId, isDual) => updateContextButton(wsId, isDual),
    onConnectionChange: (online) => {
      screenOnline = online;
      if (activeTab === 'screen') syncTopDot();
    },
  });
  screenCtrl.mount(document.getElementById('panel-screen')!);

  termCtrl = createTerminalPanel({
    voice,
    onStatus: (online, session) => {
      termOnline = online;
      if (activeTab === 'term') {
        syncTopDot();
        contextBtn.textContent = `${session} ▾`;
      }
    },
    onVoiceTranscript: (txt) => void handleVoiceTranscript(txt),
  });
  termCtrl.mount(document.getElementById('panel-term')!);

  remoteCtrl = createRemotePanel({
    onStatusChange: (connected) => {
      remoteOnline = connected;
      if (activeTab === 'remote') syncTopDot();
    },
    onWorkspaceChange: (wsId, list, isDual, laptopWs, laptopTitle, phoneTitle) => {
      activeWsId = wsId;
      screenCtrl?.updateWorkspaces(wsId, list, isDual, laptopWs, laptopTitle, phoneTitle);
    },
    onToggleLandscape: () => {
      void setLandscapeLock(!lockedLandscape, rotateBtn, () => termCtrl?.fit());
    },
  });
  remoteCtrl.mount(document.getElementById('panel-remote')!);

  // Immediately connect Screen on launch since Screen is primary
  screenCtrl.onActivate();

  setupViewportSync(() => {
    if (activeTab === 'term') termCtrl?.fit();
  });

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab as ActiveTab));
  });

  contextBtn.addEventListener('click', () => {
    if (activeTab === 'term') termCtrl?.openMenu();
    else if (activeTab === 'remote') remoteCtrl?.openSettingsMenu();
    else screenCtrl?.openDisplayMenu();
  });

  refreshBtn.addEventListener('click', () => {
    window.location.reload();
  });

  rotateBtn.addEventListener('click', () => {
    void setLandscapeLock(!lockedLandscape, rotateBtn, () => termCtrl?.fit());
  });

  const currentScriptSrc =
    document
      .querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')
      ?.getAttribute('src') ?? null;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !currentScriptSrc) return;
    void fetch('/', { cache: 'no-store', credentials: 'same-origin' })
      .then((res) => (res.ok ? res.text() : ''))
      .then((html) => {
        const match = html.match(/src="(\/assets\/[^"]+\.js)"/);
        if (match && match[1] && match[1] !== currentScriptSrc) {
          window.location.reload();
        }
      })
      .catch(() => {});
  });
}

async function boot(): Promise<void> {
  setupViewportSync();

  const params = new URLSearchParams(location.search);
  const pairPin = params.get('pair');
  if (pairPin) {
    history.replaceState({}, '', '/');
    try {
      await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ pin: pairPin }),
      });
    } catch {
      // fall through
    }
  }

  try {
    const me = await api<MeResponse>('/api/me');
    if (me.authenticated) {
      renderShell();
    } else {
      renderLogin(me.hostname);
    }
  } catch {
    renderLogin('Kuroko');
  }
}

void boot();
