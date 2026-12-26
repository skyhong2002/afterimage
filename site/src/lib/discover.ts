import { $, el, api, expired, explain, toast, stateBlock, onSwipe, pictureMode, remember, SOURCE_NAME, KIND_NAME } from './ui';

type Picture = {
  id: string; source: string; source_url: string; thumb_url: string; preview_url: string; full_url: string;
  width: number | null; height: number | null; favorites: number | null; artist: string | null; label: string;
};
type Candidate = Picture & { work: string; kind: string; have_wallpapers?: number };
type Tab = 'feed' | 'search' | 'rejected';
type Near = { id: string; distance: number };
type ImportResult = { status: 'imported'; id: string; receipt: string } | { status: 'exists'; id: string } | { status: 'duplicate'; nearest: Near };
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

function picture(p: Picture, title: string, open: () => void, appeared: () => void) {
  const frame = el('button', { type: 'button', onclick: open, 'aria-label': `放大查看「${title}」`, 'aria-haspopup': 'dialog' });
  frame.className = 'picture';
  if (p.width && p.height) {
    frame.style.setProperty('--ar', String(Math.max(0.5, p.width / p.height)));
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
  img.onload = appeared;
  img.src = preview(p);
  frame.append(img);
  return frame;
}

function details(p: Picture) {
  const size = p.width && p.height ? `${p.width} × ${p.height}` : p.source === 'steam' ? '官方原圖' : '尺寸未知';
  const line = el('div', { className: 'details' }, el('span', { className: 'extra' }, source(p)), el('span', {}, size));
  if (p.favorites != null) line.append(el('span', { className: 'extra' }, `人氣 ${p.favorites.toLocaleString()}`));
  return line;
}

function match(near: Near, text = `和收藏裡這張${near.distance <= 3 ? '幾乎一樣' : '很像'}`) {
  return el('div', { className: 'match' },
    el('img', { src: `/thumbs/${encodeURIComponent(near.id)}.avif`, alt: '收藏中最相似的圖片' }),
    el('a', { href: collection(near.id), title: `差異 ${near.distance}/64` }, text));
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
  for (const list of new Set(entries.map(({ target }) => target.parentElement))) if (list?.offsetParent) pinColumns(list);
  queueSweep();
});
/** A card gets the shortest column once and keeps it. A note that makes one card taller then only pushes the cards below it
    in the same column, instead of dealing every later card out again. */
function pinColumns(list: HTMLElement) {
  const n = getComputedStyle(list).gridTemplateColumns.split(' ').length;
  const items = [...list.children] as HTMLElement[];
  if (list.dataset.columns !== String(n)) {
    list.dataset.columns = String(n);
    for (const item of items) item.style.gridColumnStart = '';
  }
  const heights = Array<number>(n).fill(0);
  for (const item of items) {
    const at = item.style.gridColumnStart ? Number(item.style.gridColumnStart) - 1 : heights.indexOf(Math.min(...heights));
    item.style.gridColumnStart = String(at + 1);
    heights[at] += item.offsetHeight + 12;
  }
}

const visit = { added: new Set<string>(), rejected: new Set<string>(), skipped: new Set<string>() };
function count() {
  const parts = [visit.added.size && `加入 ${visit.added.size} 張`, visit.rejected.size && `不要 ${visit.rejected.size} 張`,
    visit.skipped.size && `滑過不要 ${visit.skipped.size} 張`].filter(Boolean);
  $('visit').hidden = !parts.length;
  $('visit').textContent = parts.length ? '這次' + parts.join(' · ') : '';
}

type Decision = 'accept' | 'reject' | 'restore';
type Card = {
  c: Candidate; view: Tab; query?: Query; node: HTMLElement; note: HTMLElement;
  yes: HTMLButtonElement; no?: HTMLButtonElement; previewOnly: boolean; imported?: string; receipt?: string;
  settled?: Outcome; adding?: boolean; appeared?: boolean; coveredBy?: string; near?: Near; force: boolean; failure?: { action: Decision; message: string; gone?: boolean };
};
// A decided card stays where it is, dimmed, with its own way back. Nothing moves, so the next picture is where the eye left it.
type Outcome = 'skipped' | 'rejected' | 'accepted' | 'restored' | 'covered' | 'manual';
const OUTCOME: Record<Outcome, string> = {
  skipped: '滑過，不要了', rejected: '不要了', accepted: '已加入', restored: '已復原', covered: '這部作品有桌布了', manual: '已移到「我按的」',
};
const cards = new Map<string, Card>();
const rejected = new Map<string, Card>();
const searchCards = new Map<string, Card[]>();
const live = (list = cards) => [...list.values()].filter(card => !card.settled);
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
    ? { ...data.item, work: data.query.title, kind: data.query.kind }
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
    picture(c, c.work, () => openViewer(card), () => {
      card.appeared = true;
      if (view === 'feed' && !card.settled && active()) { watcher.unobserve(card.node); watcher.observe(card.node); }   // measure again: the time starts now
    }), caption, actions);
  const card: Card = { c, node, note, yes, no, view, previewOnly,
    query: data.view === 'search' ? data.query : undefined, imported: it?.imported ?? undefined,
    near: it?.have ?? it?.similar ?? undefined, force: !!it?.have };
  renderDecision(card);
  masonry.observe(node);
  return card;
}

function renderDecision(card: Card) {
  const { c, near, failure, view, imported, previewOnly } = card;
  const pending = busy.has(c.id);
  const same = !!near && near.distance <= 3;
  const preferNo = same || !!failure?.gone;   // nothing left to fetch: trying again is not the likely next step
  card.node.classList.toggle('add-failed', failure?.action === 'accept');
  const label = failure && failure.action !== 'reject' ? '再試一次' : view === 'rejected' ? '復原'
    : imported ? '已加入' : card.force ? '仍然加入' : '加入';
  function controls(yes: HTMLButtonElement, no: HTMLButtonElement | undefined, note: HTMLElement) {
    yes.disabled = pending || !!imported;
    yes.textContent = pending && card.adding ? '加入中…' : label;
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
    if (imported) {
      note.append(el('a', { href: collection(imported) }, '在畫廊查看'));
      if (card.receipt) note.append(el('button', { type: 'button', className: 'btn quiet', 'aria-label': `復原「${c.work}」`, onclick: () => undo(card) }, '復原'));
    }
    else if (near) {
      if (note === card.note) note.append(match(near));
      else note.append(el('h3', {}, same ? '收藏裡有幾乎一樣的圖' : '收藏裡有一張很像的'), match(near, '在畫廊查看'));
    }
    if (failure && !pending) {
      const error = el('div', { className: 'row error' }, failure.message);
      if (failure.action === 'accept') error.append(outside(c.source_url, '查看來源 ↗'));
      note.append(error);
    }
  }
  controls(card.yes, card.no, card.note);
  if (current !== card) return;
  controls(button('v-accept'), button('v-reject'), $('v-note'));
  if (!imported) button('v-accept').append(' ', el('kbd', {}, 'A'));
  button('v-reject').append(' ', el('kbd', {}, 'R'));
  viewer.classList.toggle('add-failed', failure?.action === 'accept');
  button('v-accept').hidden = previewOnly;
  button('v-accept').parentElement!.classList.toggle('single', view !== 'feed');
  $('v-external').hidden = !previewOnly;
  if (previewOnly) $<HTMLAnchorElement>('v-external').href = c.source_url;
}

// A new search or tab can display the same source ID while a decision is in flight.
function unlock(c: Candidate) {
  busy.delete(c.id);
  const result = searchCards.get(c.source)?.find(card => card.c.id === c.id);
  if (result) renderDecision(result);
  const other = rejected.get(c.id);
  if (other?.yes.disabled && !other.settled) renderDecision(other);
  const shown = cards.get(c.id);
  if (shown?.yes.disabled && !shown.settled) renderDecision(shown);
}

let feedTotal = 0, run: Promise<void> | undefined;
/** Loads the next page. Callers share a run that is already on its way. */
const more = () => (run ??= loadPage().finally(() => { run = undefined; }));
async function loadPage(): Promise<void> {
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
    const getPage = () => api<{ total: number; items: Candidate[]; by_kind: Record<string, number> }>(`/api/discover/feed?${params}`);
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
    if (offset !== live().length) return loadPage();
    byKind = page.by_kind;
    feedTotal = page.total;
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
    const title = filters().size ? `符合條件的就這 ${n} 張` : `目前就這 ${n} 張`;
    return stateBlock({ title: n ? title : '這批都決定好了', actions: [filters().size ? clear : scan, search] });
  }
  if (filters().size) return stateBlock({ title: '沒有符合條件的圖片', actions: [clear, search] });
  if (progress && !progress.works_total && (progress.last_refresh || !progress.running || progress.error)) {
    if (progress.error) return stateBlock({ title: '讀不到你的作品清單', tone: 'bad',
      text: 'Infovore 暫時連不上。已經找到的圖不受影響，可以稍後重新掃描，或直接搜尋作品。', actions: [{ ...scan, primary: true }, search] });
    return stateBlock({ title: '作品清單還是空的', text: '清單裡有作品後，這裡就會推薦相關桌布。', actions: [scan, search] });
  }
  if (scanning()) return stateBlock({ title: '正在找桌布', text: '掃描到的圖片會自動出現在這裡。', actions: [search] });
  return stateBlock({ title: '目前沒有推薦', text: '可以重新掃描看過的作品，或直接搜尋作品名稱。', actions: [scan, search] });
}

function updateFeed() {
  queueSweep();
  updatePosition();
  $('feed-tools').hidden = exhausted && !cards.size && !filters().size;
  placeProgress();   // with nothing to filter, the filter panel is not there to hold it
  if (loading) return;
  const status = $('feed-status');
  if (feedError || exhausted) {
    const state = feedState();
    if (!feedError && state.classList.contains('bad')) state.classList.add('scan-error');
    if (status.querySelector('h2')?.textContent !== state.querySelector('h2')!.textContent || feedError) {
      status.replaceChildren(state);
      if (tabName === 'feed' && !grid.childElementCount && !feedError && !state.classList.contains('bad')) $('feed-notice').textContent = state.querySelector('h2')!.textContent;
    }
    return;
  }
  status.replaceChildren();
  if (live().length < 12 || $('sentinel').getBoundingClientRect().top < innerHeight + 400) setTimeout(more);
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
  run = undefined;   // the page on its way belongs to the old filters and drops itself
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

// The same rule as phrase_match in feed.py: does a wallpaper of one work cover the other?
const plain = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, ' ').trim();
function sameWork(a: string, b: string) {
  const [short, long] = [plain(a), plain(b)].sort((x, y) => x.length - y.length);
  return !!short && (short === long || (short.length >= 5 && ` ${long} `.includes(` ${short} `)));
}
/** With 只看還沒有桌布的作品 on, an import takes the other pictures of that work out of the list: dimmed in place, not rejected. */
const imports = new Map<string, string>();
function coveringImport(title: string) {
  return [...imports].find(([, work]) => sameWork(work, title))?.[0];
}
function coverWork(title: string, by: string) {
  imports.set(by, title);
  if (!input('f-uncovered').checked) return;
  for (const card of live()) {
    if (card.c.id === by || busy.has(card.c.id) || !sameWork(card.c.work, title)) continue;
    card.coveredBy = by;
    settle(card, 'covered');
    countFeed(card.c, -1);
  }
  syncFeedCounts();
}
/** The import was taken back: its pictures return, unless another import of the same work is still there. */
function uncoverWork(by: string) {
  imports.delete(by);
  for (const card of cards.values()) {
    if (card.coveredBy !== by) continue;
    const other = coveringImport(card.c.work);
    if (other) { card.coveredBy = other; continue; }
    unsettle(card);
    countFeed(card.c, 1);
  }
  syncFeedCounts();
}
async function syncFeedCounts() {
  if (!input('f-uncovered').checked) return;
  const version = generation, params = filters();
  params.set('limit', '1');
  try {
    const page = await api<{ total: number; by_kind: Record<string, number> }>(`/api/discover/feed?${params}`);
    if (version !== generation) return;
    feedTotal = page.total;
    byKind = page.by_kind;
    drawKinds();
    updateFeed();
  } catch { /* the counts made here stay */ }
}

// Progress includes candidates excluded by the feed. Only the feed can supply chip counts.
function adjustProgress(c: Candidate, delta: 1 | -1) {
  if (progress) progress.candidates = Math.max(0, progress.candidates + delta);
  countFeed(c, delta);
}
function countFeed(c: Candidate, delta: 1 | -1) {
  if (!cards.has(c.id)) return;
  feedTotal = Math.max(0, feedTotal + delta);
  if (byKind) byKind[c.kind] = Math.max(0, (byKind[c.kind] ?? 0) + delta);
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

// Whether scrolling past means "not wanted" is the owner's choice, asked once. Until it is answered nothing is moved.
const autoskip = input('f-autoskip');
const skipAnswer = remember.get('autoskip');
autoskip.checked = skipAnswer === '1';
function answer(on: boolean) {
  autoskip.checked = on;
  remember.set('autoskip', on ? '1' : '0');
  if (!on) passed.clear();
}
function hint(show: boolean, asking = false) {
  $('skip-help').hidden = !show;
  $('ask-yes').hidden = $('ask-no').hidden = !asking;
  $('hide-hint').hidden = asking;
  $('show-hint').hidden = show;
}
hint(!skipAnswer, true);
autoskip.onchange = () => { answer(autoskip.checked); hint(false); };
for (const [id, on] of [['ask-yes', true], ['ask-no', false]] as const) $(id).onclick = () => { answer(on); hint(false); autoskip.focus(); };
$('hide-hint').onclick = () => { hint(false); $('show-hint').focus(); };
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
  const host = compact.matches && !feedError && !$('feed-tools').hidden && !$('progress-text').classList.contains('error') ? $('filters') : $('subtitle').closest('.discover-head')!;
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
    // After a failed start there is nothing to compare with: what the page shows is then the measure.
    if (exhausted && p.candidates > (previous?.candidates ?? live().length)) {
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
/** A card that is showing a lookalike or a failure waits for an answer. Scrolling past it is not one. */
const asking = (card: Card) => !!card.near || !!card.failure;
const watcher = new IntersectionObserver((entries) => {
  if (!active()) return;
  for (const entry of entries) {
    const id = (entry.target as HTMLElement).dataset.id!;
    const card = cards.get(id);
    if (!card || card.node !== entry.target || card.settled || !card.appeared || busy.has(id) || asking(card)) continue;
    if (entry.intersectionRatio >= 0.6) {
      if (!dwell.has(id) && !looked.has(id)) {
        dwell.set(id, window.setTimeout(() => {
          dwell.delete(id);
          if (!active() || busy.has(id) || cards.get(id)?.node !== entry.target) return;
          looked.add(id);
          card.node.classList.add('looked');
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
  card.node.classList.remove('looked');
}
let sent: Promise<void> | undefined;   // the last skips on their way to the server
function flushSkips(leaving = false) {
  clearTimeout(skipTimer);
  const list = live().filter(card => passed.has(card.c.id) && !busy.has(card.c.id) && !asking(card));
  passed.clear();
  if (autoskip.checked && list.length) sent = rejectBatch(list, true, leaving);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { suspendWatcher(); flushSkips(true); }
  else resumeWatcher();
});
addEventListener('pagehide', () => { suspendWatcher(); flushSkips(true); });
addEventListener('pageshow', resumeWatcher);

// Both actions use the same continuous dwell, even when automatic skipping is off.
const lookedAt = () => live().filter(card => looked.has(card.c.id) && !busy.has(card.c.id) && !asking(card));
// Taken away without pressing 不要 on each one: these can be brought back together.
const batches = new Set<string>();
const moved = () => [...cards.values()].filter(card => (card.settled === 'skipped' || card.settled === 'rejected') && batches.has(card.c.id));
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
    const n = lookedAt().length, gone = moved().length;
    sweepBar.hidden = n < 2 && !gone;
    sweep.hidden = n < 2;
    sweep.textContent = `看過的 ${n} 張都不要`;
    $('moved').hidden = !gone;
    $('sweep-count').textContent = `不要了 ${gone} 張`;
  });
}
addEventListener('scroll', queueSweep, { passive: true });
addEventListener('resize', queueSweep);
sweep.onclick = () => {
  const list = lookedAt();
  if (!active() || list.length < 2) return;
  // The decided cards stay, so go on to the next picture instead of leaving a screen full of them.
  rejectBatch(list, false).then(() => {
    const next = live().find(card => card.node.getBoundingClientRect().bottom > 0)?.node;
    if (next && active() && next.getBoundingClientRect().bottom > innerHeight * 0.6) next.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
};
$('undo-moved').onclick = () => restore(moved());

// Rejected pictures have their own offset. A restore removes one server row,
// so the next page starts at the number of cards still in this grid.
let rejectedHow = '', rejectedTotal = 0;
let rejectedRun: Promise<void> | undefined;
let rejectedVersion = 0, rejectedLoading = false, rejectedDone = false, rejectedError = '';
const rejectedGrid = $('rejected-grid');
const rejectedStatus = $('rejected-status');
function resetRejected() {
  rejectedVersion++;
  rejectedRun = undefined;
  rejectedLoading = rejectedDone = false;
  rejectedError = '';
  for (const node of rejectedGrid.children) masonry.unobserve(node);
  rejectedGrid.replaceChildren();
  rejected.clear();
  moreRejected();
}
function moreRejected(): Promise<void> {
  if (rejectedRun) return rejectedRun;
  const version = rejectedVersion;
  return rejectedRun = loadRejectedPage().finally(() => {
    if (version === rejectedVersion) rejectedRun = undefined;
  });
}
async function loadRejectedPage(): Promise<void> {
  if (tabName !== 'rejected' || rejectedLoading || rejectedDone || rejectedError) return;
  const version = rejectedVersion;
  const offset = live(rejected).length;
  rejectedLoading = true;
  const first = !rejectedGrid.childElementCount;
  rejectedStatus.replaceChildren(first ? skeletons() : '載入更多圖片…');
  if (first) $('feed-notice').textContent = '正在載入不要的圖片';
  try {
    const params = new URLSearchParams({ limit: '36', offset: String(offset) });
    if (rejectedHow) params.set('how', rejectedHow);
    if (select('r-work').value) params.set('work', select('r-work').value);
    const page = await api<RejectedPage>(`/api/discover/rejected?${params}`);
    if (version !== rejectedVersion) return;
    rejectedLoading = false;
    if (offset !== live(rejected).length) return loadRejectedPage();
    rejectedTotal = page.total;
    drawRejectedTools(page.counts, page.works);
    let added = 0;
    for (const item of page.items) {
      if (rejected.has(item.id)) continue;
      const card = makeCard({ view: 'rejected', item });
      rejected.set(item.id, card);
      rejectedGrid.append(card.node);
      added++;
    }
    rejectedDone = offset + page.items.length >= page.total || !added;
    rejectedStatus.replaceChildren();
    if (tabName === 'rejected') $('feed-notice').textContent = page.total ? `不要的圖片共 ${page.total} 張` : '沒有不要的圖片';
    // Check the sentinel after moreRejected has released the completed page request.
    setTimeout(updateRejected);
  } catch (e) {
    if (version !== rejectedVersion || expired(e)) return;
    rejectedLoading = false;
    rejectedError = explain(e);
    rejectedStatus.replaceChildren(stateBlock({ title: '無法載入不要的圖片', text: rejectedError, tone: 'bad',
      actions: [{ label: '再試一次', primary: true, run: () => { rejectedError = ''; moreRejected(); } }] }));
  }
}
/** After a decision in this list: numbers, works and the end of the list as the server has them now. */
async function syncRejected(delta: 1 | 0 | -1) {
  const version = rejectedVersion;
  rejectedTotal = Math.max(0, rejectedTotal + delta);
  updatePosition();
  try {
    const params = new URLSearchParams({ limit: '1' });
    if (rejectedHow) params.set('how', rejectedHow);
    if (select('r-work').value) params.set('work', select('r-work').value);
    const page = await api<RejectedPage>(`/api/discover/rejected?${params}`);
    if (version !== rejectedVersion) return;
    rejectedTotal = page.total;
    drawRejectedTools(page.counts, page.works);
  } catch {
    if (version === rejectedVersion) for (const n of $('r-how').querySelectorAll('small')) n.textContent = '';   // no number rather than a wrong one
  }
  updatePosition();
}
type RejectedPage = { total: number; items: Candidate[]; counts: Record<string, number>; works: { title: string; count: number }[] };
function drawRejectedTools(counts: Record<string, number>, works: { title: string; count: number }[]) {
  for (const b of $('r-how').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(b.value === rejectedHow));
    b.querySelector('small')!.textContent = String(counts[b.value || 'all']);
  }
  const field = select('r-work'), keep = field.value;
  if (keep && !works.some(w => w.title === keep)) works = [...works, { title: keep, count: 0 }];   // still the filter in use
  field.replaceChildren(el('option', { value: '' }, '所有作品'), ...works.map(w => el('option', { value: w.title }, `${w.title}（${w.count}）`)));
  field.value = keep;
  if (field.selectedIndex < 0) field.value = '';
  $('rejected-tools').hidden = !works.length && !rejectedGrid.childElementCount;
}
for (const b of $('r-how').querySelectorAll('button')) b.onclick = () => { rejectedHow = b.value; resetRejected(); };
$('r-work').onchange = () => resetRejected();
function updateRejected() {
  updatePosition();
  if (rejectedLoading || tabName !== 'rejected' || rejectedStatus.querySelector('.state.bad')) return;
  if (rejectedGrid.childElementCount) rejectedStatus.replaceChildren();
  else if (rejectedDone) rejectedStatus.replaceChildren(rejectedHow || select('r-work').value
    ? stateBlock({ title: '沒有符合條件的圖片', actions: [{ label: '清除條件', primary: true, run: () => { rejectedHow = ''; select('r-work').value = ''; resetRejected(); } }] })
    : stateBlock({ title: '沒有不要的圖片', text: '標成「不要」或滑過移走的圖，都能在這裡復原。', actions: [{ label: '回到推薦', run: () => tab('feed') }] }));
  if ($('rejected-sentinel').getBoundingClientRect().top < innerHeight + 400) moreRejected();
}
new IntersectionObserver(([entry]) => { if (entry.isIntersecting) moreRejected(); }, { rootMargin: '600px' }).observe($('rejected-sentinel'));

function settle(card: Card, how: Outcome) {
  if (card.settled || !card.node.isConnected) return;
  const focused = card.node.contains(document.activeElement);
  if (card.view === 'feed') forget(card);
  card.settled = how;
  card.adding = false;
  if (card.view === 'feed') card.yes.textContent = card.force ? '仍然加入' : '加入';
  card.node.classList.add('settled', how);
  for (const child of card.node.children) (child as HTMLElement).inert = true;
  const bar = el('div', { className: 'outcome' }, el('span', { role: 'status' }, OUTCOME[how]));
  if (how === 'accepted') bar.append(el('a', { href: collection(card.imported!) }, '在畫廊查看'));
  const again = how === 'restored' ? '再次不要' : '復原';   // the way back from a restore is a rejection: it has to say so
  if (how !== 'covered' && (how !== 'accepted' || card.receipt)) {
    bar.append(el('button', { className: 'btn rescue', type: 'button', 'aria-label': `${again}「${card.c.work}」`, onclick: () => undo(card) }, again));
  }
  card.node.append(bar);
  if (!focused || viewer.open) return;
  // Not on 再次不要: a second Enter would reject the picture again.
  const target = how === 'restored' ? bar : bar.querySelector<HTMLElement>('button, a') ?? bar;
  if (target === bar) bar.tabIndex = -1;
  target.focus({ preventScroll: true });
}
function unsettle(card: Card) {
  if (!card.settled) return;
  const focused = card.node.contains(document.activeElement);
  card.node.classList.remove('settled', card.settled);
  card.settled = card.imported = card.receipt = card.coveredBy = undefined;
  card.node.querySelector('.outcome')?.remove();
  for (const child of card.node.children) (child as HTMLElement).inert = false;
  renderDecision(card);
  if (focused) card.node.querySelector<HTMLElement>('.picture')!.focus({ preventScroll: true });
  if (card.view === 'feed' && active()) watcher.observe(card.node);
}

let feedStale = false;
/** The server has put these back among the undecided ones: show it wherever they are on this page. */
function backToFeed(c: Candidate) {
  for (const set of Object.values(visit)) set.delete(c.id);
  batches.delete(c.id);
  const shown = cards.get(c.id);
  if (!shown) feedStale = true;
  else if (shown.settled) {
    unsettle(shown);
    adjustProgress(c, 1);
    const by = input('f-uncovered').checked && coveringImport(shown.c.work);
    if (by) {
      shown.coveredBy = by;
      settle(shown, 'covered');
      countFeed(c, -1);
    }
  }
}
function refreshLists() {
  count();
  drawKinds();
  updateFeed();
  updateRejected();
}

function undo(card: Card) {
  if (card.imported) return undoImport(card);
  if (card.settled === 'restored') return rejectAgain(card);
  return restore([card]);
}

async function restore(list: Card[]) {
  const pending = list.filter(({ c }) => !busy.has(c.id));
  for (const card of pending) { busy.add(card.c.id); card.failure = undefined; if (!card.settled) renderDecision(card); }
  try {
    while (pending.length) {
      const chunk = pending.slice(0, 500);
      await api('/api/discover/restore', 'POST', { ids: chunk.map(({ c }) => c.id) });
      for (const card of chunk) {
        unlock(card.c);
        backToFeed(card.c);
        if (card.view === 'rejected') {
          const manual = card.settled === 'manual';
          if (manual) unsettle(card);
          settle(card, 'restored');
          syncRejected(manual ? 0 : -1);
          if (current === card) await moveOn(card);
        }
      }
      pending.splice(0, chunk.length);
    }
    if (viewer.open) toast('已復原');
  } catch (e) {
    for (const card of pending) {
      unlock(card.c);
      if (!card.settled) { card.failure = { action: 'restore', message: `沒有復原：${explain(e)}` }; renderDecision(card); }
    }
    if (!expired(e) && pending.some(card => card.settled)) toast(`沒有復原：${explain(e)}`, { tone: 'bad', action: { label: '再試一次', run: () => restore(pending) } });
  } finally { refreshLists(); }
}

async function rejectAgain(card: Card) {
  const { c } = card;
  if (busy.has(c.id)) return;
  busy.add(c.id);
  try {
    await api('/api/discover/reject', 'POST', { ids: [c.id] });
    unsettle(card);
    // An explicit rejection now belongs to 我按的, even if this was originally a scroll.
    if (rejectedHow === 'auto') settle(card, 'manual');
    syncRejected(rejectedHow === 'auto' ? 0 : 1);
    const shown = cards.get(c.id);
    if (shown) {
      const covered = shown.settled === 'covered';
      if (covered) unsettle(shown);
      settle(shown, 'rejected');
      if (covered) countFeed(c, 1);
      adjustProgress(c, -1);
    }
  } catch (e) {
    if (!expired(e)) toast(`沒有再次標成「不要」：${explain(e)}`, { tone: 'bad', action: { label: '再試一次', run: () => rejectAgain(card) } });
  } finally { unlock(c); refreshLists(); }
}

async function undoImport(card: Card) {
  const { c, imported } = card;
  if (busy.has(c.id) || !imported || !card.receipt) return;
  busy.add(c.id);
  try {
    await api('/api/discover/undo-import', 'POST', { id: imported, receipt: card.receipt });
    for (const other of [card, ...(searchCards.get(c.source) ?? [])]) {
      if (other.imported !== imported) continue;
      other.imported = other.receipt = undefined;
      if (!other.settled) renderDecision(other);
    }
    uncoverWork(c.id);
    // Search imports leave a previous rejection intact on the server.
    const shown = cards.get(c.id);
    if (shown?.settled === 'rejected' || shown?.settled === 'skipped') visit.added.delete(c.id);
    else backToFeed(shown?.c ?? c);
  } catch (e) {
    if (!expired(e)) toast(`沒有復原：${explain(e)}`, { tone: 'bad' });
  } finally { unlock(c); refreshLists(); }
}

async function rejectBatch(list: Card[], auto: boolean, keepalive = false) {
  for (const card of list) {
    busy.add(card.c.id);
    forget(card);
    card.yes.disabled = card.no!.disabled = true;
  }
  queueSweep();
  try {
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      await api('/api/discover/reject', 'POST', { ids: chunk.map(({ c }) => c.id), auto }, { keepalive });
      for (const { c } of chunk) {
        const shown = cards.get(c.id);
        adjustProgress(c, -1);
        batches.add(c.id);
        visit[auto ? 'skipped' : 'rejected'].add(c.id);
        if (shown) settle(shown, auto ? 'skipped' : 'rejected');
      }
    }
  } catch (e) {
    if (!expired(e)) toast(`沒有移走：${explain(e)}`, { tone: 'bad' });
  } finally {
    for (const { c } of list) {
      unlock(c);
      const card = cards.get(c.id);
      if (card && !card.settled) {
        renderDecision(card);
        if (active()) watcher.observe(card.node);
      }
    }
    refreshLists();
  }
}

function primary(card: Card) {
  if (card.view === 'rejected') restore([card]);
  else if (!card.previewOnly && !card.imported) decide(card, 'accept');
}
async function decide(card: Card, action: 'accept' | 'reject') {
  const { c, query, view } = card;
  if (busy.has(c.id) || !card.node.isConnected || card.settled || (action === 'reject' && view !== 'feed')) return;
  busy.add(c.id);
  if (view === 'feed') forget(card);
  card.failure = undefined;
  card.adding = action === 'accept';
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
    if (result?.status === 'duplicate') {
      card.near = result.nearest;
      card.force = true;
      return;
    }
    if (result) {
      const receipt = result.status === 'imported' ? result.receipt : undefined;
      if (receipt) visit.added.add(c.id);
      const shown = cards.get(c.id);
      if (query && shown && (!shown.settled || shown.settled === 'covered')) {
        const covered = shown.settled === 'covered';
        if (covered) unsettle(shown);
        shown.imported = result.id;
        shown.receipt = receipt;
        settle(shown, 'accepted');
        if (!covered) adjustProgress(shown.c, -1);
      }
      for (const other of [card, ...(searchCards.get(c.source) ?? [])]) {
        if (other.c.id === c.id) Object.assign(other, { imported: result.id, receipt, near: undefined, failure: undefined });
      }
    } else visit.rejected.add(c.id);
    if (query) {
      if (result) coverWork(query.workId ? select('into').querySelector(`option[value="${CSS.escape(query.workId)}"]`)!.textContent!.replace('歸入：', '') : query.title, c.id);
      return;
    }
    adjustProgress(c, -1);
    settle(card, result ? 'accepted' : 'rejected');
    if (result) coverWork(c.work, c.id);
    if (current === card) {
      await moveOn(card);
      // The card with its own way back is behind the viewer, so here the message has to offer it.
      toast(`「${c.work}」${OUTCOME[result ? 'accepted' : 'rejected']}`, { ms: 6000, action: card.receipt || !result ? { label: '復原', run: () => undo(card) } : undefined });
    }
  } catch (e) {
    if (expired(e)) return;
    card.failure = { action, gone: /HTTP (404|410)/.test((e as Error).message), message: `${action === 'accept' ? '沒有加入' : '沒有移走'}：${explain(e)}` };
  } finally {
    unlock(c);
    if (!card.settled) {
      renderDecision(card);
      if (view === 'feed' && active()) watcher.observe(card.node);
    }
    refreshLists();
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
  const list = viewerList(current), at = list.indexOf(current) + 1;
  if (!at) return;
  const total = Math.max(list.length, current.view === 'feed' ? feedTotal : current.view === 'rejected' ? rejectedTotal : 0);
  $('v-position').textContent = `${at} / ${total}`;
  $('v-position').setAttribute('aria-label', `第 ${at} 張，共 ${total} 張`);
  button('v-prev').disabled = at < 2;
  button('v-next').disabled = at >= total;
  if (at > list.length - 6) loadBehind(current);
}
/** The viewer runs through the whole list, not only through what the page behind it has loaded so far. */
function loadBehind(card: Card): Promise<void> | undefined {
  if (card.view === 'feed' && !exhausted && !feedError) return more();
  if (card.view === 'rejected' && !rejectedDone) return moreRejected();
}
/** The open picture was just decided: go to the next one, at the end of the list to the one before. */
async function moveOn(card: Card) {
  const order = () => [...(card.view === 'rejected' ? rejected : cards).values()];
  const free = (x: Card) => !x.settled && !busy.has(x.c.id);
  const after = () => { const all = order(); return all.slice(all.indexOf(card) + 1).find(free); };
  let next = after();
  if (!next) { await loadBehind(card); next = after(); }   // settled first: only then does the offset match the server
  next ??= order().filter(free).at(-1);
  if (current !== card) return;
  if (next) openViewer(next); else closeViewer();
}
const loadError = (card: Card) => card.view === 'feed' ? feedError : card.view === 'rejected' ? rejectedError : '';
async function neighbour(card: Card, direction = 1): Promise<Card | undefined> {
  const find = () => {
    const list = viewerList(card).filter(x => x === card || !busy.has(x.c.id));
    return list[list.indexOf(card) + direction];
  };
  let next = find();
  if (!next && direction > 0) {
    if (card.view === 'feed') feedError = ''; else if (card.view === 'rejected') rejectedError = '';   // asking for the next one is another try
    await loadBehind(card);
    next = find();
  }
  return next ?? undefined;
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
  if (busy.has(c.id) || card.settled) return;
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
  const fallback = current?.node.querySelector<HTMLElement>('button:not([inert] *)');
  current = undefined;
  viewer.close();
  $('v-img').removeAttribute('src');
  if (!fromHistory && history.state?.discoverViewer) history.back();
  const target = opener?.isConnected && !opener.closest('[inert]') ? opener : fallback?.isConnected ? fallback : button('tab-' + tabName);
  target.focus({ preventScroll: true });
  opener = null;
  resumeWatcher();
  queueSweep();
}
async function step(direction: 1 | -1) {
  const from = current;
  if (!from) return;
  const next = await neighbour(from, direction);
  if (current !== from) return;
  if (next) openViewer(next);
  else if (direction > 0 && loadError(from)) toast(`後面的圖沒有載入：${loadError(from)}`, { tone: 'bad', ms: 20000, action: { label: '再試一次', run: () => step(1) } });
  else toast(direction > 0 ? '這是最後一張' : '這是第一張');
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
  } else if (which === 'rejected') {
    resetRejected();
    sent?.then(() => { if (tabName === 'rejected') resetRejected(); });   // with the ones just scrolled past
  }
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
