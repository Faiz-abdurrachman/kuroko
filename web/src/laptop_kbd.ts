export interface LaptopKeyboardOptions {
  sendRawKey: (keysym: number, code: string, down: boolean) => void;
  onClose: () => void;
}

export interface LaptopKeyboardController {
  element: HTMLElement;
  show(): void;
  hide(): void;
  isVisible(): boolean;
  resetModifiers(): void;
}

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
    { label: '⌫', keysym: 0xff08, code: 'Backspace', weight: 1.5, repeat: true },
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
    { label: '↵', keysym: 0xff0d, code: 'Enter', weight: 1.85, accent: true },
  ],
  [
    { label: '⇧', keysym: 0xffe1, code: 'ShiftLeft', weight: 1.6, mod: 'shift' },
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
    { label: '↑', keysym: 0xff52, code: 'ArrowUp', weight: 1.05, repeat: true },
    { label: 'Del', keysym: 0xffff, code: 'Delete', weight: 1.25, repeat: true },
  ],
  [
    { label: 'Ctrl', keysym: 0xffe3, code: 'ControlLeft', weight: 1.45, mod: 'ctrl' },
    { label: 'Sup', keysym: 0xffeb, code: 'MetaLeft', weight: 1.35, mod: 'super' },
    { label: 'Alt', keysym: 0xffe9, code: 'AltLeft', weight: 1.3, mod: 'alt' },
    { label: 'Space', keysym: 0x0020, code: 'Space', weight: 4.4, repeat: true },
    { label: 'Alt', keysym: 0xffe9, code: 'AltLeft', weight: 1.2, mod: 'alt' },
    { label: '←', keysym: 0xff51, code: 'ArrowLeft', weight: 1.1, repeat: true },
    { label: '↓', keysym: 0xff54, code: 'ArrowDown', weight: 1.1, repeat: true },
    { label: '→', keysym: 0xff53, code: 'ArrowRight', weight: 1.1, repeat: true },
  ],
];

export function createLaptopKeyboard(opts: LaptopKeyboardOptions): LaptopKeyboardController {
  const root = document.createElement('div');
  root.className = 'laptop-kbd hidden';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Full laptop keyboard');

  const activeMods = new Set<ModId>();
  let capsOn = false;

  const modButtons: Array<{ mod: ModId; el: HTMLButtonElement }> = [];
  const capButtonList: HTMLButtonElement[] = [];
  const dynamicKeys: Array<{ spec: KeySpec; el: HTMLButtonElement }> = [];

  function syncVisualState(): void {
    const shifted = activeMods.has('shift');
    for (const { mod, el } of modButtons) {
      el.classList.toggle('active', activeMods.has(mod));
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

  function resetModifiers(): void {
    activeMods.clear();
    syncVisualState();
  }

  function fireKey(spec: KeySpec): void {
    if (spec.mod) {
      if (activeMods.has(spec.mod)) {
        activeMods.delete(spec.mod);
      } else {
        activeMods.add(spec.mod);
      }
      syncVisualState();
      return;
    }

    if (spec.caps) {
      capsOn = !capsOn;
      opts.sendRawKey(spec.keysym, spec.code, true);
      window.setTimeout(() => opts.sendRawKey(spec.keysym, spec.code, false), 30);
      syncVisualState();
      return;
    }

    const modsToHold = Array.from(activeMods).map((id) => MODS[id]);
    const shifted = activeMods.has('shift');
    const sym =
      shifted && spec.shiftKeysym !== undefined
        ? spec.shiftKeysym
        : spec.isLetter && capsOn && !shifted && spec.shiftKeysym !== undefined
          ? spec.shiftKeysym
          : spec.keysym;

    for (const m of modsToHold) {
      opts.sendRawKey(m.keysym, m.code, true);
    }
    opts.sendRawKey(sym, spec.code, true);
    window.setTimeout(() => {
      opts.sendRawKey(sym, spec.code, false);
      for (let i = modsToHold.length - 1; i >= 0; i -= 1) {
        opts.sendRawKey(modsToHold[i].keysym, modsToHold[i].code, false);
      }
    }, 35);

    if (activeMods.size > 0) {
      activeMods.clear();
      syncVisualState();
    }
  }

  function buildKeyButton(spec: KeySpec, extraClass = '', scrollable = false): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `lk-key${spec.accent ? ' accent' : ''}${spec.mod || spec.caps ? ' mod' : ''}${extraClass ? ` ${extraClass}` : ''}`;
    btn.textContent = spec.label;
    if (spec.weight) {
      btn.style.flex = `${spec.weight} 1 0`;
    }

    if (spec.mod) modButtons.push({ mod: spec.mod, el: btn });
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

      const stop = () => {
        window.clearTimeout(delayTimer);
        window.clearInterval(repTimer);
        held = false;
        btn.classList.remove('pressed');
      };

      const start = (e: Event) => {
        e.preventDefault();
        if (held) return;
        held = true;
        btn.classList.add('pressed');
        fireKey(spec);
        delayTimer = window.setTimeout(() => {
          repTimer = window.setInterval(() => fireKey(spec), 75);
        }, 280);
      };

      btn.addEventListener('touchstart', start, { passive: false });
      btn.addEventListener('touchend', stop);
      btn.addEventListener('touchcancel', stop);
      btn.addEventListener('mousedown', start);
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

  // Row 0: pinned Esc | scrollable F1-F12 + Nav keys | pinned Close
  const topBar = document.createElement('div');
  topBar.className = 'lk-top';

  const escBtn = buildKeyButton({ label: 'Esc', keysym: 0xff1b, code: 'Escape' }, 'fn pinned');
  const fnScroll = document.createElement('div');
  fnScroll.className = 'lk-fn-scroll';
  for (const fk of FN_KEYS) {
    fnScroll.appendChild(buildKeyButton(fk, 'fn', true));
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'lk-key fn pinned close';
  closeBtn.textContent = '×';
  closeBtn.title = 'Tutup keyboard laptop';
  closeBtn.addEventListener('click', () => opts.onClose());

  topBar.append(escBtn, fnScroll, closeBtn);
  root.appendChild(topBar);

  // Main 5 laptop rows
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
      resetModifiers();
      root.classList.add('hidden');
    },
    isVisible: () => !root.classList.contains('hidden'),
    resetModifiers,
  };
}
