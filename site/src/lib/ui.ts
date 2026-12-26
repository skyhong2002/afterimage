// Shared by every page: small DOM helpers, the API client, messages, and the one toast.

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k in e && !k.startsWith('aria')) (e as unknown as Record<string, unknown>)[k] = v;
    else e.setAttribute(k, String(v));
  }
  e.append(...kids);
  return e;
}

// ---- API ----
export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const expired = (e: unknown) => e instanceof ApiError && e.status === 401;

/** Calls the service. An expired session says so and goes to the login page, which returns here afterwards. */
export async function api<T = unknown>(path: string, method = 'GET', body?: unknown, init: RequestInit = {}): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), ...init });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, '連不上伺服器');
  }
  if (r.status === 401) {
    toast('登入已過期，帶你回登入頁');
    setTimeout(() => location.assign('/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash)), 1200);
    throw new ApiError(401, '登入已過期');
  }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, (data as { detail?: unknown } | null)?.detail as string ?? r.statusText);
  return data as T;
}

const REASONS: [RegExp, string][] = [
  [/HTTP 404/, '來源的原圖已經不在了'],
  [/rate limited|HTTP 429/, '來源要求放慢速度，過幾分鐘再試'],
  [/timed out|Timeout/i, '來源太久沒有回應'],
  [/ConnectError|infovore unavailable/, 'Infovore 暫時連不上'],
  [/TMDB_TOKEN/, '還沒設定 TMDB 金鑰'],
  [/too large|larger than|exceeds/i, '檔案太大'],
  [/not a usable image|unsupported format|did not return an image/i, '來源給的不是圖片'],
  [/cannot be taken back/, '這張已經審核或改過，請到畫廊處理'],
  [/import can no longer be undone/, '這次加入已無法復原，圖片仍在畫廊'],
  [/host not allowed/, '這個圖片網址不在允許的來源裡'],
  [/every source failed|download failed|HTTP \d+|Error/, '來源暫時無法使用'],
];
/** What went wrong, in words the owner can act on. Unknown messages are shown as they are. */
export function explain(e: unknown): string {
  const text = typeof e === 'string' ? e : (e as Error)?.message ?? '';
  if (e instanceof ApiError && e.status === 0) return '連不上伺服器，請確認網路';
  if (e instanceof ApiError && e.status >= 500 && e.status !== 502) return '伺服器暫時出了問題';
  return REASONS.find(([re]) => re.test(text))?.[1] ?? (text || '發生不明的錯誤');
}

// ---- who is looking ----
let who: Promise<boolean> | undefined;
/** True for the signed-in owner. A failed check counts as a visitor. */
export const isOwner = () => (who ??= fetch('/api/me').then((r) => r.json()).then((m: { admin: boolean }) => m.admin).catch(() => false));

// ---- toast ----
type ToastOptions = { tone?: 'ok' | 'bad'; action?: { label: string; run: () => void }; ms?: number };
let toastTimer = 0;
/** One message at a time. It moves into an open dialog, because everything outside a modal dialog cannot be pressed. */
export function toast(message: string, { tone, action, ms }: ToastOptions = {}) {
  const box = $('toast');
  (document.querySelector('dialog[open]') ?? document.body).append(box);
  box.className = tone ?? '';
  box.replaceChildren(el('span', { textContent: message }));
  if (action) box.append(el('button', { type: 'button', textContent: action.label, onclick: () => { hideToast(); action.run(); } }));
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(hideToast, ms ?? (action ? 8000 : 3500));
}
export function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }
document.addEventListener('close', (ev) => { if ((ev.target as HTMLElement).contains($('toast'))) document.body.append($('toast')); }, true);

// ---- a full-width message in place of content: empty, no result, failed ----
type StateOptions = { title: string; text?: string; tone?: 'bad'; actions?: { label: string; run?: () => void; href?: string; primary?: boolean }[] };
export function stateBlock({ title, text, tone, actions = [] }: StateOptions): HTMLElement {
  const block = el('div', { className: `state ${tone ?? ''}` }, el('i', { className: 'state-orb', 'aria-hidden': 'true' }), el('h2', { textContent: title }));
  if (tone === 'bad') block.setAttribute('role', 'alert');
  if (text) block.append(el('p', { textContent: text }));
  if (actions.length) {
    block.append(el('div', { className: 'state-actions' }, ...actions.map((a) => a.href
      ? el('a', { className: `btn ${a.primary ? 'primary' : ''}`, href: a.href, textContent: a.label })
      : el('button', { type: 'button', className: `btn ${a.primary ? 'primary' : ''}`, textContent: a.label, onclick: a.run }))));
  }
  return block;
}

/** Left/right swipes on a picture. Ignored while the page is pinch-zoomed or when the finger mostly moves up or down. */
export function onSwipe(target: HTMLElement, move: (d: 1 | -1) => void) {
  let x = 0, y = 0, on = false;
  target.addEventListener('touchstart', (ev) => { on = ev.touches.length === 1 && (visualViewport?.scale ?? 1) < 1.05; x = ev.touches[0].clientX; y = ev.touches[0].clientY; }, { passive: true });
  target.addEventListener('touchend', (ev) => {
    const dx = ev.changedTouches[0].clientX - x, dy = ev.changedTouches[0].clientY - y;
    if (on && Math.abs(dx) > 48 && Math.abs(dx) > 1.5 * Math.abs(dy)) move(dx < 0 ? 1 : -1);
    on = false;
  }, { passive: true });
}

/** Picture-only mode for a viewer: a button (.v-full), F, or a click on the picture hides everything else. Esc leaves it first. */
export function pictureMode(viewer: HTMLDialogElement) {
  const button = viewer.querySelector<HTMLButtonElement>('.v-full')!;
  const set = (on: boolean) => {
    viewer.classList.toggle('bare', on);
    button.setAttribute('aria-pressed', String(on));
    button.setAttribute('aria-label', on ? '離開純看圖' : '只看圖片');
    button.title = on ? '離開純看圖（F）' : '只看圖片（F）';
  };
  const toggle = () => set(!viewer.classList.contains('bare'));
  set(false);
  button.addEventListener('click', toggle);
  viewer.querySelector('.v-stage')!.addEventListener('click', (ev) => { if ((ev.target as HTMLElement).tagName === 'IMG') toggle(); });
  viewer.addEventListener('cancel', (ev) => { if (viewer.classList.contains('bare')) { ev.preventDefault(); ev.stopImmediatePropagation(); set(false); } });
  viewer.addEventListener('close', () => set(false));
  document.addEventListener('keydown', (ev) => {
    if (!viewer.open || ev.key.toLowerCase() !== 'f' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes((ev.target as HTMLElement).tagName)) return;
    ev.preventDefault(); toggle();
  });
}

/** Small per-viewer preferences. Storage can be blocked, and nothing may depend on it. */
export const remember = {
  get(key: string): string | null { try { return localStorage.getItem('afterimage.' + key); } catch { return null; } },
  set(key: string, value: string) { try { localStorage.setItem('afterimage.' + key, value); } catch { /* not remembered */ } },
};

export const SOURCE_NAME: Record<string, string> = { steam: 'Steam', wallhaven: 'Wallhaven', danbooru: 'Danbooru', anilist: 'AniList', tmdb: 'TMDB' };
export const KIND_NAME: Record<string, string> = { game: '遊戲', anime: '動畫', movie: '電影', show: '影集', book: '書/漫畫', music: '音樂' };
