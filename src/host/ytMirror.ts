import { spawn, ChildProcess } from 'child_process';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as fs from 'fs';
import * as path from 'path';
import WebSocket from 'ws';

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
  // Fixed 16:9 render surface: the Chrome viewport is forced to this via
  // Emulation, so frames always match the (16:9) stage and click mapping is exact.
  private static readonly RW = 1280;
  private static readonly RH = 720;

  onFrame?: (f: MirrorFrame) => void;
  onState?: (s: MirrorState, msg?: string) => void;

  constructor(private readonly storageDir: string, private readonly log: (s: string) => void = () => {}) {}

  async play(id: string): Promise<void> {
    this.onState?.('starting');
    try {
      await this.ensure();
      await this.cmd('Emulation.setDeviceMetricsOverride', {
        width: YtMirror.RW, height: YtMirror.RH, deviceScaleFactor: 1, mobile: false,
      }, this.sessionId);
      // Start the screencast while still on the stable about:blank page. The first
      // navigation (about:blank → http://localhost) swaps renderer processes and
      // briefly detaches the session — starting the cast first makes it survive
      // that swap (otherwise startScreencast throws "Not attached to an active page").
      if (!this.screencasting) await this.startScreencast();
      // The real Chrome loads a localhost wrapper page that iframes the embed.
      // A top-level embed URL shows "Error 153" (no embedder origin); framed from
      // a valid http://localhost origin it plays normally.
      const base = await this.ensureEmbedServer();
      const url = `${base}/?v=${encodeURIComponent(id)}`;
      await this.cmd('Page.navigate', { url }, this.sessionId);
      this.onState?.('live');
    } catch (e) {
      this.log('play error: ' + (e instanceof Error ? e.message : String(e)));
      this.onState?.('error', e instanceof Error ? e.message : String(e));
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

  async stop(): Promise<void> {
    if (this.sessionId && this.screencasting) {
      await this.cmd('Page.stopScreencast', {}, this.sessionId).catch(() => {});
      this.screencasting = false;
    }
    // Navigate away so audio stops when the user leaves the video.
    if (this.sessionId) await this.cmd('Page.navigate', { url: 'about:blank' }, this.sessionId).catch(() => {});
  }

  dispose(): void {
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
    if (this.profile) { try { fs.rmSync(this.profile, { recursive: true, force: true }); } catch { /* locked */ } }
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

  /** Remove leftover profile dirs from previous sessions (dead ones unlock). */
  private cleanProfiles(): void {
    try {
      for (const name of fs.readdirSync(this.storageDir)) {
        if (name.startsWith('yt-profile-')) {
          try { fs.rmSync(path.join(this.storageDir, name), { recursive: true, force: true }); } catch { /* locked = still in use */ }
        }
      }
    } catch { /* storage dir may not exist yet */ }
  }

  private ensureEmbedServer(): Promise<string> {
    if (this.embedBase) return Promise.resolve(this.embedBase);
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const raw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('v') ?? '';
        const id = /^[A-Za-z0-9_-]{11}$/.test(raw) ? raw : '';
        res.writeHead(id ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(id ? embedPage(id) : 'bad id');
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
    const wsUrl = await this.launch(browser);
    await this.connect(wsUrl);
    this.hideWindow(); // drop the offscreen window from the taskbar ASAP
  }

  private launch(browser: string): Promise<string> {
    return new Promise((resolve, reject) => {
      // A UNIQUE profile each launch: a lingering Chrome from a previous session
      // would otherwise lock a shared profile and make the new launch forward to
      // it (→ "Not attached to an active page"). Clean up stale ones best-effort.
      this.cleanProfiles();
      this.hidden = false;
      const profile = path.join(this.storageDir, 'yt-profile-' + Date.now());
      this.profile = profile;
      const args = [
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
        '--disable-session-crashed-bubble', '--disable-infobars', '--disable-features=Translate',
        '--autoplay-policy=no-user-gesture-required',
        // Keep rendering while offscreen so the screencast never freezes.
        '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--window-position=-32000,-32000', '--window-size=1280,760',
        'about:blank',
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

  private connect(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
      this.ws = ws;
      let settled = false;
      ws.on('open', () => {
        void (async () => {
          try {
            const t = await this.cmd('Target.createTarget', { url: 'about:blank' });
            const targetId = t.result.targetId as string;
            const a = await this.cmd('Target.attachToTarget', { targetId, flatten: true });
            this.sessionId = a.result.sessionId as string;
            await this.cmd('Page.enable', {}, this.sessionId);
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
    }
  }

  private cmd(method: string, params?: Json, sessionId?: string): Promise<Json> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error('CDP not connected')); return; }
      const id = ++this.msgId;
      this.pending.set(id, (m) => (m.error ? reject(new Error(m.error.message || 'CDP error')) : resolve(m)));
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

function embedPage(id: string): string {
  const src =
    `https://www.youtube-nocookie.com/embed/${id}` +
    `?autoplay=1&fs=1&rel=0&modestbranding=1&playsinline=1&list=RD${id}`;
  return `<!doctype html><html><head><meta charset="utf-8" />
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}iframe{border:0;position:fixed;inset:0;width:100%;height:100%}</style>
</head><body>
<iframe src="${src}" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen></iframe>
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
