import { $, el, api, expired, explain, toast, stateBlock, onSwipe, SOURCE_NAME, KIND_NAME } from './ui';

type Picture = {
  id: string; source: string; source_url: string; thumb_url: string; preview_url: string; full_url: string;
  width: number | null; height: number | null; favorites: number | null; artist: string | null; label: string;
};
type Candidate = Picture & { device: string; work: string; kind: string; have_wallpapers: number };
type Near = { id: string; distance: number };
type ImportResult = { status: 'imported' | 'exists'; id: string } | { status: 'duplicate'; nearest: Near };
type Progress = {
  running: boolean; works_total: number; works_scanned: number; candidates: number; candidates_by_kind: Record<string, number>;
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

function picture(p: Picture, title: string, open?: () => void) {
  const frame = open
    ? el('button', { type: 'button', onclick: open, 'aria-label': `放大查看「${title}」`, 'aria-haspopup': 'dialog' })
    : outside(p.source_url, '');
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
    el('div', {}, el('a', { href: collection(near.id) }, text + similarity),
      el('small', {}, `差異 ${near.distance}/64`)));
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

const visit = { added: 0, rejected: 0, skipped: 0 };
function count() {
  const parts = [visit.added && `加入 ${visit.added} 張`, visit.rejected && `不要 ${visit.rejected} 張`,
    visit.skipped && `略過 ${visit.skipped} 張`].filter(Boolean);
  $('visit').hidden = !parts.length;
  $('visit').textContent = parts.length ? '這次' + parts.join(' · ') : '';
}
function confirmImport(result: Exclude<ImportResult, { status: 'duplicate' }>) {
  if (result.status === 'imported') visit.added++;
  count();
  toast(result.status === 'exists' ? '已在收藏裡' : '已加入收藏', { tone: 'ok', ms: 6500 });
  $('toast').append(el('a', { href: collection(result.id) }, '在畫廊查看'));
}

// Feed. Keep the insertion order even when a rejection is undone.
type Decision = 'accept' | 'reject';
type Card = {
  c: Candidate; node: HTMLElement; note: HTMLElement; yes: HTMLButtonElement; no: HTMLButtonElement;
  skipped: boolean; near?: Near; failure?: { action: Decision; message: string };
};
const cards = new Map<string, Card | null>();
const live = () => [...cards.values()].filter((x): x is Card => !!x && !x.skipped);
const busy = new Set<string>();
const grid = $('grid');
const viewer = $<HTMLDialogElement>('viewer');
let current: Card | undefined;
let progress: Progress | undefined;
let kind = '', work = '';
let loading = false, exhausted = false, feedError = '', generation = 0;
const active = () => !$('view-feed').hidden && !viewer.open && document.visibilityState === 'visible';

function filters() {
  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  if (work) params.set('work', work);
  for (const key of ['device', 'source']) if (select('f-' + key).value) params.set(key, select('f-' + key).value);
  if (input('f-uncovered').checked) params.set('uncovered', 'true');
  return params;
}

function makeCard(c: Candidate) {
  const yes = el('button', { type: 'button', className: 'btn primary yes', onclick: () => decide(card, 'accept') });
  const no = el('button', { type: 'button', className: 'btn reject no', onclick: () => decide(card, 'reject') });
  const note = el('div', { className: 'note', role: 'status' });
  const name = el('button', { type: 'button', className: 'work', 'aria-label': `只看「${c.work}」`, onclick: () => {
    work = c.work; reload(); $('f-work').focus();
  } }, c.work);
  const heading = el('div', { className: 'row' }, name);
  if (c.have_wallpapers) heading.append(el('span', { className: 'coverage' }, `收藏裡有 ${c.have_wallpapers} 張`));
  const node = el('figure', { className: 'card', 'data-id': c.id },
    picture(c, c.work, () => openViewer(card)),
    el('figcaption', { className: 'caption' }, heading, details(c), note),
    el('div', { className: 'decisions' }, yes, no));
  const card: Card = { c, node, note, yes, no, skipped: false };
  renderDecision(card);
  return card;
}

function renderDecision(card: Card) {
  const { c, near, failure } = card;
  const pending = busy.has(c.id);
  card.node.classList.toggle('busy', pending);
  function controls(yes: HTMLButtonElement, no: HTMLButtonElement, note: HTMLElement) {
    yes.disabled = no.disabled = pending;
    yes.textContent = near ? '仍然加入' : yes === card.yes ? '加入' : '加入收藏';
    no.textContent = '不要';
    for (const b of [yes, no]) b.setAttribute('aria-label', `${b.textContent}「${c.work}」`);
    note.replaceChildren();
    if (near) {
      if (note === card.note) note.append(match(near));
      else note.append(el('h3', {}, '收藏裡已經有這張'), match(near, '和目前這張'));
    }
    if (pending) note.append('處理中…');
    else if (failure) note.append(el('div', { className: 'row error' }, failure.message,
      el('button', { className: 'btn', type: 'button', 'aria-label': `重試「${c.work}」`, onclick: () => decide(card, failure.action) }, '重試')));
  }
  controls(card.yes, card.no, card.note);
  if (current === card) controls(button('v-accept'), button('v-reject'), $('v-note'));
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
    const getPage = () => api<{ items: Candidate[] }>(`/api/discover/feed?${params}`);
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
    let added = 0;
    for (const c of items) {
      if (cards.has(c.id)) continue;
      const card = makeCard(c);
      cards.set(c.id, card);
      grid.append(card.node);
      masonry.observe(card.node);
      if (active()) watcher.observe(card.node);
      added++;
    }
    exhausted = page.items.length < 36 || !added;
    if (added) $('feed-notice').textContent = `已載入 ${live().length} 張推薦`;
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
  const clear = { label: '清除篩選', run: clearFilters, primary: true };
  if (feedError) return stateBlock({ title: '無法載入推薦', text: feedError, tone: 'bad',
    actions: [{ label: '重試', primary: true, run: () => { feedError = ''; more(); } }, search] });
  if (cards.size) {
    const end = stateBlock({ title: live().length ? '已經到底了' : '這批都看完了', actions: [filters().size ? clear : scan, search] });
    end.querySelector('h2')!.after(el('p', { id: 'seen', hidden: true }));
    return end;
  }
  if (filters().size) return stateBlock({ title: '沒有符合條件的圖片', actions: [clear, search] });
  if (progress && !progress.works_total && (progress.last_refresh || !progress.running || progress.error)) {
    return stateBlock({ title: progress.error ? '讀不到觀看紀錄' : '還沒有看過的作品',
      text: progress.error ? explain(progress.error) : '有觀看紀錄後，這裡就會推薦相關桌布。', actions: [scan, search] });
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
    if (status.textContent !== state.textContent) {
      status.replaceChildren(state);
      if (!grid.childElementCount && !feedError) $('feed-notice').textContent = state.querySelector('h2')!.textContent;
    }
    return;
  }
  status.replaceChildren();
  if (live().length < 12 || $('sentinel').getBoundingClientRect().top < innerHeight + 400) more();
}

function reload() {
  if (viewer.open) closeViewer();
  flushSkips();
  suspendWatcher();
  looked.clear();
  generation++;
  cards.clear();
  for (const node of grid.children) masonry.unobserve(node);
  grid.replaceChildren();
  feedError = '';
  loading = exhausted = false;
  const n = filters().size;
  $('toggle-filters').textContent = n ? `篩選（${n}）` : '篩選';
  $('clear-filters').hidden = !n || (n === 1 && !!work);
  $('f-work').hidden = !work;
  $('f-work').replaceChildren(el('span', {}, work), ' ×');
  $('f-work').setAttribute('aria-label', `清除作品篩選「${work}」`);
  drawKinds();
  queueSweep();
  scrollTo({ top: 0 });
  more();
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
  for (const chip of $('kinds').querySelectorAll('button')) {
    const key = chip.dataset.kind!;
    const n = key ? progress?.candidates_by_kind[key] : progress?.candidates;
    chip.hidden = !!progress && !!key && !n && kind !== key;
    chip.setAttribute('aria-pressed', String(kind === key));
    chip.querySelector('small')!.textContent = progress ? String(n ?? 0) : '';
  }
}

// Account for our own decisions between polls. A new scan can replace a
// dismissed candidate without increasing the server's previous total.
function adjustProgress(c: Candidate, delta: 1 | -1) {
  if (!progress) return;
  progress.candidates = Math.max(0, progress.candidates + delta);
  const counts = progress.candidates_by_kind;
  counts[c.kind] = Math.max(0, (counts[c.kind] ?? 0) + delta);
}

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
async function refreshProgress() {
  try {
    const p = await api<Progress>('/api/discover/progress');
    const previous = progress;
    progress = p;
    const summary = p.works_total ? `${scanning() ? '掃描中' : '已掃描'} ${p.works_scanned}/${p.works_total}`
      : scanning() ? '讀取觀看紀錄中…' : '尚無觀看紀錄';
    $('progress-text').textContent = p.error ? `掃描遇到問題：${explain(p.error)}` : summary;
    // Which work is being searched and how long is left: only where there is room for it.
    if (!p.error && p.works_total && scanning()) $('progress-text').append(el('span', { className: 'scan-detail' }, ' 部作品',
      p.current ? `，正在找「${p.current}」` : '', p.eta_minutes ? `，約剩 ${p.eta_minutes >= 90 ? `${Math.round(p.eta_minutes / 60)} 小時` : `${p.eta_minutes} 分鐘`}` : ''));
    drawKinds();
    if (previous && p.candidates > previous.candidates && exhausted) {
      exhausted = false;
      more();
    } else if (exhausted && !cards.size) updateFeed();
  } catch (e) {
    if (!expired(e)) $('progress-text').textContent = `無法讀取進度：${explain(e)}`;
  }
}
async function rescan() {
  if (button('rescan').disabled) return;
  button('rescan').disabled = true;
  try {
    await api('/api/discover/run?refresh=true', 'POST');
    toast('已要求重新掃描看過的作品');
    await refreshProgress();
    if (!cards.size) { exhausted = false; feedError = ''; more(); }
  } catch (e) {
    if (!expired(e)) toast(`無法重新掃描：${explain(e)}`, { tone: 'bad', action: { label: '重試', run: rescan } });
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
    if (cards.get(id)?.node !== entry.target || busy.has(id)) continue;
    if (entry.intersectionRatio >= 0.6) {
      if (!dwell.has(id) && !looked.has(id)) {
        dwell.set(id, window.setTimeout(() => {
          dwell.delete(id);
          if (active()) looked.add(id);
        }, 800));
      }
    } else {
      cancelDwell(id);
      if (entry.intersectionRatio === 0 && entry.boundingClientRect.bottom <= 0 && looked.has(id) && input('f-autoskip').checked) {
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
  if (list.length) rejectBatch(list, true, leaving);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { suspendWatcher(); flushSkips(true); }
  else resumeWatcher();
});
addEventListener('pagehide', () => flushSkips(true));
addEventListener('pageshow', resumeWatcher);

// Sweep uses the viewport edge, independent of the dwell timer. Only the visit
// total persists across filters and decisions. A sweep always takes a fresh list.
const seen = new Set<string>();
const lookedAt = () => live().filter(({ c, node }) => !busy.has(c.id) && node.getBoundingClientRect().top < innerHeight);
const sweepBar = $('sweep-bar');
const sweep = $('sweep');
let sweepQueued = false;
function queueSweep() {
  if (sweepQueued) return;
  sweepQueued = true;
  requestAnimationFrame(() => {
    sweepQueued = false;
    if ($('view-feed').hidden) return;
    const list = lookedAt();
    // The first animation frame can precede the observer's initial measurement.
    if (active()) for (const { c, node } of list) if (node.style.gridRowEnd) seen.add(c.id);
    const summary = document.getElementById('seen');
    let host = $('view-feed');
    if (summary && $('feed-status').getBoundingClientRect().top < innerHeight) {
      host = summary.parentElement!;
      summary.hidden = !seen.size;
      summary.textContent = `這次看過 ${seen.size} 張`;
    }
    if (sweepBar.parentElement !== host) host.append(sweepBar);
    sweepBar.hidden = list.length < 2;
    sweep.textContent = `看過的 ${list.length} 張全部不要`;
  });
}
addEventListener('scroll', queueSweep, { passive: true });
addEventListener('resize', queueSweep);
sweep.onclick = () => {
  const list = lookedAt();
  if (list.length) rejectBatch(list, false);
};

type Rejection = { card: Card; place?: Comment };
function removeCard(card: Card): Rejection {
  const place = document.createComment('');
  if (card.node.isConnected) {
    forget(card);
    masonry.unobserve(card.node);
    cards.set(card.c.id, null);
    card.node.replaceWith(place);
  }
  return { card, place };
}

function skippedCard(card: Card) {
  if (!card.node.isConnected) return;
  forget(card);
  card.skipped = true;
  card.node.classList.add('skipped');
  for (const child of card.node.children) (child as HTMLElement).inert = true;
  card.node.append(el('button', { className: 'btn rescue', type: 'button', 'aria-label': `救回「${card.c.work}」`,
    onclick: () => restore([{ card }]) }, '已略過 · 救回來'));
}

function offerUndo(list: Rejection[], error = '') {
  const message = list.length ? `已將 ${list.length} 張標為「不要」` : '';
  const action = list.length ? { label: '復原', run: () => restore(list) } : undefined;
  toast([message, error].filter(Boolean).join('。'), { action, tone: error ? 'bad' : undefined });
}

async function restore(list: Rejection[]) {
  const pending = list.filter(({ card }) => !busy.has(card.c.id));
  for (const { card } of pending) busy.add(card.c.id);
  let stale = false;
  try {
    while (pending.length) {
      const chunk = pending.slice(0, 500);
      await api('/api/discover/restore', 'POST', { ids: chunk.map(({ card }) => card.c.id) });
      for (const { card, place } of chunk) {
        busy.delete(card.c.id);
        if (place) visit.rejected--; else visit.skipped--;
        adjustProgress(card.c, 1);
        if (!(place ?? card.node).isConnected) { stale = true; continue; }
        if (place) {
          place.replaceWith(card.node);
          masonry.observe(card.node);
          cards.set(card.c.id, card);
        } else {
          card.skipped = false;
          card.node.classList.remove('skipped');
          card.node.querySelector('.rescue')?.remove();
          for (const child of card.node.children) (child as HTMLElement).inert = false;
        }
        renderDecision(card);
        if (active()) watcher.observe(card.node);
      }
      pending.splice(0, chunk.length);
    }
    toast('已復原');
  } catch (e) {
    for (const { card } of pending) busy.delete(card.c.id);
    if (!expired(e)) toast(`無法復原：${explain(e)}`, { tone: 'bad', action: { label: '重試', run: () => restore(pending) } });
  } finally {
    count();
    drawKinds();
    if (stale) reload(); else updateFeed();
  }
}

async function rejectBatch(list: Card[], skip: boolean, keepalive = false) {
  for (const card of list) {
    busy.add(card.c.id);
    forget(card);
    card.yes.disabled = card.no.disabled = true;
  }
  queueSweep();
  const done: Rejection[] = [];
  let error = '';
  try {
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      await api('/api/discover/reject', 'POST', { ids: chunk.map(({ c }) => c.id) }, { keepalive });
      for (const card of chunk) {
        const shown = cards.get(card.c.id) || card;
        adjustProgress(card.c, -1);
        if (skip) { skippedCard(shown); visit.skipped++; }
        else { done.push(removeCard(shown)); visit.rejected++; }
      }
    }
  } catch (e) {
    if (expired(e)) return;
    error = `${skip ? '自動略過' : '批次移除'}失敗：${explain(e)}`;
  } finally {
    for (const { c } of list) {
      busy.delete(c.id);
      const card = cards.get(c.id);
      if (card && !card.skipped) {
        renderDecision(card);
        if (active()) watcher.observe(card.node);
      }
    }
    count();
    drawKinds();
    updateFeed();
  }
  if (done.length) scrollTo({ top: 0 });
  if (done.length || error) offerUndo(done, error);
}

async function decide(card: Card, action: Decision) {
  const { c } = card;
  if (busy.has(c.id) || cards.get(c.id) !== card || card.skipped) return;
  const focused = card.node.contains(document.activeElement);
  busy.add(c.id);
  forget(card);
  card.failure = undefined;
  renderDecision(card);
  queueSweep();
  const path = `/api/discover/feed/${encodeURIComponent(c.id)}/${action}`;
  try {
    let result: ImportResult | undefined;
    if (action === 'accept') result = await api<ImportResult>(path, 'POST', { force: !!card.near });
    else await api(path, 'POST');
    const shown = cards.get(c.id) || card;
    if (result?.status === 'duplicate') { shown.near = result.nearest; return; }
    const list = navigable(shown);
    const i = list.indexOf(shown);
    const next = list[i + 1] ?? list[i - 1];
    const removed = removeCard(shown);
    adjustProgress(c, -1);
    drawKinds();
    if (current === shown) {
      if (next) openViewer(next); else closeViewer();
    } else if (focused && !viewer.open && document.activeElement === document.body) {
      (next?.node.querySelector('button') ?? button('tab-feed')).focus({ preventScroll: true });
    }
    if (result) confirmImport(result);
    else {
      visit.rejected++;
      count();
      offerUndo([removed]);
    }
  } catch (e) {
    if (expired(e)) return;
    const message = `${action === 'accept' ? '加入' : '移除'}失敗：${explain(e)}`;
    const shown = cards.get(c.id);
    if (shown) shown.failure = { action, message };
    else toast(message, { tone: 'bad' });
  } finally {
    busy.delete(c.id);
    const shown = cards.get(c.id);
    if (shown) {
      renderDecision(shown);
      if (active()) watcher.observe(shown.node);
    }
    updateFeed();
  }
}

// Viewer. One history entry for the dialog, regardless of how many pictures
// are browsed. A popstate close must never start a second history traversal.
let opener: HTMLElement | null = null;
function updatePosition() {
  if (!current) return;
  const list = live();
  $('v-position').textContent = `第 ${list.indexOf(current) + 1} 張，共 ${list.length} 張`;
  button('v-prev').disabled = button('v-next').disabled = list.length < 2;
}
function navigable(selected: Card) {
  return live().filter(card => card === selected || !busy.has(card.c.id));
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
  seen.add(c.id);
  $('v-work').textContent = c.work;
  const coverage = c.have_wallpapers ? ` · 收藏裡有 ${c.have_wallpapers} 張` : '';
  $('v-meta').replaceChildren(details(c), el('p', {}, (KIND_NAME[c.kind] ?? c.kind) + coverage));
  if (c.artist) $('v-meta').append(el('p', {}, `作者：${c.artist}`));
  $('v-meta').append(outside(c.source_url, `在 ${source(c)} 查看來源 ↗`));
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
  const target = opener?.isConnected ? opener : fallback?.isConnected ? fallback : button('tab-feed');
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
$('v-close').onclick = () => closeViewer();
$('v-prev').onclick = () => step(-1);
$('v-next').onclick = () => step(1);
$('v-accept').onclick = () => { if (current) decide(current, 'accept'); };
$('v-reject').onclick = () => { if (current) decide(current, 'reject'); };
viewer.addEventListener('cancel', (e) => { e.preventDefault(); closeViewer(); });
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || !current) return;
  switch (e.key.toLowerCase()) {
    case 'arrowleft': step(-1); break;
    case 'arrowright': step(1); break;
    case 'a': if (!e.repeat) decide(current, 'accept'); break;
    case 'r': if (!e.repeat) decide(current, 'reject'); break;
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
      el('button', { className: 'btn', type: 'button', onclick: loadWorks }, '重試')));
  }
}

function searchCard(it: Item, query: Query) {
  const name = it.label || query.title;
  const note = el('div', { className: 'note', role: 'status' });
  const line = details(it);
  const link = outside(it.source_url, '來源 ↗');
  link.setAttribute('aria-label', `查看「${name}」的來源`);
  line.append(link);
  const caption = el('figcaption', { className: 'caption' }, line);
  if (it.artist) caption.append(el('p', { className: 'dim' }, `作者：${it.artist}`));
  if (it.decided) caption.append(el('p', {}, it.decided === 'rejected' ? '曾拒絕' : '曾接受'));
  caption.append(note);
  const card = el('figure', { className: 'scard', 'data-id': it.id }, picture(it, name), caption);
  masonry.observe(card);
  if (it.imported) note.append(el('a', { href: collection(it.imported) }, '已收進來，前往畫廊'));
  else if (it.have) note.append(match(it.have, '已收藏，和這張'));
  else if (it.similar) note.append(match(it.similar));
  if (!it.importable || it.source === 'tmdb') {
    note.append(el('p', {}, 'TMDB 條款僅允許預覽與連結，無法存入收藏。'));
    const link = outside(it.source_url, '在 TMDB 開啟 ↗');
    link.className = 'btn take';
    card.append(link);
    return card;
  }

  let force = !!it.have;
  const take = el('button', { className: 'btn take', type: 'button', disabled: !!it.imported });
  const label = (text: string) => {
    take.classList.toggle('primary', !force && !it.imported);
    take.textContent = text;
    take.setAttribute('aria-label', `${text}「${query.title}」`);
  };
  label(it.imported ? '已收進來' : force ? '仍然收進來' : '收進來');
  take.onclick = async () => {
    if (take.disabled) return;
    take.disabled = true;
    label('下載中…');
    note.querySelector('.error')?.remove();
    try {
      const result = await api<ImportResult>('/api/discover/import', 'POST', {
        url: it.full_url, source: it.source, source_url: it.source_url, source_ref: it.id, artist: it.artist,
        ...(query.workId ? { work_id: query.workId } : { work_title: query.title, work_kind: query.kind }), force,
      });
      if (result.status === 'duplicate') {
        force = true;
        take.disabled = false;
        label('仍然收進來');
        note.replaceChildren(match(result.nearest));
      } else {
        label('已收進來');
        note.replaceChildren(el('a', { href: collection(result.id) }, '在畫廊查看'));
        confirmImport(result);
      }
    } catch (e) {
      if (expired(e)) return;
      take.disabled = false;
      label(force ? '仍然收進來' : '重試');
      note.append(el('p', { className: 'error' }, `無法加入：${explain(e)}`));
    }
  };
  card.append(take);
  return card;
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
  for (const node of $('results').querySelectorAll('.scard')) masonry.unobserve(node);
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
        section.append(el('div', { className: 'pictures' }, ...result.items.map(item => searchCard(item, query))));
      } else {
        section.append(el('div', { className: 'row error' }, explain(result.error),
          el('button', { type: 'button', className: 'btn', 'aria-label': `重試 ${SOURCE_NAME[key]}`, onclick: () => searchSources([key]) }, '重試')));
      }
    }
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

function tab(which: 'feed' | 'search') {
  const search = which === 'search';
  if (search) { suspendWatcher(); flushSkips(); }
  $('view-feed').hidden = search;
  $('progress').hidden = search;
  $('view-search').hidden = !search;
  $('tab-feed').setAttribute('aria-pressed', String(!search));
  $('tab-search').setAttribute('aria-pressed', String(search));
  history.replaceState(null, '', location.pathname + location.search + (search ? '#search' : ''));
  queueSweep();
  if (!search) { resumeWatcher(); more(); }
  else if (!phone.matches) input('title').focus({ preventScroll: true });
}
$('tab-feed').onclick = () => tab('feed');
$('tab-search').onclick = () => { tab('search'); scrollTo({ top: 0 }); };
drawKinds();
showSources();
tab(location.hash === '#search' ? 'search' : 'feed');
refreshProgress();
setInterval(refreshProgress, 8000);
loadWorks();
