import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ServerManager } from '../host/serverManager';
import { StremioService } from '../host/stremioService';
import { AddonStore } from '../host/addonStore';
import { ProgressStore } from '../host/progressStore';
import { Transcoder } from '../host/transcoder';
import { YtHistoryStore } from '../host/ytHistoryStore';
import { YtMirror } from '../host/ytMirror';
import { PlaybackLock } from '../host/playbackLock';
import { searchYouTube, trendingYouTube, relatedYouTube, setYtLog } from '../host/youtube';
import { getText } from '../host/http';
import { t, setLang } from '../common/i18n';
import type { HostMessage, ClientMessage, StreamOption, SubtitleOption, Playback } from '../common/types';

// Video containers offered in the local-file picker (ffmpeg reads all of these).
const LOCAL_VIDEO_EXTS = ['mp4', 'mkv', 'avi', 'mov', 'webm', 'm4v', 'ts', 'flv', 'wmv', 'mpg', 'mpeg', '3gp', 'ogv'];

// Reliable public-domain test asset (verified playable in-browser).
const TEST_STREAM = 'https://media.w3.org/2010/05/sintel/trailer.mp4';

/** Human reason for a YouTube IFrame player error code (100/101/150/2/5). */
function ytErrMessage(code: number): string {
  switch (code) {
    case 100: return t('yt.errRemoved');
    case 101:
    case 150: return t('yt.errEmbed');
    case 2: return t('yt.errParam');
    case 5: return t('yt.errHtml5');
    default: return t('yt.errGeneric');
  }
}

export class CineDockViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'minflix.view';

  private view?: vscode.WebviewView;
  private panel?: vscode.WebviewPanel;
  private readonly ytChannel = vscode.window.createOutputChannel('MinFlix YouTube');
  private ytMirror?: YtMirror;
  private lastResolve?: { stream: StreamOption; metaType: string; id: string; title: string; poster?: string; forceReencode: boolean; runtime?: number };
  private readonly lock: PlaybackLock;
  private playPos = 0; // current playback position (film seconds / youtube seconds)
  private lastPlayback?: Playback; // the film currently playing here, so a recreated webview (view moved) can resume it
  private ytHidden = false; // webview hidden: keep polling playPos but don't forward YT state
  private lastYtErr = 0; // last YouTube player error code surfaced (avoid re-posting every poll)
  // Stall/pause diagnostics for the YouTube mirror (logged to the "MinFlix YouTube" channel).
  private ytDiagT = -1; private ytDiagTAt = 0; private ytStallLogged = false; private ytDiagPaused = true;
  private ytContHandled = ''; // last "continue with Mix" video id already acted on (avoid re-firing)
  private lastSubtitle: string | null = null; // the viewer's chosen subtitle track, restored on resume
  private lastAudio = { soundOn: false, volume: 1 }; // the viewer's audio choice, restored on resume
  private ytQueueIds: string[] = []; // the live YT queue (video ids) — handed off so another window reproduces it exactly
  private ytQueueIndex = 0;          // now-playing index within that queue
  private ytCurrentId = '';          // the YT video actually playing (Mix may auto-advance)

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly server: ServerManager,
    private readonly stremio: StremioService,
    private readonly addons: AddonStore,
    private readonly progress: ProgressStore,
    private readonly transcoder: Transcoder,
    private readonly ytHistory: YtHistoryStore,
  ) {
    this.lock = new PlaybackLock(ctx);
    // Another VS Code window took the single-playback slot → stop here and offer "take it back".
    this.lock.onTakenOver = (was) => {
      this.transcoder.stopAll();
      this.lastPlayback = undefined;
      void this.ytMirror?.stop();
      this.post({ type: 'handoff', state: 'handedOff', kind: was.kind, id: was.id, title: was.title, position: 0 });
    };
    // Another window's playback started/stopped/switched → update the banner here.
    // Carry its queue (q/qi) so "take over" reproduces the exact same "Up next".
    this.lock.onOtherChanged = (o) =>
      this.post({ type: 'handoff', state: o ? 'otherPlaying' : 'none', kind: o?.kind ?? 'film', id: o?.id ?? '', title: o?.title ?? '', position: o?.position ?? 0, ...resumeQueue(o) });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = this.webviewOptions();
    view.webview.html = this.html(view.webview);
    this.wire(view.webview);
  }

  openInEditor(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      'minflix.panel',
      'MinFlix',
      vscode.ViewColumn.Active,
      this.webviewOptions(),
    );
    this.panel.webview.html = this.html(this.panel.webview);
    this.wire(this.panel.webview);
    this.panel.onDidDispose(() => (this.panel = undefined));
  }

  refresh(): void {
    this.post({ type: 'reload' });
  }

  dispose(): void {
    this.lock.dispose();
    this.ytMirror?.dispose();
    this.ytChannel.dispose();
  }

  private ensureMirror(): YtMirror {
    if (!this.ytMirror) {
      const dir = this.ctx.globalStorageUri.fsPath;
      try { require('fs').mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
      const mirror = new YtMirror(dir, (s) => this.ytChannel.appendLine('[mirror] ' + s));
      mirror.onFrame = (f) => this.post({ type: 'ytFrame', data: f.data, w: f.w, h: f.h, seq: f.seq });
      mirror.onState = (state, message) => this.post({ type: 'ytMirror', state, message });
      mirror.onPlayerState = (s) => {
        if (typeof s.t === 'number') this.playPos = s.t; // keep the lock's position fresh
        this.diagnosePlayback(s); // log stalls / unexpected pauses (non-music ~40s-stuck investigation)
        // Let YouTube's own autoplay carry playback when a Mix ends; the webview rebuilds
        // the Up Next from the new song's related videos. (No host re-seed = no restart.)
        const vidChanged = !!s.vid && s.vid !== this.ytCurrentId;
        if (s.vid) { this.ytCurrentId = s.vid; this.lock.updateCurrent({ id: s.vid, title: s.title || '', resume: this.ytResume() }); }
        if (vidChanged) void this.ytMirror?.refreshQueue(); // keep the hand-off lock's queue fresh
        // The embed refused to play (age-restricted, embedding off, removed): show why
        // instead of YouTube's blank "unavailable" frame. Surface each code only once.
        const err = typeof s.err === 'number' ? s.err : 0;
        if (err !== this.lastYtErr) {
          this.lastYtErr = err;
          if (err) {
            this.ytChannel.appendLine(`[mirror] player error code ${err}`);
            if ((err === 101 || err === 150) && this.ytMirror?.canFallback()) {
              // Embed refused (usually just "embedding disabled") → retry on the full
              // watch page. If that's also blocked (truly age-restricted), it reports
              // the error again and this branch shows the message (canFallback is false).
              this.post({ type: 'ytMirror', state: 'starting' }); // spinner over the "unavailable" frame
              void this.ytMirror.playWatchPageFallback();
            } else {
              this.post({ type: 'ytMirror', state: 'blocked', message: ytErrMessage(err) });
            }
          } else {
            this.post({ type: 'ytMirror', state: 'live' }); // recovered → hide overlay
          }
        }
        if (this.ytHidden) return; // hidden webview: skip the post (no backlog to race on return)
        this.post({
          type: 'ytPlayerState', t: s.t ?? 0, d: s.d ?? 0, paused: !!s.paused,
          vol: s.vol ?? 100, muted: !!s.muted, vid: s.vid ?? '', title: s.title ?? '', q: s.q ?? '',
        });
      };
      mirror.onQueue = (items, current) => {
        this.ytQueueIds = items.map((q) => q.id);
        this.ytQueueIndex = current;
        if (!this.ytCurrentId) this.ytCurrentId = items[current]?.id ?? items[0]?.id ?? '';
        this.lock.updateResume(this.ytResume()); // keep the hand-off queue fresh for other windows
        this.post({
          type: 'ytQueue',
          items: items.map((q) => ({ id: q.id, title: q.title, channel: q.channel, duration: '' })),
          current,
        });
      };
      this.ytMirror = mirror;
    }
    return this.ytMirror;
  }

  /** The YouTube resume payload stored in the lock: enough for another window to
   *  continue THIS video AND rebuild the identical "Up next" queue on take-over. */
  private ytResume(): { id: string; q: string[]; qi: number } {
    return { id: this.ytCurrentId, q: this.ytQueueIds, qi: this.ytQueueIndex };
  }

  /** Log playback stalls and unexpected pauses so the ~40s-stuck bug is diagnosable
   *  from the "MinFlix YouTube" channel (st = raw IFrame state, ad = an ad is showing). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private diagnosePlayback(s: any): void {
    const now = Date.now();
    const t = typeof s.t === 'number' ? s.t : 0;
    const paused = !!s.paused;
    if (paused !== this.ytDiagPaused) {
      this.ytDiagPaused = paused;
      this.ytChannel.appendLine(`[mirror] ${paused ? 'PAUSED' : 'PLAYING'} t=${t.toFixed(1)} st=${s.st} ad=${!!s.ad} err=${s.err ?? 0} vid=${s.vid ?? ''}`);
    }
    if (!paused && t > 0) {
      if (Math.abs(t - this.ytDiagT) > 0.3) { this.ytDiagT = t; this.ytDiagTAt = now; this.ytStallLogged = false; }
      else if (now - this.ytDiagTAt > 3500 && !this.ytStallLogged) {
        this.ytStallLogged = true;
        this.ytChannel.appendLine(`[mirror] STALL (playing but frozen) t=${t.toFixed(1)} d=${s.d ?? 0} st=${s.st} ad=${!!s.ad} err=${s.err ?? 0} vid=${s.vid ?? ''}`);
      }
    } else { this.ytDiagT = t; this.ytDiagTAt = now; this.ytStallLogged = false; }
  }

  // ---- commands ----
  async addAddon(): Promise<void> {
    const input = await vscode.window.showInputBox({
      title: 'Tambah Stremio Addon',
      prompt: 'Tempel URL manifest addon (stream / subtitle)',
      placeHolder: 'https://contoh-addon.example/manifest.json',
      ignoreFocusOut: true,
    });
    if (!input) return;
    try {
      const addon = await this.addons.add(input);
      vscode.window.showInformationMessage(
        `Addon "${addon.name}" ditambahkan (${addon.resources.join(', ') || 'tanpa resource'}).`,
      );
    } catch (e) {
      vscode.window.showErrorMessage(`Gagal menambah addon: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async manageAddons(): Promise<void> {
    const list = this.addons.list();
    if (list.length === 0) {
      const pick = await vscode.window.showInformationMessage('Belum ada addon.', 'Tambah addon');
      if (pick) await this.addAddon();
      return;
    }
    const pick = await vscode.window.showQuickPick(
      list.map((a) => ({ label: a.name, description: a.resources.join(', '), detail: a.url, url: a.url })),
      { title: 'Addon terpasang — pilih untuk hapus', placeHolder: 'Pilih addon untuk dihapus' },
    );
    if (pick) {
      await this.addons.remove(pick.url);
      vscode.window.showInformationMessage(`Addon "${pick.label}" dihapus.`);
    }
  }

  async playTest(): Promise<void> {
    await vscode.commands.executeCommand('minflix.view.focus');
    try {
      this.transcoder.stopAll();
      const { url: playlistUrl, duration } = await this.transcoder.start(TEST_STREAM, (p) =>
        this.post({ type: 'prepProgress', ...p }),
      );
      const playback: Playback = {
        id: 'test:sintel',
        metaType: 'movie',
        title: 'Sintel Trailer (Tes)',
        directUrl: playlistUrl,
        transcodeUrl: playlistUrl,
        isHls: true,
        subtitles: [],
        duration,
      };
      setTimeout(() => this.post({ type: 'playback', playback }), 100);
    } catch (e) {
      vscode.window.showErrorMessage(`Gagal transcode video tes: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Read the signed-in Google account name from the persistent profile and push it. */
  private postYtAccount(): void {
    let name: string | null = null;
    try {
      const pref = path.join(this.ctx.globalStorageUri.fsPath, 'yt-profile', 'Default', 'Preferences');
      const j = JSON.parse(fs.readFileSync(pref, 'utf8')) as { account_info?: Array<{ full_name?: string; email?: string }> };
      const acc = j.account_info?.[0];
      name = (acc?.full_name || acc?.email) ?? null;
    } catch { name = null; }
    this.post({ type: 'ytAccount', name });
  }

  private post(msg: HostMessage): void {
    this.view?.webview.postMessage(msg);
    this.panel?.webview.postMessage(msg);
  }

  private webviewOptions(): vscode.WebviewOptions {
    return {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.ctx.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.ctx.extensionUri, 'media'),
      ],
    };
  }

  private wire(webview: vscode.Webview): void {
    setYtLog((s) => this.ytChannel.appendLine(s));
    const post = (msg: HostMessage): void => {
      void webview.postMessage(msg);
    };
    const fail = (scope: string, e: unknown): void =>
      post({ type: 'error', scope, message: e instanceof Error ? e.message : String(e) });

    const sub = this.server.onDidChange((s) => post({ type: 'serverStatus', state: s.state, detail: s.detail }));

    const recv = webview.onDidReceiveMessage(async (m: ClientMessage) => {
      switch (m.type) {
        case 'ready': {
          this.ytHidden = false; // a fresh webview is on-screen
          this.postYtAccount();
          post({ type: 'serverStatus', state: this.server.state });
          const mine = this.lock.read();
          if (mine && mine.owner === this.lock.windowId) {
            // This window still owns playback but its webview was recreated (the
            // panel/view was moved) — the mirror/transcoder are still alive, so
            // restore the player UI in place instead of showing a reloaded home.
            if (mine.kind === 'youtube' && this.ytMirror) {
              // Restart the screencast (it may have been paused while hidden) and
              // re-push the real Mix queue (+ now-playing index) to the fresh webview.
              void this.ytMirror.resumeMirror();
              post({ type: 'ytResume', id: mine.id, title: mine.title, start: this.playPos });
            } else if (mine.kind === 'film' && this.lastPlayback) {
              post({ type: 'playback', playback: {
                ...this.lastPlayback,
                resumePosition: this.playPos,
                resumeSubtitle: this.lastSubtitle,
                resumeVolume: this.lastAudio.volume,
                resumeSoundOn: this.lastAudio.soundOn,
              } });
            }
          } else {
            const o = this.lock.activeOther();
            if (o) post({ type: 'handoff', state: 'otherPlaying', kind: o.kind, id: o.id, title: o.title, position: o.position, ...resumeQueue(o) });
          }
          break;
        }
        case 'getCatalog':
          try {
            const items = await this.stremio.getCatalog(m.catalogType, m.catalogId);
            post({ type: 'catalog', catalogType: m.catalogType, catalogId: m.catalogId, items });
          } catch (e) {
            fail('catalog', e);
          }
          break;
        case 'search':
          try {
            post({ type: 'searchResults', query: m.query, items: await this.stremio.search(m.query, m.catalogType) });
          } catch (e) {
            fail('search', e);
          }
          break;
        case 'getDetail':
          try {
            post({ type: 'detail', meta: await this.stremio.getMeta(m.metaType, m.id) });
          } catch (e) {
            fail('detail', e);
          }
          break;
        case 'getStreams':
          try {
            const items = await this.stremio.getStreams(m.metaType, m.id);
            post({ type: 'streams', metaType: m.metaType, id: m.id, title: m.title, poster: m.poster, items });
          } catch (e) {
            fail('streams', e);
          }
          break;
        case 'resolveStream':
          this.lastResolve = { stream: m.stream, metaType: m.metaType, id: m.id, title: m.title, poster: m.poster, forceReencode: false, runtime: m.runtime };
          try {
            post({ type: 'playback', playback: await this.resolvePlayback(this.lastResolve, false, 0) });
          } catch (e) {
            post({ type: 'streamError', message: e instanceof Error ? e.message : String(e) });
          }
          break;
        case 'retryReencode':
          if (!this.lastResolve) {
            post({ type: 'streamError', message: t('host.noStreamRetry') });
            break;
          }
          this.lastResolve.forceReencode = true;
          try {
            post({ type: 'playback', playback: await this.resolvePlayback(this.lastResolve, true, 0) });
          } catch (e) {
            post({ type: 'streamError', message: e instanceof Error ? e.message : String(e) });
          }
          break;
        case 'seek':
          if (!this.lastResolve) break;
          try {
            post({ type: 'playback', playback: await this.resolvePlayback(this.lastResolve, this.lastResolve.forceReencode, Math.max(0, m.time)) });
          } catch (e) {
            post({ type: 'streamError', message: e instanceof Error ? e.message : String(e) });
          }
          break;
        case 'getSubtitleText':
          try {
            let vtt: string;
            if (/^https?:\/\//i.test(m.url)) {
              await this.server.ensureStarted();
              vtt = await getText(this.server.subtitlesVttUrl(m.url));
            } else {
              vtt = this.localSubtitleVtt(m.url); // sidecar file next to a local video
            }
            post({ type: 'subtitleText', trackId: m.trackId, vtt });
          } catch (e) {
            fail('subtitle', e);
          }
          break;
        case 'saveProgress': {
          this.playPos = m.position; // keep the cross-window lock's position fresh
          if (m.id.startsWith('local:')) break; // local files aren't tracked in Continue Watching
          const prev = this.progress.get(m.id);
          const stream = this.lastResolve?.id === m.id ? this.lastResolve.stream : prev?.stream;
          await this.progress.set({
            id: m.id, metaType: m.metaType, name: m.name, poster: m.poster,
            position: m.position, duration: m.duration, updatedAt: Date.now(), stream,
          });
          break;
        }
        case 'getContinue':
          post({
            type: 'continue',
            items: this.progress.recent().map((p) => ({
              id: p.id, metaType: p.metaType, name: p.name, poster: p.poster, position: p.position, duration: p.duration,
            })),
          });
          break;
        case 'resume': {
          const p = this.progress.get(m.id);
          if (!p || !p.stream) {
            post({ type: 'streamError', message: t('host.resumeFail') });
            break;
          }
          this.lastResolve = { stream: p.stream, metaType: p.metaType, id: p.id, title: p.name, poster: p.poster, forceReencode: false, runtime: p.duration };
          try {
            const pos = typeof m.position === 'number' ? m.position : p.position;
            post({ type: 'playback', playback: await this.resolvePlayback(this.lastResolve, false, Math.max(0, Math.floor(pos - 3))) });
          } catch (e) {
            post({ type: 'streamError', message: e instanceof Error ? e.message : String(e) });
          }
          break;
        }
        case 'takeoverFilm': {
          // Another window is playing a film — take it over using the lock's own payload
          // (stream + position + subtitle + volume), NOT this window's progress store
          // (which may not have this film at all). That was why film hand-off failed.
          const o = this.lock.activeOther();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const r: any = o?.resume;
          // New lock format: resume = {ctx, sub, vol, snd}. Old format: resume = ctx (has .stream).
          const ctx = r && r.ctx && r.ctx.stream ? r.ctx : (r && r.stream ? r : null);
          this.ytChannel.appendLine(`[film] takeover other=${o ? o.kind : 'null'} ctx=${!!ctx} id=${o?.id ?? ''} pos=${o?.position ?? ''}`);
          let resolveCtx: typeof this.lastResolve;
          let sub: string | null = null; let vol = 1; let snd = false;
          if (o && o.kind === 'film' && ctx) {
            resolveCtx = { stream: ctx.stream, metaType: ctx.metaType, id: ctx.id, title: ctx.title, poster: ctx.poster, forceReencode: false, runtime: ctx.runtime };
            sub = typeof r.sub === 'string' ? r.sub : null;
            vol = typeof r.vol === 'number' ? r.vol : 1;
            snd = !!r.snd;
          } else if (o && o.kind === 'film') {
            // Fallback: resolve from our own progress store if we happen to have this film.
            const p = this.progress.get(o.id);
            if (p && p.stream) resolveCtx = { stream: p.stream, metaType: p.metaType, id: p.id, title: p.name, poster: p.poster, forceReencode: false, runtime: p.duration };
            else resolveCtx = undefined;
          } else {
            resolveCtx = undefined;
          }
          if (!resolveCtx) { post({ type: 'streamError', message: t('host.resumeFail') }); break; }
          this.lastResolve = resolveCtx;
          this.lastSubtitle = sub;
          this.lastAudio = { soundOn: snd, volume: vol };
          try {
            const pos = typeof o?.position === 'number' ? o.position : 0;
            const pb = await this.resolvePlayback(resolveCtx, false, Math.max(0, Math.floor(pos - 3)), true);
            post({ type: 'playback', playback: { ...pb, resumeSubtitle: sub, resumeVolume: vol, resumeSoundOn: snd } });
          } catch (e) {
            this.ytChannel.appendLine(`[film] takeover failed: ${e instanceof Error ? e.message : String(e)}`);
            post({ type: 'streamError', message: e instanceof Error ? e.message : String(e) });
          }
          break;
        }
        case 'addAddon':
          await this.addAddon();
          break;
        case 'manageAddons':
          await this.manageAddons();
          break;
        case 'getAddons':
          post({ type: 'addons', items: this.addons.list() });
          break;
        case 'addAddonUrl':
          try {
            const a = await this.addons.add(m.url);
            post({ type: 'addonResult', ok: true, message: t('host.addonAdded', { name: a.name, res: a.resources.join(', ') || t('host.addonNoRes') }) });
          } catch (e) {
            post({ type: 'addonResult', ok: false, message: e instanceof Error ? e.message : String(e) });
          }
          post({ type: 'addons', items: this.addons.list() });
          break;
        case 'removeAddon':
          await this.addons.remove(m.url);
          post({ type: 'addons', items: this.addons.list() });
          break;
        case 'serverAction':
          if (m.action === 'stop') {
            this.server.stop();
            post({ type: 'toast', message: t('host.serverStopped') });
          } else {
            this.transcoder.stopAll();
            post({ type: 'toast', message: t('host.cacheCleared') });
          }
          break;
        case 'setLang':
          setLang(m.lang);
          break;
        case 'setSubtitle':
          this.lastSubtitle = m.trackId; // remembered so a view-move reload / hand-off restores it
          this.refreshFilmLock();
          break;
        case 'setAudio':
          this.lastAudio = { soundOn: m.soundOn, volume: m.volume };
          this.refreshFilmLock();
          break;
        case 'checkServer':
          await this.server.ensureStarted();
          break;
        case 'stopPlayback':
          this.transcoder.stopAll(); // user left the player — stop transcoding + reclaim segments
          if (this.lock.releaseIfKind('film')) this.lastPlayback = undefined;
          break;
        case 'ytSearch':
          try {
            post({ type: 'ytResults', query: m.query, items: await searchYouTube(m.query) });
          } catch (e) {
            fail('youtube', e);
          }
          break;
        case 'ytGetTrending':
          try {
            post({ type: 'ytTrending', items: await trendingYouTube() });
          } catch (e) {
            fail('youtube', e);
          }
          break;
        case 'ytGetRelated':
          try {
            post({ type: 'ytRelated', id: m.id, items: await relatedYouTube(m.id) });
          } catch (e) {
            fail('youtube', e);
          }
          break;
        case 'ytPlay': {
          this.ytHidden = false; // an explicit play means the webview is on-screen
          this.lastYtErr = 0; // clear any stale "unavailable" from the previous video
          this.ytContHandled = ''; // a new play resets the "list ended" continuation guard
          this.lastPlayback = undefined; // film is no longer the active playback here
          this.playPos = m.start ?? 0;
          // A take-over carries the origin window's exact queue; a fresh play doesn't.
          const q = Array.isArray(m.q) ? m.q.filter((x) => /^[A-Za-z0-9_-]{11}$/.test(x)) : [];
          const qi = typeof m.qi === 'number' ? m.qi : 0;
          this.ytCurrentId = m.id;
          this.ytQueueIds = q;
          this.ytQueueIndex = Math.max(0, Math.min(qi, Math.max(0, q.length - 1)));
          this.lock.claim({ kind: 'youtube', id: m.id, title: m.title ?? '', resume: this.ytResume() }, () => this.playPos);
          void this.ensureMirror().play(m.id, m.start, q.length > 1 ? { ids: q, qi: this.ytQueueIndex } : undefined);
          break;
        }
        case 'ytInput':
          void this.ytMirror?.input(m.input);
          break;
        case 'ytControl':
          void this.ytMirror?.control(m.cmd, m.arg);
          break;
        case 'ytResize':
          void this.ytMirror?.setViewport(m.width);
          break;
        case 'ytVisible':
          this.ytHidden = !m.visible;
          if (m.visible) void this.ytMirror?.resumeMirror();
          else void this.ytMirror?.pauseMirror();
          break;
        case 'ytStop':
          void this.ytMirror?.stop();
          this.lock.releaseIfKind('youtube'); // don't drop a film lock that already took over
          break;
        case 'ytSignIn':
          try {
            await this.ensureMirror().signInWindow();
            post({ type: 'toast', message: t('yt.signInOpened') });
          } catch {
            post({ type: 'toast', message: t('yt.mirrorNoBrowser') });
          }
          break;
        case 'getYtAccount':
          this.postYtAccount();
          break;
        case 'openUrl':
          if (/^https?:\/\//i.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url));
          break;
        case 'ytAddHistory':
          this.ytHistory.add(m.video);
          post({ type: 'ytHistory', items: this.ytHistory.list() });
          break;
        case 'ytGetHistory':
          post({ type: 'ytHistory', items: this.ytHistory.list() });
          break;
        case 'ytClearHistory':
          this.ytHistory.clear();
          post({ type: 'ytHistory', items: this.ytHistory.list() });
          break;
        case 'openInEditor':
          this.openInEditor();
          break;
        case 'openLocalFile':
          try {
            await this.openLocalFile();
          } catch (e) {
            post({ type: 'streamError', message: e instanceof Error ? e.message : String(e) });
          }
          break;
      }
    });

    this.ctx.subscriptions.push(sub, recv);
  }

  /** Pick a video file from disk and play it through the same transcode→HLS path. */
  private async openLocalFile(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: t('host.localOpenBtn'),
      title: t('host.localDialogTitle'),
      filters: { Video: LOCAL_VIDEO_EXTS, 'All files': ['*'] },
    });
    const file = picked?.[0];
    if (!file) return; // user cancelled the dialog
    const fsPath = file.fsPath;
    const name = path.basename(fsPath, path.extname(fsPath));

    const stream: StreamOption = {
      key: `local:${fsPath}`,
      title: name,
      source: 'Local',
      url: fsPath, // ffmpeg reads the path directly (transcoder skips http reconnect args)
      subtitles: this.findSidecarSubs(fsPath),
    };
    this.lastResolve = { stream, metaType: 'movie', id: `local:${fsPath}`, title: name, forceReencode: false };
    this.post({ type: 'playback', playback: await this.resolvePlayback(this.lastResolve, false, 0) });
  }

  /** Subtitle files sitting next to the video: name.srt/.vtt, or name.<lang>.srt/.vtt. */
  private findSidecarSubs(videoPath: string): SubtitleOption[] {
    const dir = path.dirname(videoPath);
    const base = path.basename(videoPath, path.extname(videoPath)).toLowerCase();
    const out: SubtitleOption[] = [];
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return out; }
    for (const entry of entries) {
      const ext = path.extname(entry).toLowerCase();
      if (ext !== '.srt' && ext !== '.vtt') continue;
      const stem = path.basename(entry, path.extname(entry)).toLowerCase();
      if (stem !== base && !stem.startsWith(base + '.')) continue; // belongs to this video?
      const tail = stem === base ? '' : stem.slice(base.length + 1); // "en" in movie.en.srt
      out.push({ id: `local-sub:${entry}`, lang: tail || 'und', label: entry, url: path.join(dir, entry), source: 'Local file' });
    }
    return out;
  }

  /** Read a local .srt/.vtt sidecar and return WebVTT text (the webview can't fetch disk paths). */
  private localSubtitleVtt(file: string): string {
    const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
    if (path.extname(file).toLowerCase() === '.vtt') {
      return /^WEBVTT/.test(raw.trimStart()) ? raw : `WEBVTT\n\n${raw}`;
    }
    // SRT → VTT: only the millisecond separator differs (comma → dot); cue indices are tolerated.
    return `WEBVTT\n\n${raw.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}`;
  }

  /** The film hand-off payload stored in the lock: the stream context plus the viewer's
   *  subtitle/volume choice, so another window reproduces the exact film + settings. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private filmResume(ctx: any): any {
    return { ctx, sub: this.lastSubtitle, vol: this.lastAudio.volume, snd: this.lastAudio.soundOn };
  }

  /** Keep the film lock's hand-off payload current as the viewer changes subtitle/volume. */
  private refreshFilmLock(): void {
    if (!this.lastPlayback || !this.lastResolve) return; // only while a film is the active playback here
    this.lock.updateResume(this.filmResume(this.lastResolve));
  }

  private async resolvePlayback(
    ctx: { stream: StreamOption; metaType: string; id: string; title: string; poster?: string; runtime?: number },
    forceReencode: boolean,
    seekTime: number,
    keepPrefs = false,
  ): Promise<Playback> {
    const { stream, metaType, id, title, poster } = ctx;
    this.transcoder.stopAll(); // a single active playback at a time
    this.post({ type: 'prepProgress', phase: seekTime > 0 || forceReencode ? 'transcode' : 'start' });

    // Resolve the source media URL that ffmpeg will read.
    let mediaUrl: string;
    if (stream.infoHash) {
      this.post({ type: 'prepProgress', phase: 'server' });
      await this.server.ensureStarted();
      mediaUrl = this.server.streamUrl(stream.infoHash, stream.fileIdx ?? 0);
    } else if (stream.url) {
      mediaUrl = stream.url;
    } else {
      throw new Error('Stream tidak punya URL maupun infoHash.');
    }

    // The VS Code webview can't decode AAC, so always transcode to H.264+MP3 HLS.
    const { url: playlistUrl, duration } = await this.transcoder.start(
      mediaUrl,
      (p) => this.post({ type: 'prepProgress', ...p }),
      forceReencode,
      seekTime,
    );

    // Local files have no catalog id — only their sidecar subtitles, no addon lookup.
    const addonSubs = id.startsWith('local:') ? [] : await this.stremio.getSubtitles(metaType, id).catch(() => []);
    const subtitles = [...(stream.subtitles ?? []), ...addonSubs];

    // ffprobe can read a wrong/short duration on a barely-buffered torrent; fall
    // back to the Cinemeta runtime hint when the probed value is implausibly small.
    const hint = ctx.runtime ?? 0;
    const finalDuration = hint > 0 && (!duration || duration < hint * 0.5) ? hint : duration;

    // A different film starts fresh (no subtitle, muted); seek/retry of the same film —
    // and a cross-window take-over (keepPrefs) — keep the choices. Reset BEFORE claiming
    // so the lock's resume payload carries the right subtitle/volume for a hand-off.
    if (!keepPrefs && this.lastPlayback?.id !== id) { this.lastSubtitle = null; this.lastAudio = { soundOn: false, volume: 1 }; }

    // Take the single-playback slot (any other window playing stops on its next poll).
    this.playPos = seekTime;
    this.lock.claim({ kind: 'film', id, title, resume: this.filmResume(ctx) }, () => this.playPos);

    const playback: Playback = {
      id, metaType, title, poster,
      directUrl: playlistUrl, transcodeUrl: playlistUrl, isHls: true,
      subtitles, duration: finalDuration, startOffset: seekTime,
    };
    this.lastPlayback = playback;
    return playback;
  }

  private html(webview: vscode.Webview): string {
    const nonce = nonceStr();
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview.css'));
    const logoUri = webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'logo.png'));
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} https: http://127.0.0.1:11470 data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `media-src http://127.0.0.1:11470 https: http: data: blob:`,
      `connect-src http://127.0.0.1:11470 https: http:`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>MinFlix</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}">window.__logoUri=${JSON.stringify(logoUri.toString())};</script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/** Pull the YouTube queue (ids + index) out of a lock's resume payload, for a
 *  hand-off banner. Only for YouTube locks that actually carry a multi-item queue. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resumeQueue(o: { kind?: string; resume?: any } | null): { q?: string[]; qi?: number } {
  if (!o || o.kind !== 'youtube') return {};
  const r = o.resume;
  const q = Array.isArray(r?.q) ? r.q.filter((x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{11}$/.test(x)) : [];
  if (q.length < 2) return {};
  return { q, qi: typeof r?.qi === 'number' ? r.qi : 0 };
}

function nonceStr(): string {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
