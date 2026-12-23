import { $, el, api, expired, explain, toast, stateBlock, onSwipe, pictureMode, remember, SOURCE_NAME, KIND_NAME } from './ui';

type Picture = {
  id: string; source: string; source_url: string; thumb_url: string; preview_url: string; full_url: string;
  width: number | null; height: number | null; favorites: number | null; artist: string | null; label: string;
};
type Candidate = Picture & { work: string; kind: string; have_wallpapers?: number };
type Tab = 'feed' | 'search' | 'rejected';
type Near = { id: string; distance: number };
type ImportResult = { status: 'imported' | 'exists'; id: string } | { status: 'duplicate'; nearest: Near };
type Progress = {
  running: boolean; works_total: number; works_scanned: number; candidates: number;
  current: string | null; error: string | null; last_refresh: string | null; eta_minutes: number | null;
};
const button = (id: string) => $<HTMLButtonElement>(id);
const select = (id: string) => $<HTMLSelectElement>(id);
const input = (id: string) => $<HTMLInputElement>(id);
const outside = (href: string, text: string) => el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const source = (p: Picture) => SOURCE_NAME[p.source] ?? p.source;
// Danbooru blocks direct hotlinks from the browser.
const via = (url: string) => url.includes('.donmai.us/') ? `/api/discover/img?u=${encodeURIComponent(url)}` : url;
const preview = (p: Picture) => via(p.preview_url || p.thumb_url);
const collection = (id: string) => '/#' + encodeURIComponent(id);

function picture(p: Picture, title: string, open: () => void) {
  const frame = el('button', { type: 'button', onclick: open, 'aria-label': `放大查看「${title}」`, 'aria-haspopup': 'dialog' });
  frame.className = 'picture';
  if (p.width && p.height) {
    if (p.height > p.width) frame.classList.add('portrait');
    else frame.style.aspectRatio = String(Math.max(4 / 3, Math.min(2.4, p.width / p.height)));
  }
  const img = el('img', { referrerPolicy: 'no-referrer', loading: 'lazy', alt: title });
  let fallback = p.thumb_url && p.thumb_url !== p.preview_url;
  img.onerror = () => {
    if (fallback) { fallback = false; img.src = via(p.thumb_url); }
    else {
      img.style.opacity = '0';
      frame.append(el('span', { className: 'dim' }, '預覽圖載入失敗'));
    }
  };
  img.src = preview(p);
  frame.append(img);
  return frame;
}

function details(p: Picture) {
  const size = p.width && p.height ? `${p.width} × ${p.height}` : p.source === 'steam' ? '官方原圖' : '尺寸未知';
  const line = el('div', { className: 'details' }, el('span', {}, source(p)), el('span', {}, size));
  if (p.favorites != null) line.append(el('span', {}, `人氣 ${p.favorites.toLocaleString()}`));
  return line;
}

function match(near: Near, text = '和收藏裡這張') {
  const similarity = near.distance <= 3 ? '幾乎一樣' : '很像';
  return el('div', { className: 'match' },
    el('img', { src: `/thumbs/${encodeURIComponent(near.id)}.avif`, alt: '收藏中最相似的圖片' }),
    el('a', { href: collection(near.id), title: `差異 ${near.distance}/64` }, text + similarity));
}

function skeletons(n = 12) {
  return el('div', { className: 'pictures placeholders', 'aria-hidden': 'true' },
    ...Array.from({ length: n }, () => el('figure', { className: 'card' }, el('div', { className: 'picture skeleton' }))));
}

// Reserve 4px rows for the whole card, including any late duplicate or error note.
// The card itself never stretches to the span, so updating it can't resize the card.
const masonry = new ResizeObserver(entries => {
  for (const { target, borderBoxSize } of entries) {
    const height = borderBoxSize[0]?.blockSize;
    if (height) (target as HTMLElement).style.gridRowEnd = `span ${Math.ceil((height + 12) / 4)}`;
  }
  queueSweep();
});

const visit = { added: 0, rejected: new Set<string>(), skipped: new Set<string>() };
function count() {
  const parts = [visit.added && `加入 ${visit.added} 張`, visit.rejected.size && `不要 ${visit.rejected.size} 張`,
    visit.skipped.size && `略過 ${visit.skipped.size} 張`].filter(Boolean);
  $('visit').hidden = !parts.length;
  $('visit').textContent = parts.length ? '這次' + parts.join(' · ') : '';
}
function confirmImport(result: Exclude<ImportResult, { status: 'duplicate' }>) {
  if (result.status === 'imported') visit.added++;
  count();
  toast('已加入', { tone: 'ok', ms: 6500 });
  $('toast').append(el('a', { href: collection(result.id) }, '在畫廊查看'));
}

type Decision = 'accept' | 'reject' | 'restore';
type Card = {
  c: Candidate; view: Tab; query?: Query; node: HTMLElement; note: HTMLElement;
  yes: HTMLButtonElement; no?: HTMLButtonElement; previewOnly: boolean; imported?: string;
  skipped: boolean; near?: Near; force: boolean; failure?: { action: Decision; message: string };
};
// A comment reserves the exact position for undo without retaining a detached card.
type List = Map<string, Card | Comment>;
const cards: List = new Map();
const rejected: List = new Map();
const searchCards = new Map<string, Card[]>();
const isCard = (entry?: Card | Comment): entry is Card => !!entry && !(entry instanceof Comment);
const live = (list = cards) => [...list.values()].filter((x): x is Card => isCard(x) && !x.skipped);
const feedCard = (id: string) => {
  const entry = cards.get(id);
  return isCard(entry) ? entry : undefined;
};
const tmdbRule = 'TMDB 條款僅允許預覽與連結，無法存入收藏。';
const busy = new Set<string>();
const grid = $('grid');
const viewer = $<HTMLDialogElement>('viewer');
let current: Card | undefined;
let progress: Progress | undefined;
let kind = '', work = '';
let byKind: Record<string, number> | undefined;
let tabName: Tab = 'feed';
let loading = false, exhausted = false, feedError = '', generation = 0;
const active = () => !$('view-feed').hidden && !viewer.open && document.visibilityState === 'visible';

function filters() {
  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  for (const key of ['source', 'device']) if (select('f-' + key).value) params.set(key, select('f-' + key).value);
  if (work) params.set('work', work);
  if (input('f-uncovered').checked) params.set('uncovered', '1');
  return params;
}

function makeCard(data: { view: 'feed' | 'rejected'; item: Candidate } | { view: 'search'; item: Item; query: Query }): Card {
  const { view } = data;
  const it = data.view === 'search' ? data.item : undefined;
  const c: Candidate = data.view === 'search'
    ? { ...data.item, work: data.item.label || data.query.title, kind: data.query.kind }
    : data.item;
  const previewOnly = !!it && (!it.importable || it.source === 'tmdb');
  const note = el('div', { className: 'note', role: 'status' });
  const line = details(c);
  const caption = el('figcaption', { className: 'caption' });
  if (it) {
    if (!previewOnly) {
      const link = outside(c.source_url, '來源 ↗');
      link.setAttribute('aria-label', `查看「${c.work}」的來源`);
      line.append(link);
    }
    caption.append(line);
    if (it.artist) caption.append(el('p', { className: 'dim' }, `作者：${it.artist}`));
    if (it.decided) caption.append(el('p', {}, it.decided === 'rejected' ? '曾標為「不要」' : '曾加入'));
  } else {
    const name = view === 'feed'
      ? el('button', { type: 'button', className: 'work', 'aria-label': `只看「${c.work}」`, onclick: () => {
        work = c.work; reload(); $('f-work').focus();
      } }, c.work)
      : el('strong', { className: 'work' }, c.work);
    const heading = el('div', { className: 'row' }, name);
    if (c.have_wallpapers) heading.append(el('span', { className: 'coverage' }, `收藏裡有 ${c.have_wallpapers} 張`));
    caption.append(heading, line);
  }
  caption.append(note);
  const yes = el('button', { type: 'button', className: it ? 'btn take' : 'btn yes', onclick: () => primary(card) });
  const no = view === 'feed' ? el('button', { type: 'button', className: 'btn reject no', onclick: () => decide(card, 'reject') }) : undefined;
  const actions = el('div', { className: no ? 'decisions' : 'decisions single' });
  if (previewOnly) {
    const link = outside(c.source_url, '在 TMDB 開啟 ↗');
    link.className = 'btn take';
    actions.append(link);
  } else actions.append(yes);
  if (no) actions.append(no);
  const node = el('figure', { className: it ? 'card scard' : 'card', 'data-id': c.id },
    picture(c, c.work, () => openViewer(card)), caption, actions);
  const card: Card = { c, node, note, yes, no, view, previewOnly, skipped: false,
    query: data.view === 'search' ? data.query : undefined, imported: it?.imported ?? undefined,
    near: it?.have ?? it?.similar ?? undefined, force: !!it?.have };
  renderDecision(card);
  masonry.observe(node);
  return card;
}

function renderDecision(card: Card) {
  const { c, near, failure, view, imported, previewOnly } = card;
  const pending = busy.has(c.id);
  const preferNo = !!near && near.distance <= 3;
  card.node.classList.toggle('add-failed', failure?.action === 'accept');
  const label = failure && failure.action !== 'reject' ? '再試一次' : view === 'rejected' ? '救回來'
    : imported ? '已加入' : card.force ? '仍然加入' : '加入';
  function controls(yes: HTMLButtonElement, no: HTMLButtonElement | undefined, note: HTMLElement) {
    yes.disabled = pending || !!imported;
    yes.textContent = label;
    yes.classList.toggle('primary', !imported && !preferNo && !(view === 'search' && card.force));
    yes.setAttribute('aria-label', `${label}「${c.work}」`);
    if (no) {
      no.hidden = view !== 'feed';
      no.disabled = pending;
      no.textContent = failure?.action === 'reject' ? '再試一次' : '不要';
      no.setAttribute('aria-label', `${no.textContent}「${c.work}」`);
      no.parentElement!.classList.toggle('prefer-no', view === 'feed' && preferNo);
    }
    note.replaceChildren();
    if (imported) note.append(el('a', { href: collection(imported) }, '在畫廊查看'));
    else if (near) {
      if (note === card.note) note.append(match(near));
      else note.append(el('h3', {}, '收藏裡已經有這張'), match(near, '和目前這張'));
    }
    if (pending) note.append('處理中…');
    else if (failure) {
      const error = el('div', { className: 'row error' }, failure.message);
      if (failure.action === 'accept') error.append(outside(c.source_url, '查看來源 ↗'));
      note.append(error);
    }
  }
  controls(card.yes, card.no, card.note);
  if (current !== card) return;
  controls(button('v-accept'), button('v-reject'), $('v-note'));
  viewer.classList.toggle('add-failed', failure?.action === 'accept');
  button('v-accept').hidden = previewOnly;
  button('v-accept').parentElement!.classList.toggle('single', view !== 'feed');
  $('v-external').hidden = !previewOnly;
  if (previewOnly) $<HTMLAnchorElement>('v-external').href = c.source_url;
  $('v-key-a').hidden = previewOnly || !!imported;
  $('v-key-action').textContent = label;
  $('v-key-r').hidden = view !== 'feed';
}

// A new search or tab can display the same source ID while a decision is in flight.
function unlock(c: Candidate) {
  busy.delete(c.id);
  const result = searchCards.get(c.source)?.find(card => card.c.id === c.id);
  if (result) renderDecision(result);
  const other = rejected.get(c.id);
  if (isCard(other) && other.yes.disabled) renderDecision(other);
}

async function more(): Promise<void> {
  if (loading || exhausted || feedError || $('view-feed').hidden) return;
  const version = generation;
  const offset = live().length; // Decided candidates no longer occupy an offset on the server.
  const params = filters();
  params.set('offset', String(offset));
  params.set('limit', '36');
  loading = true;
  $('feed-status').replaceChildren();
  if (grid.childElementCount) $('feed-status').append('載入更多圖片…');
  else {
    $('feed-notice').textContent = '正在載入推薦';
    $('feed-status').append(skeletons());
  }
  try {
    const getPage = () => api<{ items: Candidate[]; by_kind: Record<string, number> }>(`/api/discover/feed?${params}`);
    const page = await getPage();
    // A newly scanned work can rank first, pushing an already visible card
    // onto the last page. Check the head once without reordering the grid.
    let items = page.items;
    if (version === generation && offset && items.length < 36 && items.some(c => cards.has(c.id))) {
      params.set('offset', '0');
      items = items.concat((await getPage()).items);
    }
    if (version !== generation) return;
    loading = false;
    if (offset !== live().length) return void more();
    byKind = page.by_kind;
    drawKinds();
    let added = 0;
    for (const c of items) {
      if (cards.has(c.id)) continue;
      const card = makeCard({ view: 'feed', item: c });
      cards.set(c.id, card);
      grid.append(card.node);
      if (active()) watcher.observe(card.node);
      added++;
    }
    exhausted = page.items.length < 36 || !added;
    if (added && tabName === 'feed') $('feed-notice').textContent = `已載入 ${live().length} 張推薦`;
    updateFeed();
  } catch (e) {
    if (version !== generation || expired(e)) return;
    loading = false;
    feedError = explain(e);
    updateFeed();
  }
}

function feedState() {
  const search = { label: '搜尋作品', run: () => button('tab-search').click() };
  const scan = { label: '重新掃描', run: rescan };
  const clear = { label: '清除條件', run: clearFilters, primary: true };
  if (feedError) return stateBlock({ title: '無法載入推薦', text: feedError, tone: 'bad',
    actions: [{ label: '再試一次', primary: true, run: () => { feedError = ''; more(); } }, search] });
  if (cards.size) {
    const n = live().length;
    const title = filters().size ? `符合條件的 ${n} 張都在上面` : `目前的 ${n} 張都看完了`;
    return stateBlock({ title: n ? title : '這批都看完了', actions: [filters().size ? clear : scan, search] });
  }
  if (filters().size) return stateBlock({ title: '沒有符合條件的圖片', actions: [clear, search] });
  if (progress && !progress.works_total && (progress.last_refresh || !progress.running || progress.error)) {
    if (progress.error) return stateBlock({ title: '讀不到你的作品清單', tone: 'bad',
      text: 'Infovore 暫時連不上。已經找到的圖不受影響，可以稍後重新掃描，或直接搜尋作品。', actions: [scan, search] });
    return stateBlock({ title: '作品清單還是空的', text: '清單裡有作品後，這裡就會推薦相關桌布。', actions: [scan, search] });
  }
  if (scanning()) return stateBlock({ title: '正在找桌布', text: '掃描到的圖片會自動出現在這裡。', actions: [search] });
  return stateBlock({ title: '目前沒有推薦', text: '可以重新掃描看過的作品，或直接搜尋作品名稱。', actions: [scan, search] });
}

function updateFeed() {
  queueSweep();
  updatePosition();
  $('feed-tools').hidden = exhausted && !live().length && !filters().size;
  if (loading) return;
  const status = $('feed-status');
  if (feedError || exhausted) {
    const state = feedState();
    if (status.querySelector('h2')?.textContent !== state.querySelector('h2')!.textContent || feedError) {
      status.replaceChildren(state);
      if (tabName === 'feed' && !grid.childElementCount && !feedError && !state.classList.contains('bad')) $('feed-notice').textContent = state.querySelector('h2')!.textContent;
    }
    return;
  }
  status.replaceChildren();
  if (live().length < 12 || $('sentinel').getBoundingClientRect().top < innerHeight + 400) more();
}

function reload() {
  if (current?.view === 'feed') closeViewer();
  flushSkips();
  suspendWatcher();
  looked.clear();
  generation++;
  feedStale = false;
  cards.clear();
  byKind = undefined;
  for (const node of grid.children) masonry.unobserve(node);
  grid.replaceChildren();
  feedError = '';
  loading = exhausted = false;
  syncFilters();
  writeAddress();
  scrollTo({ top: 0 });
  more();
}

function syncFilters() {
  const n = filters().size;
  $('toggle-filters').textContent = n ? `篩選（${n}）` : '篩選';
  $('clear-filters').hidden = !n || (n === 1 && !!work);
  $('f-work').hidden = !work;
  $('f-work').replaceChildren(el('span', {}, work), ' ×');
  $('f-work').setAttribute('aria-label', `清除作品篩選「${work}」`);
  drawKinds();
  queueSweep();
}

function clearFilters() {
  kind = work = select('f-source').value = select('f-device').value = '';
  input('f-uncovered').checked = false;
  reload();
  ($('toggle-filters').offsetWidth ? $('toggle-filters') : $('kinds').firstElementChild as HTMLElement).focus();
}

for (const [key, label] of Object.entries({ '': '全部', ...KIND_NAME })) {
  const chip = el('button', { type: 'button', className: 'chip', 'data-kind': key, onclick: () => {
    if (kind !== key) { kind = key; reload(); }
  } }, label, el('small'));
  $('kinds').append(chip);
  if (key) select('kind').append(el('option', { value: key }, label));
}
function drawKinds() {
  const total = byKind && Object.values(byKind).reduce((a, b) => a + b, 0);
  for (const chip of $('kinds').querySelectorAll('button')) {
    const key = chip.dataset.kind!;
    const n = key ? byKind?.[key] : total;
    chip.hidden = !!byKind && !!key && !n && kind !== key;
    chip.setAttribute('aria-pressed', String(kind === key));
    chip.querySelector('small')!.textContent = byKind ? String(n ?? 0) : '';
  }
}

// Progress includes candidates excluded by the feed. Only the feed can supply chip counts.
function adjustProgress(c: Candidate, delta: 1 | -1) {
  if (progress) progress.candidates = Math.max(0, progress.candidates + delta);
  if (byKind && cards.has(c.id)) byKind[c.kind] = Math.max(0, (byKind[c.kind] ?? 0) + delta);
}

function readFilters() {
  const params = new URLSearchParams(location.search);
  const key = params.get('kind') ?? '';
  kind = Object.hasOwn(KIND_NAME, key) ? key : '';
  work = params.get('work') ?? '';
  for (const name of ['source', 'device']) {
    const field = select('f-' + name);
    field.value = params.get(name) ?? '';
    if (field.selectedIndex < 0) field.value = '';
  }
  input('f-uncovered').checked = params.get('uncovered') === '1';
}
function writeAddress() {
  const params = filters().toString();
  const hash = tabName === 'feed' ? '' : '#' + tabName;
  history.replaceState(null, '', location.pathname + (params ? '?' + params : '') + hash);
}

const autoskip = input('f-autoskip');
autoskip.checked = remember.get('autoskip') !== '0';
autoskip.onchange = () => {
  remember.set('autoskip', autoskip.checked ? '1' : '0');
  if (!autoskip.checked) passed.clear();
};
function hint(show: boolean) {
  $('skip-help').hidden = !show;
  $('show-hint').hidden = show;
}
hint(remember.get('autoskip-hint') !== '0');
$('hide-hint').onclick = () => { remember.set('autoskip-hint', '0'); hint(false); $('show-hint').focus(); };
$('show-hint').onclick = () => { hint(true); $('hide-hint').focus(); };

$('toggle-filters').onclick = () => {
  const toggle = $('toggle-filters');
  toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
  queueSweep();
};
$('clear-filters').onclick = clearFilters;
$('f-work').onclick = () => { work = ''; reload(); };
for (const id of ['f-source', 'f-device', 'f-uncovered']) $(id).onchange = reload;
new IntersectionObserver(([entry]) => { if (entry.isIntersecting) more(); }, { rootMargin: '600px' }).observe($('sentinel'));

function scanning() {
  return progress?.running && (progress.current || progress.works_scanned < progress.works_total || (!progress.works_total && !progress.last_refresh && !progress.error));
}
const compact = matchMedia('(max-width: 1120px)');
function placeProgress() {
  const host = compact.matches && !$('progress-text').classList.contains('error') ? $('filters') : $('subtitle').closest('.discover-head')!;
  if ($('progress').parentElement !== host) host.append($('progress'));
}
compact.onchange = placeProgress;
async function refreshProgress() {
  try {
    const p = await api<Progress>('/api/discover/progress');
    const previous = progress;
    progress = p;
    const summary = p.works_total ? `${scanning() ? '掃描中' : '已掃描'} ${p.works_scanned}/${p.works_total}`
      : scanning() ? '讀取作品清單中…' : '尚無作品';
    $('progress-text').textContent = p.error ? `掃描遇到問題：${explain(p.error)}` : summary;
    // Which work is being searched and how long is left: only where there is room for it.
    if (!p.error && p.works_total && scanning()) $('progress-text').append(el('span', { className: 'scan-detail' }, ' 部作品',
      p.current ? `，正在找「${p.current}」` : '', p.eta_minutes ? `，約剩 ${p.eta_minutes >= 90 ? `${Math.round(p.eta_minutes / 60)} 小時` : `${p.eta_minutes} 分鐘`}` : ''));
    $('progress-text').classList.toggle('error', !!p.error);
    placeProgress();
    if (previous && p.candidates > previous.candidates && exhausted) {
      exhausted = false;
      more();
    } else if (exhausted && !cards.size) updateFeed();
  } catch (e) {
    if (expired(e)) return;
    $('progress-text').textContent = `無法讀取進度：${explain(e)}`;
    $('progress-text').classList.add('error');
    placeProgress();
  }
}
async function rescan() {
  if (button('rescan').disabled) return;
  button('rescan').disabled = true;
  try {
    await api('/api/discover/run?refresh=true', 'POST');
    toast('已要求重新掃描作品清單');
    await refreshProgress();
    if (!cards.size) { exhausted = false; feedError = ''; more(); }
  } catch (e) {
    if (!expired(e)) toast(`無法重新掃描：${explain(e)}`, { tone: 'bad', action: { label: '再試一次', run: rescan } });
  } finally { button('rescan').disabled = false; }
}
$('rescan').onclick = rescan;

// Auto-skip requires a continuous, visible dwell. Hiding the feed or opening a
// dialog must not look like scrolling every card out through the top.
const dwell = new Map<string, number>();
const looked = new Set<string>();
const passed = new Set<string>();
let skipTimer = 0;
function cancelDwell(id: string) {
  clearTimeout(dwell.get(id));
  dwell.delete(id);
}
const watcher = new IntersectionObserver((entries) => {
  if (!active()) return;
  for (const entry of entries) {
    const id = (entry.target as HTMLElement).dataset.id!;
    const card = feedCard(id);
    if (!card || card.node !== entry.target || card.skipped || busy.has(id)) continue;
    if (entry.intersectionRatio >= 0.6) {
      if (!dwell.has(id) && !looked.has(id)) {
        dwell.set(id, window.setTimeout(() => {
          dwell.delete(id);
          if (!active() || busy.has(id) || feedCard(id)?.node !== entry.target) return;
          looked.add(id);
          queueSweep();
        }, 800));
      }
    } else {
      cancelDwell(id);
      if (entry.intersectionRatio === 0 && entry.boundingClientRect.bottom <= 0 && looked.has(id) && autoskip.checked) {
        passed.add(id);
        clearTimeout(skipTimer);
        skipTimer = window.setTimeout(() => flushSkips(), 1500);
      }
    }
  }
}, { threshold: [0, 0.6] });

function suspendWatcher() {
  watcher.disconnect();
  watcher.takeRecords();
  for (const id of dwell.keys()) cancelDwell(id);
}
function resumeWatcher() {
  if (active()) for (const card of live()) watcher.observe(card.node);
}
function forget(card: Card) {
  watcher.unobserve(card.node);
  cancelDwell(card.c.id);
  passed.delete(card.c.id);
  looked.delete(card.c.id);
}
function flushSkips(leaving = false) {
  clearTimeout(skipTimer);
  const list = live().filter(({ c }) => passed.has(c.id) && !busy.has(c.id));
  passed.clear();
  if (autoskip.checked && list.length) rejectBatch(list, true, leaving);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { suspendWatcher(); flushSkips(true); }
  else resumeWatcher();
});
addEventListener('pagehide', () => { suspendWatcher(); flushSkips(true); });
addEventListener('pageshow', resumeWatcher);

// Both actions use the same continuous dwell, even when automatic skipping is off.
const lookedAt = () => live().filter(({ c }) => looked.has(c.id) && !busy.has(c.id));
const sweepBar = $('sweep-bar');
const sweep = $('sweep');
let sweepQueued = false;
function queueSweep() {
  if (sweepQueued) return;
  sweepQueued = true;
  requestAnimationFrame(() => {
    sweepQueued = false;
    if ($('view-feed').hidden) return;
    const end = $('feed-status').querySelector('.state:not(.bad)');
    const host = end && end.getBoundingClientRect().top < innerHeight ? end : $('view-feed');
    if (sweepBar.parentElement !== host) host.append(sweepBar);
    const n = lookedAt().length;
    sweepBar.hidden = n < 2;
    $('sweep-count').textContent = `看過 ${n} 張`;
  });
}
addEventListener('scroll', queueSweep, { passive: true });
addEventListener('resize', queueSweep);
sweep.onclick = () => {
  const list = lookedAt();
  if (active() && list.length >= 2) rejectBatch(list, false);
};

// Rejected pictures have their own offset. A restore removes one server row,
// so the next page starts at the number of cards still in this grid.
let rejectedVersion = 0, rejectedLoading = false, rejectedDone = false;
const rejectedGrid = $('rejected-grid');
const rejectedStatus = $('rejected-status');
function resetRejected() {
  rejectedVersion++;
  rejectedLoading = rejectedDone = false;
  for (const node of rejectedGrid.children) masonry.unobserve(node);
  rejectedGrid.replaceChildren();
  rejected.clear();
  moreRejected();
}
async function moreRejected(): Promise<void> {
  if (tabName !== 'rejected' || rejectedLoading || rejectedDone) return;
  const version = rejectedVersion;
  const offset = rejectedGrid.childElementCount;
  rejectedLoading = true;
  rejectedStatus.replaceChildren(offset ? '載入更多圖片…' : skeletons());
  if (!offset) $('feed-notice').textContent = '正在載入不要的圖片';
  try {
    const page = await api<{ total: number; items: Candidate[] }>(`/api/discover/rejected?limit=36&offset=${offset}`);
    if (version !== rejectedVersion) return;
    rejectedLoading = false;
    if (offset !== rejectedGrid.childElementCount) return void moreRejected();
    for (const item of page.items) {
      if (rejected.has(item.id)) continue;
      const card = makeCard({ view: 'rejected', item });
      rejected.set(item.id, card);
      rejectedGrid.append(card.node);
    }
    rejectedDone = offset + page.items.length >= page.total || rejectedGrid.childElementCount === offset;
    rejectedStatus.replaceChildren();
    if (tabName === 'rejected') $('feed-notice').textContent = page.total ? `已載入 ${rejectedGrid.childElementCount} 張不要的圖片` : '沒有不要的圖片';
    updateRejected();
  } catch (e) {
    if (version !== rejectedVersion || expired(e)) return;
    rejectedLoading = false;
    rejectedDone = true;
    rejectedStatus.replaceChildren(stateBlock({ title: '無法載入不要的圖片', text: explain(e), tone: 'bad',
      actions: [{ label: '再試一次', primary: true, run: () => { rejectedDone = false; moreRejected(); } }] }));
  }
}
function updateRejected() {
  updatePosition();
  if (rejectedLoading || tabName !== 'rejected' || rejectedStatus.querySelector('.state.bad')) return;
  if (rejectedGrid.childElementCount) rejectedStatus.replaceChildren();
  else if (rejectedDone) rejectedStatus.replaceChildren(stateBlock({ title: '沒有不要的圖片',
    text: '標成「不要」或自動略過的圖都能在這裡救回來。', actions: [{ label: '回到推薦', run: () => tab('feed') }] }));
  if ($('rejected-sentinel').getBoundingClientRect().top < innerHeight + 400) moreRejected();
}
new IntersectionObserver(([entry]) => { if (entry.isIntersecting) moreRejected(); }, { rootMargin: '600px' }).observe($('rejected-sentinel'));

function removeCard(card: Card) {
  if (!card.node.isConnected) return;
  const list = card.view === 'rejected' ? rejected : cards;
  if (list === cards) forget(card);
  masonry.unobserve(card.node);
  const place = document.createComment('');
  list.set(card.c.id, place);
  card.node.replaceWith(place);
}

function skippedCard(card: Card) {
  if (!card.node.isConnected) return;
  forget(card);
  card.skipped = true;
  card.node.classList.add('skipped');
  for (const child of card.node.children) (child as HTMLElement).inert = true;
  card.node.append(el('button', { className: 'btn rescue', type: 'button', 'aria-label': `救回來「${card.c.work}」`,
    onclick: () => restore([card]) }, '救回來'));
}

function offerUndo(list: Card[], error = '') {
  const message = list.length ? `${list.length} 張已移到「不要的」` : '';
  const action = list.length ? { label: '復原', run: () => restore(list) } : undefined;
  toast([message, error].filter(Boolean).join('。'), { action, ms: 15000, tone: error ? 'bad' : undefined });
}

let feedStale = false;
function putBack(list: List, card: Card) {
  const place = list.get(card.c.id);
  if (!(place instanceof Comment)) return;
  place.replaceWith(card.node);
  list.set(card.c.id, card);
  masonry.observe(card.node);
  renderDecision(card);
}
function restoreFeed(original: Card) {
  const { c } = original;
  const entry = cards.get(c.id);
  visit.rejected.delete(c.id);
  visit.skipped.delete(c.id);
  adjustProgress(c, 1);
  if (!entry) { feedStale = true; return; }
  if (entry instanceof Comment) {
    putBack(cards, original.view === 'feed' ? original : makeCard({ view: 'feed', item: c }));
  } else if (entry.skipped) {
    entry.skipped = false;
    entry.node.classList.remove('skipped');
    entry.node.querySelector('.rescue')?.remove();
    for (const child of entry.node.children) (child as HTMLElement).inert = false;
    renderDecision(entry);
  }
  const shown = feedCard(c.id);
  if (shown && active()) watcher.observe(shown.node);
}

async function restore(list: Card[]) {
  const pending = list.filter(({ c }) => !busy.has(c.id));
  if (!pending.length) return;
  const rescue = pending[0].view === 'rejected' ? pending[0] : undefined;
  const focused = rescue?.node.contains(document.activeElement);
  for (const { c } of pending) busy.add(c.id);
  if (rescue) {
    rescue.failure = undefined;
    renderDecision(rescue);
  }
  try {
    while (pending.length) {
      const chunk = pending.slice(0, 500);
      await api('/api/discover/restore', 'POST', { ids: chunk.map(({ c }) => c.id) });
      for (const card of chunk) {
        unlock(card.c);
        const previous = visit.skipped.has(card.c.id) ? 'skipped' : visit.rejected.has(card.c.id) ? 'rejected' : undefined;
        restoreFeed(card);
        const other = rejected.get(card.c.id);
        if (isCard(other)) advanceAfterRemoval(other, focused);
        if (rescue) toast('已救回來', { ms: 15000, action: { label: '復原', run: () => undoRescue(card, previous) } });
      }
      pending.splice(0, chunk.length);
    }
    if (!rescue) toast('已復原');
  } catch (e) {
    for (const { c } of pending) unlock(c);
    if (expired(e)) return;
    if (rescue?.node.isConnected) {
      rescue.failure = { action: 'restore', message: `救回失敗：${explain(e)}` };
      renderDecision(rescue);
    } else toast(`無法復原：${explain(e)}`, { tone: 'bad', action: { label: '再試一次', run: () => restore(pending) } });
  } finally {
    count();
    drawKinds();
    if (feedStale && tabName === 'feed') reload(); else updateFeed();
    updateRejected();
  }
}

async function undoRescue(card: Card, previous?: 'skipped' | 'rejected') {
  const { c } = card;
  if (busy.has(c.id)) return;
  busy.add(c.id);
  try {
    const { rejected: changed } = await api<{ rejected: number }>('/api/discover/reject', 'POST', { ids: [c.id] });
    if (!changed) return;
    if (previous) visit[previous].add(c.id);
    const shown = feedCard(c.id);
    if (shown) {
      adjustProgress(c, -1);
      if (previous === 'skipped' && current !== shown) skippedCard(shown);
      else advanceAfterRemoval(shown);
    }
    if (rejected.get(c.id) instanceof Comment) putBack(rejected, card);
    else if (tabName === 'rejected' && !viewer.open) resetRejected();
    toast('已復原');
  } catch (e) {
    if (!expired(e)) toast(`無法復原：${explain(e)}`, { tone: 'bad', action: { label: '再試一次', run: () => undoRescue(card, previous) } });
  } finally {
    unlock(c);
    count();
    drawKinds();
    updateFeed();
    updateRejected();
  }
}

async function rejectBatch(list: Card[], skip: boolean, keepalive = false) {
  for (const card of list) {
    busy.add(card.c.id);
    forget(card);
    card.yes.disabled = card.no!.disabled = true;
  }
  queueSweep();
  const done: Card[] = [];
  let error = '';
  try {
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      await api('/api/discover/reject', 'POST', { ids: chunk.map(({ c }) => c.id) }, { keepalive });
      for (const card of chunk) {
        const shown = feedCard(card.c.id) ?? card;
        adjustProgress(card.c, -1);
        if (skip) { skippedCard(shown); visit.skipped.add(card.c.id); }
        else { removeCard(shown); done.push(shown); visit.rejected.add(shown.c.id); }
      }
    }
  } catch (e) {
    if (expired(e)) return;
    error = `${skip ? '自動略過' : '批次移除'}失敗：${explain(e)}`;
  } finally {
    for (const { c } of list) {
      unlock(c);
      const card = feedCard(c.id);
      if (card && !card.skipped) {
        renderDecision(card);
        if (active()) watcher.observe(card.node);
      }
    }
    count();
    drawKinds();
    updateFeed();
  }
  if (tabName === 'rejected' && !viewer.open) resetRejected();
  if (done.length && tabName === 'feed') scrollTo({ top: 0 });
  if (done.length || error) offerUndo(done, error);
}

function advanceAfterRemoval(card: Card, focused = false) {
  const list = navigable(card);
  const index = list.indexOf(card);
  const next = list[index + 1] ?? list[index - 1];
  removeCard(card);
  if (current === card) {
    if (next) openViewer(next); else closeViewer();
  } else if (focused && tabName === card.view && !viewer.open && document.activeElement === document.body) {
    (next?.node.querySelector('button') ?? button('tab-' + tabName)).focus({ preventScroll: true });
  }
}

function primary(card: Card) {
  if (card.view === 'rejected') restore([card]);
  else if (!card.previewOnly && !card.imported) decide(card, 'accept');
}
async function decide(card: Card, action: 'accept' | 'reject') {
  const { c, query, view } = card;
  if (busy.has(c.id) || !card.node.isConnected || card.skipped || (action === 'reject' && view !== 'feed')) return;
  const focused = card.node.contains(document.activeElement);
  busy.add(c.id);
  if (view === 'feed') forget(card);
  card.failure = undefined;
  renderDecision(card);
  queueSweep();
  const path = `/api/discover/feed/${encodeURIComponent(c.id)}/${action}`;
  try {
    let result: ImportResult | undefined;
    if (query) {
      result = await api<ImportResult>('/api/discover/import', 'POST', {
        url: c.full_url, source: c.source, source_url: c.source_url, source_ref: c.id, artist: c.artist,
        ...(query.workId ? { work_id: query.workId } : { work_title: query.title, work_kind: query.kind }), force: card.force,
      });
    } else if (action === 'accept') result = await api<ImportResult>(path, 'POST', { force: card.force });
    else await api(path, 'POST');
    const shown = query ? card : feedCard(c.id) ?? card;
    if (result?.status === 'duplicate') {
      shown.near = result.nearest;
      shown.force = true;
      return;
    }
    if (!query) {
      adjustProgress(c, -1);
      advanceAfterRemoval(shown, focused);
    }
    if (result) {
      const match = searchCards.get(c.source)?.find(item => item.c.id === c.id);
      if (match) { match.imported = result.id; match.near = undefined; match.failure = undefined; }
      confirmImport(result);
    } else {
      visit.rejected.add(shown.c.id);
      offerUndo([shown]);
      if (tabName === 'rejected' && !viewer.open) resetRejected();
    }
  } catch (e) {
    if (expired(e)) return;
    const message = `${action === 'accept' ? '加入' : '移除'}失敗：${explain(e)}`;
    if (card.node.isConnected) card.failure = { action, message };
    else toast(message, { tone: 'bad' });
  } finally {
    unlock(c);
    const shown = feedCard(c.id);
    if (shown && !shown.skipped) {
      renderDecision(shown);
      if (active()) watcher.observe(shown.node);
    }
    if (!query) {
      count();
      drawKinds();
      updateFeed();
    }
  }
}

// Viewer. One history entry for the dialog, regardless of how many pictures
// are browsed. A popstate close must never start a second history traversal.
let opener: HTMLElement | null = null;
function viewerList(card: Card) {
  if (card.view === 'search') return [...searchCards.values()].flat();
  return live(card.view === 'rejected' ? rejected : cards);
}
function updatePosition() {
  if (!current) return;
  const list = viewerList(current);
  const position = list.indexOf(current) + 1;
  $('v-position').textContent = `${position} / ${list.length}`;
  $('v-position').setAttribute('aria-label', `第 ${position} 張，共 ${list.length} 張`);
  button('v-prev').disabled = button('v-next').disabled = list.length < 2;
}
function navigable(selected: Card) {
  return viewerList(selected).filter(card => card === selected || !busy.has(card.c.id));
}

function showImage(c: Candidate) {
  const small = preview(c);
  const full = c.full_url && via(c.full_url);
  const img = el('img', { id: 'v-img', alt: c.work, referrerPolicy: 'no-referrer' });
  $('v-img').replaceWith(img);
  const load = $('v-load');
  load.hidden = true;
  function failed(message: string) {
    if (!img.isConnected) return;
    load.textContent = message;
    load.hidden = false;
  }
  img.onerror = () => { img.hidden = true; failed('圖片載入失敗'); };
  img.src = small;
  if (full && full !== small) {
    const loader = new Image();
    loader.referrerPolicy = 'no-referrer';
    loader.onload = () => {
      if (!img.isConnected) return;
      load.hidden = true;
      img.hidden = false;
      img.src = full;
    };
    loader.onerror = () => failed(img.hidden ? '圖片載入失敗' : '原圖載入失敗，顯示預覽圖');
    loader.src = full;
  }
}
function openViewer(card: Card) {
  const { c } = card;
  if (busy.has(c.id) || card.skipped) return;
  if (!viewer.open) {
    opener = card.node.querySelector('.picture');
    suspendWatcher();
    passed.delete(c.id);
    flushSkips();
    history.pushState({ discoverViewer: true }, '');
  }
  current = card;
  $('v-work').textContent = c.work;
  const coverage = c.have_wallpapers ? ` · 收藏裡有 ${c.have_wallpapers} 張` : '';
  $('v-meta').replaceChildren(details(c), el('p', {}, (KIND_NAME[c.kind] ?? c.kind) + coverage));
  if (c.artist) $('v-meta').append(el('p', {}, `作者：${c.artist}`));
  if (card.previewOnly) $('v-meta').append(el('p', {}, tmdbRule));
  else $('v-meta').append(outside(c.source_url, `在 ${source(c)} 查看來源 ↗`));
  updatePosition();
  showImage(c);
  renderDecision(card);
  if (!viewer.open) {
    viewer.showModal();
    if (!$('toast').hidden) viewer.append($('toast'));
  }
  viewer.scrollTop = 0;
  $('v-info').scrollTop = 0;
}
function closeViewer(fromHistory = false) {
  if (!viewer.open) return;
  const fallback = current?.node.querySelector('button');
  current = undefined;
  viewer.close();
  $('v-img').removeAttribute('src');
  if (!fromHistory && history.state?.discoverViewer) history.back();
  const target = opener?.isConnected ? opener : fallback?.isConnected ? fallback : button('tab-' + tabName);
  target.focus({ preventScroll: true });
  opener = null;
  resumeWatcher();
  queueSweep();
}
function step(direction: number) {
  if (!current) return;
  const list = navigable(current);
  if (list.length > 1) openViewer(list[(list.indexOf(current) + direction + list.length) % list.length]);
}
pictureMode(viewer);
$('v-close').onclick = () => closeViewer();
$('v-prev').onclick = () => step(-1);
$('v-next').onclick = () => step(1);
$('v-accept').onclick = () => { if (current) primary(current); };
$('v-reject').onclick = () => { if (current) decide(current, 'reject'); };
viewer.addEventListener('cancel', (e) => { e.preventDefault(); closeViewer(); });
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || !current) return;
  switch (e.key.toLowerCase()) {
    case 'arrowleft': step(-1); break;
    case 'arrowright': step(1); break;
    case 'a': if (!e.repeat) primary(current); break;
    case 'r': if (!e.repeat && current.view === 'feed') decide(current, 'reject'); break;
    default: return;
  }
  e.preventDefault();
});
onSwipe($('v-stage'), step);
addEventListener('popstate', (e) => {
  if (viewer.open && !e.state?.discoverViewer) closeViewer(true);
});

// Search. A retry uses the submitted title, device and destination even if
// the owner has started typing the next query.
type Item = Picture & { importable: boolean; imported: string | null; decided: string | null; have: Near | null; similar: Near | null };
type Query = { title: string; kind: string; device: string; workId: string };
type SourceResult = { ok: boolean; error: string | null; items: Item[] };
const defaults: Record<string, string[]> = {
  game: ['steam', 'wallhaven', 'danbooru'], anime: ['wallhaven', 'danbooru', 'anilist'],
  movie: ['tmdb', 'wallhaven'], show: ['tmdb', 'wallhaven'], book: ['wallhaven'], music: ['wallhaven'],
};
const sourceLabels: Record<string, string> = {
  steam: 'Steam 官方截圖', wallhaven: 'Wallhaven', danbooru: 'Danbooru 插畫', anilist: 'AniList 封面', tmdb: 'TMDB 劇照',
};
const options = $<HTMLDetailsElement>('search-options');
const phone = matchMedia('(max-width: 760px)');
options.open = !phone.matches;
phone.onchange = () => { options.open = !phone.matches; };
let chosen = new Set(defaults.game);
function showSources() {
  for (const chip of $('sources').querySelectorAll('button')) {
    chip.setAttribute('aria-pressed', String(chosen.has(chip.value)));
  }
  options.querySelector('summary')!.textContent = `${select('into').selectedOptions[0].text} · ${chosen.size} 個來源`;
}
for (const [key, label] of Object.entries(sourceLabels)) {
  $('sources').append(el('button', { type: 'button', value: key, className: 'chip', onclick: () => {
    if (chosen.has(key)) chosen.delete(key); else chosen.add(key);
    showSources();
  } }, label));
}
$('kind').onchange = () => { chosen = new Set(defaults[select('kind').value]); showSources(); };
$('into').onchange = showSources;
async function loadWorks() {
  $('works-error').replaceChildren();
  try {
    const { works } = await api<{ works: { id: string; title: string }[] }>('/api/catalog');
    $('into').append(...works.map(w => el('option', { value: w.id }, `歸入：${w.title}`)));
  } catch (e) {
    if (!expired(e)) $('works-error').append(el('div', { className: 'row error' }, `無法載入作品：${explain(e)}`,
      el('button', { className: 'btn', type: 'button', onclick: loadWorks }, '再試一次')));
  }
}

function externalSearch(title: string) {
  const q = encodeURIComponent(title);
  return el('p', { className: 'row out dim' }, '往外找：',
    outside(`https://wallhaven.cc/search?q=${q}&categories=110&purity=100&sorting=favorites`, 'Wallhaven'),
    outside(`https://www.pixiv.net/tags/${q}/artworks`, 'Pixiv'),
    outside(`https://www.google.com/search?tbm=isch&q=${q}+wallpaper`, 'Google 圖片'),
    outside(`https://www.steamgriddb.com/search/grids?term=${q}`, 'SteamGridDB'));
}
let searchController: AbortController | undefined;
function runSearch() {
  const title = input('title').value.trim();
  if (!title) { input('title').focus(); return; }
  if (phone.matches) input('title').blur();
  $('status').classList.remove('sr');
  if (!chosen.size) {
    options.open = true;
    $('status').textContent = '請至少選一個來源。';
    $('sources').querySelector('button')?.focus();
    return;
  }
  searchController?.abort();
  searchController = new AbortController();
  const { signal } = searchController;
  const query = { title, kind: select('kind').value, device: select('device').value, workId: select('into').value };
  const sections = new Map([...chosen].map(key => [key, el('section')]));
  const responses = new Map<string, SourceResult>();
  const footer = el('div');
  for (const group of searchCards.values()) for (const card of group) masonry.unobserve(card.node);
  searchCards.clear();
  for (const key of chosen) searchCards.set(key, []);
  $('results').replaceChildren(...sections.values(), footer);

  async function searchSources(names: string[]) {
    $('status').textContent = `正在搜尋「${title}」…`;
    for (const key of names) {
      sections.get(key)!.replaceChildren(el('h2', {}, sourceLabels[key]), skeletons(names.length === 1 ? 8 : 4));
    }
    const params = new URLSearchParams({ title, kind: query.kind, device: query.device, sources: names.join(','), limit: '12' });
    let sources: Record<string, SourceResult>;
    try {
      ({ sources } = await api<{ sources: Record<string, SourceResult> }>(`/api/discover/search?${params}`, 'GET', undefined, { signal }));
    } catch (e) {
      if (signal.aborted || expired(e)) return;
      sources = Object.fromEntries(names.map(key => [key, { ok: false, error: explain(e), items: [] }]));
    }
    if (signal.aborted) return;
    for (const key of names) {
      const result = sources[key] ?? { ok: false, error: '來源沒有回應', items: [] };
      responses.set(key, result);
      const section = sections.get(key)!;
      if (result.ok && !result.items.length) { section.remove(); continue; }
      const head = el('h2', {}, sourceLabels[key]);
      section.replaceChildren(head);
      if (result.ok) {
        head.append(el('small', { className: 'dim' }, `${result.items.length} 張`));
        if (key === 'tmdb') section.append(el('p', { className: 'rule dim' }, tmdbRule));
        const group = result.items.map(item => makeCard({ view: 'search', item, query }));
        searchCards.set(key, group);
        section.append(el('div', { className: 'pictures' }, ...group.map(card => card.node)));
      } else {
        section.append(el('div', { className: 'row error' }, explain(result.error),
          el('button', { type: 'button', className: 'btn', 'aria-label': `再試一次 ${SOURCE_NAME[key]}`, onclick: () => searchSources([key]) }, '再試一次')));
      }
    }
    updatePosition();
    const results = [...responses.values()];
    const n = results.reduce((sum, r) => sum + r.items.length, 0);
    const failed = results.filter(r => !r.ok).length;
    const links = externalSearch(title);
    if (!n && !failed) {
      const titleText = `沒有找到「${title}」的桌布`;
      const empty = stateBlock({ title: titleText, text: '試試作品原名、換個來源，或改選其他裝置。' });
      empty.append(links);
      footer.replaceChildren(empty);
      $('status').classList.add('sr');
      $('status').textContent = titleText;
      return;
    }
    const empty = [...responses].filter(([, r]) => r.ok && !r.items.length).map(([key]) => SOURCE_NAME[key]);
    footer.replaceChildren();
    if (empty.length) footer.append(el('p', { className: 'dim' }, `${empty.join('、')} 沒有找到圖片`));
    footer.append(links);
    const summary = n ? `「${title}」找到 ${n} 張` : failed === results.length ? '搜尋失敗' : '沒有找到圖片';
    $('status').textContent = summary + (failed ? `，${failed} 個來源無法使用` : '');
  }
  searchSources([...chosen]);
}
$('form').onsubmit = e => { e.preventDefault(); runSearch(); };

const tabs: Tab[] = ['feed', 'search', 'rejected'];
function tab(which: Tab) {
  if (which !== 'feed') { suspendWatcher(); flushSkips(); }
  tabName = which;
  for (const key of tabs) {
    $('view-' + key).hidden = which !== key;
    $('tab-' + key).setAttribute('aria-pressed', String(which === key));
  }
  $('subtitle').textContent = which === 'rejected' ? '記憶垃圾場' : '夢境製作所';
  $('progress').hidden = which !== 'feed';
  writeAddress();
  queueSweep();
  if (which === 'feed') {
    if (feedStale) reload();
    else { resumeWatcher(); more(); }
  } else if (which === 'rejected') resetRejected();
  else if (!phone.matches) input('title').focus({ preventScroll: true });
}
for (const key of tabs) $('tab-' + key).onclick = () => { tab(key); scrollTo({ top: 0 }); };
readFilters();
showSources();
placeProgress();
tab(tabs.find(key => location.hash === '#' + key) ?? 'feed');
syncFilters();
refreshProgress();
setInterval(refreshProgress, 8000);
loadWorks();
