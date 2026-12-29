export interface LaptopKeyboardOptions {
  sendRawKey: (keysym: number, code: string, down: boolean) => void;
  onClose: () => void;
  onSwitchNative?: () => void;
  switchNativeLabel?: string;
  onSystemAction?: (action: string) => void;
  layout?: 'compact' | 'full';
  disableCtrlAltChord?: boolean;
}

export interface LaptopKeyboardController {
  element: HTMLElement;
  show(): void;
  hide(): void;
  isVisible(): boolean;
  resetModifiers(resetCaps?: boolean): void;
  destroy(): void;
}

export const CODE_TO_EVDEV: Record<string, number> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  F11: 87,
  F12: 88,
  ControlRight: 97,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  MetaLeft: 125,
  MetaRight: 126,
};

type ModId = 'ctrl' | 'shift' | 'alt' | 'super';

interface ModDef {
  id: ModId;
  keysym: number;
  code: string;
}

interface KeySpec {
  label: string;
  shiftLabel?: string;
  keysym: number;
  shiftKeysym?: number;
  code: string;
  weight?: number;
  mod?: ModId;
  caps?: boolean;
  repeat?: boolean;
  accent?: boolean;
  isLetter?: boolean;
  sysAction?: string;
  title?: string;
}

const MODS: Record<ModId, ModDef> = {
  ctrl: { id: 'ctrl', keysym: 0xffe3, code: 'ControlLeft' },
  shift: { id: 'shift', keysym: 0xffe1, code: 'ShiftLeft' },
  alt: { id: 'alt', keysym: 0xffe9, code: 'AltLeft' },
  super: { id: 'super', keysym: 0xffeb, code: 'MetaLeft' },
};

function charKey(lower: string, upper: string, code: string, isLetter = false): KeySpec {
  return {
    label: lower,
    shiftLabel: upper,
    keysym: lower.charCodeAt(0),
    shiftKeysym: upper.charCodeAt(0),
    code,
    isLetter,
  };
}

const HW_KEYS: KeySpec[] = [
  { label: '🔇', keysym: 0, code: '', sysAction: 'vol_mute', title: 'Mute / Unmute' },
  { label: '🔉', keysym: 0, code: '', sysAction: 'vol_down', title: 'Volume Turun' },
  { label: '🔊', keysym: 0, code: '', sysAction: 'vol_up', title: 'Volume Naik' },
  { label: '☀−', keysym: 0, code: '', sysAction: 'bright_down', title: 'Layar Redup' },
  { label: '☀+', keysym: 0, code: '', sysAction: 'bright_up', title: 'Layar Terang' },
  { label: '⏯', keysym: 0, code: '', sysAction: 'media_play_pause', title: 'Play / Pause' },
];

const FN_KEYS: KeySpec[] = [
  { label: 'F1', keysym: 0xffbe, code: 'F1' },
  { label: 'F2', keysym: 0xffbf, code: 'F2' },
  { label: 'F3', keysym: 0xffc0, code: 'F3' },
  { label: 'F4', keysym: 0xffc1, code: 'F4' },
  { label: 'F5', keysym: 0xffc2, code: 'F5' },
  { label: 'F6', keysym: 0xffc3, code: 'F6' },
  { label: 'F7', keysym: 0xffc4, code: 'F7' },
  { label: 'F8', keysym: 0xffc5, code: 'F8' },
  { label: 'F9', keysym: 0xffc6, code: 'F9' },
  { label: 'F10', keysym: 0xffc7, code: 'F10' },
  { label: 'F11', keysym: 0xffc8, code: 'F11' },
  { label: 'F12', keysym: 0xffc9, code: 'F12' },
  { label: 'Home', keysym: 0xff50, code: 'Home' },
  { label: 'End', keysym: 0xff57, code: 'End' },
  { label: 'PgUp', keysym: 0xff55, code: 'PageUp', repeat: true },
  { label: 'PgDn', keysym: 0xff56, code: 'PageDown', repeat: true },
  { label: 'Ins', keysym: 0xff63, code: 'Insert' },
  { label: 'PrtSc', keysym: 0xff61, code: 'PrintScreen' },
];

const MAIN_ROWS: KeySpec[][] = [
  [
    charKey('`', '~', 'Backquote'),
    charKey('1', '!', 'Digit1'),
    charKey('2', '@', 'Digit2'),
    charKey('3', '#', 'Digit3'),
    charKey('4', '$', 'Digit4'),
    charKey('5', '%', 'Digit5'),
    charKey('6', '^', 'Digit6'),
    charKey('7', '&', 'Digit7'),
    charKey('8', '*', 'Digit8'),
    charKey('9', '(', 'Digit9'),
    charKey('0', ')', 'Digit0'),
    charKey('-', '_', 'Minus'),
    charKey('=', '+', 'Equal'),
    { label: '⌫', keysym: 0xff08, code: 'Backspace', weight: 1.5, repeat: true, title: 'Backspace' },
  ],
  [
    { label: 'Tab', keysym: 0xff09, code: 'Tab', weight: 1.35 },
    charKey('q', 'Q', 'KeyQ', true),
    charKey('w', 'W', 'KeyW', true),
    charKey('e', 'E', 'KeyE', true),
    charKey('r', 'R', 'KeyR', true),
    charKey('t', 'T', 'KeyT', true),
    charKey('y', 'Y', 'KeyY', true),
    charKey('u', 'U', 'KeyU', true),
    charKey('i', 'I', 'KeyI', true),
    charKey('o', 'O', 'KeyO', true),
    charKey('p', 'P', 'KeyP', true),
    charKey('[', '{', 'BracketLeft'),
    charKey(']', '}', 'BracketRight'),
    charKey('\\', '|', 'Backslash'),
  ],
  [
    { label: 'Caps', keysym: 0xffe5, code: 'CapsLock', weight: 1.55, caps: true },
    charKey('a', 'A', 'KeyA', true),
    charKey('s', 'S', 'KeyS', true),
    charKey('d', 'D', 'KeyD', true),
    charKey('f', 'F', 'KeyF', true),
    charKey('g', 'G', 'KeyG', true),
    charKey('h', 'H', 'KeyH', true),
    charKey('j', 'J', 'KeyJ', true),
    charKey('k', 'K', 'KeyK', true),
    charKey('l', 'L', 'KeyL', true),
    charKey(';', ':', 'Semicolon'),
    charKey("'", '"', 'Quote'),
    { label: '↵', keysym: 0xff0d, code: 'Enter', weight: 1.85, accent: true, title: 'Enter' },
  ],
  [
    { label: '⇧', keysym: 0xffe1, code: 'ShiftLeft', weight: 1.6, mod: 'shift', title: 'Shift' },
    charKey('z', 'Z', 'KeyZ', true),
    charKey('x', 'X', 'KeyX', true),
    charKey('c', 'C', 'KeyC', true),
    charKey('v', 'V', 'KeyV', true),
    charKey('b', 'B', 'KeyB', true),
    charKey('n', 'N', 'KeyN', true),
    charKey('m', 'M', 'KeyM', true),
    charKey(',', '<', 'Comma'),
    charKey('.', '>', 'Period'),
    charKey('/', '?', 'Slash'),
    { label: '↑', keysym: 0xff52, code: 'ArrowUp', weight: 1.05, repeat: true, title: 'Panah atas' },
    { label: 'Del', keysym: 0xffff, code: 'Delete', weight: 1.25, repeat: true, title: 'Delete' },
  ],
  [
    { label: 'Ctrl', keysym: 0xffe3, code: 'ControlLeft', weight: 1.45, mod: 'ctrl' },
    { label: 'Sup', keysym: 0xffeb, code: 'MetaLeft', weight: 1.35, mod: 'super' },
    { label: 'Alt', keysym: 0xffe9, code: 'AltLeft', weight: 1.3, mod: 'alt' },
    { label: 'Space', keysym: 0x0020, code: 'Space', weight: 4.4, repeat: true },
    { label: 'Alt', keysym: 0xffea, code: 'AltRight', weight: 1.2, mod: 'alt', title: 'Alt kanan' },
    { label: '←', keysym: 0xff51, code: 'ArrowLeft', weight: 1.1, repeat: true, title: 'Panah kiri' },
    { label: '↓', keysym: 0xff54, code: 'ArrowDown', weight: 1.1, repeat: true, title: 'Panah bawah' },
    { label: '→', keysym: 0xff53, code: 'ArrowRight', weight: 1.1, repeat: true, title: 'Panah kanan' },
  ],
];

export function createLaptopKeyboard(opts: LaptopKeyboardOptions): LaptopKeyboardController {
  const root = document.createElement('div');
  root.className = `laptop-kbd hidden${opts.layout === 'full' ? ' full-mode' : ''}`;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Keyboard laptop');

  const heldModKeys = new Map<string, ModId>();
  const latchedMods = new Set<ModId>();
  const sentDownMods = new Set<ModId>();
  const consumedMods = new Set<ModId>();
  const unlatchOnRelease = new Set<ModId>();
  const modDownTs = new Map<string, number>();
  const pendingTimers = new Set<number>();
  const repeatStoppers = new Set<() => void>();
  let releaseChordTimer: number | undefined;
  let releaseChordOther: ModId | null = null;
  let capsOn = false;

  const modButtons: Array<{ mod: ModId; el: HTMLButtonElement }> = [];
  const capButtonList: HTMLButtonElement[] = [];
  const dynamicKeys: Array<{ spec: KeySpec; el: HTMLButtonElement }> = [];

  function trackTimeout(fn: () => void, ms: number): number {
    const id = window.setTimeout(() => {
      pendingTimers.delete(id);
      fn();
    }, ms);
    pendingTimers.add(id);
    return id;
  }

  function clearPendingTimers(): void {
    for (const id of pendingTimers) {
      window.clearTimeout(id);
    }
    pendingTimers.clear();
    if (releaseChordTimer !== undefined) {
      window.clearTimeout(releaseChordTimer);
      releaseChordTimer = undefined;
    }
    releaseChordOther = null;
  }

  function isModHeld(mod: ModId): boolean {
    for (const held of heldModKeys.values()) {
      if (held === mod) return true;
    }
    return false;
  }

  function isModActive(mod: ModId): boolean {
    return isModHeld(mod) || latchedMods.has(mod);
  }

  function syncVisualState(): void {
    const shifted = isModActive('shift');
    for (const { mod, el } of modButtons) {
      el.classList.toggle('active', isModActive(mod));
    }
    for (const el of capButtonList) {
      el.classList.toggle('active', capsOn);
    }
    for (const { spec, el } of dynamicKeys) {
      if (!spec.shiftLabel) continue;
      if (spec.isLetter) {
        el.textContent = shifted !== capsOn ? spec.shiftLabel : spec.label;
      } else {
        el.textContent = shifted ? spec.shiftLabel : spec.label;
      }
    }
  }

  function syncWaylandMods(): void {
    const order: ModId[] = ['ctrl', 'super', 'alt', 'shift'];
    for (const id of order) {
      const want = isModActive(id);
      if (want && !sentDownMods.has(id)) {
        opts.sendRawKey(MODS[id].keysym, MODS[id].code, true);
        sentDownMods.add(id);
      } else if (!want && sentDownMods.has(id)) {
        opts.sendRawKey(MODS[id].keysym, MODS[id].code, false);
        sentDownMods.delete(id);
      }
    }
    syncVisualState();
  }

  function stopAllRepeats(): void {
    for (const stop of repeatStoppers) {
      stop();
    }
  }

  function resetModifiers(resetCaps = false): void {
    stopAllRepeats();
    clearPendingTimers();
    heldModKeys.clear();
    latchedMods.clear();
    consumedMods.clear();
    unlatchOnRelease.clear();
    modDownTs.clear();
    if (resetCaps) {
      capsOn = false;
    }
    syncWaylandMods();
  }

  function pressMod(mod: ModId, keyId: string): void {
    if (releaseChordTimer !== undefined) {
      window.clearTimeout(releaseChordTimer);
      releaseChordTimer = undefined;
      if (releaseChordOther) {
        latchedMods.delete(releaseChordOther);
        releaseChordOther = null;
      }
    }

    if (latchedMods.has(mod)) {
      unlatchOnRelease.add(mod);
    }

    if (heldModKeys.size > 0) {
      for (const h of heldModKeys.values()) {
        if (h !== mod) consumedMods.add(h);
      }
      if (!Array.from(heldModKeys.values()).every((h) => h === mod)) {
        consumedMods.add(mod);
      }
    }

    heldModKeys.set(keyId, mod);
    modDownTs.set(keyId, Date.now());
    syncWaylandMods();
  }

  function releaseMod(mod: ModId, keyId: string): void {
    if (!heldModKeys.has(keyId)) return;

    const elapsed = Date.now() - (modDownTs.get(keyId) ?? 0);
    const minWait = Math.max(0, 30 - elapsed);
    modDownTs.delete(keyId);
    heldModKeys.delete(keyId);

    // If another physical key for the same modifier is still held, keep modifier active
    if (isModHeld(mod)) {
      syncWaylandMods();
      return;
    }

    if (unlatchOnRelease.has(mod)) {
      unlatchOnRelease.delete(mod);
      latchedMods.delete(mod);
      consumedMods.delete(mod);
      syncWaylandMods();
      return;
    }

    if (consumedMods.has(mod)) {
      consumedMods.delete(mod);
      latchedMods.delete(mod);
      if (minWait > 0) {
        trackTimeout(() => syncWaylandMods(), minWait);
      } else {
        syncWaylandMods();
      }
      return;
    }

    // 1-thumb sequential Ctrl+Alt / Alt+Ctrl chord: fire cleanly on release instead of sticking latched
    const isCtrlAltPair =
      !opts.disableCtrlAltChord &&
      latchedMods.size === 1 &&
      ((mod === 'alt' && latchedMods.has('ctrl')) || (mod === 'ctrl' && latchedMods.has('alt')));

    if (isCtrlAltPair) {
      const other: ModId = mod === 'alt' ? 'ctrl' : 'alt';
      const finishChord = () => {
        releaseChordOther = other;
        syncWaylandMods();
        releaseChordTimer = window.setTimeout(() => {
          releaseChordTimer = undefined;
          releaseChordOther = null;
          latchedMods.delete(other);
          syncWaylandMods();
        }, 40);
      };
      if (minWait > 0) {
        releaseChordTimer = window.setTimeout(finishChord, minWait);
      } else {
        finishChord();
      }
      return;
    }

    latchedMods.add(mod);
    syncWaylandMods();
  }

  function fireKey(spec: KeySpec): void {
    if (spec.sysAction) {
      opts.onSystemAction?.(spec.sysAction);
      return;
    }

    if (spec.caps) {
      capsOn = !capsOn;
      opts.sendRawKey(spec.keysym, spec.code, true);
      trackTimeout(() => opts.sendRawKey(spec.keysym, spec.code, false), 30);
      syncVisualState();
      return;
    }

    for (const h of heldModKeys.values()) {
      consumedMods.add(h);
    }

    syncWaylandMods();

    const shifted = isModActive('shift');
    const sym = spec.isLetter
      ? shifted !== capsOn && spec.shiftKeysym !== undefined
        ? spec.shiftKeysym
        : spec.keysym
      : shifted && spec.shiftKeysym !== undefined
        ? spec.shiftKeysym
        : spec.keysym;

    // Emit key-down while latched modifiers are still active, then release key and latched mods synchronously
    // on the next step so fast consecutive typing never bleeds a modifier into the next key.
    opts.sendRawKey(sym, spec.code, true);
    opts.sendRawKey(sym, spec.code, false);

    if (latchedMods.size > 0) {
      latchedMods.clear();
      syncWaylandMods();
    }
  }

  function buildKeyButton(spec: KeySpec, extraClass = '', scrollable = false): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `lk-key${spec.accent ? ' accent' : ''}${spec.mod || spec.caps ? ' mod' : ''}${extraClass ? ` ${extraClass}` : ''}`;
    btn.textContent = spec.label;
    if (spec.title) {
      btn.title = spec.title;
      btn.setAttribute('aria-label', spec.title);
    }
    if (spec.weight) {
      btn.style.flex = `${spec.weight} 1 0`;
    }

    if (spec.mod) {
      const modId = spec.mod;
      const keyId = spec.code || `${modId}-${modButtons.length}`;
      modButtons.push({ mod: modId, el: btn });

      let lastTouchTs = 0;
      let mouseActive = false;

      btn.addEventListener(
        'touchstart',
        (e) => {
          e.preventDefault();
          lastTouchTs = Date.now();
          btn.classList.add('pressed');
          pressMod(modId, keyId);
        },
        { passive: false },
      );
      const endTouch = (e: Event) => {
        e.preventDefault();
        lastTouchTs = Date.now();
        btn.classList.remove('pressed');
        releaseMod(modId, keyId);
      };
      btn.addEventListener('touchend', endTouch, { passive: false });
      btn.addEventListener('touchcancel', endTouch, { passive: false });

      btn.addEventListener('mousedown', (e) => {
        if (Date.now() - lastTouchTs < 500) return;
        e.preventDefault();
        mouseActive = true;
        btn.classList.add('pressed');
        pressMod(modId, keyId);
      });
      const endMouse = () => {
        if (!mouseActive) return;
        mouseActive = false;
        btn.classList.remove('pressed');
        releaseMod(modId, keyId);
      };
      btn.addEventListener('mouseup', endMouse);
      btn.addEventListener('mouseleave', endMouse);
      return btn;
    }

    if (spec.caps) capButtonList.push(btn);
    if (spec.shiftLabel) dynamicKeys.push({ spec, el: btn });

    if (scrollable) {
      btn.addEventListener('click', () => fireKey(spec));
      return btn;
    }

    if (spec.repeat) {
      let delayTimer: number | undefined;
      let repTimer: number | undefined;
      let held = false;
      let lastTouchTs = 0;

      const stop = () => {
        window.clearTimeout(delayTimer);
        window.clearInterval(repTimer);
        delayTimer = undefined;
        repTimer = undefined;
        held = false;
        btn.classList.remove('pressed');
      };
      repeatStoppers.add(stop);

      const start = (e: Event, isTouch: boolean) => {
        if (!isTouch && Date.now() - lastTouchTs < 500) return;
        e.preventDefault();
        if (isTouch) lastTouchTs = Date.now();
        if (held) return;
        held = true;
        btn.classList.add('pressed');
        fireKey(spec);
        delayTimer = window.setTimeout(() => {
          repTimer = window.setInterval(() => fireKey(spec), 75);
        }, 280);
      };

      btn.addEventListener('touchstart', (e) => start(e, true), { passive: false });
      btn.addEventListener('touchend', () => {
        lastTouchTs = Date.now();
        stop();
      });
      btn.addEventListener('touchcancel', () => {
        lastTouchTs = Date.now();
        stop();
      });
      btn.addEventListener('mousedown', (e) => start(e, false));
      btn.addEventListener('mouseup', stop);
      btn.addEventListener('mouseleave', stop);
    } else {
      let touchHandled = false;
      btn.addEventListener(
        'touchstart',
        (e) => {
          e.preventDefault();
          touchHandled = true;
          btn.classList.add('pressed');
          fireKey(spec);
        },
        { passive: false },
      );
      btn.addEventListener('touchend', () => btn.classList.remove('pressed'));
      btn.addEventListener('touchcancel', () => btn.classList.remove('pressed'));
      btn.addEventListener('click', (e) => {
        if (touchHandled) {
          touchHandled = false;
          e.preventDefault();
          return;
        }
        fireKey(spec);
      });
    }

    return btn;
  }

  const onBlur = () => resetModifiers(true);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') resetModifiers(true);
  };
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);

  // Row 0: pinned Esc | scrollable HW (Vol/Bright/Media) + F1-F12 + Nav keys | pinned Close
  const topBar = document.createElement('div');
  topBar.className = 'lk-top';

  const escBtn = buildKeyButton({ label: 'Esc', keysym: 0xff1b, code: 'Escape' }, 'fn pinned');
  const fnScroll = document.createElement('div');
  fnScroll.className = 'lk-fn-scroll';
  if (opts.onSystemAction) {
    for (const hk of HW_KEYS) {
      fnScroll.appendChild(buildKeyButton(hk, 'fn hw', true));
    }
  }
  for (const fk of FN_KEYS) {
    fnScroll.appendChild(buildKeyButton(fk, 'fn', true));
  }

  if (opts.onSwitchNative) {
    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'lk-key fn pinned native-switch';
    switchBtn.textContent = opts.switchNativeLabel || '⌨ HP';
    switchBtn.title = 'Kembali ke keyboard HP (ketik manual)';
    switchBtn.setAttribute('aria-label', 'Kembali ke keyboard HP');
    switchBtn.addEventListener('click', () => opts.onSwitchNative?.());
    topBar.append(escBtn, fnScroll, switchBtn);
  } else {
    topBar.append(escBtn, fnScroll);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'lk-key fn pinned close';
  closeBtn.textContent = '×';
  closeBtn.title = 'Tutup keyboard laptop';
  closeBtn.setAttribute('aria-label', 'Tutup keyboard laptop');
  closeBtn.addEventListener('click', () => opts.onClose());

  topBar.appendChild(closeBtn);
  root.appendChild(topBar);

  for (const rowSpec of MAIN_ROWS) {
    const row = document.createElement('div');
    row.className = 'lk-row';
    for (const key of rowSpec) {
      row.appendChild(buildKeyButton(key));
    }
    root.appendChild(row);
  }

  return {
    element: root,
    show() {
      root.classList.remove('hidden');
    },
    hide() {
      resetModifiers(false);
      root.classList.add('hidden');
    },
    isVisible: () => !root.classList.contains('hidden'),
    resetModifiers,
    destroy() {
      resetModifiers(true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
