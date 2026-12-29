export interface CameraHudOptions {
  mapDelta: (dx: number, dy: number) => [number, number];
  onZoomStep: (delta: 1 | -1) => void;
  onZoomReset: () => void;
  onSnapSide: (side: 'left' | 'right') => void;
  onTogglePanMode: () => void;
  onAnalogPan: (vx: number, vy: number) => void;
  onCloseHud: () => void;
}

export interface CameraHudController {
  topEl: HTMLElement;
  stickEl: HTMLElement;
  sync(zoom: number, panMode: boolean): void;
  close(): void;
  isOpen(): boolean;
}

const LENS_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';

const SNAP_LEFT_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="3" y="4" width="9" height="16" rx="1" fill="currentColor"/></svg>';

const SNAP_RIGHT_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="12" y="4" width="9" height="16" rx="1" fill="currentColor"/></svg>';

const PAN_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>';

export function createCameraHud(opts: CameraHudOptions): CameraHudController {
  let open = false;
  let currentZoom = 1;
  let currentPanMode = false;

  // Top-right container: collapsed pill OR expanded zoom/snap/pan toolbar
  const topEl = document.createElement('div');
  topEl.className = 'cam-top';

  const triggerBtn = document.createElement('button');
  triggerBtn.type = 'button';
  triggerBtn.className = 'cam-trigger';
  triggerBtn.title = 'Kontrol Zoom & Analog Kamera';
  triggerBtn.setAttribute('aria-label', 'Kontrol Zoom & Analog Kamera');

  const barEl = document.createElement('div');
  barEl.className = 'cam-bar hidden';

  const mkBtn = (
    html: string,
    title: string,
    onClick: () => void,
    extraClass = '',
  ): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `cam-btn${extraClass ? ` ${extraClass}` : ''}`;
    b.innerHTML = html;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return b;
  };

  const snapLeftBtn = mkBtn(SNAP_LEFT_SVG, 'Fokus layar kiri', () => opts.onSnapSide('left'));
  const snapRightBtn = mkBtn(SNAP_RIGHT_SVG, 'Fokus layar kanan', () => opts.onSnapSide('right'));
  const zoomOutBtn = mkBtn('−', 'Perkecil zoom', () => opts.onZoomStep(-1));
  const resetBtn = mkBtn('1.0× ↺', 'Reset zoom 1.0×', () => opts.onZoomReset(), 'zoom-val');
  const zoomInBtn = mkBtn('+', 'Perbesar zoom', () => opts.onZoomStep(1));
  const panBtn = mkBtn(PAN_SVG, 'Mode geser layar 1 jari', () => opts.onTogglePanMode());
  const closeBtn = mkBtn('×', 'Sembunyikan kontrol kamera', () => close(), 'close');

  barEl.append(snapLeftBtn, snapRightBtn, zoomOutBtn, resetBtn, zoomInBtn, panBtn, closeBtn);
  topEl.append(triggerBtn, barEl);

  // Bottom-right Floating Mini Analog Joystick
  const stickEl = document.createElement('div');
  stickEl.className = 'cam-stick hidden';
  stickEl.setAttribute('role', 'application');
  stickEl.setAttribute('aria-label', 'Analog geser layar');
  stickEl.innerHTML = `
    <span class="cam-dot up"></span>
    <span class="cam-dot down"></span>
    <span class="cam-dot left"></span>
    <span class="cam-dot right"></span>
    <div class="cam-knob"></div>
  `;
  const knobEl = stickEl.querySelector<HTMLElement>('.cam-knob')!;

  const MAX_RADIUS = 24;
  let dragging = false;
  let activeTouchId: number | null = null;
  let originX = 0;
  let originY = 0;
  let normX = 0;
  let normY = 0;
  let rafId = 0;
  let lastTouchTs = 0;
  let detachMouse: (() => void) | null = null;

  function stepAnalog(): void {
    if (!dragging) {
      rafId = 0;
      return;
    }
    if (Math.hypot(normX, normY) > 0.08) {
      opts.onAnalogPan(normX, normY);
    }
    rafId = window.requestAnimationFrame(stepAnalog);
  }

  function updateStickVector(clientX: number, clientY: number): void {
    const rawDx = clientX - originX;
    const rawDy = clientY - originY;
    const [dx, dy] = opts.mapDelta(rawDx, rawDy);
    const dist = Math.hypot(dx, dy);
    const clamped = Math.min(dist, MAX_RADIUS);
    const angle = dist > 0 ? Math.atan2(dy, dx) : 0;
    const kx = Math.cos(angle) * clamped;
    const ky = Math.sin(angle) * clamped;

    knobEl.style.transform = `translate3d(${kx.toFixed(1)}px, ${ky.toFixed(1)}px, 0)`;
    normX = kx / MAX_RADIUS;
    normY = ky / MAX_RADIUS;
  }

  function releaseStick(): void {
    if (detachMouse) {
      const cleanup = detachMouse;
      detachMouse = null;
      cleanup();
    }
    dragging = false;
    activeTouchId = null;
    normX = 0;
    normY = 0;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    knobEl.style.transform = '';
    stickEl.classList.remove('active');
  }

  function beginStick(clientX: number, clientY: number): void {
    const rect = stickEl.getBoundingClientRect();
    originX = rect.left + rect.width / 2;
    originY = rect.top + rect.height / 2;
    dragging = true;
    stickEl.classList.add('active');
    updateStickVector(clientX, clientY);
    if (!rafId) {
      rafId = window.requestAnimationFrame(stepAnalog);
    }
  }

  function hasActiveTouch(list: TouchList): boolean {
    if (activeTouchId === null) return true;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].identifier === activeTouchId) return true;
    }
    return false;
  }

  stickEl.addEventListener(
    'touchstart',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      lastTouchTs = Date.now();
      const t = e.changedTouches[0];
      if (!t) return;
      activeTouchId = t.identifier;
      beginStick(t.clientX, t.clientY);
    },
    { passive: false },
  );

  stickEl.addEventListener(
    'touchmove',
    (e) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      for (let i = 0; i < e.touches.length; i += 1) {
        const t = e.touches[i];
        if (activeTouchId === null || t.identifier === activeTouchId) {
          updateStickVector(t.clientX, t.clientY);
          break;
        }
      }
    },
    { passive: false },
  );

  stickEl.addEventListener('touchend', (e) => {
    e.stopPropagation();
    lastTouchTs = Date.now();
    if (hasActiveTouch(e.changedTouches)) {
      releaseStick();
    }
  });
  stickEl.addEventListener('touchcancel', (e) => {
    e.stopPropagation();
    lastTouchTs = Date.now();
    if (hasActiveTouch(e.changedTouches)) {
      releaseStick();
    }
  });

  // Mouse support for desktop testing
  stickEl.addEventListener('mousedown', (e) => {
    if (Date.now() - lastTouchTs < 500) return;
    e.preventDefault();
    e.stopPropagation();
    releaseStick();
    beginStick(e.clientX, e.clientY);

    const onMove = (ev: MouseEvent) => {
      if (!dragging) return;
      updateStickVector(ev.clientX, ev.clientY);
    };
    const onUp = () => releaseStick();
    detachMouse = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  });

  function renderTrigger(): void {
    const zoomed = currentZoom > 1.02;
    triggerBtn.innerHTML = zoomed
      ? `${LENS_SVG}<span>${currentZoom.toFixed(1)}×</span>`
      : LENS_SVG;
    triggerBtn.classList.toggle('zoomed', zoomed);
  }

  function renderBar(): void {
    resetBtn.textContent = `${currentZoom.toFixed(1)}× ↺`;
    panBtn.classList.toggle('active', currentPanMode);
  }

  function setOpen(next: boolean): void {
    open = next;
    triggerBtn.classList.toggle('hidden', open);
    barEl.classList.toggle('hidden', !open);
    stickEl.classList.toggle('hidden', !open);
    if (!open) {
      releaseStick();
    }
  }

  function close(): void {
    if (!open) return;
    setOpen(false);
    opts.onCloseHud();
  }

  triggerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(true);
    renderBar();
  });

  renderTrigger();
  renderBar();

  return {
    topEl,
    stickEl,
    sync(zoom: number, panMode: boolean) {
      currentZoom = zoom;
      currentPanMode = panMode;
      renderTrigger();
      renderBar();
    },
    close,
    isOpen: () => open,
  };
}
