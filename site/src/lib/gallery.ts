// The collection: filtering the wall, wandering from one picture to the next, and the owner's review.
import { $, api, el, expired, explain, isOwner, onSwipe, pictureMode, stateBlock, toast } from './ui';

type Item = {
  id: string; caption: string; device: string; w: number; h: number; mb: number; src: string; raw: string;
  palette: string[]; similar: string[]; works: string[]; emotion: string; reviewed: boolean; personal: boolean; confidence: string; note: string;
  source: string; sourceUrl: string; artist: string; origin: string;
};
type Work = { id: string; title: string; kind: string; count: number; links?: Record<string, string> };

// Inside Out emotions and their colours
const EMOTIONS: Record<string, { label: string; en: string; color: string }> = {
  joy: { label: '喜悅', en: 'Joy', color: '#f5c518' },
  sadness: { label: '憂傷', en: 'Sadness', color: '#3b82f6' },
  anger: { label: '憤怒', en: 'Anger', color: '#ef4444' },
  fear: { label: '恐懼', en: 'Fear', color: '#a855f7' },
  disgust: { label: '厭惡', en: 'Disgust', color: '#84cc16' },
  anxiety: { label: '焦慮', en: 'Anxiety', color: '#f97316' },
  envy: { label: '羨慕', en: 'Envy', color: '#14b8a6' },
  ennui: { label: '無聊', en: 'Ennui', color: '#6366f1' },
  embarrassment: { label: '尷尬', en: 'Embarrassment', color: '#ec4899' },
};
const EMO_KEYS = Object.keys(EMOTIONS);
const orb = (key: string, cls = 'orb') => { const i = el('i', { className: cls, 'aria-hidden': 'true' }); i.style.setProperty('--c', EMOTIONS[key].color); return i; };
const CONF: Record<string, string> = { h: '高', m: '中', l: '低' };

const params = new URLSearchParams(location.search);
const wantReview = params.get('review') === '1';
let owner = false, reviewOn = false;
let items: Item[] = [], works: Work[] = [];
let byId = new Map<string, Item>(), workTitle = new Map<string, string>();

const grid = $('grid'), notice = $('notice'), q = $<HTMLInputElement>('q'), workSel = $<HTMLSelectElement>('work'), box = $<HTMLDialogElement>('lightbox');

// ================= the wall =================
type Card = { it: Item; a: HTMLAnchorElement; cap: HTMLElement };
let cards: Card[] = [];
const cardOf = new Map<string, Card>();
const filter = { query: '', device: params.get('device') ?? 'all', emotion: params.get('emotion') ?? '', status: params.get('status') ?? '' };
type Facet = 'device' | 'emotion' | 'work' | 'status';

const STATUS: Record<string, { label: string; ok: (i: Item) => boolean }> = {
  '': { label: '全部', ok: () => true },
  todo: { label: '未審核', ok: (i) => !i.reviewed },
  mid: { label: '把握度中以下', ok: (i) => !i.reviewed && i.confidence !== 'h' },
  low: { label: '把握度低', ok: (i) => !i.reviewed && i.confidence === 'l' },
  done: { label: '已審核', ok: (i) => i.reviewed },
};

/** Does a picture pass every filter? `except` leaves one out, so each control can count what choosing it would show. */
function passes(it: Item, except?: Facet): boolean {
  const term = filter.query.toLowerCase(), work = workSel.value;
  return (except === 'device' || filter.device === 'all' || it.device === filter.device)
    && (except === 'emotion' || !filter.emotion || it.emotion === filter.emotion)
    && (except === 'work' || !work || (work === '__none' ? !it.works.length : it.works.includes(work)))
    && (except === 'status' || STATUS[filter.status].ok(it))
    && (!term || [it.caption, ...it.works.map((w) => workTitle.get(w) ?? w)].join(' ').toLowerCase().includes(term));
}

function drawCards() {
  cards = items.map((it) => {
    const img = el('img', { loading: 'lazy', alt: '', src: `/thumbs/${it.id}.avif` });
    img.addEventListener('error', () => a.classList.add('broken'), { once: true });
    const cap = el('span', { className: 'cap' });
    const a = el('a', { href: '#' + it.id, className: `card ${it.device}` }, el('span', { className: 'pic' }, img), cap);
    const ar = it.w / it.h;
    a.style.setProperty('--ar', String(ar));
    a.addEventListener('click', (ev) => { if (ev.metaKey || ev.ctrlKey || ev.shiftKey) return; ev.preventDefault(); go(it, 'fresh'); });
    const c = { it, a, cap };
    cardOf.set(it.id, c);
    paintCard(c);
    return c;
  });
  grid.replaceChildren(...cards.map((c) => c.a));
}
function paintCard({ it, a, cap }: Card) {
  const e = EMOTIONS[it.emotion];
  cap.replaceChildren(...(e ? [orb(it.emotion)] : []), el('span', { textContent: it.caption }), ...(e ? [el('small', { textContent: e.label })] : []));
  a.querySelector('.badge')?.remove();
  const badge = it.personal ? ['lock', '個人照片，訪客看不到'] : !reviewOn ? null : it.reviewed ? ['done', '已審核'] : [`todo ${it.confidence}`, `未審核${it.confidence ? `，AI 把握度${CONF[it.confidence]}` : ''}`];
  if (badge) a.querySelector('.pic')!.append(el('span', { className: `badge ${badge[0]}`, title: badge[1], textContent: it.personal ? '個人' : it.reviewed ? '✓' : it.confidence ? `AI ${CONF[it.confidence]}` : '未審核' }));
  a.setAttribute('aria-label', [it.caption, EMOTIONS[it.emotion]?.label, badge?.[1]].filter(Boolean).join('，'));
}

const opt = (value: string, text: string) => el('option', { value, textContent: text });
function drawFilters() {
  // works, most pictures first
  const usage = new Map<string, number>(); let none = 0;
  for (const it of items) if (passes(it, 'work')) { if (!it.works.length) none++; for (const w of it.works) usage.set(w, (usage.get(w) ?? 0) + 1); }
  const keep = workSel.value;
  if (keep && keep !== '__none' && !usage.has(keep)) usage.set(keep, 0);
  workSel.replaceChildren(opt('', '全部作品'), ...(none || keep === '__none' ? [opt('__none', `未歸類（${none}）`)] : []),
    ...works.filter((w) => usage.has(w.id)).sort((a, b) => usage.get(b.id)! - usage.get(a.id)! || a.title.localeCompare(b.title)).map((w) => opt(w.id, `${w.title}（${usage.get(w.id)}）`)));
  workSel.value = keep;
  workSel.classList.toggle('on', !!keep);

  const pool = items.filter((i) => passes(i, 'emotion'));
  const chip = (key: string, label: string, n: number) => {
    const b = el('button', { type: 'button', className: 'chip', 'data-emotion': key, 'aria-pressed': String(filter.emotion === key), onclick: () => { filter.emotion = filter.emotion === key ? '' : key; apply(); } },
      ...(key ? [orb(key)] : []), label, el('small', { textContent: String(n) }));
    b.classList.toggle('zero', !n);
    return b;
  };
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.emotion;
  $('emotions').replaceChildren(chip('', '全部情緒', pool.length), ...EMO_KEYS.filter((k) => items.some((i) => i.emotion === k)).map((k) => chip(k, EMOTIONS[k].label, pool.filter((i) => i.emotion === k).length)));
  if (focused !== undefined) $('emotions').querySelector<HTMLElement>(`[data-emotion="${focused}"]`)?.focus();

  document.querySelectorAll<HTMLElement>('#device button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === filter.device)));
  if (reviewOn) {
    const done = items.filter((i) => i.reviewed).length, left = items.length - done;
    $('rv-title').textContent = left ? `還有 ${left} 張等你確認` : `${items.length} 張都審核完了`;
    $('review-head').classList.toggle('done', !left);
    $('rv-count').textContent = `已審核 ${done} / ${items.length}`;
    $('rv-fill').style.width = `${items.length ? (100 * done) / items.length : 0}%`;
    const base = items.filter((i) => passes(i, 'status'));
    const rf = $<HTMLSelectElement>('rvfilter');
    rf.replaceChildren(...Object.entries(STATUS).map(([k, s]) => opt(k, `${s.label}（${base.filter(s.ok).length}）`)));
    rf.value = filter.status;
    const start = visible().filter((i) => !i.reviewed).length;
    $('rv-start').hidden = !start;
    $('rv-start').textContent = start === left ? '開始審核' : `審核這 ${start} 張`;
  }
}

const visible = () => cards.filter((c) => !c.a.hidden).map((c) => c.it);
const filtering = () => !!(filter.query || workSel.value || filter.emotion || filter.device !== 'all' || filter.status);

function apply() {
  let n = 0;
  const term = filter.query.toLowerCase();
  for (const c of cards) {
    const ok = passes(c.it); c.a.hidden = !ok; if (!ok) continue;
    n++;
    // Found by the name of its work: say so, or the match looks like a mistake.
    const by = term && !c.it.caption.toLowerCase().includes(term) && c.it.works.map((w) => workTitle.get(w) ?? w).find((w) => w.toLowerCase().includes(term));
    c.cap.querySelector('span')!.textContent = by ? `${by}：${c.it.caption}` : c.it.caption;
  }
  drawFilters();
  $('count').textContent = filtering() ? `${n} / ${items.length} 張` : `${items.length} 張`;
  $('clear').hidden = !filtering();
  notice.replaceChildren(...(n ? [] : [
    filter.status && filter.status !== 'done' && !items.some(STATUS[filter.status].ok)
      ? stateBlock({ title: '沒有要確認的圖', actions: [{ label: '看全部', run: clearFilters, primary: true }] })
      : stateBlock({ title: '沒有符合的桌布', text: `目前的條件：${describe()}`, actions: [{ label: '清除條件', run: clearSearch, primary: true }] })]));
  layout();
  if (!box.open) history.replaceState(history.state, '', address());
}
function describe(): string {
  return [filter.query && `「${filter.query}」`, filter.device !== 'all' && (filter.device === 'phone' ? '手機' : '桌面'), filter.emotion && EMOTIONS[filter.emotion].label,
    workSel.value && (workSel.value === '__none' ? '未歸類' : workTitle.get(workSel.value)), filter.status && STATUS[filter.status].label].filter(Boolean).join('、');
}
function clearFilters() { filter.query = q.value = ''; workSel.value = ''; filter.emotion = ''; filter.device = 'all'; filter.status = ''; apply(); }
function clearSearch() { clearFilters(); q.focus({ preventScroll: true }); }

/** The address of the wall as it is filtered now, so a reload or a shared link shows the same. */
function address(hash = ''): string {
  const p = new URLSearchParams();
  if (reviewOn) { p.set('review', '1'); if (filter.status) p.set('status', filter.status); }
  if (filter.query) p.set('q', filter.query);
  if (filter.device !== 'all') p.set('device', filter.device);
  if (filter.emotion) p.set('emotion', filter.emotion);
  if (workSel.value) p.set('work', workSel.value);
  const s = p.toString();
  return location.pathname + (s ? `?${s}` : '') + hash;
}

// Phones get two columns that keep every picture whole: each card spans as many 1px rows as it is tall.
const narrow = matchMedia('(max-width: 640px)');
function layout() {
  if (!narrow.matches || !cards.length) return;
  const shown = cards.filter((c) => !c.a.hidden);
  if (!shown.length) return;
  const w = shown[0].a.clientWidth, extra = shown[0].cap.offsetHeight + 12;
  for (const c of shown) c.a.style.gridRowEnd = `span ${Math.ceil((w * c.it.h) / c.it.w + extra)}`;
}
addEventListener('resize', layout);
narrow.addEventListener('change', layout);

// ================= associations: ways to wander from one memory to another =================
type Mode = 'sim' | 'work' | 'emo' | 'color';
const MODES: { key: Mode; label: string }[] = [
  { key: 'sim', label: '相似畫面' }, { key: 'work', label: '同作品' }, { key: 'emo', label: '同情緒，別的作品' }, { key: 'color', label: '相近色調' },
];
const LIMIT = 12;
let mode: Mode = 'sim';
let current: Item | null = null, currentList: Item[] = [], trail: Item[] = [];
let queue: Item[] = [], pos = 0;   // the wall as it was when the viewer opened; an edit must not reshuffle what comes next

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function colorDist(a: Item, b: Item): number {
  if (!a.palette.length || !b.palette.length) return Infinity;
  const W = [0.5, 0.3, 0.2];
  let d = 0;
  for (let i = 0; i < 3; i++) {
    const ca = rgb(a.palette[Math.min(i, a.palette.length - 1)]), cb = rgb(b.palette[Math.min(i, b.palette.length - 1)]);
    d += W[i] * Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]);
  }
  return d;
}
function relatedOf(it: Item, m: Mode): Item[] {
  const mine = new Set(it.works);
  const byColor = (a: Item, b: Item) => colorDist(it, a) - colorDist(it, b);
  switch (m) {
    case 'sim': return it.similar.map((id) => byId.get(id)).filter((x): x is Item => !!x);
    case 'work': {
      const rank = (o: Item) => { const i = it.similar.indexOf(o.id); return i < 0 ? 99 : i; };
      return items.filter((o) => o.id !== it.id && o.works.some((w) => mine.has(w))).sort((a, b) => rank(a) - rank(b) || byColor(a, b)).slice(0, LIMIT);
    }
    case 'emo': return !it.emotion ? [] : items.filter((o) => o.id !== it.id && o.emotion === it.emotion && !o.works.some((w) => mine.has(w))).sort(byColor).slice(0, LIMIT);
    case 'color': return items.filter((o) => o.id !== it.id).sort(byColor).slice(0, LIMIT);
  }
}

// ================= the viewer =================
// fresh: start a new wander from the wall. assoc: follow an association, remembered in the trail.
// step: the arrow keys. They leave a trail where it is, and the picture it had led to becomes its last stop.
let wandering = false;
function go(it: Item, via: 'fresh' | 'assoc' | 'step') {
  if (current && (via === 'assoc' || (via === 'step' && wandering))) { trail.push(current); if (trail.length > 14) trail.shift(); }
  if (via === 'fresh') trail = [];
  wandering = via === 'assoc';
  if (!box.open) { const v = visible(); queue = v.includes(it) ? v : items; }
  if (current !== it) resetNewWork();
  const at = queue.indexOf(it);
  if (at >= 0) pos = at;
  show(it);
}
function back() { const prev = trail.pop(); if (prev && leaveNewWork()) { wandering = trail.length > 0; show(prev); } else if (prev) trail.push(prev); }
function step(d: number) {
  if (!current || !queue.length) return;
  if (leaveNewWork()) go(queue[(pos + d + queue.length) % queue.length], 'step');
}

let shownId = '';
function loadPicture(it: Item) {
  const img = $<HTMLImageElement>('lb-img'), stage = $('lb-stage');
  stage.style.setProperty('--glow', it.palette[0] ?? '#222');
  $('lb-fail').hidden = true;
  // The thumbnail is already here, so it stands in (at full size) until the large picture has loaded.
  img.width = it.w; img.height = it.h; img.alt = it.caption;
  img.src = `/thumbs/${it.id}.avif`;
  const big = new Image();
  big.onload = () => { if (current === it) img.src = it.src; };
  big.onerror = () => { if (current === it) $('lb-fail').hidden = false; };
  big.src = it.src;
}

function show(it: Item) {
  current = it;
  const fresh = shownId !== it.id || !box.open;
  if (fresh) {
    shownId = it.id; loadPicture(it);
    if (failed) drawSaving(it); else $('rv-save').textContent = unsaved ? '上一張儲存中…' : '';
  }
  $('lb-pos').textContent = queue[pos] === it ? `${pos + 1} / ${queue.length}` : '沿著聯想';
  $('prev').hidden = $('next').hidden = queue.length < 2;
  $('lb-cap').textContent = it.caption;
  $('lb-meta').textContent = `${it.device === 'phone' ? '手機' : '桌面'} · ${it.w}×${it.h}`;
  $<HTMLAnchorElement>('lb-open').href = $<HTMLAnchorElement>('lb-save').href = it.raw;
  $('lb-size').textContent = `${it.mb} MB`;
  $('lb-pal').replaceChildren(...it.palette.map((c) => { const s = el('i', { title: c }); s.style.background = c; return s; }));

  const pick = (set: () => void) => () => { clearFilters(); set(); apply(); box.close(); };
  const chips: HTMLElement[] = it.works.map((id) => el('button', { type: 'button', className: 'chip', textContent: workTitle.get(id) ?? id, title: '只看這部作品', onclick: pick(() => { workSel.append(opt(id, '')); workSel.value = id; }) }));
  if (EMOTIONS[it.emotion]) chips.push(el('button', { type: 'button', className: 'chip', title: '只看這種情緒', onclick: pick(() => { filter.emotion = it.emotion; }) }, orb(it.emotion), EMOTIONS[it.emotion].label, el('small', { textContent: EMOTIONS[it.emotion].en })));
  $('lb-tags').replaceChildren(...chips);
  $('lb-status').textContent = [it.personal && '個人照片，訪客看不到。', it.reviewed ? '作品和情緒已人工確認。' : (it.works.length || it.emotion) && '作品和情緒是 AI 的建議，還沒有人工確認。'].filter(Boolean).join(' ');

  // ways to go on: keep the chosen one if it leads anywhere, otherwise fall back
  const lists = new Map(MODES.map((m) => [m.key, relatedOf(it, m.key)] as const));
  if (!lists.get(mode)!.length) mode = MODES.find((m) => lists.get(m.key)!.length)?.key ?? 'sim';
  currentList = lists.get(mode)!;
  $('lb-rel').hidden = !currentList.length;
  const inModes = $('lb-tabs').contains(document.activeElement);
  $('lb-tabs').replaceChildren(...MODES.map((m) => el('button', { type: 'button', className: 'chip', disabled: !lists.get(m.key)!.length, 'aria-pressed': String(m.key === mode), onclick: () => { mode = m.key; show(it); } }, m.label, el('small', { textContent: String(lists.get(m.key)!.length) }))));
  if (inModes) $('lb-tabs').querySelector<HTMLElement>('[aria-pressed=true]')?.focus();
  $('lb-sim').replaceChildren(...currentList.map((r, i) => {
    const b = el('button', { type: 'button', title: r.caption, 'aria-label': `聯想到：${r.caption}`, onclick: () => leaveNewWork() && go(r, 'assoc') }, el('img', { alt: '', src: `/thumbs/${r.id}.avif` }));
    if (i < 9 && !reviewOn) b.append(el('kbd', { textContent: String(i + 1) }));
    return b;
  }));

  $('lb-trail-wrap').hidden = !trail.length;
  $('lb-trail').replaceChildren(...trail.map((r, i) => el('button', { type: 'button', title: r.caption, 'aria-label': `回到：${r.caption}`, onclick: () => { if (!leaveNewWork()) return; trail = trail.slice(0, i); wandering = i > 0; show(r); } }, el('img', { alt: '', src: `/thumbs/${r.id}.avif` }))));

  renderReview(it);
  if (fresh) restoreDraft(it);
  renderOutbound(it);
  if (fresh) { box.scrollTop = 0; $('lb-panel').scrollTop = 0; }
  if (!box.open) {
    // Its own history entry, so the phone's back button closes the picture and not the site.
    // Coming back to it with Forward, that entry already exists.
    if (!history.state?.viewer) history.pushState({ viewer: true }, '', address('#' + it.id));
    tabbed = false;
    box.showModal();
  } else history.replaceState(history.state, '', address('#' + it.id));
  const after = queue[(pos + 1) % queue.length];
  if (fresh && after) new Image().src = after.src;
}

box.addEventListener('close', () => {
  keepDraft();
  if (history.state?.viewer) history.back(); else history.replaceState(null, '', address());
  const card = current && cardOf.get(current.id);
  if (card && !card.a.hidden) { card.a.focus({ preventScroll: true }); card.a.scrollIntoView({ block: 'nearest' }); }
  shownId = '';
});
addEventListener('popstate', () => {
  const it = byId.get(location.hash.slice(1));
  if (!it) { if (box.open) box.close(); else history.replaceState(null, '', address()); }
  else if (!box.open) { go(it, 'fresh'); }
});

function cycleMode() {
  if (!current) return;
  const order = MODES.map((m) => m.key);
  for (let k = 1; k <= order.length; k++) {
    const next = order[(order.indexOf(mode) + k) % order.length];
    if (relatedOf(current, next).length) { mode = next; show(current); return; }
  }
}

// Enter means "confirm" in review, unless the owner has tabbed to a control and is pressing that one.
let tabbed = false;
document.addEventListener('pointerdown', () => { tabbed = false; }, true);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Tab') tabbed = true;
  if (!box.open || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const target = ev.target as HTMLElement | null;
  if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return; // typing: leave keys alone
  if (ev.key === 'Enter' && tabbed && target?.closest('button, a, summary')) return;
  if (reviewOn && reviewKey(ev)) { ev.preventDefault(); return; }
  if (ev.key === 'ArrowLeft') step(-1);
  else if (ev.key === 'ArrowRight') step(1);
  else if (!reviewOn && /^[1-9]$/.test(ev.key)) { const r = currentList[Number(ev.key) - 1]; if (r) go(r, 'assoc'); }
  else if (ev.key.toLowerCase() === 't') cycleMode();
  else if (ev.key === 'Backspace') back();
  else return;
  ev.preventDefault();
});

// ---- looking further: links out to where more of this can be found ----
const LINK_LABEL: Record<string, string> = { steam: 'Steam', anilist: 'AniList', tmdb: 'TMDB' };
function renderOutbound(it: Item) {
  const groups: [string, [string, string][]][] = [];
  if (it.sourceUrl) groups.push(['來源', [[it.artist ? `作者 ${it.artist}` : '原始頁面', it.sourceUrl]]]);
  if (!it.personal) {
    const u = encodeURIComponent(location.origin + it.raw);
    groups.push(['以圖搜圖', [['SauceNAO', `https://saucenao.com/search.php?url=${u}`], ['Google Lens', `https://lens.google.com/uploadbyurl?url=${u}`], ['TinEye', `https://tineye.com/search?url=${u}`]]]);
  }
  for (const id of it.works.slice(0, 2)) {
    const w = works.find((x) => x.id === id);
    if (!w) continue;
    const t = encodeURIComponent(w.title);
    const tag = encodeURIComponent(w.title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
    groups.push([w.title, [
      ...Object.entries(w.links ?? {}).map(([k, url]): [string, string] => [LINK_LABEL[k] ?? k, url]),
      ['Wallhaven', `https://wallhaven.cc/search?q=${t}&categories=110&purity=100&sorting=favorites`],
      ...(tag ? [['Danbooru', `https://danbooru.donmai.us/posts?tags=${tag}`] as [string, string]] : []),
      ['Pixiv', `https://www.pixiv.net/tags/${t}/artworks`], ['Google 圖片', `https://www.google.com/search?tbm=isch&q=${t}+wallpaper`]]]);
  }
  $('lb-out').hidden = !groups.length;
  $('lb-links').replaceChildren(...groups.flatMap(([name, links]) => [el('dt', { textContent: name }), el('dd', {}, ...links.map(([label, href]) => el('a', { href, textContent: label, target: '_blank', rel: 'noopener noreferrer' })))]));
}

// ================= review (owner only): every edit is saved to the server as you make it =================
const rvInput = $<HTMLInputElement>('rv-input');
let pendingTitle = '';
function resetNewWork() { pendingTitle = ''; rvInput.value = ''; $('rv-new').hidden = true; $('rv-new-warn').textContent = ''; $('rv-confirm').classList.add('primary'); }
// Closing (Back, Esc, the button) cannot ask first, so what was typed waits for the next time this picture is opened.
const drafts = new Map<string, { text: string; asked: string; kind: string }>();
function keepDraft() {
  const it = current, text = rvInput.value.trim() || pendingTitle;
  if (!reviewOn || !it || !text) return;
  drafts.set(it.id, { text, asked: pendingTitle, kind: $<HTMLSelectElement>('rv-kind').value });
  toast(`「${text}」還沒加入，打開這張圖可以繼續`, { action: { label: '回到那張', run: () => go(it, 'fresh') } });
}
function restoreDraft(it: Item) {
  const draft = drafts.get(it.id);
  if (!draft) return;
  drafts.delete(it.id);
  rvInput.value = draft.text;
  $<HTMLSelectElement>('rv-kind').value = draft.kind;
  if (draft.asked) askNewWork(draft.asked);
}
/** A work that was typed but not added yet keeps the owner here until it is added or dropped: it used to vanish without a word. */
function leaveNewWork(): boolean {
  const left = pendingTitle || rvInput.value.trim();
  if (!reviewOn || !left) return true;
  if (!pendingTitle) { addWorkFromInput(); if (!pendingTitle) return true; }
  $('rv-new-warn').textContent = '先決定要不要加入';
  $('rv-new').scrollIntoView({ block: 'nearest' });
  $('rv-new-ok').focus();
  return false;
}

// The last state the server confirmed for each image, so a failed save can be undone on screen.
type Snap = { works: string[]; emotion: string; personal: boolean; reviewed: boolean };
const snap = (it: Item): Snap => ({ works: [...it.works], emotion: it.emotion, personal: it.personal, reviewed: it.reviewed });
const saved = new Map<string, Snap>();
let saving: Promise<unknown> = Promise.resolve(); // saves run one after another so fast key presses stay in order
let unsaved = 0;
addEventListener('beforeunload', (ev) => { if (unsaved) ev.preventDefault(); });

type Edit = { it: Item; want: Snap; base: Snap };   // base: what the server had when this edit failed
let failed: Edit | null = null;
const newest = new Map<string, Snap>();   // per picture, the edit still on its way; each one carries all earlier ones
function drawSaving(about: Item, done = false, why = '') {
  const line = $('rv-save'), here = about === current;
  line.className = failed ? 'bad' : '';
  if (failed) {
    const edit = failed;
    line.replaceChildren(`${edit.it === current ? '' : `「${edit.it.caption}」`}沒有存成${why && `，${why}`} `, el('button', { type: 'button', textContent: '再試一次', onclick: () => retrySave(edit) }));
    return;
  }
  line.replaceChildren(`${here ? '' : '上一張'}${done ? '已儲存' : '儲存中…'} `);
  if (!here && done) line.append(el('button', { type: 'button', textContent: '回上一張', onclick: () => leaveNewWork() && go(about, 'step') }));
}
function retrySave(edit: Edit) {
  const { it, want, base } = edit;
  if (failed === edit) failed = null;
  if (newest.has(it.id) || saved.get(it.id) !== base) { toast('這張後來又改過，沒有套用舊的修改'); return; }
  Object.assign(it, snap({ ...it, ...want }));
  touch(it, want.reviewed);
}

function refresh(it: Item) {
  paintCard(cardOf.get(it.id)!);
  apply();
  if (current === it && box.open) show(it);
}

// Any edit counts as a review. The screen updates at once; the save follows.
function touch(it: Item, reviewed = true) {
  it.reviewed = reviewed;
  unsaved++;
  if (failed?.it === it) failed = null;
  const want = snap(it);
  newest.set(it.id, want);
  refresh(it);
  drawSaving(it);
  saving = saving
    .then(() => api(`/api/images/${it.id}`, 'PATCH', want.reviewed ? want : {
      ...want, suggestion: { confidence: it.confidence, note: it.note },
    }))
    .then(() => {
      saved.set(it.id, want); unsaved--;
      if (newest.get(it.id) === want) newest.delete(it.id);
      if (!failed) drawSaving(it, !unsaved);
    })
    .catch((e) => {
      unsaved--;
      if (newest.get(it.id) !== want) return;   // a newer edit holds this one too and is still to be sent
      newest.delete(it.id);
      if (expired(e)) return;
      const base = saved.get(it.id)!, edit = { it, want, base };
      Object.assign(it, snap({ ...it, ...base }));
      failed = edit;
      refresh(it);
      drawSaving(it, false, explain(e));
      if (current !== it || !box.open) toast(`「${it.caption}」沒有存成，已還原。${explain(e)}`, { tone: 'bad', ms: 12000, action: { label: '再試一次', run: () => retrySave(edit) } });
    });
}
/** For edits that throw something away: do it, and offer to take back that one thing. What was changed after it stays. */
function touchWithUndo(it: Item, change: () => void, message: string) {
  const before = snap(it);
  change();
  touch(it);
  const after = snap(it);
  toast(message, { action: { label: '復原', run: () => {
    const now = JSON.stringify(snap(it));
    if (now === JSON.stringify(before)) return;   // it was not stored and is back already
    const untouched = now === JSON.stringify(after);
    if (before.personal !== after.personal) it.personal = before.personal;
    if (before.works.join() !== after.works.join()) it.works = [...before.works, ...it.works.filter((w) => !before.works.includes(w))];
    touch(it, untouched ? before.reviewed : true);
  } } });
}
const clearWorks = (it: Item) => { if (it.works.length) touchWithUndo(it, () => { it.works = []; }, '已清除這張圖的作品'); };
const togglePersonal = (it: Item) => touchWithUndo(it, () => { it.personal = !it.personal; }, it.personal ? '已改成公開，訪客看得到這張' : '已設為個人照片，訪客看不到');

function addWork(it: Item, id: string) { if (!it.works.includes(id)) it.works = [...it.works, id]; touch(it); }
function addWorkFromInput() {
  const v = rvInput.value.trim();
  if (!v || !current) return;
  const hit = works.find((w) => w.title.toLowerCase() === v.toLowerCase() || w.id === v.toLowerCase());
  if (hit) { resetNewWork(); drafts.delete(current.id); rvInput.blur(); addWork(current, hit.id); return; }
  askNewWork(v);
  $('rv-new').scrollIntoView({ block: 'nearest' });
  $('rv-kind').focus();
}
function askNewWork(v: string) {
  pendingTitle = v;
  $('rv-new-title').textContent = v;
  $('rv-new').hidden = false;
  $('rv-confirm').classList.remove('primary');   // one green button at a time: the open question comes first
}
async function createWork() {
  if (!current || !pendingTitle) return;
  const it = current, ok = $<HTMLButtonElement>('rv-new-ok');
  ok.disabled = true;
  try {
    const w = await api<Work>('/api/works', 'POST', { title: pendingTitle, kind: $<HTMLSelectElement>('rv-kind').value });
    if (!works.some((x) => x.id === w.id)) works.push({ id: w.id, title: w.title, kind: w.kind, count: 0 });
    workTitle.set(w.id, w.title);
    drawWorkList();
    drafts.delete(it.id);
    if (current === it) resetNewWork();
    rvInput.blur();
    addWork(it, w.id);
  } catch (e) { if (!expired(e)) toast(`沒有建立作品：${explain(e)}`, { tone: 'bad' }); }
  ok.disabled = false;
}
const drawWorkList = () => $('rv-list').replaceChildren(...works.map((w) => el('option', { value: w.title, label: w.kind })));

function nextUnreviewed() {
  if (!leaveNewWork()) return;
  for (let k = 1; k <= queue.length; k++) {
    const c = queue[(pos + k) % queue.length];
    if (!c.reviewed) { go(c, 'fresh'); return; }
  }
  box.close();
  toast(items.every((i) => i.reviewed) ? '全部審核完了' : '這個範圍都審核完了', { tone: 'ok' });
}
function confirmAndNext(it: Item) { if (leaveNewWork()) { touch(it); nextUnreviewed(); } }

function reviewKey(ev: KeyboardEvent): boolean {
  if (!current) return false;
  const it = current;
  if (/^[1-9]$/.test(ev.key)) { it.emotion = EMO_KEYS[Number(ev.key) - 1]; touch(it); return true; }
  switch (ev.key.toLowerCase()) {
    case 'enter': confirmAndNext(it); return true;
    case 'n': nextUnreviewed(); return true;
    case 'x': clearWorks(it); return true;
    case 'm': togglePersonal(it); return true;
    case 'w': rvInput.focus(); return true;
  }
  return false;
}

function renderReview(it: Item) {
  if (!reviewOn) return;
  $('rv-status').textContent = it.reviewed ? '已審核' : '未審核';
  $('rv-status').className = it.reviewed ? 'done' : '';
  $('rv-note').textContent = it.reviewed ? '' : [it.confidence && `AI 把握度${CONF[it.confidence] ?? it.confidence}`, it.note].filter(Boolean).join('：');
  $('rv-note').hidden = !$('rv-note').textContent;
  const held = (document.activeElement as HTMLElement | null)?.dataset?.key;
  $('rv-emo').replaceChildren(...EMO_KEYS.map((k, i) => el('button', { type: 'button', className: 'rv-emo', 'data-key': k, 'aria-pressed': String(it.emotion === k), onclick: () => { it.emotion = k; touch(it); } }, orb(k), EMOTIONS[k].label, el('kbd', { textContent: String(i + 1) }))));
  if (held) $('rv-emo').querySelector<HTMLElement>(`[data-key="${held}"]`)?.focus();
  $('rv-works').replaceChildren(...(it.works.length
    ? it.works.map((id) => el('button', { type: 'button', className: 'chip', 'aria-label': `移除作品：${workTitle.get(id) ?? id}`, onclick: () => touchWithUndo(it, () => { it.works = it.works.filter((w) => w !== id); }, `已移除「${workTitle.get(id) ?? id}」`) }, el('span', { textContent: workTitle.get(id) ?? id }), el('span', { 'aria-hidden': 'true', textContent: '×' })))
    : [el('span', { className: 'dim', textContent: '未歸類' })]));
  $('rv-clear').hidden = !it.works.length;
  $('rv-personal').setAttribute('aria-checked', String(it.personal));
  $('rv-confirm-text').textContent = !it.reviewed ? '確認並下一張' : queue.some((i) => !i.reviewed) ? '下一張未審核' : '回到列表';
  $('rv-skip').hidden = !queue.some((i) => !i.reviewed && i !== it);
}

// ================= start =================
async function load() {
  notice.replaceChildren();
  const slow = setTimeout(() => { $('loading').classList.remove('sr'); }, 700);
  grid.setAttribute('aria-busy', 'true');
  try {
    const [admin, data] = await Promise.all([isOwner(), api<{ items: Item[]; works: Work[] }>('/api/catalog')]);
    if (wantReview && !admin) { location.replace('/login?next=' + encodeURIComponent('/?review=1')); return; }
    owner = admin; reviewOn = wantReview && admin;
    items = data.items; works = data.works;
  } catch (e) {
    grid.replaceChildren();
    notice.replaceChildren(stateBlock({ tone: 'bad', title: '收藏暫時讀不到', text: `${explain(e)}${await isOwner() ? '。你的收藏沒有受影響。' : '，等一下再試。'}`, actions: [{ label: '再試一次', run: load, primary: true }] }));
    return;
  } finally { clearTimeout(slow); grid.removeAttribute('aria-busy'); $('loading').textContent = ''; }

  byId = new Map(items.map((i) => [i.id, i]));
  workTitle = new Map(works.map((w) => [w.id, w.title]));
  for (const i of items) saved.set(i.id, snap(i));
  if (!items.length) {
    grid.replaceChildren();
    notice.replaceChildren(stateBlock(owner
      ? { title: '還沒有任何桌布', text: '到「發掘」挑幾張喜歡的，收藏就會從那裡開始。', actions: [{ label: '去發掘', href: '/discover', primary: true }] }
      : { title: '這裡還沒有公開的桌布', text: '過一陣子再來看看。' }));
    return;
  }
  document.body.classList.toggle('review', reviewOn);
  $('review-head').hidden = !reviewOn; $('lb-review').hidden = !reviewOn; $('rv-bar').hidden = !reviewOn;
  if (reviewOn) { document.title = '審核 · afterimage'; drawWorkList(); }
  $('keys').hidden = reviewOn; $('keys-review').hidden = !reviewOn;
  $('tools').hidden = false; $('search').hidden = false;

  if (!EMOTIONS[filter.emotion]) filter.emotion = '';
  if (!['desktop', 'phone'].includes(filter.device)) filter.device = 'all';
  if (!reviewOn || !Object.hasOwn(STATUS, filter.status)) filter.status = '';
  q.value = params.get('q') ?? '';
  filter.query = q.value.trim();
  const work = params.get('work') ?? '';
  if (work === '__none' || workTitle.has(work)) { workSel.append(opt(work, '')); workSel.value = work; }
  const asked = byId.get(location.hash.slice(1));
  drawCards();
  apply();
  if (asked) go(asked, 'fresh');
}

// Keep the last committed results and share URL while an IME candidate is being edited.
function commitQuery(ev: Event) {
  if (ev instanceof InputEvent && ev.isComposing) return;
  const query = q.value.trim();
  if (query === filter.query) return;
  filter.query = query;
  apply();
}
q.addEventListener('input', commitQuery);
q.addEventListener('compositionend', commitQuery);
$('search').addEventListener('submit', (ev) => { ev.preventDefault(); q.blur(); });
workSel.addEventListener('change', apply);
$('clear').addEventListener('click', clearSearch);
document.querySelectorAll<HTMLElement>('#device button').forEach((b) => b.addEventListener('click', () => { filter.device = b.dataset.v!; apply(); }));
$('rvfilter').addEventListener('change', (ev) => { filter.status = (ev.target as HTMLSelectElement).value; apply(); });
$('rv-start').addEventListener('click', () => { const first = visible().find((i) => !i.reviewed); if (first) go(first, 'fresh'); });
$('close').addEventListener('click', () => box.close());
$('prev').addEventListener('click', () => step(-1));
$('next').addEventListener('click', () => step(1));
pictureMode(box);
$('lb-retry').addEventListener('click', () => current && loadPicture(current));
onSwipe($('lb-stage'), step);
$('rv-confirm').addEventListener('click', () => { if (current) { if (current.reviewed) nextUnreviewed(); else confirmAndNext(current); } });
$('rv-skip').addEventListener('click', nextUnreviewed);
$('rv-clear').addEventListener('click', () => current && clearWorks(current));
$('rv-personal').addEventListener('click', () => current && togglePersonal(current));
$('rv-new-ok').addEventListener('click', createWork);
$('rv-new-drop').addEventListener('click', () => { resetNewWork(); $('rv-confirm').focus(); });
rvInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); addWorkFromInput(); } });
rvInput.addEventListener('change', addWorkFromInput);
load();
