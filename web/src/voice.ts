import { showToast } from './api';

export type ActiveTab = 'term' | 'screen' | 'remote';

export type VoiceIntent =
  | { type: 'tab'; tab: ActiveTab }
  | { type: 'landscape'; enable: boolean }
  | { type: 'new_tmux' }
  | { type: 'hypr'; action: string; arg?: string }
  | { type: 'send_term'; text: string }
  | { type: 'dictate'; text: string };

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export const MIC_SVG =
  '<svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/></svg>';

export const STOP_SVG =
  '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/></svg>';

const NUMBER_WORDS: Record<string, string> = {
  satu: '1',
  one: '1',
  dua: '2',
  two: '2',
  tiga: '3',
  three: '3',
  empat: '4',
  four: '4',
  lima: '5',
  five: '5',
  enam: '6',
  six: '6',
  tujuh: '7',
  seven: '7',
  delapan: '8',
  eight: '8',
  sembilan: '9',
  nine: '9',
  sepuluh: '10',
  ten: '10',
};

function extractWorkspaceNumber(raw: string): string | null {
  const digit = raw.match(/\b(10|[1-9])\b/);
  if (digit) return digit[1];
  for (const [word, num] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(raw)) return num;
  }
  return null;
}

export function parseVoiceCommand(rawText: string, activeTab: ActiveTab): VoiceIntent {
  const t = rawText.trim().toLowerCase();

  // 0. On Term tab, prioritize explicit "kirim/jalankan/run ..." commands
  if (activeTab === 'term') {
    const immediate = rawText.trim().match(/^(kirim|jalankan|run)\s+(.+)$/i);
    if (immediate && !/^(jendela|window|aplikasi)\s+(ke\s+)?laptop\b/i.test(immediate[2])) {
      return { type: 'send_term', text: immediate[2] };
    }
  }

  // 1. Explicit workspace/window number commands before generic tab rules
  if (/^(pindah|geser)\s+(jendela|window|aplikasi)\s+(ke\s+)?(layar\s+|screen\s+|workspace\s+)?(10|[1-9]|satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(t)) {
    const num = extractWorkspaceNumber(t);
    if (num) return { type: 'hypr', action: 'move_ws_goto', arg: num };
  }
  if (/^(layar|screen|workspace|desktop|pindah)\s+(ke\s+)?(10|[1-9]|satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|one|two|three|four|five|six|seven|eight|nine|ten)$/.test(t)) {
    const num = extractWorkspaceNumber(t);
    if (num) return { type: 'hypr', action: 'ws_goto', arg: num };
  }

  // 2. Switch Kuroko tab (Screen / Term / Remote)
  if (
    /^(pindah|buka|lihat|ke|mode)\s+(ke\s+)?(remote|remot|touchpad)$/.test(t) ||
    t === 'remote' ||
    t === 'remot' ||
    t === 'touchpad'
  ) {
    return { type: 'tab', tab: 'remote' };
  }

  if (
    /^(pindah|buka|lihat|ke|tampil\w*)\s+(ke\s+)?(screen|layar laptop|layar desktop|desktop)$/.test(t) ||
    t === 'screen' ||
    t === 'layar laptop'
  ) {
    return { type: 'tab', tab: 'screen' };
  }

  if (
    /^(pindah|kembali|ke)\s+(ke\s+)?(terminal|term)$/.test(t) ||
    (activeTab !== 'term' && (t === 'terminal' || t === 'term'))
  ) {
    return { type: 'tab', tab: 'term' };
  }

  // 3. Orientation toggle
  if (/^(mode\s+)?(landscape|miring|horizontal|lebar)$/.test(t)) {
    return { type: 'landscape', enable: true };
  }
  if (/^(mode\s+)?(portrait|potret|tegak|vertikal|berdiri)$/.test(t)) {
    return { type: 'landscape', enable: false };
  }

  // 4. New terminal (tmux session on Term tab, terminal window on Screen tab)
  if (/^(tambah|buka|buat|new)\s+(tab\s+|sesi\s+)?terminal(\s+baru)?$/.test(t) || t === 'terminal baru') {
    return activeTab === 'term'
      ? { type: 'new_tmux' }
      : { type: 'hypr', action: 'open_terminal' };
  }

  // 5. Dual screen & move active window (empty, left, right)
  if (/\btukar\s+layar\b|\bswap\s+(screen|layar)\b/.test(t)) {
    return { type: 'hypr', action: 'swap_screens' };
  }
  if (/\b(kirim|lempar|pindah)\s+(jendela|window|aplikasi)\s+(ke\s+)?laptop\b/.test(t)) {
    return { type: 'hypr', action: 'push_to_laptop' };
  }
  if (/\b(tarik|ambil|pindah)\s+(jendela|window|aplikasi)\s+(ke\s+)?(hp|phone)\b/.test(t)) {
    return { type: 'hypr', action: 'pull_from_laptop' };
  }
  if (/\b(pindah|geser)\s+(jendela|window|aplikasi)\s+(ke\s+)?(layar\s+|screen\s+|workspace\s+)?(kosong|baru|empty)\b/.test(t)) {
    return { type: 'hypr', action: 'move_ws_empty' };
  }
  if (/\b(pindah|geser)\s+(jendela|window|aplikasi)\s+(ke\s+)?(kanan|next)\b/.test(t)) {
    return { type: 'hypr', action: 'move_ws_next' };
  }
  if (/\b(pindah|geser)\s+(jendela|window|aplikasi)\s+(ke\s+)?(kiri|prev)\b/.test(t)) {
    return { type: 'hypr', action: 'move_ws_prev' };
  }

  // 6. Switch Hyprland workspace left / right / empty
  if (
    /^(geser|pindah|ke|layar|screen|workspace|next)\s*(ke\s*)?(kanan|sebelah|berikutnya|next)$/.test(t) ||
    t === 'sebelah' ||
    t === 'geser kanan' ||
    (activeTab === 'screen' && (t === 'kanan' || t === 'next'))
  ) {
    return { type: 'hypr', action: 'ws_next' };
  }

  if (
    /^(geser|pindah|ke|layar|screen|workspace|prev)\s*(ke\s*)?(kiri|sebelumnya|prev|back)$/.test(t) ||
    t === 'geser kiri' ||
    (activeTab === 'screen' && (t === 'kiri' || t === 'prev' || t === 'balik'))
  ) {
    return { type: 'hypr', action: 'ws_prev' };
  }

  if (/^(layar|screen|workspace)\s+(kosong|baru)$/.test(t)) {
    return { type: 'hypr', action: 'ws_empty' };
  }

  // 7. Window focus & Hyprland shortcuts
  if (/^fokus\s+kanan$|^focus\s+right$/.test(t)) return { type: 'hypr', action: 'focus_right' };
  if (/^fokus\s+kiri$|^focus\s+left$/.test(t)) return { type: 'hypr', action: 'focus_left' };
  if (/^fokus\s+atas$|^focus\s+up$/.test(t)) return { type: 'hypr', action: 'focus_up' };
  if (/^fokus\s+bawah$|^focus\s+down$/.test(t)) return { type: 'hypr', action: 'focus_down' };
  if (/^(ganti|switch)\s+(jendela|window)$|^alt\s*tab$/.test(t)) return { type: 'hypr', action: 'cycle_window' };
  if (/^(tambah|buka|buat|new)\s+tab(\s+baru)?$/.test(t) || t === 'tab baru') {
    return { type: 'hypr', action: 'send_key', arg: 'ctrl_t' };
  }
  if (/^(tutup|hapus|close)\s+tab$/.test(t)) {
    return { type: 'hypr', action: 'send_key', arg: 'ctrl_w' };
  }
  if (/^(tutup|hapus|close|kill)\s+(jendela|window|aplikasi)$/.test(t)) {
    return { type: 'hypr', action: 'close_window' };
  }
  if (/^(fullscreen|layar penuh|full screen)$/.test(t)) return { type: 'hypr', action: 'fullscreen' };
  if (/^(floating|mengambang)$/.test(t)) return { type: 'hypr', action: 'toggle_floating' };
  if (/^buka\s+(browser|chrome|chromium|firefox)$/.test(t)) return { type: 'hypr', action: 'open_browser' };
  if (/^buka\s+(editor|vscode|code)$/.test(t)) return { type: 'hypr', action: 'open_editor' };
  if (/^buka\s+(file|folder|explorer|dolphin)$/.test(t)) return { type: 'hypr', action: 'open_files' };
  if (/^buka\s+(menu|aplikasi|launcher|rofi)$|^cari\s+aplikasi$/.test(t)) return { type: 'hypr', action: 'app_launcher' };
  if (/^volume\s+(naik|tambah|keras)$|^kerasin$/.test(t)) return { type: 'hypr', action: 'vol_up' };
  if (/^volume\s+(turun|kurang|kecil)$|^kecilin$/.test(t)) return { type: 'hypr', action: 'vol_down' };
  if (/^(mute|bisu|matikan suara)$/.test(t)) return { type: 'hypr', action: 'vol_mute' };
  if (/^kunci\s+layar$|^lock\s+screen$/.test(t)) return { type: 'hypr', action: 'lock' };

  // 8. On Screen/Remote tabs, try matching user's live Hyprland binds dynamically
  if (activeTab === 'screen' || activeTab === 'remote') {
    return { type: 'hypr', action: 'match_bind', arg: rawText.trim() };
  }

  return { type: 'dictate', text: rawText.trim() };
}

function getSpeechCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface VoiceListener {
  toggle(callbacks: {
    onStateChange: (recording: boolean) => void;
    onInterim?: (text: string) => void;
    onFinal: (text: string) => void;
  }): void;
  stop(): void;
  isRecording(): boolean;
}

export function createVoiceListener(): VoiceListener {
  let rec: SpeechRecognitionLike | null = null;
  let recGen = 0;
  let recording = false;
  let starting = false;
  let lastTranscript = '';
  let activeStateCb: ((r: boolean) => void) | null = null;

  function detach(instance: SpeechRecognitionLike): void {
    instance.onstart = null;
    instance.onresult = null;
    instance.onerror = null;
    instance.onend = null;
  }

  function stop(): void {
    recGen += 1;
    const wasBusy = recording || starting;
    const cb = activeStateCb;
    activeStateCb = null;
    recording = false;
    starting = false;
    lastTranscript = '';

    if (rec) {
      const instance = rec;
      rec = null;
      detach(instance);
      try {
        instance.stop();
      } catch {
        // ignore
      }
    }
    if (wasBusy) {
      cb?.(false);
    }
  }

  function toggle(callbacks: {
    onStateChange: (recording: boolean) => void;
    onInterim?: (text: string) => void;
    onFinal: (text: string) => void;
  }): void {
    if (recording || starting) {
      stop();
      return;
    }

    if (!window.isSecureContext) {
      showToast('Buka via HTTPS (Tailscale Serve) agar Voice aktif');
      return;
    }

    const Ctor = getSpeechCtor();
    if (!Ctor) {
      showToast('Browser tidak dukung Voice — gunakan mic keyboard HP');
      return;
    }

    const myGen = ++recGen;
    starting = true;
    activeStateCb = callbacks.onStateChange;
    lastTranscript = '';

    try {
      const instance = new Ctor();
      instance.lang = 'id-ID';
      instance.continuous = false;
      instance.interimResults = true;

      instance.onstart = () => {
        if (myGen !== recGen || rec !== instance) return;
        starting = false;
        recording = true;
        callbacks.onStateChange(true);
        showToast('Bicara sekarang...');
      };

      instance.onresult = (ev) => {
        if (myGen !== recGen || rec !== instance) return;
        let combined = '';
        for (let i = 0; i < ev.results.length; i += 1) {
          combined += ev.results[i][0].transcript;
        }
        lastTranscript = combined.trim();
        callbacks.onInterim?.(lastTranscript);
      };

      instance.onerror = (ev) => {
        if (myGen !== recGen || rec !== instance) return;
        starting = false;
        recording = false;
        lastTranscript = '';
        detach(instance);
        rec = null;
        activeStateCb = null;
        callbacks.onStateChange(false);
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          showToast('Izinkan akses mikrofon di browser');
        } else if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
          showToast(`Voice: ${ev.error}`);
        }
      };

      instance.onend = () => {
        if (myGen !== recGen || rec !== instance) return;
        starting = false;
        recording = false;
        const text = lastTranscript;
        lastTranscript = '';
        detach(instance);
        rec = null;
        activeStateCb = null;
        callbacks.onStateChange(false);
        if (text) {
          callbacks.onFinal(text);
        }
      };

      rec = instance;
      instance.start();
    } catch {
      starting = false;
      recording = false;
      rec = null;
      activeStateCb = null;
      callbacks.onStateChange(false);
      showToast('Gagal mulai Voice');
    }
  }

  return {
    toggle,
    stop,
    isRecording: () => recording || starting,
  };
}
