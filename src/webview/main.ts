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
let ytWatchId = '';
function leaveYtWatch(): void {
  if (!ytStream && !ytWatchId) return;
  ytStream?.destroy(); ytStream = null;
  ytWatchId = '';
  send({ type: 'ytStop' });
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
        <img class="brand__logo" src="${LOGO}" alt="" ${LOGO ? '' : 'hidden'} />
        <span class="brand__name">MinFlix</span>
        <span class="brand__dot" id="serverdot" title="${t('srv.status')}"></span>
      </button>
      <div class="topbar__actions">
        <button class="iconbtn" id="settings" title="${t('top.settings')}">&#x2699;</button>
        <button class="iconbtn" id="popout" title="${t('top.popout')}">&#x2197;</button>
      </div>
    </header>
    <nav class="sectiontabs" id="sectiontabs">
      <button class="sectiontab ${state.section === 'film' ? 'is-active' : ''}" data-section="film"><span class="sectiontab__ic">&#x1F3AC;</span>${t('sec.film')}</button>
      <button class="sectiontab ${state.section === 'youtube' ? 'is-active' : ''}" data-section="youtube"><span class="sectiontab__ic sectiontab__ic--yt">&#x25B6;</span>${t('sec.youtube')}</button>
    </nav>
    <div class="searchbar">
      <span class="searchbar__icon">&#x1F50D;</span>
      <input id="search" type="search" placeholder="${state.section === 'youtube' ? t('yt.search') : t('search.placeholder')}" autocomplete="off" />
    </div>
    <div class="controls" id="filmcontrols" ${state.section === 'youtube' ? 'hidden' : ''}>
      <div class="segment" id="segment">${seg('movie')}${seg('series')}</div>
      <select class="select" id="catalog">
        ${CATALOG_IDS.map((id) => `<option value="${id}" ${state.catalogId === id ? 'selected' : ''}>${esc(catalogLabel(id))}</option>`).join('')}
      </select>
    </div>
    <div class="ytnav" id="ytnav" ${state.section === 'youtube' ? '' : 'hidden'}>
      <button class="ytnav__btn" data-ytnav="home">&#x1F3E0; ${t('yt.nav.home')}</button>
      <button class="ytnav__btn" data-ytnav="history">&#x1F550; ${t('yt.nav.history')}</button>
    </div>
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
  app.querySelector('#settings')?.addEventListener('click', openSettings);

  app.querySelector('#sectiontabs')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.sectiontab') as HTMLElement | null;
    if (btn) switchSection(btn.dataset.section as Section);
  });
  app.querySelector('#ytnav')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest('.ytnav__btn') as HTMLElement | null;
    if (btn) switchYtNav(btn.dataset.ytnav as 'home' | 'history');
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
  // Settings is global (addons, language, server) — reachable from either section.
  if (state.screen === 'settings') { app.classList.remove('is-player'); content.innerHTML = renderSettings(); wireSettings(content); return; }
  if (state.section === 'youtube') { app.classList.remove('is-player'); renderYt(content); return; }
  app.classList.toggle('is-player', state.screen === 'player');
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
  send({ type: 'getContinue' }); // progress may have changed
}

// ---------- YouTube section ----------
function switchSection(sec: Section): void {
  if (sec === state.section) return;
  if (sec !== 'youtube') leaveYtWatch(); // stop the mirror when leaving YouTube
  state.section = sec;
  const search = app.querySelector('#search') as HTMLInputElement;
  search.value = '';
  app.querySelectorAll('.sectiontab').forEach((b) => b.classList.toggle('is-active', (b as HTMLElement).dataset.section === sec));
  (app.querySelector('#filmcontrols') as HTMLElement).hidden = sec === 'youtube';
  (app.querySelector('#ytnav') as HTMLElement).hidden = sec !== 'youtube';
  search.placeholder = sec === 'youtube' ? t('yt.search') : t('search.placeholder');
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

function renderYt(content: HTMLElement): void {
  const yt = state.yt;
  updateYtNav();
  if (yt.screen === 'watch' && yt.current) { mountYtWatch(content, yt); return; }
  if (ytStream || ytWatchId) leaveYtWatch(); // left the watch screen
  if (yt.screen === 'history') { content.innerHTML = ytHistoryView(yt); wireYtList(content); return; }
  const isResults = yt.screen === 'results';
  const title = isResults ? t('results', { q: yt.query }) : t('yt.trending');
  if (yt.loading) { content.innerHTML = sectionHead(title) + ytSkeleton(); return; }
  if (yt.error) { content.innerHTML = sectionHead(title) + ytErrorBox(); wireYtRetry(content); return; }
  const list = isResults ? yt.results : yt.trending;
  if (list.length === 0) {
    content.innerHTML = sectionHead(title) + ytEmptyBox(isResults);
    return;
  }
  content.innerHTML = sectionHead(title, list.length) + ytGrid(list);
  wireYtList(content);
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
function upNextHtml(yt: YtState): string {
  return !yt.upNextDone
    ? ytRowSkeleton()
    : yt.upNext.length
      ? yt.upNext.map((x, i) => ytRow(x, i)).join('')
      : `<div class="ytup__empty">${t('state.noResult')}</div>`;
}
function mountYtWatch(content: HTMLElement, yt: YtState): void {
  const v = yt.current as YtVideo;
  // Same video already mounted → only refresh the up-next list; keep the canvas.
  if (ytWatchId === v.id && content.querySelector('.ytstage')) {
    const up = content.querySelector('#ytup');
    if (up) { up.innerHTML = upNextHtml(yt); wireYtList(content); }
    return;
  }
  leaveYtWatch();
  content.innerHTML = `
    <button class="backbtn" id="ytback">&#x2190; ${t('nav.back')}</button>
    <div class="ytstage" id="ytstage">
      <div class="ytmirror__status" id="ytstatus"><div class="spin"></div><span>${t('yt.mirrorStart')}</span></div>
    </div>
    <h1 class="ytwatch__title">${esc(v.title)}</h1>
    ${v.channel ? `<div class="ytwatch__sub"><span class="ytwatch__ch">${esc(v.channel)}</span></div>` : ''}
    <div class="ytwatch__note">&#x2139;&#xFE0F; ${t('yt.mirrorNote')} <a class="ytwatch__ext" id="ytext">${t('yt.openExternal')} &#x2197;</a></div>
    <h2 class="section__title">${t('yt.upnext')}</h2>
    <div class="ytup" id="ytup">${upNextHtml(yt)}</div>`;

  const stage = content.querySelector('#ytstage') as HTMLElement;
  ytStream = new YtStream(stage, (evt) => send({ type: 'ytInput', input: evt }));
  ytWatchId = v.id;

  content.querySelector('#ytback')?.addEventListener('click', () => {
    state.yt.screen = state.yt.returnScreen;
    if (state.yt.screen === 'home' && state.yt.trending.length === 0) enterYtHome();
    renderContent();
  });
  content.querySelector('#ytext')?.addEventListener('click', () => openExternal(ytWatchUrl(v.id)));
  wireYtList(content);
  send({ type: 'ytPlay', id: v.id });
}
function updateMirrorStatus(stateName: string, message?: string): void {
  const el = app.querySelector('#ytstatus') as HTMLElement | null;
  if (!el) return;
  if (stateName === 'live') { el.hidden = true; return; }
  el.hidden = false;
  const msg = stateName === 'nobrowser' ? t('yt.mirrorNoBrowser')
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
    const open = (): void => {
      const id = (el as HTMLElement).dataset.ytid as string;
      openYtWatch(ytById.get(id) ?? { id, title: (el as HTMLElement).title, channel: '', duration: '' });
    };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter' || (e as KeyboardEvent).key === ' ') { e.preventDefault(); open(); } });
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
      if (msg.catalogType === state.catalogType && msg.catalogId === state.catalogId && state.screen === 'grid') {
        state.items = msg.items; state.loading = false; renderContent();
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
      if (state.yt.current && msg.id === state.yt.current.id) {
        state.yt.upNext = msg.items; state.yt.upNextDone = true; indexYt(msg.items);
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
send({ type: 'ready' });
send({ type: 'setLang', lang: state.lang });
loadCatalog();
