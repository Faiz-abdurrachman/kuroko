export type TermMod = 'ctrl' | 'alt' | 'shift' | 'super';

const MOD_BY_CODE: Record<string, TermMod> = {
  ControlLeft: 'ctrl',
  ControlRight: 'ctrl',
  AltLeft: 'alt',
  AltRight: 'alt',
  ShiftLeft: 'shift',
  ShiftRight: 'shift',
  MetaLeft: 'super',
  MetaRight: 'super',
};

const ARROW_FINAL: Record<string, string> = {
  ArrowUp: 'A',
  ArrowDown: 'B',
  ArrowRight: 'C',
  ArrowLeft: 'D',
  Home: 'H',
  End: 'F',
};

const TILDE_CODE: Record<string, string> = {
  Insert: '2',
  Delete: '3',
  PageUp: '5',
  PageDown: '6',
  F5: '15',
  F6: '17',
  F7: '18',
  F8: '19',
  F9: '20',
  F10: '21',
  F11: '23',
  F12: '24',
};

const SS3_FKEY_FINAL: Record<string, string> = {
  F1: 'P',
  F2: 'Q',
  F3: 'R',
  F4: 'S',
};

function csiModParam(mods: ReadonlySet<TermMod>): number {
  let param = 1;
  if (mods.has('shift')) param += 1;
  if (mods.has('alt')) param += 2;
  if (mods.has('ctrl')) param += 4;
  return param;
}

function ctrlChar(ch: string): string | null {
  const lower = ch.toLowerCase();
  const code = lower.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) {
    return String.fromCharCode(code - 0x60);
  }
  switch (ch) {
    case ' ':
    case '@':
    case '2':
    case '`':
      return '\x00';
    case '[':
    case '3':
      return '\x1b';
    case '\\':
    case '4':
      return '\x1c';
    case ']':
    case '5':
      return '\x1d';
    case '^':
    case '6':
    case '~':
      return '\x1e';
    case '_':
    case '-':
    case '/':
    case '7':
      return '\x1f';
    case '?':
    case '8':
      return '\x7f';
    default:
      return null;
  }
}

function keysymToChar(keysym: number): string | null {
  if ((keysym >= 0x20 && keysym <= 0x7e) || (keysym >= 0xa0 && keysym <= 0xff)) {
    return String.fromCodePoint(keysym);
  }
  if (keysym >= 0x01000100 && keysym <= 0x0110ffff) {
    return String.fromCodePoint(keysym - 0x01000000);
  }
  return null;
}

export function keysymToAnsi(
  keysym: number,
  code: string,
  mods: ReadonlySet<TermMod>,
): string | null {
  const hasAlt = mods.has('alt');
  const hasCtrl = mods.has('ctrl');
  const hasShift = mods.has('shift');
  const modParam = csiModParam(mods);

  if (code === 'CapsLock' || code === 'PrintScreen' || mods.has('super')) {
    return null;
  }

  if (code === 'Escape') {
    return hasAlt ? '\x1b\x1b' : '\x1b';
  }
  if (code === 'Enter') {
    return hasAlt ? '\x1b\r' : '\r';
  }
  if (code === 'Backspace') {
    if (hasAlt && hasCtrl) return '\x1b\x08';
    if (hasAlt) return '\x1b\x7f';
    if (hasCtrl) return '\x08';
    return '\x7f';
  }
  if (code === 'Tab') {
    const seq = hasShift ? '\x1b[Z' : '\t';
    return hasAlt ? `\x1b${seq}` : seq;
  }

  const arrowFinal = ARROW_FINAL[code];
  if (arrowFinal) {
    return modParam > 1 ? `\x1b[1;${modParam}${arrowFinal}` : `\x1b[${arrowFinal}`;
  }

  const ss3Final = SS3_FKEY_FINAL[code];
  if (ss3Final) {
    return modParam > 1 ? `\x1b[1;${modParam}${ss3Final}` : `\x1bO${ss3Final}`;
  }

  const tilde = TILDE_CODE[code];
  if (tilde) {
    return modParam > 1 ? `\x1b[${tilde};${modParam}~` : `\x1b[${tilde}~`;
  }

  const ch = keysymToChar(keysym);
  if (ch !== null) {
    if (hasCtrl) {
      const ctrl = ctrlChar(ch);
      if (ctrl === null) return null;
      return hasAlt ? `\x1b${ctrl}` : ctrl;
    }
    return hasAlt ? `\x1b${ch}` : ch;
  }

  return null;
}

export function createTermKeyTranslator(sendRaw: (seq: string) => void): {
  handleKey: (keysym: number, code: string, down: boolean) => void;
  reset: () => void;
} {
  const activeMods = new Set<TermMod>();

  return {
    handleKey(keysym: number, code: string, down: boolean): void {
      const mod = MOD_BY_CODE[code];
      if (mod) {
        if (down) activeMods.add(mod);
        else activeMods.delete(mod);
        return;
      }
      if (!down) return;
      const seq = keysymToAnsi(keysym, code, activeMods);
      if (seq !== null) {
        sendRaw(seq);
      }
    },
    reset(): void {
      activeMods.clear();
    },
  };
}
