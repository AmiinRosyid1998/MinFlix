import './styles.css';
import { Player } from './player';
import { YtStream } from './ytStream';
import { t, setLang, LANGS, LANG_LABEL, type Lang } from '../common/i18n';
import type { MetaPreview, MetaDetail, Video, HostMessage, StreamOption, AddonInfo, ContinueItem, YtVideo } from '../common/types';

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const app = document.getElementById('app') as HTMLElement;
const LOGO = (window as unknown as { __logoUri?: string }).__logoUri ?? '';

const CATALOG_IDS = ['top', 'imdbRating', 'year'];
function typeLabel(ct: string): string { return t(`type.${ct}`); }
function serverLabel(s: string): string { return t(`srv.${s}`); }

type Screen = 'grid' | 'search' | 'detail' | 'player' | 'settings';
type Section = 'film' | 'youtube';
type YtScreen = 'home' | 'results' | 'history' | 'watch';
type SubSize = 'kecil' | 'sedang' | 'besar';
const SUB_SCALE: Record<SubSize, number> = { kecil: 0.82, sedang: 1, besar: 1.3 };

interface PlayCtx { metaType: string; id: string; title: string; poster?: string; runtime?: number; }

interface YtState {
  screen: YtScreen;
  returnScreen: YtScreen;
  query: string;
  results: YtVideo[];
  trending: YtVideo[];
  history: YtVideo[];
  current: YtVideo | null;
  upNext: YtVideo[];
  upNextDone: boolean;
  loading: boolean;
  error: boolean;
}

interface State {
  section: Section;
  screen: Screen;
  browseScreen: 'grid' | 'search';
  returnScreen: Screen;
  catalogType: string;
  catalogId: string;
  query: string;
  items: MetaPreview[];
  title: string;
  loading: boolean;
  error: string | null;
  detail: MetaDetail | null;
  detailLoading: boolean;
  detailSeason: number;
  server: string;
  playCtx: PlayCtx | null;
  addons: AddonInfo[];
  subSize: SubSize;
  continue: ContinueItem[];
  lang: Lang;
  yt: YtState;
}

const state: State = {
  section: 'film',
  screen: 'grid', browseScreen: 'grid', returnScreen: 'detail',
  catalogType: 'movie', catalogId: 'top', query: '',
  items: [], title: '', loading: true, error: null,
  detail: null, detailLoading: false, detailSeason: 1, server: 'idle', playCtx: null,
  addons: [], subSize: 'sedang', continue: [], lang: 'id',
  yt: {
    screen: 'home', returnScreen: 'home', query: '',
    results: [], trending: [], history: [], current: null, upNext: [], upNextDone: false,
    loading: false, error: false,
  },
};

// Lookup so clicking a video anywhere (grid, up-next, history) resolves its full
// data without re-fetching. Filled whenever a list arrives.
const ytById = new Map<string, YtVideo>();
function indexYt(list: YtVideo[]): void { for (const v of list) ytById.set(v.id, v); }
function ytWatchUrl(id: string): string { return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`; }
function openExternal(url: string): void { send({ type: 'openUrl', url }); }

// Live Chrome-mirror for the current watch screen (managed imperatively so the
// canvas survives up-next re-renders).
let ytStream: YtStream | null = null;
let ytActive = false;              // a mirror session is live (watch screen or minimized)
let ytAccountName: string | null = null; // signed-in YouTube account, null if signed out
function ytSignInLabel(): string {
  return ytAccountName ? `&#x1F464; ${esc(ytAccountName)}` : `&#x1F464; ${t('yt.signIn')}`;
}
let ytPlayingId = '';              // the video actually playing (Mix may auto-advance)
let ytNowPlaying: YtVideo | null = null;
let ytSeeking = false;             // user is dragging the seekbar
let ytListOpen = true;             // up-next panel expanded (open by default)
let ytLastPaused = true;
let ytQueueItems: YtVideo[] = [];  // the Up Next list (the Mix; rebuilt from related only when exhausted)
let ytRelatedFor = '';             // the video id the Up Next was last rebuilt from (on exhaustion)
let ytQueueCurrent = -1;           // index of the now-playing item
let ytMiniEl: HTMLElement | null = null;
let ytFlipFirst: DOMRect | null = null; // player rect before a re-render (for the FLIP)
let ytTakeoverStart = 0; // resume position (s) for the next ytPlay, when taking over
let ytTakeoverQ: string[] = []; // the origin window's exact queue, replayed on take-over
let ytTakeoverQi = 0;           // now-playing index within that queue

// ---- cross-window handoff ----
type HandoffMsg = { state: 'otherPlaying' | 'handedOff' | 'none'; kind: 'film' | 'youtube'; id: string; title: string; position: number; q?: string[]; qi?: number };
let handoff: HandoffMsg | null = null;
function handleHandoff(h: HandoffMsg): void {
  if (h.state === 'handedOff') { // our playback was taken by another window → stop local UI
    if (player) exitPlayer();
    if (ytActive) stopYt();
  }
  const prev = handoff;
  handoff = h.state === 'none' ? null : h;
  // A position-only refresh (same banner) keeps handoff.position current for a
  // take-over without rebuilding the DOM every poll (avoids flicker / lost clicks).
  if (prev && handoff && prev.state === handoff.state && prev.kind === handoff.kind
    && prev.id === handoff.id && prev.title === handoff.title) return;
  renderHandoffBanner();
}
function renderHandoffBanner(): void {
  const el = app.querySelector('#handoffbar') as HTMLElement | null;
  if (!el) return;
  // Blocking overlay: while another window is playing, this one is locked
  // (no dismiss). The only ways out are "take over" or the other window stopping.
  // Shown for 'otherPlaying' and the brief 'handedOff' gap before the follow-up
  // 'otherPlaying' arrives, so the UI never flashes open mid-takeover.
  if (!handoff || handoff.state === 'none') { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `
    <div class="handoff__card">
      <div class="handoff__ic">&#x25B6;</div>
      <div class="handoff__title">${t('handoff.other')}</div>
      <div class="handoff__sub">${esc(handoff.title || (handoff.kind === 'youtube' ? 'YouTube' : t('sec.film')))}</div>
      <button class="handoff__take" id="handofftake">${t('handoff.take')}</button>
      <div class="handoff__note">${t('handoff.note')}</div>
    </div>`;
  el.querySelector('#handofftake')?.addEventListener('click', () => { if (handoff) takeoverPlay(handoff); });
}
function takeoverPlay(h: HandoffMsg): void {
  const search = app.querySelector('#search') as HTMLInputElement;
  if (h.kind === 'youtube') {
    if (state.section !== 'youtube') { state.section = 'youtube'; search.value = ''; applySectionChrome('youtube'); }
    if (state.yt.screen !== 'watch') state.yt.returnScreen = state.yt.screen;
    ytTakeoverStart = h.position;
    ytTakeoverQ = Array.isArray(h.q) ? h.q : [];
    ytTakeoverQi = typeof h.qi === 'number' ? h.qi : 0;
    openYtWatch({ id: h.id, title: h.title, channel: '', duration: '' });
  } else {
    if (state.section !== 'film') { state.section = 'film'; search.value = ''; applySectionChrome('film'); }
    showOverlay(t('overlay.resuming'));
    send({ type: 'takeoverFilm' }); // resolve from the lock payload, not this window's progress store
  }
  handoff = null; renderHandoffBanner();
}

function updateMiniVisibility(): void {
  const onYtWatch = state.section === 'youtube' && state.yt.screen === 'watch';
  const inFilmPlayer = state.screen === 'player';
  showMini(ytActive && !onYtWatch && !inFilmPlayer);
}
// Called after a content re-render settles: show/hide the mini and animate the
// player between its old and new rect (stage ⇆ mini, across tabs too).
function finishYtPlacement(): void {
  updateMiniVisibility();
  if (ytFlipFirst && ytStream) flipFrom(ytStream.root, ytFlipFirst);
  ytFlipFirst = null;
}

function ensureYtStream(): YtStream {
  if (!ytStream) {
    ytStream = new YtStream(document.createElement('div'), (evt) => send({ type: 'ytInput', input: evt }));
    ytStream.onResize = (w, h) => send({ type: 'ytResize', width: w, height: h });
  }
  return ytStream;
}
function ensureMini(): HTMLElement {
  if (ytMiniEl) return ytMiniEl;
  const el = document.createElement('div');
  el.className = 'ytmini'; el.id = 'ytmini'; el.hidden = true;
  el.innerHTML = `
    <button class="ytmini__video" id="ytminivideo" title="${t('yt.expand')}"></button>
    <div class="ytmini__bar">
      <button class="ytmini__ic" id="ytminipp" title="${t('player.playPause')}">&#x25B6;</button>
      <button class="ytmini__title" id="ytminiinfo" title="${t('yt.expand')}"><span id="ytminititle"></span></button>
      <button class="ytmini__ic" id="ytminiexpand" title="${t('yt.expand')}">&#x2922;</button>
      <button class="ytmini__ic" id="ytminiclose" title="${t('yt.close')}">&#x2715;</button>
    </div>`;
  app.append(el);
  el.querySelector('#ytminivideo')?.addEventListener('click', expandMini);
  el.querySelector('#ytminiinfo')?.addEventListener('click', expandMini);
  el.querySelector('#ytminiexpand')?.addEventListener('click', expandMini);
  el.querySelector('#ytminipp')?.addEventListener('click', () => send({ type: 'ytControl', cmd: ytLastPaused ? 'play' : 'pause' }));
  el.querySelector('#ytminiclose')?.addEventListener('click', stopYt);
  ytMiniEl = el;
  return el;
}
function detachPlayerToMini(): void {
  if (!ytStream) return;
  ytStream.setInteractive(false);
  (ensureMini().querySelector('#ytminivideo') as HTMLElement).appendChild(ytStream.root);
}
function showMini(show: boolean): void {
  ensureMini().hidden = !show;
  app.classList.toggle('has-ytmini', show);
  if (show) updateMiniTitle();
}
function updateMiniTitle(): void {
  const el = ensureMini().querySelector('#ytminititle'); if (el) el.textContent = ytNowPlaying?.title || '';
  const pp = ensureMini().querySelector('#ytminipp'); if (pp) pp.innerHTML = ytLastPaused ? '&#x25B6;' : '&#x23F8;';
}
function expandMini(): void {
  if (!ytNowPlaying) return;
  // Expanding always returns to the YouTube tab (the user may have moved to Film).
  if (state.section !== 'youtube') {
    state.section = 'youtube';
    (app.querySelector('#search') as HTMLInputElement).value = '';
    applySectionChrome('youtube');
  }
  if (state.yt.screen !== 'watch') state.yt.returnScreen = state.yt.screen;
  state.yt.current = ytNowPlaying;
  state.yt.screen = 'watch';
  renderContent();
}
function startPlayback(v: YtVideo): void {
  ytActive = true; ytPlayingId = v.id; ytNowPlaying = v;
  ytQueueItems = []; ytQueueCurrent = -1; ytSeeking = false; ytLastPaused = true;
  const start = ytTakeoverStart; ytTakeoverStart = 0;
  const q = ytTakeoverQ; const qi = ytTakeoverQi; ytTakeoverQ = []; ytTakeoverQi = 0;
  send({ type: 'ytPlay', id: v.id, title: v.title, start: start || undefined, q: q.length > 1 ? q : undefined, qi: q.length > 1 ? qi : undefined });
}
function stopYt(): void {
  ytStream?.destroy(); ytStream = null;
  ytActive = false; ytPlayingId = ''; ytNowPlaying = null;
  ytQueueItems = []; ytQueueCurrent = -1;
  showMini(false);
  send({ type: 'ytStop' });
}
// The webview was recreated (view moved) while a YouTube video was playing. The
// Chrome mirror is still alive in the host, so re-attach the watch screen WITHOUT
// sending ytPlay — incoming frames just resume painting into the fresh canvas.
function restoreYtWatch(v: YtVideo): void {
  if (state.section !== 'youtube') {
    state.section = 'youtube';
    (app.querySelector('#search') as HTMLInputElement).value = '';
    applySectionChrome('youtube');
  }
  ytActive = true; ytPlayingId = v.id; ytNowPlaying = v;
  ytQueueItems = []; ytQueueCurrent = -1; ytSeeking = false; ytLastPaused = true;
  ytById.set(v.id, v);
  if (state.yt.screen !== 'watch') state.yt.returnScreen = state.yt.screen;
  state.yt.current = v;
  state.yt.upNext = []; state.yt.upNextDone = false;
  state.yt.screen = 'watch';
  send({ type: 'ytGetRelated', id: v.id });
  renderContent();
}

let player: Player | null = null;

// ---------- utilities ----------
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
function hue(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}
function fallbackBg(name: string): string {
  const h = hue(name);
  return `linear-gradient(145deg, hsl(${h} 45% 34%), hsl(${(h + 40) % 360} 48% 18%))`;
}
function debounce<T extends (...a: never[]) => void>(fn: T, ms: number): T {
  let t: number | undefined;
  return ((...a: never[]) => { window.clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); }) as T;
}
function catalogLabel(id: string): string { return t(`cat.${id}`); }
function send(msg: unknown): void { vscode.postMessage(msg); }
function parseRuntime(r?: string): number {
  if (!r) return 0;
  let sec = 0;
  const h = r.match(/(\d+)\s*h/i);
  const m = r.match(/(\d+)\s*m/i);
  if (h) sec += Number(h[1]) * 3600;
  if (m) sec += Number(m[1]) * 60;
  if (!sec) { const n = r.match(/(\d+)/); if (n) sec = Number(n[1]) * 60; } // bare number = minutes
  return sec;
}

// ---------- navigation ----------
function loadCatalog(): void {
  state.loading = true; state.error = null; state.screen = 'grid'; state.browseScreen = 'grid';
  state.title = `${typeLabel(state.catalogType)} · ${catalogLabel(state.catalogId)}`;
  renderContent();
  send({ type: 'getCatalog', catalogType: state.catalogType, catalogId: state.catalogId });
  send({ type: 'getContinue' });
}
function runSearch(query: string): void {
  state.query = query;
  if (!query.trim()) { loadCatalog(); return; }
  state.loading = true; state.error = null; state.screen = 'search'; state.browseScreen = 'search';
  state.title = t('results', { q: query });
  renderContent();
  send({ type: 'search', query, catalogType: state.catalogType });
}
function openDetail(id: string, type: string): void {
  state.screen = 'detail'; state.detail = null; state.detailLoading = true; state.detailSeason = 1;
  renderContent();
  send({ type: 'getDetail', metaType: type, id });
}
function back(): void { state.screen = state.browseScreen; renderContent(); }

// ---------- shell ----------
function mountShell(): void {
  const seg = (ct: string): string =>
    `<button data-type="${ct}" class="segment__btn ${state.catalogType === ct ? 'is-active' : ''}">${typeLabel(ct)}</button>`;
  app.innerHTML = `
    <header class="topbar">
      <button class="brand" id="brand" title="${t('brand.home')}">
        <img class="brand__logo" src="${LOGO}" alt="MinFlix" ${LOGO ? '' : 'hidden'} />
        <span class="brand__dot" id="serverdot" title="${t('srv.status')}"></span>
      </button>
      <nav class="sectiontabs" id="sectiontabs">
        <button class="sectiontab ${state.section === 'film' ? 'is-active' : ''}" data-section="film"><span class="sectiontab__ic">&#x1F3AC;</span>${t('sec.film')}</button>
        <button class="sectiontab ${state.section === 'youtube' ? 'is-active' : ''}" data-section="youtube"><span class="sectiontab__ic sectiontab__ic--yt">&#x25B6;</span>${t('sec.youtube')}</button>
      </nav>
      <div class="topbar__actions">
        <button class="iconbtn" id="settings" title="${t('top.settings')}">&#x2699;</button>
        <button class="iconbtn" id="popout" title="${t('top.popout')}">&#x2197;</button>
      </div>
    </header>
    <div class="searchbar">
      <span class="searchbar__icon">&#x1F50D;</span>
      <input id="search" type="search" placeholder="${state.section === 'youtube' ? t('yt.search') : t('search.placeholder')}" autocomplete="off" />
    </div>
    <div class="controls" id="filmcontrols" ${state.section === 'youtube' ? 'hidden' : ''}>
      <div class="segment" id="segment">${seg('movie')}${seg('series')}</div>
      <select class="select" id="catalog">
        ${CATALOG_IDS.map((id) => `<option value="${id}" ${state.catalogId === id ? 'selected' : ''}>${esc(catalogLabel(id))}</option>`).join('')}
      </select>
      <button class="localbtn" id="localfile" title="${t('film.localFileHint')}">&#x1F4C2; ${t('film.localFile')}</button>
    </div>
    <div class="ytnav" id="ytnav" ${state.section === 'youtube' ? '' : 'hidden'}>
      <button class="ytnav__btn" data-ytnav="home">&#x1F3E0; ${t('yt.nav.home')}</button>
      <button class="ytnav__btn" data-ytnav="history">&#x1F550; ${t('yt.nav.history')}</button>
      <button class="ytnav__btn ytnav__signin" id="ytsignin" title="${t('yt.signIn')}">${ytSignInLabel()}</button>
    </div>
    <div class="handoff" id="handoffbar" hidden></div>
    <main id="content" class="content"></main>
    <div id="modal" class="modal" hidden></div>
    <div id="overlay" class="overlay" hidden>
      <div class="overlay__box overlay__box--col">
        <div class="overlay__row"><div class="spin"></div><span id="overlaytext">${t('prep.start')}</span></div>
        <div class="prog prog--indet" id="prog"><div class="prog__bar" id="progbar"></div></div>
        <div class="overlay__sub" id="overlaysub">0s</div>
      </div>
    </div>
    <div id="toast" class="toast" hidden></div>
  `;

  const search = app.querySelector('#search') as HTMLInputElement;
  // Film searches as you type; YouTube only on Enter/submit (keyless scrape is a
  // network round-trip, so don't fire it on every keystroke).
  const debounced = debounce(() => { if (state.section === 'film') runSearch(search.value); }, 420);
  search.addEventListener('input', debounced);
  search.addEventListener('search', () => { if (state.section === 'youtube') runYtSearch(search.value); else runSearch(search.value); });

  app.querySelector('#brand')?.addEventListener('click', () => { search.value = ''; goFilmHome(); });
  app.querySelector('#popout')?.addEventListener('click', () => send({ type: 'openInEditor' }));
  app.querySelector('#localfile')?.addEventListener('click', () => send({ type: 'openLocalFile' }));
  app.querySelector('#settings')?.addEventListener('click', openSettings);

  app.querySelector('#sectiontabs')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.sectiontab') as HTMLElement | null;
    if (btn) switchSection(btn.dataset.section as Section);
  });
  app.querySelector('#ytnav')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.ytnav__btn') as HTMLElement | null;
    if (!btn) return;
    if (btn.id === 'ytsignin') {
      send({ type: 'ytSignIn' });
      let tries = 0;
      const iv = setInterval(() => { send({ type: 'getYtAccount' }); if (++tries > 30 || ytAccountName) clearInterval(iv); }, 3000);
    } else switchYtNav(btn.dataset.ytnav as 'home' | 'history');
  });

  app.querySelector('#segment')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.segment__btn') as HTMLElement | null;
    if (!btn || btn.dataset.type === state.catalogType) return;
    state.catalogType = btn.dataset.type as string;
    app.querySelectorAll('.segment__btn').forEach((b) => b.classList.toggle('is-active', (b as HTMLElement).dataset.type === state.catalogType));
    if (state.query.trim()) runSearch(state.query); else loadCatalog();
  });
  (app.querySelector('#catalog') as HTMLSelectElement).addEventListener('change', (e) => {
    state.catalogId = (e.target as HTMLSelectElement).value; loadCatalog();
  });
  app.querySelector('#modal')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'modal') closeModal();
  });
}

function setServerDot(server: string): void {
  const dot = app.querySelector('#serverdot') as HTMLElement | null;
  if (dot) { dot.dataset.state = server; dot.title = serverLabel(server); }
  const st = app.querySelector('#srvstate') as HTMLElement | null;
  if (st) st.textContent = serverLabel(server);
}

// ---------- content ----------
function renderContent(): void {
  const content = app.querySelector('#content') as HTMLElement;
  // Keep the live YouTube player alive across any #content re-render (it may be
  // docked in the content's stage); park it in the mini bar before we wipe.
  ytFlipFirst = ytStream ? ytStream.root.getBoundingClientRect() : null;
  if (ytStream && content.contains(ytStream.root)) detachPlayerToMini();

  // Settings is global (addons, language, server) — reachable from either section.
  if (state.screen === 'settings') { app.classList.remove('is-player'); content.innerHTML = renderSettings(); wireSettings(content); finishYtPlacement(); return; }
  if (state.section === 'youtube') { app.classList.remove('is-player'); renderYt(content); return; } // renderYt → finishYtPlacement
  app.classList.toggle('is-player', state.screen === 'player');
  renderFilm(content);
  finishYtPlacement();
}
function renderFilm(content: HTMLElement): void {
  if (state.screen === 'player') return; // player manages #content itself
  if (state.screen === 'detail') { content.innerHTML = renderDetail(); wireDetail(content); return; }
  const cont = state.screen === 'grid' && state.continue.length > 0 ? continueSection() : '';
  if (state.loading) { content.innerHTML = cont + sectionHead(state.title) + skeletonGrid(); wireContinue(content); return; }
  if (state.error) { content.innerHTML = sectionHead(state.title) + errorBox(state.error); wireErrorRetry(content); return; }
  if (state.items.length === 0) { content.innerHTML = cont + sectionHead(state.title) + emptyBox(); wireContinue(content); return; }
  content.innerHTML = cont + sectionHead(state.title, state.items.length) + grid(state.items);
  wireCards(content);
  wireContinue(content);
}

function sectionHead(title: string, count?: number): string {
  return `<h2 class="section__title">${esc(title)}${count ? ` <span class="section__count">${count}</span>` : ''}</h2>`;
}
function grid(items: MetaPreview[]): string { return `<div class="grid">${items.map((it, i) => card(it, i)).join('')}</div>`; }

function card(it: MetaPreview, i = 0): string {
  const year = it.releaseInfo ?? (it.year != null ? String(it.year) : '');
  const rating = it.imdbRating ? `<span class="card__rating">★ ${esc(it.imdbRating)}</span>` : '';
  const poster = it.poster ? `<img class="card__img" loading="lazy" src="${esc(it.poster)}" alt="${esc(it.name)}" />` : '';
  return `
    <article class="card" style="animation-delay:${Math.min(i, 16) * 28}ms" tabindex="0" role="button" data-id="${esc(it.id)}" data-type="${esc(it.type)}" title="${esc(it.name)}">
      <div class="card__poster" style="background:${fallbackBg(it.name)}">${poster}<span class="card__play">&#x25B6;</span>${rating}</div>
      <div class="card__title">${esc(it.name)}</div>
      <div class="card__meta">${esc(year)}</div>
    </article>`;
}
function continueSection(): string {
  const cards = state.continue.map((c) => {
    const pct = c.duration > 0 ? Math.min(100, Math.round((c.position / c.duration) * 100)) : 0;
    const poster = c.poster ? `<img class="card__img" loading="lazy" src="${esc(c.poster)}" alt="${esc(c.name)}" />` : '';
    return `
      <article class="card ccard" role="button" tabindex="0" data-id="${esc(c.id)}" title="${esc(t('continue.resume', { name: c.name }))}">
        <div class="card__poster" style="background:${fallbackBg(c.name)}">${poster}<span class="card__play">&#x25B6;</span>
          <div class="ccard__bar"><div class="ccard__fill" style="width:${pct}%"></div></div>
        </div>
        <div class="card__title">${esc(c.name)}</div>
        <div class="card__meta">${esc(t('continue.watched', { pct }))}</div>
      </article>`;
  }).join('');
  return `<h2 class="section__title">${t('continue.title')}</h2><div class="crow">${cards}</div>`;
}
function wireContinue(root: HTMLElement): void {
  root.querySelectorAll('.ccard').forEach((el) => {
    const go = (): void => { showOverlay(t('overlay.resuming')); send({ type: 'resume', id: (el as HTMLElement).dataset.id as string }); };
    el.addEventListener('click', go);
    el.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') { e.preventDefault(); go(); } });
  });
  imgFallback(root);
}

function wireCards(root: HTMLElement): void {
  root.querySelectorAll('.card:not(.ccard)').forEach((el) => {
    const open = (): void => openDetail((el as HTMLElement).dataset.id as string, (el as HTMLElement).dataset.type as string);
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); open(); }
    });
  });
  imgFallback(root);
}
function imgFallback(root: HTMLElement): void {
  root.querySelectorAll('img').forEach((img) => img.addEventListener('error', () => ((img as HTMLElement).style.display = 'none')));
}

// ---------- detail ----------
function renderDetail(): string {
  if (state.detailLoading) return `<button class="backbtn" id="back">&#x2190; ${t('nav.back')}</button>${detailSkeleton()}`;
  const d = state.detail;
  if (!d) return `<button class="backbtn" id="back">&#x2190; ${t('nav.back')}</button>${errorBox(t('detail.failed'))}`;

  const year = d.releaseInfo ?? (d.year != null ? String(d.year) : '');
  const genres = (d.genres ?? d.genre ?? []).slice(0, 4);
  const metaBits = [year, d.runtime, d.imdbRating ? `★ ${d.imdbRating}` : '']
    .filter((x): x is string => Boolean(x)).map(esc);
  const isSeries = d.type === 'series' && Array.isArray(d.videos) && d.videos.length > 0;

  return `
    <button class="backbtn" id="back">&#x2190; ${t('nav.back')}</button>
    <section class="hero">
      <div class="hero__bg" style="background:${fallbackBg(d.name)}">${d.background ? `<img class="hero__img" src="${esc(d.background)}" alt="" />` : ''}</div>
      <div class="hero__body">
        <div class="hero__poster" style="background:${fallbackBg(d.name)}">${d.poster ? `<img class="hero__img" src="${esc(d.poster)}" alt="${esc(d.name)}" />` : ''}</div>
        <div class="hero__info">
          <h1 class="hero__title">${esc(d.name)}</h1>
          <div class="hero__meta">${metaBits.join('<span class="dot">·</span>')}</div>
          <div class="chips">${genres.map((g) => `<span class="chip-tag">${esc(g)}</span>`).join('')}</div>
        </div>
      </div>
    </section>
    ${isSeries ? '' : `<button class="playbtn" id="play">&#x25B6; ${t('detail.play')}</button>`}
    ${d.description ? `<p class="desc">${esc(d.description)}</p>` : ''}
    ${renderCredits(d)}
    ${isSeries ? renderEpisodes(d) : ''}`;
}

function renderCredits(d: MetaDetail): string {
  const rows: string[] = [];
  if (d.cast?.length) rows.push(`<div class="credit"><span>${t('detail.cast')}</span>${esc(d.cast.slice(0, 4).join(', '))}</div>`);
  if (d.director?.length) rows.push(`<div class="credit"><span>${t('detail.director')}</span>${esc(d.director.slice(0, 2).join(', '))}</div>`);
  return rows.length ? `<div class="credits">${rows.join('')}</div>` : '';
}

function renderEpisodes(d: MetaDetail): string {
  const vids = (d.videos ?? []).filter((v) => (v.season ?? 0) > 0);
  const seasons = Array.from(new Set(vids.map((v) => v.season as number))).sort((a, b) => a - b);
  if (seasons.length === 0) return '';
  if (!seasons.includes(state.detailSeason)) state.detailSeason = seasons[0];
  const eps = vids.filter((v) => v.season === state.detailSeason);
  return `
    <div class="eps">
      <div class="eps__head"><h3>${t('detail.episodes')}</h3>
        <select class="select" id="season">${seasons.map((s) => `<option value="${s}" ${s === state.detailSeason ? 'selected' : ''}>${esc(t('detail.season', { n: s }))}</option>`).join('')}</select>
      </div>
      <ul class="eplist">${eps.map((v) => episodeRow(v, d)).join('')}</ul>
    </div>`;
}
function episodeRow(v: Video, d: MetaDetail): string {
  const num = `S${v.season}·E${v.episode ?? v.number}`;
  const title = v.name ?? v.title ?? `Episode ${v.episode ?? v.number}`;
  const thumb = v.thumbnail ? `<img class="ep__thumb" loading="lazy" src="${esc(v.thumbnail)}" alt="" />` : '';
  return `
    <li class="ep" role="button" tabindex="0" data-epid="${esc(v.id)}" data-eptitle="${esc(`${d.name} · ${num}`)}" title="${esc(t('detail.playEp', { num }))}">
      <div class="ep__thumbwrap" style="background:${fallbackBg(title)}">${thumb}<span class="ep__play">&#x25B6;</span></div>
      <div class="ep__body">
        <div class="ep__num">${esc(num)}</div>
        <div class="ep__title">${esc(title)}</div>
        ${v.overview || v.description ? `<div class="ep__overview">${esc((v.overview ?? v.description) as string)}</div>` : ''}
      </div>
    </li>`;
}
function wireDetail(root: HTMLElement): void {
  root.querySelector('#back')?.addEventListener('click', back);
  const d = state.detail;
  root.querySelector('#play')?.addEventListener('click', () => {
    if (d) requestStreams({ metaType: d.type, id: d.id, title: d.name, poster: d.poster });
  });
  (root.querySelector('#season') as HTMLSelectElement | null)?.addEventListener('change', (e) => {
    state.detailSeason = Number((e.target as HTMLSelectElement).value); renderContent();
  });
  root.querySelectorAll('.ep').forEach((el) => {
    const play = (): void => {
      if (!d) return;
      requestStreams({ metaType: 'series', id: (el as HTMLElement).dataset.epid as string, title: (el as HTMLElement).dataset.eptitle as string, poster: d.poster });
    };
    el.addEventListener('click', play);
    el.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') { e.preventDefault(); play(); } });
  });
  imgFallback(root);
}

// ---------- streams / picker ----------
function requestStreams(ctx: PlayCtx): void {
  state.playCtx = { ...ctx, runtime: ctx.runtime ?? parseRuntime(state.detail?.runtime) };
  reencodeTried = false;
  openModal(`<div class="picker"><div class="picker__head">${esc(ctx.title)}</div><div class="picker__loading"><div class="spin"></div> ${t('picker.finding')}</div></div>`);
  send({ type: 'getStreams', metaType: ctx.metaType, id: ctx.id, title: ctx.title, poster: ctx.poster });
}
function showStreams(items: StreamOption[], ctx: PlayCtx): void {
  if (items.length === 0) {
    openModal(`
      <div class="picker">
        <div class="picker__head">${esc(ctx.title)}</div>
        <div class="state"><div class="state__icon">&#x1F50C;</div><div class="state__title">${t('picker.noStream')}</div>
        <div class="state__sub">${t('picker.noStreamSub')}</div>
        <button class="btn" id="addaddon">${t('picker.addAddon')}</button></div>
      </div>`);
    app.querySelector('#addaddon')?.addEventListener('click', () => { closeModal(); send({ type: 'addAddon' }); });
    return;
  }
  const rows = items.map((s, i) => {
    const q = s.quality ?? (s.infoHash ? 'TORRENT' : s.isHls ? 'HLS' : 'HTTP');
    const meta = [
      s.size ? `&#x1F4BE; ${esc(s.size)}` : '',
      s.seeders != null ? `&#x1F331; ${s.seeders}` : '',
      esc(s.source),
    ].filter(Boolean).join(' <span class="dot">·</span> ');
    return `
    <button class="streamrow" data-i="${i}" style="animation-delay:${Math.min(i, 12) * 24}ms" title="${esc(s.title)}">
      <span class="streamrow__q">${esc(q)}</span>
      <span class="streamrow__body">
        <span class="streamrow__title">${esc(s.title)}</span>
        <span class="streamrow__meta">${meta}</span>
      </span>
      <span class="streamrow__go">&#x25B6;</span>
    </button>`;
  }).join('');
  openModal(`<div class="picker"><div class="picker__head">${t('picker.choose')} <span class="picker__sub">${esc(ctx.title)}</span></div><div class="picker__list">${rows}</div></div>`);
  app.querySelectorAll('.streamrow').forEach((btn) => {
    btn.addEventListener('click', () => {
      const s = items[Number((btn as HTMLElement).dataset.i)];
      closeModal();
      showOverlay(t('overlay.prepare'));
      send({ type: 'resolveStream', stream: s, metaType: ctx.metaType, id: ctx.id, title: ctx.title, poster: ctx.poster, runtime: state.playCtx?.runtime });
    });
  });
}

// ---------- player ----------
function enterPlayer(pb: import('../common/types').Playback): void {
  if (ytActive) stopYt(); // a Film takes over audio — stop the YouTube mirror
  hideOverlay();
  state.returnScreen = state.screen === 'detail' ? 'detail' : state.browseScreen;
  state.screen = 'player';
  app.classList.add('is-player');
  const content = app.querySelector('#content') as HTMLElement;
  content.innerHTML = '';
  player = new Player(content, {
    onBack: exitPlayer,
    send,
    onFatal: handleFatal,
    onSeekStart: () => showOverlay(t('overlay.seeking')),
  });
  player.load(pb);
}

let reencodeTried = false;
function handleFatal(details: string): void {
  if (!reencodeTried) {
    // First failure (often a copied stream MSE can't append): retry re-encoded.
    reencodeTried = true;
    player?.destroy();
    player = null;
    showOverlay(t('overlay.reencode'));
    send({ type: 'retryReencode' });
  } else {
    exitPlayer();
    openModal(`<div class="picker"><div class="state state--err"><div class="state__icon">&#x26A0;</div><div class="state__title">${t('play.failed')}</div><div class="state__sub">${esc(details)}</div></div></div>`);
  }
}
function exitPlayer(): void {
  player?.destroy(); player = null;
  app.classList.remove('is-player');
  state.screen = state.returnScreen;
  renderContent();
  send({ type: 'stopPlayback' }); // stop ffmpeg so it doesn't transcode on in the background
  send({ type: 'getContinue' }); // progress may have changed
}

// ---------- YouTube section ----------
function applySectionChrome(sec: Section): void {
  const search = app.querySelector('#search') as HTMLInputElement;
  app.querySelectorAll('.sectiontab').forEach((b) => b.classList.toggle('is-active', (b as HTMLElement).dataset.section === sec));
  (app.querySelector('#filmcontrols') as HTMLElement).hidden = sec === 'youtube';
  (app.querySelector('#ytnav') as HTMLElement).hidden = sec !== 'youtube';
  search.placeholder = sec === 'youtube' ? t('yt.search') : t('search.placeholder');
}
function switchSection(sec: Section): void {
  if (sec === state.section) return;
  // YouTube keeps playing in the mini bar across tabs; it only stops when a Film
  // actually starts playing (see enterPlayer) or the user closes the mini.
  state.section = sec;
  (app.querySelector('#search') as HTMLInputElement).value = '';
  applySectionChrome(sec);
  if (sec === 'youtube') enterYtHome();
  renderContent();
}
function goFilmHome(): void {
  if (state.section !== 'youtube') { state.query = ''; loadCatalog(); return; }
  switchSection('film');
  state.query = ''; loadCatalog();
}
function switchYtNav(tab: 'home' | 'history'): void {
  if (tab === 'home') { enterYtHome(); }
  else { state.yt.screen = 'history'; send({ type: 'ytGetHistory' }); }
  renderContent();
}
function enterYtHome(): void {
  state.yt.screen = 'home';
  if (state.yt.trending.length === 0) { state.yt.loading = true; state.yt.error = false; send({ type: 'ytGetTrending' }); }
  send({ type: 'ytGetHistory' });
}
function parseYtId(s: string): string | null {
  const m = s.match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/)([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  return null;
}
function runYtSearch(raw: string): void {
  const q = raw.trim();
  if (!q) { enterYtHome(); renderContent(); return; }
  const id = parseYtId(q);
  if (id) { openYtWatch(ytById.get(id) ?? { id, title: q, channel: '', duration: '' }); return; }
  state.yt.screen = 'results'; state.yt.query = q; state.yt.loading = true; state.yt.error = false;
  renderContent();
  send({ type: 'ytSearch', query: q });
}
function openYtWatch(v: YtVideo): void {
  if (state.yt.screen !== 'watch') state.yt.returnScreen = state.yt.screen;
  state.yt.current = v;
  state.yt.upNext = []; state.yt.upNextDone = false;
  state.yt.screen = 'watch';
  ytById.set(v.id, v);
  send({ type: 'ytAddHistory', video: v });
  send({ type: 'ytGetRelated', id: v.id });
  renderContent();
}

// FLIP: smoothly animate the player rect from where it was to where it lands
// (stage ⇆ mini) so minimize/expand looks like it shrinks/grows, not a fade.
function flipFrom(el: HTMLElement, first: DOMRect): void {
  const last = el.getBoundingClientRect();
  if (!first.width || !last.width) return;
  const dx = first.left - last.left, dy = first.top - last.top;
  const sx = first.width / last.width, sy = first.height / last.height;
  if (Math.abs(dx) < 2 && Math.abs(dy) < 2 && Math.abs(sx - 1) < 0.02 && Math.abs(sy - 1) < 0.02) return;
  // Unclip a few ancestors so the player isn't cut off while it flies.
  const clipped: { el: HTMLElement; ov: string }[] = [];
  for (let p = el.parentElement, i = 0; p && i < 3; p = p.parentElement, i++) {
    clipped.push({ el: p, ov: p.style.overflow });
    p.style.overflow = 'visible';
  }
  el.style.zIndex = '45';
  el.style.transformOrigin = 'top left';
  el.style.transition = 'none';
  el.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
  void el.offsetWidth; // reflow so the start transform sticks
  el.style.transition = 'transform 300ms cubic-bezier(0.22, 0.61, 0.36, 1)';
  el.style.transform = 'translate(0px, 0px) scale(1, 1)';
  const done = (): void => {
    el.style.transition = ''; el.style.transform = ''; el.style.transformOrigin = ''; el.style.zIndex = '';
    clipped.forEach((c) => { c.el.style.overflow = c.ov; });
    el.removeEventListener('transitionend', done);
  };
  el.addEventListener('transitionend', done);
  window.setTimeout(done, 420); // fallback if transitionend doesn't fire
}

function renderYt(content: HTMLElement): void {
  const yt = state.yt;
  updateYtNav();
  // (The live player was already parked in the mini bar by renderContent.)
  if (yt.screen === 'watch' && yt.current) {
    buildWatchDom(content, yt); // moves the player from the mini dock into the stage
    finishYtPlacement();        // grow from mini → stage
    return;
  }
  if (yt.screen === 'history') { content.innerHTML = ytHistoryView(yt); wireYtList(content); }
  else {
    const isResults = yt.screen === 'results';
    const title = isResults ? t('results', { q: yt.query }) : t('yt.trending');
    if (yt.loading) content.innerHTML = sectionHead(title) + ytSkeleton();
    else if (yt.error) { content.innerHTML = sectionHead(title) + ytErrorBox(); wireYtRetry(content); }
    else {
      const list = isResults ? yt.results : yt.trending;
      if (list.length === 0) content.innerHTML = sectionHead(title) + ytEmptyBox(isResults);
      else { content.innerHTML = sectionHead(title, list.length) + ytGrid(list); wireYtList(content); }
    }
  }
  finishYtPlacement();          // shrink from stage → mini (or stay docked)
}
function updateYtNav(): void {
  const nav = app.querySelector('#ytnav');
  if (!nav) return;
  const homeActive = state.yt.screen === 'home' || state.yt.screen === 'results';
  nav.querySelectorAll('.ytnav__btn').forEach((b) => {
    const tab = (b as HTMLElement).dataset.ytnav;
    b.classList.toggle('is-active', tab === 'home' ? homeActive : state.yt.screen === 'history');
  });
}
function ytThumb(id: string): string { return `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`; }
function ytGrid(list: YtVideo[]): string { return `<div class="ytgrid">${list.map((v, i) => ytCard(v, i)).join('')}</div>`; }
function ytCard(v: YtVideo, i = 0): string {
  return `
    <article class="ytcard" role="button" tabindex="0" data-ytid="${esc(v.id)}" style="animation-delay:${Math.min(i, 16) * 26}ms" title="${esc(v.title)}">
      <div class="ytcard__thumb" style="background:${fallbackBg(v.title)}">
        <img class="ytcard__img" loading="lazy" src="${ytThumb(v.id)}" alt="" />
        <span class="ytcard__play">&#x25B6;</span>
        ${v.duration ? `<span class="ytcard__dur">${esc(v.duration)}</span>` : ''}
      </div>
      <div class="ytcard__title">${esc(v.title)}</div>
      ${v.channel ? `<div class="ytcard__meta">${esc(v.channel)}</div>` : ''}
    </article>`;
}
function ytRow(v: YtVideo, i = 0): string {
  return `
    <button class="ytrow" data-ytid="${esc(v.id)}" style="animation-delay:${Math.min(i, 12) * 22}ms" title="${esc(v.title)}">
      <span class="ytrow__thumb" style="background:${fallbackBg(v.title)}">
        <img class="ytrow__img" loading="lazy" src="${ytThumb(v.id)}" alt="" />
        ${v.duration ? `<span class="ytrow__dur">${esc(v.duration)}</span>` : ''}
      </span>
      <span class="ytrow__body">
        <span class="ytrow__title">${esc(v.title)}</span>
        ${v.channel ? `<span class="ytrow__ch">${esc(v.channel)}</span>` : ''}
      </span>
    </button>`;
}
function ytQueueRow(v: YtVideo, idx: number, current: number): string {
  const now = idx === current;
  return `
    <button class="ytrow ytqrow ${now ? 'is-playing' : ''}" data-qi="${idx}" data-ytid="${esc(v.id)}" title="${esc(v.title)}">
      <span class="ytrow__thumb" style="background:${fallbackBg(v.title || v.id)}">
        <img class="ytrow__img" loading="lazy" src="${ytThumb(v.id)}" alt="" />
        ${now ? '<span class="ytqrow__now">&#x25B6;</span>' : ''}
      </span>
      <span class="ytrow__body">
        <span class="ytrow__title">${esc(v.title || '…')}</span>
        ${v.channel ? `<span class="ytrow__ch">${esc(v.channel)}</span>` : ''}
      </span>
    </button>`;
}
// The list shows the real player queue once it arrives; related videos stand in
// until then.
function listBodyHtml(yt: YtState): string {
  if (ytQueueItems.length) return ytQueueItems.map((v, i) => ytQueueRow(v, i, ytQueueCurrent)).join('');
  return !yt.upNextDone
    ? ytRowSkeleton()
    : yt.upNext.length
      ? yt.upNext.map((x, i) => ytRow(x, i)).join('')
      : `<div class="ytup__empty">${t('state.noResult')}</div>`;
}
// Highlight the row for the ACTUAL playing video (ytPlayingId), never the host's queue
// index (unreliable during Mix transitions).
function syncNowPlaying(fallback = -1): void {
  const i = ytPlayingId ? ytQueueItems.findIndex((x) => x.id === ytPlayingId) : -1;
  ytQueueCurrent = i >= 0 ? i : (fallback >= 0 ? fallback : ytQueueCurrent);
  if (state.section === 'youtube' && state.yt.screen === 'watch') refreshYtList();
}
// The Up Next shown below the now-playing row: the current song's related videos (our
// own scraper — reliable), refreshed per song. YouTube's getPlaylist is too flaky.
function refreshUpNext(vid: string, title: string): void {
  if (!vid) return;
  ytQueueItems = [{ id: vid, title, channel: ytNowPlaying?.channel || '', duration: '' }];
  ytQueueCurrent = 0;
  if (ytRelatedFor !== vid) { ytRelatedFor = vid; send({ type: 'ytGetRelated', id: vid }); }
  if (state.section === 'youtube' && state.yt.screen === 'watch') refreshYtList();
}
function refreshYtList(): void {
  const up = app.querySelector('#ytup') as HTMLElement | null;
  if (!up) return;
  up.innerHTML = listBodyHtml(state.yt);
  const content = app.querySelector('#content') as HTMLElement;
  wireYtList(content);
  const playing = up.querySelector('.is-playing');
  if (playing) playing.scrollIntoView({ block: 'nearest' });
}
function ytControlBar(): string {
  const skip = (id: string, glyph: string, n: string, title: string): string =>
    `<button class="ytpbtn ytpbtn--skip" id="${id}" title="${title}"><span>${glyph}</span><i>${n}</i></button>`;
  return `
    <div class="ytbar">
      <div class="ytbar__seekrow">
        <input type="range" class="ytbar__seek" id="ytseek" min="0" max="100" value="0" step="1" />
        <span class="ytbar__time" id="yttime">0:00 / 0:00</span>
      </div>
      <div class="ytbar__btnrow">
        <div class="ytbar__grp">
          <button class="ytpbtn" id="ytprev" title="${t('yt.prev')}">&#x23EE;</button>
          ${skip('ytback10', '&#x21BA;', '10', t('player.back10'))}
          <button class="ytpbtn ytpbtn--play" id="ytpp" title="${t('player.playPause')}">&#x25B6;</button>
          ${skip('ytfwd10', '&#x21BB;', '10', t('player.fwd10'))}
          <button class="ytpbtn" id="ytnext" title="${t('yt.next')}">&#x23ED;</button>
        </div>
        <div class="ytbar__grp">
          <span class="ytbar__qual" id="ytqual" hidden></span>
          <div class="volc" id="ytvolc">
            <div class="volc__pop">
              <div class="volc__track"><input type="range" class="volc__popvol" id="ytvolpop" min="0" max="100" value="100" /></div>
              <button class="volc__popmute" id="ytpopmute" title="${t('player.mute')}">&#x1F509;</button>
            </div>
            <button class="ytpbtn" id="ytmute" title="${t('player.mute')}">&#x1F509;</button>
            <input type="range" class="ytbar__vol volc__inline" id="ytvol" min="0" max="100" value="100" />
          </div>
        </div>
      </div>
    </div>`;
}
function buildWatchDom(content: HTMLElement, yt: YtState): void {
  const v = yt.current as YtVideo;
  ytSeeking = false;
  content.innerHTML = `
    <button class="backbtn" id="ytback">&#x2190; ${t('nav.back')}</button>
    <div class="ytstage" id="ytstage">
      <div class="ytmirror__status" id="ytstatus"><div class="spin"></div><span>${t('yt.mirrorStart')}</span></div>
    </div>
    ${ytControlBar()}
    <h1 class="ytwatch__title" id="ytwtitle">${esc(ytNowPlaying && ytPlayingId === v.id ? ytNowPlaying.title : v.title)}</h1>
    <div class="ytwatch__sub">
      ${v.channel ? `<span class="ytwatch__ch">${esc(v.channel)}</span>` : ''}
      <a class="ytwatch__ext" id="ytext">${t('yt.openExternal')} &#x2197;</a>
    </div>
    <div class="ytplaylist">
      <button class="ytplaylist__head" id="ytplhead" aria-expanded="${ytListOpen}">
        <span>&#x1F501; ${t('yt.upnext')}</span>
        <span class="ytplaylist__chev ${ytListOpen ? 'is-open' : ''}">&#x25BE;</span>
      </button>
      <div class="ytup" id="ytup" ${ytListOpen ? '' : 'hidden'}>${listBodyHtml(yt)}</div>
    </div>`;

  const stage = content.querySelector('#ytstage') as HTMLElement;
  const stream = ensureYtStream();
  stream.setInteractive(true);
  stage.appendChild(stream.root); // move the player from the mini dock into the stage
  showMini(false);
  // Expanding an already-playing video: it's live, so hide the "connecting" overlay.
  if (ytActive && ytPlayingId === v.id) (content.querySelector('#ytstatus') as HTMLElement).hidden = true;

  content.querySelector('#ytback')?.addEventListener('click', () => {
    state.yt.screen = state.yt.returnScreen;
    if (state.yt.screen === 'home' && state.yt.trending.length === 0) enterYtHome();
    renderContent();
  });
  content.querySelector('#ytext')?.addEventListener('click', () => openExternal(ytWatchUrl(ytPlayingId || v.id)));
  wireYtControls(content);
  wireYtList(content);
  if (v.id !== ytPlayingId) startPlayback(v);
}
function wireYtControls(content: HTMLElement): void {
  const ctl = (cmd: string, arg?: number): void => send({ type: 'ytControl', cmd, arg });
  content.querySelector('#ytpp')?.addEventListener('click', () => ctl(ytLastPaused ? 'play' : 'pause'));
  content.querySelector('#ytprev')?.addEventListener('click', () => ctl('prev'));
  content.querySelector('#ytnext')?.addEventListener('click', () => ctl('next'));
  content.querySelector('#ytback10')?.addEventListener('click', () => ctl('rel', -10));
  content.querySelector('#ytfwd10')?.addEventListener('click', () => ctl('rel', 10));
  const ytVolc = content.querySelector('#ytvolc') as HTMLElement | null;
  const ytInlineVol = content.querySelector('#ytvol') as HTMLInputElement | null;
  const ytPopVol = content.querySelector('#ytvolpop') as HTMLInputElement | null;
  // Narrow panel hides the inline slider → the speaker opens a vertical pop-up
  // instead of muting; wide keeps the one-click mute.
  content.querySelector('#ytmute')?.addEventListener('click', (e) => {
    if (ytInlineVol && getComputedStyle(ytInlineVol).display === 'none') {
      e.stopPropagation();
      ytVolc?.classList.toggle('open');
    } else {
      ctl('mute');
    }
  });
  ytPopVol?.addEventListener('input', () => { ctl('vol', Number(ytPopVol.value)); if (ytInlineVol) ytInlineVol.value = ytPopVol.value; });
  content.querySelector('#ytpopmute')?.addEventListener('click', (e) => { e.stopPropagation(); ctl('mute'); });
  const seek = content.querySelector('#ytseek') as HTMLInputElement;
  seek?.addEventListener('input', () => {
    ytSeeking = true;
    const time = content.querySelector('#yttime'); const d = Number(seek.max);
    if (time) time.textContent = `${fmtTime(Number(seek.value))} / ${fmtTime(d)}`;
  });
  seek?.addEventListener('change', () => { ctl('seek', Number(seek.value)); ytSeeking = false; });
  const vol = content.querySelector('#ytvol') as HTMLInputElement;
  vol?.addEventListener('input', () => { ctl('vol', Number(vol.value)); if (ytPopVol) ytPopVol.value = vol.value; });
  content.querySelector('#ytplhead')?.addEventListener('click', () => {
    ytListOpen = !ytListOpen;
    const list = content.querySelector('#ytup') as HTMLElement;
    const chev = content.querySelector('.ytplaylist__chev') as HTMLElement;
    const head = content.querySelector('#ytplhead') as HTMLElement;
    if (list) list.hidden = !ytListOpen;
    chev?.classList.toggle('is-open', ytListOpen);
    head?.setAttribute('aria-expanded', String(ytListOpen));
  });
}
function fmtTime(sec: number): string {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return (h > 0 ? `${h}:` : '') + `${mm}:${String(s).padStart(2, '0')}`;
}
function highlightCurrent(): void {
  if (ytQueueItems.length) return; // the real queue drives its own highlight
  app.querySelectorAll('.ytup .ytrow').forEach((el) =>
    el.classList.toggle('is-playing', (el as HTMLElement).dataset.ytid === ytPlayingId));
}
function ytQualityLabel(q?: string): string {
  switch (q) {
    case 'highres': return '4K';
    case 'hd2160': return '2160p';
    case 'hd1440': return '1440p';
    case 'hd1080': return '1080p';
    case 'hd720': return '720p';
    case 'large': return '480p';
    case 'medium': return '360p';
    case 'small': return '240p';
    case 'tiny': return '144p';
    default: return ''; // auto/unknown/empty → no badge
  }
}
function updatePlayerUI(s: { t: number; d: number; paused: boolean; vol: number; muted: boolean; vid: string; title: string; q?: string }): void {
  if (!ytActive) return;
  ytLastPaused = s.paused;
  // Control-bar DOM only exists on the full watch screen.
  const seek = app.querySelector('#ytseek') as HTMLInputElement | null;
  if (seek) {
    if (!ytSeeking && s.d > 0) {
      seek.max = String(Math.max(1, Math.floor(s.d)));
      seek.value = String(Math.floor(s.t));
      seek.style.setProperty('--pct', `${Math.min(100, (s.t / s.d) * 100)}%`);
    }
    const time = app.querySelector('#yttime'); if (time) time.textContent = `${fmtTime(s.t)} / ${fmtTime(s.d)}`;
    const pp = app.querySelector('#ytpp'); if (pp) pp.innerHTML = s.paused ? '&#x25B6;' : '&#x23F8;';
    const vol = app.querySelector('#ytvol') as HTMLInputElement | null;
    const volpop = app.querySelector('#ytvolpop') as HTMLInputElement | null;
    const shown = String(s.muted ? 0 : Math.round(s.vol));
    if (vol && document.activeElement !== vol) vol.value = shown;
    if (volpop && document.activeElement !== volpop) volpop.value = shown;
    const muteIcon = (s.muted || s.vol === 0) ? '&#x1F507;' : '&#x1F509;';
    const mute = app.querySelector('#ytmute'); if (mute) mute.innerHTML = muteIcon;
    const popmute = app.querySelector('#ytpopmute'); if (popmute) popmute.innerHTML = muteIcon;
    const qual = app.querySelector('#ytqual') as HTMLElement | null;
    if (qual) { const ql = ytQualityLabel(s.q); qual.textContent = ql; qual.hidden = !ql; }
  }
  // Mix auto-advanced to a new video → update title, history, highlight, mini.
  if (s.vid && s.vid !== ytPlayingId) {
    ytPlayingId = s.vid;
    ytNowPlaying = { id: s.vid, title: s.title || ytNowPlaying?.title || '', channel: '', duration: '' };
    state.yt.current = ytNowPlaying; // so related fetched for this id is accepted
    const h = app.querySelector('#ytwtitle'); if (h && s.title) h.textContent = s.title;
    if (s.title) send({ type: 'ytAddHistory', video: ytNowPlaying });
    // Still inside the current list → just move the highlight (keep the list). Only when
    // the song has left the list (the list is exhausted → YouTube autoplayed the next
    // one outside it) do we rebuild the Up Next from that new song (it becomes #1).
    if (ytQueueItems.some((x) => x.id === s.vid)) syncNowPlaying();
    else refreshUpNext(s.vid, s.title || ytNowPlaying?.title || '');
  }
  if (ytMiniEl && !ytMiniEl.hidden) updateMiniTitle();
}
function updateMirrorStatus(stateName: string, message?: string): void {
  const el = app.querySelector('#ytstatus') as HTMLElement | null;
  if (!el) return;
  if (stateName === 'live') { el.hidden = true; return; }
  el.hidden = false;
  const msg = stateName === 'nobrowser' ? t('yt.mirrorNoBrowser')
    : stateName === 'blocked' ? (message || t('yt.errGeneric'))
    : stateName === 'error' ? `${t('yt.mirrorError')}${message ? ` (${message})` : ''}`
    : t('yt.mirrorStart');
  const spin = stateName === 'starting';
  el.innerHTML = `${spin ? '<div class="spin"></div>' : '<div class="state__icon">&#x26A0;</div>'}<span>${esc(msg)}</span>${stateName !== 'starting' && state.yt.current ? `<button class="btn" id="ytstatusext">${t('yt.openExternal')} &#x2197;</button>` : ''}`;
  el.querySelector('#ytstatusext')?.addEventListener('click', () => { if (state.yt.current) openExternal(ytWatchUrl(state.yt.current.id)); });
}
function ytHistoryView(yt: YtState): string {
  const head = `<div class="ythist__head"><h2 class="section__title">${t('yt.history.title')}</h2>${yt.history.length ? `<button class="ythist__clear" id="ytclear">${t('yt.history.clear')}</button>` : ''}</div>`;
  if (yt.history.length === 0) {
    return head + `<div class="state"><div class="state__icon">&#x1F550;</div><div class="state__title">${t('yt.history.empty')}</div></div>`;
  }
  return head + ytGrid(yt.history);
}
function wireYtList(root: HTMLElement): void {
  root.querySelectorAll('.ytcard, .ytrow').forEach((el) => {
    const act = (): void => {
      // Every Up Next / card row plays that video fresh (the list is related-driven now,
      // so there's no Mix index to jump to).
      const id = (el as HTMLElement).dataset.ytid as string;
      if (id) openYtWatch(ytById.get(id) ?? { id, title: (el as HTMLElement).title, channel: '', duration: '' });
    };
    el.addEventListener('click', act);
    el.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); act(); } });
  });
  root.querySelector('#ytclear')?.addEventListener('click', () => { send({ type: 'ytClearHistory' }); showToast(t('yt.history.cleared')); });
  imgFallback(root);
}
function ytErrorBox(): string {
  return `<div class="state state--err"><div class="state__icon">&#x26A0;</div><div class="state__title">${t('yt.failed')}</div><button class="btn" id="ytretry">${t('state.retry')}</button></div>`;
}
function wireYtRetry(root: HTMLElement): void {
  root.querySelector('#ytretry')?.addEventListener('click', () => {
    if (state.yt.screen === 'results') runYtSearch(state.yt.query);
    else { state.yt.loading = true; state.yt.error = false; renderContent(); send({ type: 'ytGetTrending' }); }
  });
}
function ytEmptyBox(isResults: boolean): string {
  const sub = isResults ? t('yt.emptySub') : t('yt.homeHint');
  const link = isResults && state.yt.query
    ? `<a class="btn" style="text-decoration:none" href="https://www.youtube.com/results?search_query=${encodeURIComponent(state.yt.query)}" target="_blank" rel="noreferrer">${t('yt.openExternal')} &#x2197;</a>`
    : '';
  return `<div class="state"><div class="state__icon">&#x1F4FA;</div><div class="state__title">${t('yt.empty')}</div><div class="state__sub">${sub}</div>${link}</div>`;
}
function ytSkeleton(): string {
  return `<div class="ytgrid">${Array.from({ length: 8 }).map(() => `<div class="ytcard ytcard--skel"><div class="ytcard__thumb shimmer"></div><div class="skelline shimmer"></div><div class="skelline shimmer" style="width:45%"></div></div>`).join('')}</div>`;
}
function ytRowSkeleton(): string {
  return Array.from({ length: 4 }).map(() => `<div class="ytrow ytrow--skel"><span class="ytrow__thumb shimmer"></span><span class="ytrow__body"><span class="skelline shimmer" style="width:85%"></span><span class="skelline shimmer" style="width:40%"></span></span></div>`).join('');
}

// ---------- modal / overlay ----------
function openModal(html: string): void {
  const m = app.querySelector('#modal') as HTMLElement;
  m.innerHTML = `<div class="modal__panel">${html}</div>`;
  m.removeAttribute('hidden');
}
function closeModal(): void { (app.querySelector('#modal') as HTMLElement).setAttribute('hidden', ''); }
let prepTimer: number | undefined;
let prepStart = 0;
let prepEncoded = 0;
let prepSpeed = '';
let prepPercent = -1;

function showOverlay(text: string): void {
  const o = app.querySelector('#overlay') as HTMLElement;
  prepStart = Date.now(); prepEncoded = 0; prepSpeed = ''; prepPercent = -1;
  (app.querySelector('#overlaytext') as HTMLElement).textContent = text;
  setProgress(-1);
  updateOverlaySub();
  o.removeAttribute('hidden');
  window.clearInterval(prepTimer);
  prepTimer = window.setInterval(updateOverlaySub, 1000);
}
function hideOverlay(): void {
  window.clearInterval(prepTimer);
  (app.querySelector('#overlay') as HTMLElement).setAttribute('hidden', '');
}

// ---------- toast + prefs ----------
let toastTimer: number | undefined;
function showToast(msg: string): void {
  const el = app.querySelector('#toast') as HTMLElement;
  el.textContent = msg;
  el.removeAttribute('hidden');
  void el.offsetWidth; // reflow so the transition replays
  el.classList.add('is-on');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { el.classList.remove('is-on'); el.setAttribute('hidden', ''); }, 3200);
}
function applySubSize(): void {
  app.style.setProperty('--sub-scale', String(SUB_SCALE[state.subSize]));
}
function persistPrefs(): void {
  vscode.setState({ subSize: state.subSize, lang: state.lang });
}

// ---------- settings screen ----------
function openSettings(): void {
  state.screen = 'settings';
  renderContent();
  send({ type: 'getAddons' });
}

const SIZE_KEY: Record<SubSize, string> = { kecil: 'set.small', sedang: 'set.medium', besar: 'set.large' };
function renderSettings(): string {
  const addonRows = state.addons.length === 0
    ? `<div class="set__empty">${t('set.addonEmpty')}</div>`
    : state.addons.map((a) => `
      <div class="addonitem">
        <div class="addonitem__info">
          <div class="addonitem__name">${esc(a.name)}</div>
          <div class="addonitem__meta">${(a.resources ?? []).map((r) => `<span class="rtag">${esc(r)}</span>`).join('')}</div>
          <div class="addonitem__url">${esc(a.url)}</div>
        </div>
        <button class="addonitem__rm" data-url="${esc(a.url)}" title="${t('set.removeAddon')}">&#x2715;</button>
      </div>`).join('');

  const sizeSeg = (['kecil', 'sedang', 'besar'] as SubSize[]).map((s) =>
    `<button class="segment__btn ${state.subSize === s ? 'is-active' : ''}" data-size="${s}">${t(SIZE_KEY[s])}</button>`).join('');
  const langSeg = LANGS.map((l) =>
    `<button class="segment__btn ${state.lang === l ? 'is-active' : ''}" data-lang="${l}">${LANG_LABEL[l]}</button>`).join('');

  return `
    <button class="backbtn" id="back">&#x2190; ${t('nav.back')}</button>
    <h2 class="section__title">${t('set.language')}</h2>
    <div class="segment" id="langseg">${langSeg}</div>

    <h2 class="section__title" style="margin-top:6px">${t('set.addons')}</h2>
    <div class="addonadd">
      <input id="addonurl" class="set__input" type="text" placeholder="${t('set.addonPlaceholder')}" autocomplete="off" />
      <button class="btn" id="addonadd">${t('set.add')}</button>
    </div>
    <div class="addonlist">${addonRows}</div>

    <h2 class="section__title" style="margin-top:6px">${t('set.subSize')}</h2>
    <div class="segment" id="subsize">${sizeSeg}</div>

    <h2 class="section__title" style="margin-top:6px">${t('set.server')}</h2>
    <div class="set__actions">
      <button class="btn btn--ghost" id="clearcache">${t('set.clearCache')}</button>
      <button class="btn btn--ghost" id="stopserver">${t('set.stopServer')}</button>
    </div>
    <div class="set__note">${t('set.statusLabel')}: <span id="srvstate">${esc(serverLabel(state.server))}</span></div>

    <footer class="phasenote">${t('set.disclaimer')}</footer>`;
}

function wireSettings(root: HTMLElement): void {
  root.querySelector('#back')?.addEventListener('click', back);
  const input = root.querySelector('#addonurl') as HTMLInputElement;
  const submit = (): void => {
    const u = input.value.trim();
    if (!u) return;
    send({ type: 'addAddonUrl', url: u });
    input.value = '';
    showToast(t('toast.checkingAddon'));
  };
  root.querySelector('#addonadd')?.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') submit(); });
  root.querySelectorAll('.addonitem__rm').forEach((btn) =>
    btn.addEventListener('click', () => send({ type: 'removeAddon', url: (btn as HTMLElement).dataset.url as string })));
  root.querySelector('#langseg')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.segment__btn') as HTMLElement | null;
    if (b && b.dataset.lang && b.dataset.lang !== state.lang) changeLang(b.dataset.lang as Lang);
  });
  root.querySelector('#subsize')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('.segment__btn') as HTMLElement | null;
    if (!b) return;
    state.subSize = b.dataset.size as SubSize;
    applySubSize();
    persistPrefs();
    root.querySelectorAll('#subsize .segment__btn').forEach((x) => x.classList.toggle('is-active', (x as HTMLElement).dataset.size === state.subSize));
    showToast(t('toast.subSize', { s: t(SIZE_KEY[state.subSize]) }));
  });
  root.querySelector('#clearcache')?.addEventListener('click', () => send({ type: 'serverAction', action: 'clearCache' }));
  root.querySelector('#stopserver')?.addEventListener('click', () => send({ type: 'serverAction', action: 'stop' }));
}

function changeLang(lang: Lang): void {
  state.lang = lang;
  setLang(lang);
  persistPrefs();
  send({ type: 'setLang', lang }); // host translates its own messages too
  mountShell();           // rebuild chrome in the new language
  openSettings();         // re-render settings (stay on this screen)
  showToast(t('toast.langChanged', { lang: LANG_LABEL[lang] }));
}
function setProgress(percent: number): void {
  const prog = app.querySelector('#prog') as HTMLElement | null;
  const bar = app.querySelector('#progbar') as HTMLElement | null;
  if (!prog || !bar) return;
  if (percent < 0) {
    prog.classList.add('prog--indet');
    bar.style.width = '';
  } else {
    prog.classList.remove('prog--indet');
    bar.style.width = `${Math.max(2, Math.min(100, percent))}%`;
  }
}
function updateOverlaySub(): void {
  const sub = app.querySelector('#overlaysub') as HTMLElement | null;
  if (!sub) return;
  const el = Math.max(0, Math.floor((Date.now() - prepStart) / 1000));
  const parts: string[] = [];
  if (prepPercent >= 0) parts.push(`${prepPercent}%`);
  parts.push(`${el}s`);
  if (prepEncoded > 0) parts.push(t('overlay.videoReady', { s: prepEncoded }));
  if (prepSpeed) parts.push(prepSpeed);
  sub.textContent = parts.join(' · ');
}
function handlePrep(phase: string, encoded?: number, speed?: string, percent?: number): void {
  const el = app.querySelector('#overlaytext') as HTMLElement | null;
  if (el) el.textContent = t(`prep.${phase}`);
  if (typeof encoded === 'number') prepEncoded = encoded;
  if (speed) prepSpeed = speed;
  if (typeof percent === 'number') { prepPercent = percent; setProgress(percent); }
  else if (phase !== 'transcode') setProgress(-1);
  updateOverlaySub();
}

// ---------- states ----------
function skeletonGrid(): string {
  return `<div class="grid">${Array.from({ length: 9 }).map(() => `<div class="card card--skel"><div class="card__poster shimmer"></div><div class="skelline shimmer"></div></div>`).join('')}</div>`;
}
function detailSkeleton(): string {
  return `<div class="hero"><div class="hero__body"><div class="hero__poster shimmer"></div><div class="hero__info"><div class="skelline shimmer" style="width:70%;height:18px"></div><div class="skelline shimmer" style="width:40%"></div></div></div></div><div class="skelline shimmer" style="width:90%"></div><div class="skelline shimmer" style="width:80%"></div>`;
}
function emptyBox(): string {
  return `<div class="state"><div class="state__icon">&#x1F37F;</div><div class="state__title">${t('state.noResult')}</div><div class="state__sub">${t('state.noResultSub')}</div></div>`;
}
function errorBox(msg: string): string {
  return `<div class="state state--err"><div class="state__icon">&#x26A0;</div><div class="state__title">${t('state.failLoad')}</div><div class="state__sub">${esc(msg)}</div><button class="btn" id="retry">${t('state.retry')}</button></div>`;
}
function wireErrorRetry(root: HTMLElement): void {
  root.querySelector('#retry')?.addEventListener('click', () => { if (state.browseScreen === 'search') runSearch(state.query); else loadCatalog(); });
}

// ---------- inbound ----------
window.addEventListener('message', (ev: MessageEvent<HostMessage>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'serverStatus': state.server = msg.state; setServerDot(msg.state); break;
    case 'catalog':
      // Store the catalog even when we're not on the grid right now (e.g. a view-move
      // resume jumped straight into the player) so Back shows it instead of skeletons.
      if (msg.catalogType === state.catalogType && msg.catalogId === state.catalogId) {
        state.items = msg.items; state.loading = false;
        if (state.screen === 'grid') renderContent();
      }
      break;
    case 'searchResults':
      if (state.screen === 'search') { state.items = msg.items; state.loading = false; renderContent(); }
      break;
    case 'detail':
      state.detail = msg.meta; state.detailLoading = false;
      if (state.screen === 'detail') renderContent();
      break;
    case 'streams':
      if (state.playCtx && msg.id === state.playCtx.id) showStreams(msg.items, { metaType: msg.metaType, id: msg.id, title: msg.title, poster: msg.poster });
      break;
    case 'playback':
      if (state.screen === 'player' && player) { hideOverlay(); player.load(msg.playback); }
      else enterPlayer(msg.playback);
      break;
    case 'subtitleText': player?.setSubtitleText(msg.trackId, msg.vtt); break;
    case 'prepProgress': handlePrep(msg.phase, msg.encoded, msg.speed, msg.percent); break;
    case 'addons': state.addons = msg.items; if (state.screen === 'settings') renderContent(); break;
    case 'addonResult': showToast(msg.ok ? `✓ ${msg.message}` : `✕ ${msg.message}`); break;
    case 'continue': state.continue = msg.items; if (state.section === 'film' && state.screen === 'grid') renderContent(); break;
    case 'ytTrending':
      state.yt.trending = msg.items; indexYt(msg.items); state.yt.loading = false; state.yt.error = false;
      if (state.section === 'youtube' && state.yt.screen === 'home') renderContent();
      break;
    case 'ytResults':
      if (msg.query === state.yt.query) {
        state.yt.results = msg.items; indexYt(msg.items); state.yt.loading = false; state.yt.error = false;
        if (state.section === 'youtube' && state.yt.screen === 'results') renderContent();
      }
      break;
    case 'ytRelated':
      indexYt(msg.items);
      if (ytPlayingId && msg.id === ytPlayingId) {
        // Related for the NOW-PLAYING song → this is the Up Next (current on top, highlighted).
        const cur = ytNowPlaying ?? { id: ytPlayingId, title: '', channel: '', duration: '' };
        ytQueueItems = [cur, ...msg.items.filter((x) => x.id !== ytPlayingId)];
        ytQueueCurrent = 0;
        if (state.section === 'youtube' && state.yt.screen === 'watch') refreshYtList();
      } else if (state.yt.current && msg.id === state.yt.current.id) {
        state.yt.upNext = msg.items; state.yt.upNextDone = true;
        if (state.section === 'youtube' && state.yt.screen === 'watch') renderContent();
      }
      break;
    case 'ytHistory':
      state.yt.history = msg.items; indexYt(msg.items);
      if (state.section === 'youtube' && state.yt.screen === 'history') renderContent();
      break;
    case 'ytFrame':
      ytStream?.frame(msg.data, msg.w, msg.h, msg.seq);
      break;
    case 'ytMirror':
      updateMirrorStatus(msg.state, msg.message);
      break;
    case 'ytAccount': {
      ytAccountName = msg.name;
      const b = app.querySelector('#ytsignin') as HTMLElement | null;
      if (b) b.innerHTML = ytSignInLabel();
      break;
    }
    case 'ytPlayerState':
      updatePlayerUI(msg);
      break;
    case 'ytQueue':
      if (msg.items.length) indexYt(msg.items);
      // The Mix list IS the Up Next and persists as the song advances through it. Ignore
      // a stale emit that doesn't include the now-playing video, so it never clobbers the
      // list mid-transition (the list is only rebuilt once it's actually exhausted).
      if (!ytPlayingId || msg.items.some((x) => x.id === ytPlayingId)) {
        ytQueueItems = msg.items;
        syncNowPlaying(msg.current);
      }
      break;
    case 'ytResume':
      restoreYtWatch({ id: msg.id, title: msg.title, channel: '', duration: '' });
      break;
    case 'handoff':
      handleHandoff(msg);
      break;
    case 'toast': showToast(msg.message); break;
    case 'streamError': hideOverlay(); closeModal(); if (player) player.streamError(msg.message); else openModal(`<div class="picker"><div class="state state--err"><div class="state__icon">&#x26A0;</div><div class="state__title">${t('play.failed')}</div><div class="state__sub">${esc(msg.message)}</div></div></div>`); break;
    case 'error':
      if (msg.scope === 'youtube') {
        // Search/trending show an error box; a failed "up next" just leaves the list empty.
        if (state.yt.screen === 'watch') { state.yt.upNextDone = true; }
        else { state.yt.loading = false; state.yt.error = true; }
        if (state.section === 'youtube') renderContent();
      }
      else if (msg.scope === 'detail') { state.detailLoading = false; if (state.screen === 'detail') renderContent(); }
      else if (msg.scope === 'streams') { hideOverlay(); closeModal(); }
      else if (msg.scope === 'subtitle') { player?.subtitleFailed(); }
      else if (state.section === 'film' && state.screen !== 'player') { state.loading = false; state.error = msg.message; renderContent(); }
      break;
    case 'reload':
      (app.querySelector('#search') as HTMLInputElement).value = '';
      if (state.section === 'youtube') { enterYtHome(); renderContent(); break; }
      state.query = '';
      if (player) exitPlayer();
      loadCatalog();
      break;
  }
});

// ---------- boot ----------
const saved = vscode.getState() as { subSize?: SubSize; lang?: Lang } | undefined;
if (saved?.subSize) state.subSize = saved.subSize;
if (saved?.lang) { state.lang = saved.lang; setLang(saved.lang); }
mountShell();
applySubSize();
// Tell the host when this webview is actually on-screen. While hidden (window
// minimized, view collapsed) the host pauses the YouTube mirror so no backlog of
// stale frames/positions piles up and then races when we come back.
document.addEventListener('visibilitychange', () => {
  if (ytActive) send({ type: 'ytVisible', visible: document.visibilityState === 'visible' });
});
// Close any open volume pop-up when clicking elsewhere.
document.addEventListener('click', (e) => {
  document.querySelectorAll('.volc.open').forEach((el) => { if (!el.contains(e.target as Node)) el.classList.remove('open'); });
});
send({ type: 'ready' });
send({ type: 'setLang', lang: state.lang });
loadCatalog();
