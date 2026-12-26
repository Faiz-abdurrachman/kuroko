export interface SmoothScrollerOptions {
  emitTick: (up: boolean) => void;
  mapDelta: (dx: number, dy: number) => [number, number];
}

export interface SmoothScroller {
  railEl: HTMLElement;
  feedGestureDelta(dy: number, now?: number): void;
  releaseGestureMomentum(): void;
  bindHoldButton(btn: HTMLButtonElement, up: boolean): void;
  cancel(): void;
}

const STEP_PX = 14;
const MAX_TICKS_PER_FRAME = 4;

export function createSmoothScroller(opts: SmoothScrollerOptions): SmoothScroller {
  let accum = 0;
  let velocity = 0; // px per ms (positive = drag down -> scroll up, negative = drag up -> scroll down)
  let lastSampleTs = 0;
  let momentumRaf = 0;
  let lastMomentumTs = 0;

  // Hold-button continuous scroll state
  let holdRaf = 0;
  let holdStartTs = 0;
  let holdLastTs = 0;
  let holdAccum = 0;
  let holdUp = true;

  function flushTicks(budget = MAX_TICKS_PER_FRAME): void {
    let emitted = 0;
    while (accum >= STEP_PX && emitted < budget) {
      accum -= STEP_PX;
      opts.emitTick(true);
      emitted += 1;
    }
    while (accum <= -STEP_PX && emitted < budget) {
      accum += STEP_PX;
      opts.emitTick(false);
      emitted += 1;
    }
    // Cap leftover accumulator so fast bursts stay snappy without queuing stale ticks
    if (Math.abs(accum) > STEP_PX * 3) {
      accum = Math.sign(accum) * STEP_PX * 3;
    }
  }

  function stopMomentum(): void {
    if (momentumRaf) {
      window.cancelAnimationFrame(momentumRaf);
      momentumRaf = 0;
    }
    velocity = 0;
  }

  function stopHold(): void {
    if (holdRaf) {
      window.cancelAnimationFrame(holdRaf);
      holdRaf = 0;
    }
    holdAccum = 0;
  }

  function cancel(): void {
    stopMomentum();
    stopHold();
    accum = 0;
  }

  function feedGestureDelta(dy: number, now = performance.now()): void {
    stopMomentum();
    if (Math.abs(dy) < 0.05) return;

    const dt = lastSampleTs > 0 ? Math.max(4, Math.min(80, now - lastSampleTs)) : 16;
    lastSampleTs = now;

    // Gentle speed curve: slow glide = 1-line precision, brisk flick = effortless coverage
    const speedBoost = 1 + Math.min(Math.abs(dy) / 26, 1.35);
    const weighted = dy * speedBoost;
    accum += weighted;
    flushTicks();

    const instVel = weighted / dt;
    velocity = velocity * 0.55 + instVel * 0.45;
  }

  function releaseGestureMomentum(): void {
    lastSampleTs = 0;
    if (Math.abs(velocity) < 0.14) {
      velocity = 0;
      return;
    }
    velocity = Math.max(-2.6, Math.min(2.6, velocity));
    lastMomentumTs = performance.now();

    const step = (ts: number) => {
      const dt = Math.max(4, Math.min(40, ts - lastMomentumTs));
      lastMomentumTs = ts;

      accum += velocity * dt;
      flushTicks(3);

      // Exponential friction tuned for natural phone inertia
      const decay = Math.pow(0.91, dt / 16);
      velocity *= decay;

      if (Math.abs(velocity) < 0.045) {
        momentumRaf = 0;
        velocity = 0;
        accum = 0;
        return;
      }
      momentumRaf = window.requestAnimationFrame(step);
    };

    momentumRaf = window.requestAnimationFrame(step);
  }

  function bindHoldButton(btn: HTMLButtonElement, up: boolean): void {
    let active = false;
    let lastTouchTs = 0;

    const stop = () => {
      if (!active) return;
      active = false;
      btn.classList.remove('active-scroll');
      stopHold();
    };

    const start = () => {
      cancel();
      active = true;
      holdUp = up;
      holdStartTs = performance.now();
      holdLastTs = holdStartTs;
      holdAccum = 0;
      btn.classList.add('active-scroll');

      // Immediate crisp tick on tap
      opts.emitTick(up);

      const loop = (ts: number) => {
        if (!active) {
          holdRaf = 0;
          return;
        }
        const dt = Math.max(4, Math.min(50, ts - holdLastTs));
        holdLastTs = ts;
        const heldMs = ts - holdStartTs;

        // Brief 165ms grace period so a quick tap produces a clean gentle step
        if (heldMs > 165) {
          const ramp = Math.min(1, (heldMs - 165) / 900);
          const ticksPerSec = 9 + ramp * 19; // Smoothly ramps 9 -> 28 ticks/s
          holdAccum += (ticksPerSec * dt) / 1000;
          let emitted = 0;
          while (holdAccum >= 1 && emitted < 2) {
            holdAccum -= 1;
            opts.emitTick(holdUp);
            emitted += 1;
          }
        }
        holdRaf = window.requestAnimationFrame(loop);
      };
      holdRaf = window.requestAnimationFrame(loop);
    };

    btn.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        lastTouchTs = Date.now();
        start();
      },
      { passive: false },
    );
    btn.addEventListener('touchend', stop);
    btn.addEventListener('touchcancel', stop);

    btn.addEventListener('mousedown', (e) => {
      if (Date.now() - lastTouchTs < 500) return;
      e.preventDefault();
      start();
    });
    btn.addEventListener('mouseup', stop);
    btn.addEventListener('mouseleave', stop);
  }

  // Slim 1-thumb vertical Scroll Rail on the left edge of the VNC stage
  const railEl = document.createElement('div');
  railEl.className = 'scroll-rail';
  railEl.setAttribute('role', 'slider');
  railEl.setAttribute('aria-label', 'Geser atas bawah untuk scroll layar');
  railEl.innerHTML = '<div class="scroll-rail-track"><div class="scroll-rail-thumb"></div></div>';
  const thumbEl = railEl.querySelector<HTMLElement>('.scroll-rail-thumb')!;

  let railDragging = false;
  let railTouchId: number | null = null;
  let railLastX = 0;
  let railLastY = 0;
  let thumbOffset = 0;

  function setThumbOffset(offset: number): void {
    const maxShift = Math.max(18, railEl.clientHeight * 0.34);
    thumbOffset = Math.max(-maxShift, Math.min(maxShift, offset));
    thumbEl.style.transform = `translate3d(0, ${thumbOffset.toFixed(1)}px, 0)`;
  }

  function beginRail(clientX: number, clientY: number): void {
    cancel();
    railDragging = true;
    railLastX = clientX;
    railLastY = clientY;
    lastSampleTs = performance.now();
    thumbOffset = 0;
    railEl.classList.add('active');
    thumbEl.style.transform = '';
  }

  function moveRail(clientX: number, clientY: number): void {
    if (!railDragging) return;
    const rawDx = clientX - railLastX;
    const rawDy = clientY - railLastY;
    railLastX = clientX;
    railLastY = clientY;

    const [, dy] = opts.mapDelta(rawDx, rawDy);
    setThumbOffset(thumbOffset + dy);
    feedGestureDelta(dy * 1.15);
  }

  function endRail(): void {
    if (!railDragging) return;
    railDragging = false;
    railTouchId = null;
    railEl.classList.remove('active');
    thumbOffset = 0;
    thumbEl.style.transform = '';
    releaseGestureMomentum();
  }

  railEl.addEventListener(
    'touchstart',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      const t = e.changedTouches[0];
      if (!t) return;
      railTouchId = t.identifier;
      beginRail(t.clientX, t.clientY);
    },
    { passive: false },
  );

  railEl.addEventListener(
    'touchmove',
    (e) => {
      if (!railDragging) return;
      e.preventDefault();
      e.stopPropagation();
      for (let i = 0; i < e.touches.length; i += 1) {
        const t = e.touches[i];
        if (railTouchId === null || t.identifier === railTouchId) {
          moveRail(t.clientX, t.clientY);
          break;
        }
      }
    },
    { passive: false },
  );

  railEl.addEventListener('touchend', (e) => {
    e.stopPropagation();
    endRail();
  });
  railEl.addEventListener('touchcancel', (e) => {
    e.stopPropagation();
    endRail();
  });

  // Mouse support for desktop testing
  railEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    beginRail(e.clientX, e.clientY);

    const onMove = (ev: MouseEvent) => moveRail(ev.clientX, ev.clientY);
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      endRail();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  return {
    railEl,
    feedGestureDelta,
    releaseGestureMomentum,
    bindHoldButton,
    cancel,
  };
}
