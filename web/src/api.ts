export interface ApiError {
  error: string;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore storage errors (e.g. private browsing / quota exceeded)
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const { headers, ...rest } = init ?? {};
  const mergedHeaders = new Headers(headers);
  if (!mergedHeaders.has('Content-Type') && rest.body !== undefined) {
    mergedHeaders.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    credentials: 'same-origin',
    ...rest,
    headers: mergedHeaders,
  });

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as Partial<ApiError>;
      if (data.error) msg = data.error;
    } catch {
      // ignore non-json body
    }
    throw new HttpError(res.status, msg);
  }

  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(res.status, 'Respons server tidak valid');
  }
}

export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${path}`;
}

let toastTimer: number | undefined;
export function dismissToast(): void {
  window.clearTimeout(toastTimer);
  const el = document.getElementById('rd-toast');
  el?.classList.remove('show');
}

export function showToast(message: string): void {
  const host = document.getElementById('app') || document.body;
  let el = document.getElementById('rd-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'rd-toast';
    el.className = 'toast';
    host.appendChild(el);
  } else if (el.parentElement !== host) {
    host.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el?.classList.remove('show');
  }, 2400);
}

export function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
