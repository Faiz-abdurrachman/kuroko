import './styles.css';
import { api, HttpError, showToast } from './api';
import type { RemoteController } from './remote';
import type { ScreenController } from './screen';
import type { TerminalController } from './terminal';
import { ActiveTab, createVoiceListener, MIC_SVG, parseVoiceCommand, STOP_SVG } from './voice';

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
let viewportSyncCleanup: (() => void) | null = null;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return ch;
    }
  });
}

function isTextEditable(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

function setupViewportSync(onResize?: () => void): void {
  viewportSyncCleanup?.();

  const readAngle = (): number | null => {
    const ang = screen.orientation?.angle;
    return typeof ang === 'number' ? ang : null;
  };

  let baselineHeight = Math.max(
    window.innerHeight,
    window.visualViewport ? Math.round(window.visualViewport.height) : window.innerHeight,
  );
  let lastIdleWidth = window.innerWidth;
  let lastAngle = readAngle();
  const pendingTimers = new Set<number>();

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      pendingTimers.delete(id);
      fn();
    }, ms);
    pendingTimers.add(id);
  };

  const resetFullViewport = () => {
    window.scrollTo(0, 0);
    document.body.classList.remove('kbd-open');
    document.documentElement.style.removeProperty('--app-height');
    document.documentElement.style.setProperty('--app-top', '0px');
    onResize?.();
  };

  const sync = () => {
    window.cancelAnimationFrame(syncRaf);
    syncRaf = window.requestAnimationFrame(() => {
      const vv = window.visualViewport;
      const focused = isTextEditable(document.activeElement);
      const vvHeight = vv ? vv.height : window.innerHeight;
      const curAngle = readAngle();
      const angleChanged = curAngle !== null && lastAngle !== null && curAngle !== lastAngle;
      const widthFlipped = Math.abs(window.innerWidth - lastIdleWidth) > 80;
      const realRotation = angleChanged || widthFlipped;

      if (realRotation) {
        lastAngle = curAngle;
        lastIdleWidth = window.innerWidth;
        baselineHeight = Math.max(window.innerHeight, Math.round(vvHeight));
      } else if (!focused) {
        lastAngle = curAngle;
        lastIdleWidth = window.innerWidth;
        baselineHeight = Math.max(baselineHeight, window.innerHeight, Math.round(vvHeight));
      }

      const deltaFromInner = window.innerHeight - vvHeight;
      const deltaFromBaseline = baselineHeight - vvHeight;
      const kbdOpen = focused && (deltaFromInner > 110 || deltaFromBaseline > 140);

      if (!kbdOpen) {
        resetFullViewport();
        return;
      }

      window.scrollTo(0, 0);
      document.body.classList.add('kbd-open');

      const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
      document.documentElement.style.setProperty('--app-height', `${Math.round(vvHeight)}px`);
      document.documentElement.style.setProperty('--app-top', `${offsetTop}px`);
      onResize?.();
    });
  };

  const settleReset = () => {
    sync();
    schedule(sync, 60);
    schedule(sync, 220);
    schedule(sync, 450);
  };

  const onGestureStart = (e: Event) => {
    e.preventDefault();
  };

  const onDblClick = (e: Event) => {
    const target = e.target as Element | null;
    if (isTextEditable(target) || target?.closest('.xterm')) {
      return;
    }
    e.preventDefault();
  };

  const onFocusIn = (e: FocusEvent) => {
    if (isTextEditable(e.target as Element | null)) {
      window.scrollTo(0, 0);
      settleReset();
    }
  };

  const onFocusOut = () => {
    settleReset();
  };

  const onOrientationChange = () => {
    schedule(() => {
      const curAngle = readAngle();
      const angleChanged = curAngle !== null && lastAngle !== null && curAngle !== lastAngle;
      const widthFlipped = Math.abs(window.innerWidth - lastIdleWidth) > 80;
      const realLandscape =
        (angleChanged || widthFlipped || !isTextEditable(document.activeElement)) &&
        window.innerWidth > window.innerHeight;
      if (realLandscape && lockedLandscape) {
        lockedLandscape = false;
        document.body.classList.remove('force-landscape');
      }
      if (angleChanged || widthFlipped || !isTextEditable(document.activeElement)) {
        lastAngle = curAngle;
        lastIdleWidth = window.innerWidth;
        baselineHeight = Math.max(
          window.innerHeight,
          window.visualViewport ? Math.round(window.visualViewport.height) : window.innerHeight,
        );
      }
      sync();
    }, 150);
    settleReset();
  };

  document.addEventListener('gesturestart', onGestureStart, { passive: false });
  document.addEventListener('dblclick', onDblClick, { passive: false });
  window.visualViewport?.addEventListener('resize', sync);
  window.visualViewport?.addEventListener('scroll', sync);
  window.addEventListener('resize', sync);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);
  window.addEventListener('orientationchange', onOrientationChange);

  resetFullViewport();

  viewportSyncCleanup = () => {
    window.cancelAnimationFrame(syncRaf);
    pendingTimers.forEach((id) => window.clearTimeout(id));
    pendingTimers.clear();
    document.removeEventListener('gesturestart', onGestureStart);
    document.removeEventListener('dblclick', onDblClick);
    window.visualViewport?.removeEventListener('resize', sync);
    window.visualViewport?.removeEventListener('scroll', sync);
    window.removeEventListener('resize', sync);
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('focusout', onFocusOut);
    window.removeEventListener('orientationchange', onOrientationChange);
  };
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
      let enteredFs = false;
      try {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen();
          enteredFs = true;
        }
        await orientation.lock('landscape');
        lockedLandscape = true;
        rotateBtn?.classList.add('active-lock');
        onAfterResize();
        window.setTimeout(onAfterResize, 160);
        return;
      } catch {
        if (enteredFs && document.fullscreenElement) {
          await document.exitFullscreen().catch(() => {});
        }
        // Fallback for iPhone Safari or browsers rejecting orientation.lock
      }
    }

    if (window.innerWidth < window.innerHeight) {
      lockedLandscape = true;
      document.body.classList.add('force-landscape');
      rotateBtn?.classList.add('active-lock');
      onAfterResize();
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
    onAfterResize();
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
            <span>${escapeHtml(hostname || 'laptop')}</span>
          </div>
        </div>
        <input
          id="pin-input"
          class="pin-input"
          type="password"
          inputmode="numeric"
          autocomplete="one-time-code"
          placeholder="••••"
          aria-label="PIN Kuroko"
          autofocus
          required
        />
        <div class="auth-error" id="auth-error" role="alert"></div>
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

const LAST_TAB_KEY = 'kuroko_last_tab';

function parseTabParam(raw: string | null): ActiveTab | null {
  if (raw === 'screen' || raw === 'term' || raw === 'remote') return raw;
  return null;
}

function resolveInitialTab(): ActiveTab {
  const fromUrl = parseTabParam(new URLSearchParams(location.search).get('tab'));
  if (fromUrl) return fromUrl;
  try {
    const saved = parseTabParam(localStorage.getItem(LAST_TAB_KEY));
    if (saved) return saved;
  } catch {
    // ignore storage errors
  }
  return 'screen';
}

function renderShell(): void {
  let activeTab: ActiveTab = resolveInitialTab();
  let activeWsId = 1;
  let dualActive = false;
  let screenOnline = false;
  let termOnline = false;
  let remoteOnline = false;
  let termCtrl: TerminalController | null = null;
  let screenCtrl: ScreenController | null = null;
  let remoteCtrl: RemoteController | null = null;
  const voice = createVoiceListener();

  const AUTO_CINEMA_KEY = 'kuroko_auto_cinema';
  let autoLandscapeCinema = (() => {
    try {
      return localStorage.getItem(AUTO_CINEMA_KEY) !== '0';
    } catch {
      return true;
    }
  })();
  let manualCinema = false;
  let landscapeCinemaDismissed = false;
  let cinemaActive = false;
  let pillDimTimer: number | undefined;
  const landscapeMql = window.matchMedia('(orientation: landscape) and (max-height: 520px)');

  const REFRESH_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
  const FULLSCREEN_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><polyline points="21 15 21 21 15 21"/><polyline points="3 9 3 3 9 3"/></svg>';
  const EXIT_FULL_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="topbar-left">
          <span class="status-dot offline" id="top-dot" aria-hidden="true"></span>
          <div class="tab-switch" role="tablist">
            <button type="button" role="tab" aria-selected="${activeTab === 'screen'}" class="tab-btn${activeTab === 'screen' ? ' active' : ''}" data-tab="screen">Screen</button>
            <button type="button" role="tab" aria-selected="${activeTab === 'term'}" class="tab-btn${activeTab === 'term' ? ' active' : ''}" data-tab="term">Term</button>
            <button type="button" role="tab" aria-selected="${activeTab === 'remote'}" class="tab-btn${activeTab === 'remote' ? ' active' : ''}" data-tab="remote">Remote</button>
          </div>
        </div>
        <div class="topbar-right">
          <button id="top-context" type="button" class="btn sm mono" title="Mode layar Mirror / Dual">WS 1▾</button>
          <button id="top-refresh" type="button" class="btn sm" title="Refresh" aria-label="Refresh">${REFRESH_SVG}</button>
          <button id="top-rotate" type="button" class="btn sm" title="Landscape / Portrait" aria-label="Putar layar Landscape atau Portrait">⤢</button>
          <button id="top-cinema" type="button" class="btn sm" title="Fullscreen (sembunyikan tombol)" aria-label="Fullscreen">${FULLSCREEN_SVG}</button>
        </div>
      </header>
      <div id="cinema-pill" class="cinema-pill" role="toolbar" aria-label="Kontrol Fullscreen"></div>
      <button id="cinema-fab-mic" type="button" class="cinema-fab cinema-fab-mic" title="Rekam suara ke agy (VN)" aria-label="Rekam suara ke agy (VN)">${MIC_SVG}</button>
      <button id="cinema-fab-enter" type="button" class="cinema-fab cinema-fab-enter" title="Enter" aria-label="Enter">↵</button>
      <main class="workspace">
        <section class="panel${activeTab === 'screen' ? ' active' : ''}" id="panel-screen" role="tabpanel"></section>
        <section class="panel${activeTab === 'term' ? ' active' : ''}" id="panel-term" role="tabpanel"></section>
        <section class="panel${activeTab === 'remote' ? ' active' : ''}" id="panel-remote" role="tabpanel"></section>
      </main>
    </div>
  `;

  const dotEl = document.getElementById('top-dot')!;
  const contextBtn = document.getElementById('top-context') as HTMLButtonElement;
  const refreshBtn = document.getElementById('top-refresh') as HTMLButtonElement;
  const rotateBtn = document.getElementById('top-rotate') as HTMLButtonElement;
  const cinemaBtn = document.getElementById('top-cinema') as HTMLButtonElement;
  const cinemaPillEl = document.getElementById('cinema-pill') as HTMLElement;
  const cinemaMicBtn = document.getElementById('cinema-fab-mic') as HTMLButtonElement;
  const cinemaEnterBtn = document.getElementById('cinema-fab-enter') as HTMLButtonElement;
  const tabBtns = appEl.querySelectorAll<HTMLButtonElement>('.tab-btn');

  let micRecording = false;

  const stopFabTouchLeak = (btn: HTMLButtonElement) => {
    for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown'] as const) {
      btn.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    }
  };
  stopFabTouchLeak(cinemaMicBtn);
  stopFabTouchLeak(cinemaEnterBtn);

  cinemaMicBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activeTab === 'screen') screenCtrl?.toggleMic();
    else if (activeTab === 'term') termCtrl?.toggleVirtualMic();
    else remoteCtrl?.toggleMic();
    wakeCinemaPill();
  });

  cinemaEnterBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activeTab === 'screen') screenCtrl?.sendEnter();
    else if (activeTab === 'term') termCtrl?.sendEnter();
    else remoteCtrl?.sendEnter();
    wakeCinemaPill();
  });

  function wakeCinemaPill(): void {
    cinemaPillEl.classList.remove('dimmed');
    window.clearTimeout(pillDimTimer);
    if (cinemaActive && !micRecording) {
      pillDimTimer = window.setTimeout(() => {
        cinemaPillEl.classList.add('dimmed');
      }, 2800);
    }
  }

  function syncCinemaMic(active: boolean): void {
    micRecording = active;
    cinemaMicBtn.classList.toggle('recording', active);
    cinemaMicBtn.innerHTML = active ? STOP_SVG : MIC_SVG;
    const label = active ? 'Hentikan rekam suara agy' : 'Rekam suara ke agy (VN)';
    cinemaMicBtn.title = label;
    cinemaMicBtn.setAttribute('aria-label', label);
    wakeCinemaPill();
  }

  function exitCinemaMode(): void {
    manualCinema = false;
    if (lockedLandscape || landscapeMql.matches) {
      landscapeCinemaDismissed = true;
    }
    syncCinemaMode();
  }

  function enterCinemaMode(): void {
    landscapeCinemaDismissed = false;
    manualCinema = true;
    syncCinemaMode();
  }

  function renderCinemaPill(): void {
    cinemaPillEl.innerHTML = '';
    const activeRec =
      activeTab === 'screen'
        ? (screenCtrl?.isMicRecording() ?? false)
        : activeTab === 'term'
          ? (termCtrl?.isVirtualMicRecording() ?? false)
          : (remoteCtrl?.isMicRecording() ?? false);
    syncCinemaMic(activeRec);

    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'cinema-pill-btn';
    exitBtn.title = 'Keluar Fullscreen';
    exitBtn.setAttribute('aria-label', 'Keluar Fullscreen');
    exitBtn.innerHTML = `${EXIT_FULL_SVG}<span>Keluar</span>`;
    exitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (cinemaPillEl.classList.contains('dimmed')) {
        wakeCinemaPill();
        return;
      }
      exitCinemaMode();
    });
    cinemaPillEl.appendChild(exitBtn);

    if (activeTab === 'screen') {
      const fitMode = screenCtrl?.getFitMode() ?? 'fit';
      const fitBtn = document.createElement('button');
      fitBtn.type = 'button';
      fitBtn.className = `cinema-pill-btn${fitMode === 'fill' ? ' active' : ''}`;
      fitBtn.textContent = fitMode === 'fill' ? 'Fill' : 'Fit';
      fitBtn.title = fitMode === 'fill' ? 'Ubah ke Fit (tampil utuh)' : 'Ubah ke Fill (penuhi layar)';
      fitBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (cinemaPillEl.classList.contains('dimmed')) {
          wakeCinemaPill();
          return;
        }
        const next = screenCtrl?.toggleFitMode() ?? 'fit';
        fitBtn.textContent = next === 'fill' ? 'Fill' : 'Fit';
        fitBtn.classList.toggle('active', next === 'fill');
        showToast(next === 'fill' ? 'Layar Fill (penuh)' : 'Layar Fit (utuh)');
        wakeCinemaPill();
      });

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'cinema-pill-btn';
      playBtn.textContent = '⏯';
      playBtn.title = 'Play / Pause media laptop';
      playBtn.setAttribute('aria-label', 'Play atau Pause');
      playBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (cinemaPillEl.classList.contains('dimmed')) {
          wakeCinemaPill();
          return;
        }
        screenCtrl?.toggleMediaPlayPause();
        wakeCinemaPill();
      });
      cinemaPillEl.append(fitBtn, playBtn);
    } else if (activeTab === 'term') {
      const kbdBtn = document.createElement('button');
      kbdBtn.type = 'button';
      kbdBtn.className = 'cinema-pill-btn';
      kbdBtn.textContent = '⌨';
      kbdBtn.title = 'Toggle keyboard laptop compact';
      kbdBtn.setAttribute('aria-label', 'Keyboard laptop terminal');
      kbdBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (cinemaPillEl.classList.contains('dimmed')) {
          wakeCinemaPill();
          return;
        }
        termCtrl?.toggleLaptopKbd();
        wakeCinemaPill();
      });
      cinemaPillEl.appendChild(kbdBtn);
    }
  }

  cinemaPillEl.addEventListener('click', () => wakeCinemaPill());

  let lastIdleLandscape = landscapeMql.matches;

  function syncCinemaMode(): void {
    const typingActive =
      isTextEditable(document.activeElement) || document.body.classList.contains('kbd-open');
    if (!typingActive) {
      lastIdleLandscape = lockedLandscape || landscapeMql.matches;
    }
    const isLandscape = lockedLandscape || (typingActive ? lastIdleLandscape : landscapeMql.matches);
    if (!isLandscape) {
      landscapeCinemaDismissed = false;
    }
    const shouldBeCinema =
      manualCinema || (autoLandscapeCinema && isLandscape && !landscapeCinemaDismissed);
    const changed = shouldBeCinema !== cinemaActive;
    cinemaActive = shouldBeCinema;
    document.body.classList.toggle('cinema-mode', cinemaActive);
    cinemaBtn.classList.toggle('active-lock', cinemaActive);
    if (cinemaActive) {
      renderCinemaPill();
      wakeCinemaPill();
    } else {
      window.clearTimeout(pillDimTimer);
      cinemaPillEl.classList.remove('dimmed');
    }
    if (changed) {
      screenCtrl?.onCinemaChange(cinemaActive);
      if (activeTab === 'term') {
        termCtrl?.fit();
        window.setTimeout(() => termCtrl?.fit(), 100);
        window.setTimeout(() => termCtrl?.fit(), 260);
      }
    }
  }

  function syncTopDot(): void {
    const online =
      activeTab === 'screen' ? screenOnline : activeTab === 'term' ? termOnline : remoteOnline;
    dotEl.className = `status-dot ${online ? 'online' : 'offline'}`;
  }

  function getFallbackTermSession(): string {
    try {
      const saved = localStorage.getItem('rd_tmux_session') || '';
      if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(saved)) return saved;
    } catch {
      // ignore storage errors
    }
    return 'vibe';
  }

  function updateContextButton(wsId?: number, isDual?: boolean): void {
    if (wsId !== undefined) activeWsId = wsId;
    if (isDual !== undefined) dualActive = isDual;
    if (activeTab === 'term') {
      const fullName = termCtrl?.getCurrentSession() || getFallbackTermSession();
      contextBtn.textContent =
        fullName.length > 10 ? `${fullName.slice(0, 8)}…▾` : `${fullName}▾`;
      contextBtn.title = `Pilih sesi tmux (${fullName})`;
      contextBtn.classList.remove('dual-pill');
      contextBtn.disabled = false;
    } else if (activeTab === 'remote') {
      contextBtn.textContent = '⚙';
      contextBtn.title = 'Pengaturan Touchpad & Gestur';
      contextBtn.setAttribute('aria-label', 'Pengaturan Touchpad & Gestur');
      contextBtn.classList.remove('dual-pill');
      contextBtn.disabled = false;
    } else {
      contextBtn.textContent = dualActive ? `Dual ${activeWsId}▾` : `WS ${activeWsId}▾`;
      contextBtn.title = 'Mode layar Mirror / Dual & Kualitas Stream';
      contextBtn.classList.toggle('dual-pill', dualActive);
      contextBtn.disabled = false;
    }
  }

  let screenLoadPromise: Promise<ScreenController> | null = null;
  let termLoadPromise: Promise<TerminalController> | null = null;
  let remoteLoadPromise: Promise<RemoteController> | null = null;

  function ensureScreen(): Promise<ScreenController> {
    if (screenCtrl) return Promise.resolve(screenCtrl);
    if (screenLoadPromise) return screenLoadPromise;
    const panelEl = document.getElementById('panel-screen')!;
    panelEl.innerHTML = '<div class="panel-loading">Memuat Screen…</div>';
    screenLoadPromise = import('./screen')
      .then(({ createScreenPanel }) => {
        const ctrl = createScreenPanel({
          onWorkspaceChange: (wsId, isDual) => updateContextButton(wsId, isDual),
          onConnectionChange: (online) => {
            screenOnline = online;
            if (activeTab === 'screen') syncTopDot();
          },
          onMicChange: (active) => {
            if (activeTab === 'screen') syncCinemaMic(active);
          },
          isAutoCinema: () => autoLandscapeCinema,
          onToggleAutoCinema: () => {
            autoLandscapeCinema = !autoLandscapeCinema;
            landscapeCinemaDismissed = false;
            try {
              localStorage.setItem(AUTO_CINEMA_KEY, autoLandscapeCinema ? '1' : '0');
            } catch {
              // ignore storage errors
            }
            syncCinemaMode();
            showToast(
              autoLandscapeCinema
                ? 'Auto Fullscreen saat Landscape: ON'
                : 'Auto Fullscreen saat Landscape: OFF',
            );
          },
        });
        ctrl.mount(panelEl);
        screenCtrl = ctrl;
        return ctrl;
      })
      .catch((err) => {
        screenLoadPromise = null;
        panelEl.innerHTML = '<div class="panel-loading">Gagal memuat Screen</div>';
        throw err;
      });
    return screenLoadPromise;
  }

  function ensureTerm(): Promise<TerminalController> {
    if (termCtrl) return Promise.resolve(termCtrl);
    if (termLoadPromise) return termLoadPromise;
    const panelEl = document.getElementById('panel-term')!;
    panelEl.innerHTML = '<div class="panel-loading">Memuat Terminal…</div>';
    termLoadPromise = import('./terminal')
      .then(({ createTerminalPanel }) => {
        const ctrl = createTerminalPanel({
          voice,
          onStatus: (online, session) => {
            termOnline = online;
            if (activeTab === 'term') {
              syncTopDot();
              contextBtn.textContent =
                session.length > 10 ? `${session.slice(0, 8)}…▾` : `${session}▾`;
              contextBtn.title = `Pilih sesi tmux (${session})`;
            }
          },
          onVoiceTranscript: (txt) => void handleVoiceTranscript(txt),
          onMicChange: (active) => {
            if (activeTab === 'term') syncCinemaMic(active);
          },
          onUnauthorized: () => void boot(),
        });
        ctrl.mount(panelEl);
        termCtrl = ctrl;
        return ctrl;
      })
      .catch((err) => {
        termLoadPromise = null;
        panelEl.innerHTML = '<div class="panel-loading">Gagal memuat Terminal</div>';
        throw err;
      });
    return termLoadPromise;
  }

  function ensureRemote(): Promise<RemoteController> {
    if (remoteCtrl) return Promise.resolve(remoteCtrl);
    if (remoteLoadPromise) return remoteLoadPromise;
    const panelEl = document.getElementById('panel-remote')!;
    panelEl.innerHTML = '<div class="panel-loading">Memuat Remote…</div>';
    remoteLoadPromise = import('./remote')
      .then(({ createRemotePanel }) => {
        const ctrl = createRemotePanel({
          onStatusChange: (connected) => {
            remoteOnline = connected;
            if (activeTab === 'remote') syncTopDot();
          },
          onMicChange: (active) => {
            if (activeTab === 'remote') syncCinemaMic(active);
          },
          onWorkspaceChange: (wsId, list, isDual, laptopWs, laptopTitle, phoneTitle) => {
            activeWsId = wsId;
            screenCtrl?.updateWorkspaces(wsId, list, isDual, laptopWs, laptopTitle, phoneTitle);
          },
          onToggleLandscape: () => {
            void setLandscapeLock(!lockedLandscape, rotateBtn, handleResizeAndCinema);
          },
        });
        ctrl.mount(panelEl);
        remoteCtrl = ctrl;
        return ctrl;
      })
      .catch((err) => {
        remoteLoadPromise = null;
        panelEl.innerHTML = '<div class="panel-loading">Gagal memuat Remote</div>';
        throw err;
      });
    return remoteLoadPromise;
  }

  function activateTab(tab: ActiveTab): void {
    if (tab === 'term') {
      void ensureTerm()
        .then((ctrl) => {
          if (activeTab === 'term') {
            ctrl.onActivate();
            updateContextButton();
            syncTopDot();
            if (cinemaActive) renderCinemaPill();
          }
        })
        .catch(() => showToast('Gagal memuat modul Terminal'));
    } else if (tab === 'remote') {
      void ensureRemote()
        .then((ctrl) => {
          if (activeTab === 'remote') {
            ctrl.onActivate();
            updateContextButton();
            syncTopDot();
            if (cinemaActive) renderCinemaPill();
          }
        })
        .catch(() => showToast('Gagal memuat modul Remote'));
    } else {
      void ensureScreen()
        .then((ctrl) => {
          if (activeTab === 'screen') {
            ctrl.onActivate();
            updateContextButton();
            syncTopDot();
            if (cinemaActive) renderCinemaPill();
          }
        })
        .catch(() => showToast('Gagal memuat modul Screen'));
    }
  }

  function switchTab(next: ActiveTab): void {
    if (next === activeTab) return;
    const prev = activeTab;
    if (prev === 'screen') screenCtrl?.onDeactivate();
    if (prev === 'term') termCtrl?.onDeactivate();
    if (prev === 'remote') remoteCtrl?.onDeactivate();

    // Ensure zero-video immediately when leaving Screen for Term (Remote already stops VNC onActivate)
    if (prev === 'screen' && next === 'term') {
      void api('/api/vnc/stop', { method: 'POST' }).catch(() => {});
    }

    document.getElementById(`panel-${prev}`)?.classList.remove('active');
    document.getElementById(`panel-${next}`)?.classList.add('active');
    tabBtns.forEach((b) => {
      const isSelected = b.dataset.tab === next;
      b.classList.toggle('active', isSelected);
      b.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });

    activeTab = next;
    try {
      localStorage.setItem(LAST_TAB_KEY, next);
    } catch {
      // ignore storage errors
    }
    syncCinemaMic(false);
    updateContextButton();
    syncTopDot();
    if (cinemaActive) {
      renderCinemaPill();
      wakeCinemaPill();
    }
    activateTab(next);
  }

  const handleResizeAndCinema = () => {
    syncCinemaMode();
    if (activeTab === 'term') termCtrl?.fit();
  };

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
        await setLandscapeLock(intent.enable, rotateBtn, handleResizeAndCinema);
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

  // Activate only the initial tab so `?tab=term` (or remembered Term/Remote) stays 100% zero-video and ultra-light
  updateContextButton();
  syncTopDot();
  activateTab(activeTab);

  setupViewportSync(handleResizeAndCinema);
  landscapeMql.addEventListener?.('change', handleResizeAndCinema);
  syncCinemaMode();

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
    void setLandscapeLock(!lockedLandscape, rotateBtn, handleResizeAndCinema);
  });

  cinemaBtn.addEventListener('click', () => {
    if (cinemaActive) {
      exitCinemaMode();
    } else {
      enterCinemaMode();
    }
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
        const match = html.match(/<script\b[^>]*type="module"[^>]*src="(\/assets\/[^"]+\.js)"/i);
        if (match && match[1] && match[1] !== currentScriptSrc) {
          window.location.reload();
        }
      })
      .catch(() => {});
  });
}

function readPairPinFromUrl(): string | null {
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  if (hash) {
    const hp = new URLSearchParams(hash);
    const fromHash = hp.get('pair');
    if (fromHash) return fromHash;
  }
  const params = new URLSearchParams(location.search);
  return params.get('pair');
}

async function boot(): Promise<void> {
  setupViewportSync();

  const params = new URLSearchParams(location.search);
  const pairPin = readPairPinFromUrl();
  if (pairPin) {
    const keepTab = parseTabParam(params.get('tab'));
    history.replaceState({}, '', keepTab ? `/?tab=${keepTab}` : '/');
    try {
      await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ pin: pairPin }),
      });
    } catch (err) {
      showToast(err instanceof HttpError ? err.message : 'Pairing PIN gagal');
    }
  }

  let me: MeResponse | null = null;
  try {
    me = await api<MeResponse>('/api/me');
  } catch {
    renderLogin('Kuroko');
    return;
  }

  if (me.authenticated) {
    renderShell();
  } else {
    renderLogin(me.hostname);
  }
}

void boot();
