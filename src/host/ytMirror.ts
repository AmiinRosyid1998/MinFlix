import { spawn, ChildProcess } from 'child_process';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as fs from 'fs';
import * as path from 'path';
import WebSocket from 'ws';
import { oembedMeta } from './youtube';

// Mirror a real local Chrome/Edge into the webview. The browser plays YouTube
// normally (no embed restriction, native codecs, real audio out the speakers);
// we screencast its video frames (CDP Page.startScreencast → JPEG) into a canvas
// and forward input back (CDP Input.*). This is the only way to show real
// YouTube playback inside a VS Code webview (its origin is rejected by embeds).

export interface MirrorFrame { data: string; w: number; h: number; seq: number; }
export type MirrorState = 'starting' | 'live' | 'nobrowser' | 'error';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export class YtMirror {
  private proc?: ChildProcess;
  private ws?: WebSocket;
  private sessionId?: string;
  private profile?: string;
  private hidden = false;
  private embedServer?: http.Server;
  private embedBase?: string;
  private msgId = 0;
  private readonly pending = new Map<number, (m: Json) => void>();
  private seq = 0;
  private screencasting = false;
  private active = false; // a video is playing (used to scope pause/resume on hide)
  private currentId?: string;     // the video id currently requested
  private watchScriptId?: string; // CDP id of the injected watch-page bootstrap (persists per Chrome)
  private fellBack = false;       // this id already switched from the embed to the watch page
  // Persistent Chrome profile: cookies + consent accumulate across sessions so
  // YouTube treats the hidden Chrome as a returning visitor (far fewer "an error
  // occurred" blocks) instead of a brand-new anonymous client every launch.
  private static readonly PERSIST_PROFILE = 'yt-profile';
  private usingThrowaway = false; // the live profile is a one-off (persistent one was locked)
  // 16:9 render surface. RW/RH is the CEILING (fullscreen quality unchanged); the
  // live viewport (vw/vh) shrinks to match the panel so a small side panel streams
  // far fewer pixels. The Chrome viewport is forced to vw/vh via Emulation, so
  // frames always match the stage and click mapping stays exact (viewport = frame).
  private static readonly RW = 1280;
  private static readonly RH = 720;
  private static readonly MINW = 480; // floor: below this the video gets too soft
  private vw = YtMirror.RW;
  private vh = YtMirror.RH;

  onFrame?: (f: MirrorFrame) => void;
  onState?: (s: MirrorState, msg?: string) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onPlayerState?: (s: any) => void;
  onQueue?: (items: { id: string; title: string; channel: string }[], current: number) => void;
  private stateTimer?: ReturnType<typeof setInterval>;
  private queueTimer?: ReturnType<typeof setInterval>;
  private lastQueueKey = '';
  private readonly titleCache = new Map<string, { title: string; channel: string }>();

  constructor(private readonly storageDir: string, private readonly log: (s: string) => void = () => {}) {}

  /** Drive the embedded player (play/pause/seek/vol/next/prev) via injected JS. */
  async control(cmd: string, arg?: number): Promise<void> {
    if (!this.sessionId) return;
    const a = typeof arg === 'number' ? `,${JSON.stringify(arg)}` : '';
    await this.cmd('Runtime.evaluate', { expression: `window.__ytCtl&&window.__ytCtl(${JSON.stringify(cmd)}${a})` }, this.sessionId).catch(() => {});
  }

  /** Force the current Mix queue to be re-emitted on the next poll — a recreated
   *  webview (the view was moved) has lost it and needs it pushed again. */
  resync(): void {
    this.lastQueueKey = '';
  }

  /** Match the Chrome viewport (and thus the streamed frame size) to the panel's
   *  display size. Smaller panel → fewer pixels per JPEG → smoother. Capped at the
   *  RW/RH ceiling; the screencast maxWidth stays at the ceiling, so frames follow
   *  the viewport 1:1 (no upscale) and the click-coordinate space matches exactly. */
  async setViewport(reqW: number): Promise<void> {
    let tw = Math.max(YtMirror.MINW, Math.min(YtMirror.RW, Math.round(reqW)));
    tw -= tw % 2;
    let th = Math.round((tw * 9) / 16);
    th -= th % 2;
    if (tw === this.vw && th === this.vh) return;
    this.vw = tw;
    this.vh = th;
    if (!this.sessionId) return; // stored; play() applies it on the next start
    await this.cmd('Emulation.setDeviceMetricsOverride', {
      width: tw, height: th, deviceScaleFactor: 1, mobile: false,
    }, this.sessionId).catch(() => {});
  }

  async play(id: string, start = 0): Promise<void> {
    this.onState?.('starting');
    try {
      await this.ensure();
      this.currentId = id;
      this.fellBack = false;
      await this.cmd('Emulation.setDeviceMetricsOverride', {
        width: this.vw, height: this.vh, deviceScaleFactor: 1, mobile: false,
      }, this.sessionId);
      // Make the offscreen page believe it is focused + visible. YouTube ads require
      // a "viewable/focused" player; without this our never-focused offscreen window
      // fails the ad (→ "an error occurred" at the ad). This is the key bit other VS
      // Code YouTube players set that makes ad-heavy videos play.
      await this.cmd('Emulation.setFocusEmulationEnabled', { enabled: true }, this.sessionId).catch(() => {});
      // Start the screencast while still on the stable about:blank page. The first
      // navigation swaps renderer processes and briefly detaches the session —
      // starting the cast first makes it survive that swap.
      if (!this.screencasting) await this.startScreencast();
      // Play via the IFrame EMBED (a localhost page that frames youtube.com/embed).
      // The embed is a trusted YouTube surface that still serves real streams here;
      // the full watch page gets anti-bot "tombstone" URLs (fake far-future expiry,
      // non-resolving CDN host) in this automated, cookieless context.
      const base = await this.ensureEmbedServer();
      const url = `${base}/?v=${encodeURIComponent(id)}${start > 1 ? `&t=${Math.floor(start)}` : ''}`;
      await this.cmd('Page.navigate', { url }, this.sessionId);
      this.lastQueueKey = '';
      this.startStatePolling();
      this.startQueuePolling();
      this.active = true;
      this.onState?.('live');
    } catch (e) {
      this.log('play error: ' + (e instanceof Error ? e.message : String(e)));
      this.onState?.('error', e instanceof Error ? e.message : String(e));
    }
  }

  /** The signed-in Google account's name/email, read from the profile (no network). */
  accountName(): string | undefined {
    try {
      const pref = path.join(this.storageDir, YtMirror.PERSIST_PROFILE, 'Default', 'Preferences');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const j = JSON.parse(fs.readFileSync(pref, 'utf8')) as any;
      const acc = Array.isArray(j?.account_info) ? j.account_info[0] : undefined;
      const name = acc?.full_name || acc?.email;
      return typeof name === 'string' && name ? name : undefined;
    } catch { return undefined; }
  }

  /** The embed refused this video (embedding disabled) — can we still try the watch page? */
  canFallback(): boolean {
    return !!this.sessionId && !!this.currentId && !this.fellBack;
  }

  /** Reload the current id as the full youtube.com/watch page. Only useful for an
   *  embed-disabled video, and only actually plays if the profile is signed in
   *  (otherwise YouTube serves anti-bot tombstone URLs). */
  async playWatchPageFallback(start = 0): Promise<void> {
    if (!this.sessionId || !this.currentId || this.fellBack) return;
    this.fellBack = true;
    const id = this.currentId;
    this.log(`embed disabled → watch page fallback for ${id}`);
    if (!this.watchScriptId) {
      const r = await this.cmd('Page.addScriptToEvaluateOnNewDocument', { source: WATCH_BOOTSTRAP }, this.sessionId).catch(() => undefined);
      this.watchScriptId = r?.result?.identifier as string | undefined;
    }
    const t = start > 1 ? `&t=${Math.floor(start)}` : '';
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}&list=RD${encodeURIComponent(id)}${t}`;
    await this.cmd('Page.navigate', { url }, this.sessionId).catch(() => {});
    this.lastQueueKey = '';
  }

  /** Open a NORMAL visible Chrome window on the persistent profile so the user can
   *  sign in to YouTube. Signing in makes the profile trusted, which is what lets
   *  the watch page play embed-disabled videos. The user types their own password;
   *  we only open the Google sign-in page and never touch credentials. */
  async signInWindow(): Promise<void> {
    const browser = findBrowser();
    if (!browser) { this.onState?.('nobrowser'); throw new Error('Chrome/Edge not found'); }
    // Release the persistent profile: stop our hidden Chrome so the login window owns it.
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = undefined; this.sessionId = undefined; this.screencasting = false; this.active = false;
    this.killProc();
    await new Promise((r) => setTimeout(r, 400)); // let the lock release
    const profile = path.join(this.storageDir, YtMirror.PERSIST_PROFILE);
    const url = 'https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent('https://www.youtube.com/');
    this.log('opening sign-in window');
    try {
      const p = spawn(browser, [
        `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
        // Force an on-screen, centred window — the profile otherwise restores the
        // hidden player's offscreen (-32000) position.
        '--window-position=260,140', '--window-size=1080,780',
        '--new-window', url,
      ], { detached: true, stdio: 'ignore' });
      p.unref();
    } catch (e) {
      this.log('sign-in launch failed: ' + (e instanceof Error ? e.message : String(e)));
      throw e;
    }
  }

  async input(evt: Record<string, unknown>): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return;
    const n = (k: string): number => (typeof evt[k] === 'number' ? (evt[k] as number) : 0);
    const s = (k: string): string | undefined => (typeof evt[k] === 'string' ? (evt[k] as string) : undefined);
    try {
      if (evt.t === 'm') {
        await this.cmd('Input.dispatchMouseEvent', {
          type: s('type'), x: n('x'), y: n('y'),
          button: s('button') || 'none', buttons: n('buttons'),
          clickCount: n('clickCount'), modifiers: n('mod'),
        }, sid);
      } else if (evt.t === 'w') {
        await this.cmd('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: n('x'), y: n('y'), deltaX: n('dx'), deltaY: n('dy'), modifiers: n('mod'),
        }, sid);
      } else if (evt.t === 'k') {
        await this.cmd('Input.dispatchKeyEvent', {
          type: s('type'), key: s('key'), code: s('code'),
          windowsVirtualKeyCode: n('keyCode'), text: s('text'), modifiers: n('mod'), autoRepeat: !!evt.repeat,
        }, sid);
      }
    } catch { /* input is best-effort */ }
  }

  private startStatePolling(): void {
    this.stopStatePolling();
    this.stateTimer = setInterval(() => this.pollStateOnce(), 500);
  }
  private pollStateOnce(): void {
    if (!this.sessionId) return;
    this.cmd('Runtime.evaluate', { expression: 'window.__ytState&&window.__ytState()', returnByValue: true }, this.sessionId)
      .then((r) => {
        const v = r?.result?.result?.value;
        if (typeof v === 'string') { try { this.onPlayerState?.(JSON.parse(v)); } catch { /* ignore */ } }
      })
      .catch(() => {});
  }
  private stopStatePolling(): void {
    if (this.stateTimer) { clearInterval(this.stateTimer); this.stateTimer = undefined; }
  }

  private startQueuePolling(): void {
    this.stopQueuePolling();
    this.queueTimer = setInterval(() => void this.pollQueue(), 2000);
  }
  private stopQueuePolling(): void {
    if (this.queueTimer) { clearInterval(this.queueTimer); this.queueTimer = undefined; }
  }
  private async pollQueue(): Promise<void> {
    if (!this.sessionId || !this.onQueue) return;
    try {
      const r = await this.cmd('Runtime.evaluate', { expression: 'window.__ytQueue&&window.__ytQueue()', returnByValue: true }, this.sessionId);
      const v = r?.result?.result?.value;
      if (typeof v !== 'string') return;
      const parsed = JSON.parse(v) as { ids?: string[]; qi?: number };
      const ids = Array.isArray(parsed.ids) ? parsed.ids.slice(0, 40) : [];
      const qi = typeof parsed.qi === 'number' ? parsed.qi : 0;
      if (ids.length === 0) return;
      const key = ids.join(',') + '|' + qi;
      if (key === this.lastQueueKey) return;
      this.lastQueueKey = key;
      const current = Math.max(0, Math.min(qi, ids.length - 1));
      // Emit immediately (thumbnails + cached titles), then again once titles load.
      this.onQueue(this.queueItems(ids), current);
      await this.fetchTitles(ids);
      if (this.lastQueueKey === key) this.onQueue(this.queueItems(ids), current);
    } catch { /* ignore */ }
  }
  private queueItems(ids: string[]): { id: string; title: string; channel: string }[] {
    return ids.map((id) => ({ id, title: this.titleCache.get(id)?.title || '', channel: this.titleCache.get(id)?.channel || '' }));
  }
  private async fetchTitles(ids: string[]): Promise<void> {
    const missing = ids.filter((id) => !this.titleCache.has(id));
    const CONC = 6;
    for (let i = 0; i < missing.length; i += CONC) {
      await Promise.all(missing.slice(i, i + CONC).map(async (id) => {
        this.titleCache.set(id, await oembedMeta(id));
      }));
    }
  }

  async stop(): Promise<void> {
    this.active = false;
    this.currentId = undefined;
    this.stopStatePolling();
    this.stopQueuePolling();
    if (this.sessionId && this.screencasting) {
      await this.cmd('Page.stopScreencast', {}, this.sessionId).catch(() => {});
      this.screencasting = false;
    }
    // Navigate away so audio stops when the user leaves the video.
    if (this.sessionId) await this.cmd('Page.navigate', { url: 'about:blank' }, this.sessionId).catch(() => {});
  }

  /** Webview hidden (window minimized / view collapsed): stop streaming frames and
   *  polling so no backlog of stale frames + positions builds up. The hidden Chrome
   *  keeps playing, so audio continues — you can minimize and keep listening. */
  async pauseMirror(): Promise<void> {
    if (!this.active) return;
    this.stopQueuePolling();
    if (this.sessionId && this.screencasting) {
      await this.cmd('Page.stopScreencast', {}, this.sessionId).catch(() => {});
      this.screencasting = false;
    }
    // State polling stays on so playPos (and the cross-window lock) keeps tracking
    // the still-playing audio — otherwise a hand-off resumes from a stale time. The
    // host just doesn't forward those updates to the hidden webview (no backlog).
  }

  /** Webview visible again: restart the screencast and snap the UI to the real
   *  current track + position (no replay of the stale backlog → no "racing"). */
  async resumeMirror(): Promise<void> {
    if (!this.active || !this.sessionId) return;
    if (!this.screencasting) await this.startScreencast().catch(() => {});
    this.lastQueueKey = ''; // force the current Mix track/index to be re-pushed
    this.startStatePolling();
    this.startQueuePolling();
    this.pollStateOnce();   // immediate position/track push so the UI jumps to truth
    void this.pollQueue();
  }

  dispose(): void {
    this.stopStatePolling();
    this.stopQueuePolling();
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = undefined;
    this.sessionId = undefined;
    this.screencasting = false;
    const pid = this.proc?.pid;
    this.proc = undefined;
    if (pid !== undefined) {
      // Kill the whole Chrome process tree (renderers survive a plain kill on Windows).
      if (process.platform === 'win32') {
        try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
      } else {
        try { process.kill(pid); } catch { /* ignore */ }
      }
    }
    try { this.embedServer?.close(); } catch { /* ignore */ }
    this.embedServer = undefined;
    this.embedBase = undefined;
    // Keep the persistent profile (its cookies are the whole point); only a one-off
    // profile is discarded.
    if (this.profile && this.usingThrowaway) { try { fs.rmSync(this.profile, { recursive: true, force: true }); } catch { /* locked */ } }
  }

  // ---- internals ----

  /** Remove our offscreen Chrome window from the taskbar (Win32 tool-window). */
  private hideWindow(): void {
    const pid = this.proc?.pid;
    if (pid === undefined || process.platform !== 'win32' || this.hidden) return;
    this.hidden = true;
    try {
      const script = path.join(this.storageDir, 'hidewin.ps1');
      fs.writeFileSync(script, HIDE_PS, 'utf8');
      spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, String(pid)],
        { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      this.log('hideWindow failed: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** Sweep leftover one-off / pre-persistence profile dirs (keep the persistent one). */
  private reapOldProfiles(): void {
    // A profile a Chrome is actively using keeps getting written to, so a recent
    // mtime means "in use" and is left alone. The persistent profile is always kept.
    const cutoff = Date.now() - 3 * 60 * 1000;
    try {
      for (const name of fs.readdirSync(this.storageDir)) {
        if (name === YtMirror.PERSIST_PROFILE) continue; // keep the persistent profile
        if (!name.startsWith('yt-profile-') && !name.startsWith('yt-tmp-')) continue;
        const dir = path.join(this.storageDir, name);
        try {
          if (fs.statSync(dir).mtimeMs > cutoff) continue; // fresh → still in use somewhere
          fs.rmSync(dir, { recursive: true, force: true });
        } catch { /* locked = still in use */ }
      }
    } catch { /* storage dir may not exist yet */ }
  }

  private ensureEmbedServer(): Promise<string> {
    if (this.embedBase) return Promise.resolve(this.embedBase);
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const raw = q.get('v') ?? '';
        const id = /^[A-Za-z0-9_-]{11}$/.test(raw) ? raw : '';
        const t = Math.max(0, Math.floor(Number(q.get('t')) || 0));
        res.writeHead(id ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(id ? embedPage(id, t) : 'bad id');
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        this.embedServer = server;
        this.embedBase = `http://localhost:${(server.address() as AddressInfo).port}`;
        resolve(this.embedBase);
      });
    });
  }

  private async ensure(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.sessionId) return;
    const browser = findBrowser();
    if (!browser) { this.onState?.('nobrowser'); throw new Error('Chrome/Edge not found'); }
    this.log('launching ' + browser);
    this.reapOldProfiles();
    // Prefer the persistent profile (accumulated cookies/consent). If it is locked
    // by another VS Code window's live Chrome, the launch forwards to it and our
    // process exits early — fall back to a one-off profile just for this session.
    // (Chrome itself reclaims a STALE lock from a crashed owner, so that case still
    // lands on the persistent profile.)
    try {
      const wsUrl = await this.launch(browser, path.join(this.storageDir, YtMirror.PERSIST_PROFILE), false);
      await this.connect(wsUrl);
    } catch (e) {
      this.log('persistent profile unavailable (' + (e instanceof Error ? e.message : String(e)) + ') → one-off profile');
      this.killProc(); // don't leak a half-started Chrome from the failed attempt
      const wsUrl = await this.launch(browser, path.join(this.storageDir, 'yt-tmp-' + Date.now()), true);
      await this.connect(wsUrl);
    }
    this.hideWindow(); // drop the offscreen window from the taskbar ASAP
  }

  /** Kill the hidden Chrome process tree (renderers survive a plain kill on Windows). */
  private killProc(): void {
    const pid = this.proc?.pid;
    this.proc = undefined;
    if (pid === undefined) return;
    if (process.platform === 'win32') {
      try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
    } else {
      try { process.kill(pid); } catch { /* ignore */ }
    }
  }

  private launch(browser: string, profile: string, throwaway: boolean): Promise<string> {
    return new Promise((resolve, reject) => {
      this.hidden = false;
      this.profile = profile;
      this.usingThrowaway = throwaway;
      const args = [
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
        // CalculateNativeWinOcclusion: our window lives offscreen, so Windows marks it
        // occluded and Chrome throttles/stops its media after a grace period (~40s) —
        // the consistent "an error occurred" cutoff. Disabling the occlusion check (as
        // other VS Code YouTube players do) keeps media playing in the hidden window.
        '--disable-session-crashed-bubble', '--disable-infobars',
        '--disable-features=Translate,CalculateNativeWinOcclusion',
        '--autoplay-policy=no-user-gesture-required',
        // Keep rendering while offscreen so the screencast never freezes.
        '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--window-position=-32000,-32000', '--window-size=1280,760',
        // Open the page as an --app window (created by Chrome itself) instead of a
        // positional tab, so we can attach to it rather than CDP-creating a target.
        '--app=about:blank',
      ];
      const proc = spawn(browser, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      this.proc = proc;
      let buf = '';
      let done = false;
      const finish = (err?: Error, url?: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve(url as string);
      };
      const timer = setTimeout(() => finish(new Error('timeout launching browser')), 15000);
      proc.stderr?.on('data', (d) => {
        buf += d.toString();
        const m = buf.match(/ws:\/\/[^\s]+/);
        if (m) finish(undefined, m[0]);
      });
      proc.on('exit', () => { finish(new Error('browser exited early')); this.proc = undefined; });
      proc.on('error', (e) => finish(e));
    });
  }

  /** Attach to the page the --app window opened (retrying as it may lag the ws). */
  private async attachToAppPage(): Promise<string> {
    for (let i = 0; i < 40; i++) {
      const t = await this.cmd('Target.getTargets', {}).catch(() => undefined);
      const page = ((t?.result?.targetInfos || []) as Json[]).find((x) => x.type === 'page' && x.url !== undefined);
      if (page) {
        const a = await this.cmd('Target.attachToTarget', { targetId: page.targetId, flatten: true });
        return a.result.sessionId as string;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    // Fallback: no app page appeared → create one (previous behaviour).
    const t = await this.cmd('Target.createTarget', { url: 'about:blank' });
    const a = await this.cmd('Target.attachToTarget', { targetId: t.result.targetId as string, flatten: true });
    return a.result.sessionId as string;
  }

  private connect(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
      this.ws = ws;
      let settled = false;
      ws.on('open', () => {
        void (async () => {
          try {
            // Attach to the --app window's existing page (created by Chrome's launch,
            // not by CDP). A CDP-created target can be treated as automated and get
            // throttled/broken video streams; a normally-opened page is not.
            this.sessionId = await this.attachToAppPage();
            await this.cmd('Page.enable', {}, this.sessionId);
            // Diagnostics: surface YouTube's own error/exception logs to the output
            // channel so a playback failure shows its real cause (not a guess).
            await this.cmd('Log.enable', {}, this.sessionId).catch(() => {});
            await this.cmd('Runtime.enable', {}, this.sessionId).catch(() => {});
            settled = true;
            resolve();
          } catch (e) { settled = true; reject(e instanceof Error ? e : new Error(String(e))); }
        })();
      });
      ws.on('message', (raw) => this.onMessage(raw.toString()));
      ws.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
      ws.on('close', () => { this.ws = undefined; this.sessionId = undefined; this.screencasting = false; });
    });
  }

  private onMessage(raw: string): void {
    let m: Json;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.id && this.pending.has(m.id)) {
      const cb = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      cb(m);
      return;
    }
    if (m.method === 'Page.screencastFrame') {
      const p = m.params;
      // Ack immediately so Chrome keeps sending frames.
      this.cmd('Page.screencastFrameAck', { sessionId: p.sessionId }, m.sessionId).catch(() => {});
      this.onFrame?.({
        data: p.data,
        w: p.metadata?.deviceWidth || YtMirror.RW,
        h: p.metadata?.deviceHeight || YtMirror.RH,
        seq: ++this.seq,
      });
    } else if (m.method === 'Log.entryAdded') {
      const e = m.params?.entry;
      if (e && e.level === 'error') this.log(`[page error] ${String(e.text || '').slice(0, 300)}${e.url ? ` (${String(e.url).slice(0, 80)})` : ''}`);
    } else if (m.method === 'Runtime.consoleAPICalled') {
      const p = m.params;
      if (p?.type === 'error') {
        const text = (p.args || []).map((a: Json) => a?.value ?? a?.description ?? a?.type ?? '').join(' ').slice(0, 300);
        this.log(`[console error] ${text}`);
      }
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params?.exceptionDetails;
      this.log(`[exception] ${String(d?.exception?.description || d?.text || '').slice(0, 300)}`);
    }
  }

  private cmd(method: string, params?: Json, sessionId?: string): Promise<Json> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error('CDP not connected')); return; }
      const id = ++this.msgId;
      // A hung command (e.g. a session detaching) must not wedge forever — time it out.
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('CDP timeout: ' + method));
      }, 12000);
      this.pending.set(id, (m) => { clearTimeout(timer); (m.error ? reject(new Error(m.error.message || 'CDP error')) : resolve(m)); });
      const msg: Json = { id, method, params: params || {} };
      if (sessionId) msg.sessionId = sessionId;
      ws.send(JSON.stringify(msg));
    });
  }

  private async startScreencast(): Promise<void> {
    await this.cmd('Page.startScreencast', {
      format: 'jpeg', quality: 60, everyNthFrame: 1, maxWidth: YtMirror.RW, maxHeight: YtMirror.RH,
    }, this.sessionId);
    this.screencasting = true;
  }
}

// Sets WS_EX_TOOLWINDOW on our offscreen Chrome window(s) so they leave the
// taskbar while still rendering (no minimize/headless → video + audio keep going).
const HIDE_PS = `param([int]$ProcId)
$sig = @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class Win {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  public static List<IntPtr> ForPids(HashSet<uint> targets){
    var res = new List<IntPtr>();
    EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h, out p); if(targets.Contains(p) && IsWindowVisible(h)) res.Add(h); return true; }, IntPtr.Zero);
    return res;
  }
}
'@
Add-Type -TypeDefinition $sig -Language CSharp
function Get-TreePids($root){
  $set = New-Object 'System.Collections.Generic.HashSet[uint32]'
  [void]$set.Add([uint32]$root)
  Get-CimInstance Win32_Process -Filter "name='chrome.exe'" | Where-Object { $_.ParentProcessId -eq $root } | ForEach-Object { [void]$set.Add([uint32]$_.ProcessId) }
  return $set
}
for($i=0; $i -lt 20; $i++){
  $pids = Get-TreePids $ProcId
  $wins = [Win]::ForPids($pids)
  if($wins.Count -gt 0){
    foreach($h in $wins){
      [void][Win]::ShowWindow($h, 0)
      $ex = [Win]::GetWindowLong($h, -20)
      $ex = ($ex -bor 0x80) -band (-bnot 0x40000)
      [void][Win]::SetWindowLong($h, -20, $ex)
      [void][Win]::ShowWindow($h, 8)
    }
    break
  }
  Start-Sleep -Milliseconds 200
}`;

// Injected into youtube.com/watch (the fallback for embed-disabled videos). Blows
// the player up to fill the viewport, keeps it playing, and exposes the SAME
// __ytCtl/__ytState/__ytQueue hooks the embed uses — driving the page's own
// movie_player (identical API). Reports status != OK (e.g. age gate) as err 150.
const WATCH_BOOTSTRAP = `(function(){
  // Convince YouTube the (offscreen, never-focused) page is focused + visible, so
  // its ads and player don't bail. Runs at document-start, before YT's own scripts.
  try{
    Object.defineProperty(document,'hidden',{configurable:true,get:function(){return false;}});
    Object.defineProperty(document,'visibilityState',{configurable:true,get:function(){return 'visible';}});
    Object.defineProperty(document,'webkitHidden',{configurable:true,get:function(){return false;}});
    document.hasFocus=function(){return true;};
    window.addEventListener('visibilitychange',function(e){e.stopImmediatePropagation();},true);
  }catch(_){}
  var CSS="html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important}"
    +"ytd-masthead,#masthead-container,tp-yt-app-header{display:none!important}"
    +"#movie_player,.html5-video-player{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;z-index:2147483647!important}"
    +"video.html5-main-video,video.video-stream{width:100vw!important;height:100vh!important;left:0!important;top:0!important;object-fit:contain!important}";
  function style(){if(document.getElementById('__mf'))return;var s=document.createElement('style');s.id='__mf';s.textContent=CSS;(document.head||document.documentElement).appendChild(s);}
  var moved=false;
  function relocate(){var p=document.getElementById('movie_player');if(p&&!moved&&document.body){document.body.appendChild(p);moved=true;try{window.dispatchEvent(new Event('resize'));}catch(_){}}}
  function mp(){return document.getElementById('movie_player');}
  var S={t:0,d:0,paused:true,vol:100,muted:false,vid:'',title:'',q:'',err:0,ready:false};
  setInterval(function(){
    style();relocate();
    // Click the "Skip" button when it appears; let un-skippable ads play normally
    // (fast-forwarding the ad clip tends to make YouTube throw a playback error).
    try{var ap=mp();if(ap&&ap.classList&&ap.classList.contains('ad-showing')){
      var sb=document.querySelector('.ytp-ad-skip-button-modern,.ytp-ad-skip-button,.ytp-skip-ad-button');
      if(sb)sb.click();
    }}catch(_){}
    try{var p=mp();if(p&&p.getCurrentTime){
      S.t=p.getCurrentTime()||0;S.d=p.getDuration()||0;
      if(p.getVolume)S.vol=p.getVolume();if(p.isMuted)S.muted=p.isMuted();
      var d=p.getVideoData&&p.getVideoData();if(d){S.vid=d.video_id||S.vid;S.title=d.title||S.title;}
      S.q=p.getPlaybackQuality?p.getPlaybackQuality():'';S.ready=true;
      S.paused=p.getPlayerState?(p.getPlayerState()!==1&&p.getPlayerState()!==3):S.paused;
      if(p.getPlayerState&&p.getPlayerState()===-1&&p.playVideo){try{p.playVideo();}catch(_){}}
    }}catch(_){}
    try{var ps=window.ytInitialPlayerResponse&&window.ytInitialPlayerResponse.playabilityStatus;if(ps&&ps.status&&ps.status!=='OK')S.err=150;}catch(_){}
  },300);
  window.__ytState=function(){return JSON.stringify(S);};
  window.__ytQueue=function(){try{var p=mp();return JSON.stringify({ids:(p.getPlaylist&&p.getPlaylist())||[],qi:(p.getPlaylistIndex&&p.getPlaylistIndex())||0});}catch(_){return '{}';}};
  window.__ytCtl=function(cmd,arg){try{var p=mp();if(!p)return;
    if(cmd==='play')p.playVideo();
    else if(cmd==='pause')p.pauseVideo();
    else if(cmd==='seek')p.seekTo(arg,true);
    else if(cmd==='rel')p.seekTo((p.getCurrentTime()||0)+arg,true);
    else if(cmd==='vol'){p.setVolume(arg);if(arg>0&&p.isMuted())p.unMute();}
    else if(cmd==='mute'){p.isMuted()?p.unMute():p.mute();}
    else if(cmd==='next'){if(p.nextVideo)p.nextVideo();}
    else if(cmd==='prev'){if(p.previousVideo)p.previousVideo();}
    else if(cmd==='at'){if(p.playVideoAt)p.playVideoAt(arg);}
  }catch(_){}};
})();`;

function embedPage(id: string, start = 0): string {
  // Uses the YouTube IFrame Player API (controls:0, we draw our own) so the host
  // can drive it and read state over CDP: window.__ytCtl(cmd,arg) + __ytState().
  return `<!doctype html><html><head><meta charset="utf-8" />
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}#player{position:fixed;inset:0;width:100%;height:100%}</style>
</head><body>
<div id="player"></div>
<script>
var ID=${JSON.stringify(id)};
var player=null, S={t:0,d:0,paused:true,vol:100,muted:false,vid:ID,title:'',q:'',err:0,st:-1,ready:false};
function onYouTubeIframeAPIReady(){
  player=new YT.Player('player',{
    videoId:ID,
    playerVars:{autoplay:1,controls:0,rel:0,modestbranding:1,playsinline:1,fs:1,list:'RD'+ID,index:0${start > 0 ? `,start:${start}` : ''}},
    events:{
      onReady:function(e){S.ready=true;try{e.target.playVideo();}catch(_){}},
      onStateChange:function(e){S.paused=(e.data!==1&&e.data!==3);S.st=e.data;if(e.data===1)S.err=0;},
      onError:function(e){S.err=e.data||0;}
    }
  });
}
setInterval(function(){try{if(player&&player.getCurrentTime){S.t=player.getCurrentTime()||0;S.d=player.getDuration()||0;S.vol=player.getVolume();S.muted=player.isMuted();var d=player.getVideoData&&player.getVideoData();if(d){S.vid=d.video_id||S.vid;S.title=d.title||S.title;}S.q=(player.getPlaybackQuality&&player.getPlaybackQuality())||'';S.st=player.getPlayerState?player.getPlayerState():-1;}}catch(_){}},300);
window.__ytState=function(){return JSON.stringify(S);};
window.__ytQueue=function(){try{return JSON.stringify({ids:player.getPlaylist()||[],qi:player.getPlaylistIndex()});}catch(_){return '{}';}};
window.__ytCtl=function(cmd,arg){try{if(!player)return;
  if(cmd==='play')player.playVideo();
  else if(cmd==='pause')player.pauseVideo();
  else if(cmd==='seek')player.seekTo(arg,true);
  else if(cmd==='rel')player.seekTo((player.getCurrentTime()||0)+arg,true);
  else if(cmd==='vol'){player.setVolume(arg);if(arg>0&&player.isMuted())player.unMute();}
  else if(cmd==='mute'){player.isMuted()?player.unMute():player.mute();}
  else if(cmd==='next')player.nextVideo();
  else if(cmd==='prev')player.previousVideo();
  else if(cmd==='at')player.playVideoAt(arg);
}catch(_){}};
var t=document.createElement('script');t.src='https://www.youtube.com/iframe_api';document.head.appendChild(t);
</script>
</body></html>`;
}

function findBrowser(): string | undefined {
  const c: string[] = [];
  if (process.platform === 'win32') {
    const bases = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']];
    for (const base of bases) {
      if (!base) continue;
      c.push(path.join(base, 'Google\\Chrome\\Application\\chrome.exe'));
      c.push(path.join(base, 'Microsoft\\Edge\\Application\\msedge.exe'));
      c.push(path.join(base, 'Chromium\\Application\\chrome.exe'));
      c.push(path.join(base, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'));
    }
  } else if (process.platform === 'darwin') {
    c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    c.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    c.push('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
    c.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    c.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/snap/bin/chromium');
  }
  return c.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
}
