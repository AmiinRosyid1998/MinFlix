import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess, execFile } from 'child_process';

// Static ffmpeg builds (GPL, include libmp3lame) for standalone use. BtbN ships
// Windows + Linux; macOS users install via PATH (brew/MacPorts) — see ensureTools.
const FFMPEG_WIN_URL = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip';
const FFMPEG_LINUX_URL = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz';
const EXE = process.platform === 'win32' ? '.exe' : '';

interface Session {
  proc: ChildProcess;
  dir: string;
}

// Seconds of video to buffer before starting playback. The prep progress bar
// fills toward this, so the percentage is meaningful (startup buffer filled).
const PREP_TARGET = 6;

/**
 * Fixes the VS Code webview's missing AAC decoder: transcodes any stream to an
 * HLS (MPEG-TS) playlist with H.264 video (copied when possible) + MP3 audio,
 * which the webview CAN play via hls.js. Serves it over a local HTTP server.
 */
export class Transcoder {
  private server?: http.Server;
  private port = 0;
  private readonly sessions = new Map<string, Session>();
  private readonly baseDir: string;
  private readonly out: vscode.OutputChannel;

  // A session folder not touched within this window is treated as a dead orphan.
  private static readonly STALE_MS = 3 * 60 * 1000;
  private touchTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.baseDir = path.join(ctx.globalStorageUri.fsPath, 'transcode');
    this.out = vscode.window.createOutputChannel('MinFlix Transcoder');
    this.cleanupOrphanSessions();
    // Keep this window's live session folders "fresh" so another VS Code window's
    // orphan sweep (globalStorage is shared) never deletes a folder we're using.
    this.touchTimer = setInterval(() => {
      const now = new Date();
      for (const s of this.sessions.values()) {
        try { fs.utimesSync(s.dir, now, now); } catch { /* ignore */ }
      }
    }, 30_000);
  }

  /**
   * Remove leftover HLS session folders. `stopAll()` only clears sessions still
   * tracked in memory; if VS Code closed mid-playback the folder is orphaned and
   * never reclaimed (it grew to 260MB in testing). Only delete STALE folders:
   * an active session in THIS or ANOTHER window is touched continuously, so a
   * recent mtime means "in use" and is left alone. ffmpeg/ffprobe are files, not
   * folders, so they're never touched here.
   */
  private cleanupOrphanSessions(): void {
    const cutoff = Date.now() - Transcoder.STALE_MS;
    try {
      for (const e of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const dir = path.join(this.baseDir, e.name);
        try {
          if (fs.statSync(dir).mtimeMs > cutoff) continue; // fresh → another window may be using it
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch { /* in use */ }
      }
    } catch { /* baseDir not created yet */ }
  }

  /** Path to ffmpeg/ffprobe: a Stremio install (Windows), else a downloaded copy. */
  private tools(): { ffmpeg: string; ffprobe: string } | undefined {
    const candidates: { ffmpeg: string; ffprobe: string }[] = [];
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA ?? '';
      candidates.push({ ffmpeg: path.join(local, 'Programs', 'stremio', 'ffmpeg.exe'), ffprobe: path.join(local, 'Programs', 'stremio', 'ffprobe.exe') });
    }
    candidates.push({ ffmpeg: path.join(this.baseDir, `ffmpeg${EXE}`), ffprobe: path.join(this.baseDir, `ffprobe${EXE}`) });
    return candidates.find((c) => fs.existsSync(c.ffmpeg) && fs.existsSync(c.ffprobe));
  }

  hasTools(): boolean {
    return !!this.tools();
  }

  /** True if a command resolves and runs (i.e. it's on the system PATH). */
  private canRun(cmd: string): Promise<boolean> {
    return new Promise((resolve) => {
      try { execFile(cmd, ['-version'], { timeout: 5000, windowsHide: true } as object, (err) => resolve(!err)); }
      catch { resolve(false); }
    });
  }

  /** Ensure ffmpeg/ffprobe exist; use the system PATH or download on first use. */
  private async ensureTools(
    onProgress?: (p: { phase: string; percent?: number }) => void,
  ): Promise<{ ffmpeg: string; ffprobe: string }> {
    const found = this.tools();
    if (found) return found;
    // System install (Stremio ships one; devs/Linux/mac usually have it on PATH).
    if (await this.canRun('ffmpeg') && await this.canRun('ffprobe')) {
      this.out.appendLine('[ffmpeg] memakai ffmpeg dari PATH sistem.');
      return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
    }
    onProgress?.({ phase: 'ffmpeg', percent: 0 });
    if (process.platform === 'win32') await this.downloadFfmpeg(FFMPEG_WIN_URL, 'zip', onProgress);
    else if (process.platform === 'linux') await this.downloadFfmpeg(FFMPEG_LINUX_URL, 'tarxz', onProgress);
    else throw new Error('ffmpeg tidak ditemukan. Pasang dulu: brew install ffmpeg');
    const after = this.tools();
    if (!after) throw new Error('Gagal menyiapkan ffmpeg.');
    return after;
  }

  private async downloadFfmpeg(url: string, kind: 'zip' | 'tarxz', onProgress?: (p: { phase: string; percent?: number }) => void): Promise<void> {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const archive = path.join(this.baseDir, kind === 'zip' ? 'ffmpeg.zip' : 'ffmpeg.tar.xz');
    const extract = path.join(this.baseDir, 'ffmpeg-dl');
    this.out.appendLine('[ffmpeg] mengunduh build statis (sekali saja)…');
    await this.downloadFile(url, archive, onProgress);
    this.out.appendLine('[ffmpeg] mengekstrak…');
    fs.rmSync(extract, { recursive: true, force: true });
    fs.mkdirSync(extract, { recursive: true });
    if (kind === 'zip') await this.extractZip(archive, extract);
    else await this.extractTarXz(archive, extract);
    const ff = this.findExe(extract, `ffmpeg${EXE}`);
    const fp = this.findExe(extract, `ffprobe${EXE}`);
    if (!ff || !fp) throw new Error(`ffmpeg${EXE}/ffprobe${EXE} tidak ditemukan dalam arsip.`);
    const outFf = path.join(this.baseDir, `ffmpeg${EXE}`);
    const outFp = path.join(this.baseDir, `ffprobe${EXE}`);
    fs.copyFileSync(ff, outFf);
    fs.copyFileSync(fp, outFp);
    if (process.platform !== 'win32') { try { fs.chmodSync(outFf, 0o755); fs.chmodSync(outFp, 0o755); } catch { /* ignore */ } }
    fs.rmSync(archive, { force: true });
    fs.rmSync(extract, { recursive: true, force: true });
    this.out.appendLine('[ffmpeg] siap.');
  }

  private extractTarXz(file: string, dir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = spawn('tar', ['-xJf', file, '-C', dir]);
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`tar keluar dengan kode ${code}`))));
    });
  }

  private downloadFile(
    url: string,
    dest: string,
    onProgress?: (p: { phase: string; percent?: number }) => void,
    redirects = 5,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const lib = url.startsWith('https') ? https : http;
      const req = lib.get(url, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) return reject(new Error('too many redirects'));
          return resolve(this.downloadFile(new URL(res.headers.location, url).toString(), dest, onProgress, redirects - 1));
        }
        if (status !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${status} saat unduh ffmpeg`));
        }
        const total = Number(res.headers['content-length'] ?? 0);
        let got = 0;
        const out = fs.createWriteStream(dest);
        res.on('data', (c) => {
          got += (c as Buffer).length;
          if (total) onProgress?.({ phase: 'ffmpeg', percent: Math.round((got / total) * 100) });
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(600_000, () => req.destroy(new Error('timeout unduh ffmpeg')));
    });
  }

  private extractZip(zip: string, dir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = spawn('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`,
      ]);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ekstraksi gagal (kode ${code})`))));
      p.on('error', reject);
    });
  }

  private findExe(dir: string, name: string): string | undefined {
    let found: string | undefined;
    const walk = (d: string): void => {
      if (found) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (found) return;
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.toLowerCase() === name) found = full;
      }
    };
    walk(dir);
    return found;
  }

  private ensureHttp(): Promise<number> {
    if (this.server && this.port) return Promise.resolve(this.port);
    fs.mkdirSync(this.baseDir, { recursive: true });
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.serve(req, res));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this.server = server;
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve(this.port);
      });
    });
  }

  private serve(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '');
    const full = path.normalize(path.join(this.baseDir, rel));
    if (!full.startsWith(this.baseDir)) {
      res.statusCode = 403;
      res.end();
      return;
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const ct = full.endsWith('.m3u8')
        ? 'application/vnd.apple.mpegurl'
        : full.endsWith('.ts')
          ? 'video/mp2t'
          : 'application/octet-stream';
      res.setHeader('Content-Type', ct);
      res.setHeader('Cache-Control', 'no-cache');
      res.end(data);
    });
  }

  private probe(ffprobe: string, input: string): Promise<{ videoCodec: string; pixFmt: string; duration: number }> {
    return new Promise((resolve) => {
      execFile(
        ffprobe,
        ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt:format=duration', '-of', 'json', input],
        { timeout: 15_000 },
        (err, stdout) => {
          if (err) return resolve({ videoCodec: '', pixFmt: '', duration: 0 });
          try {
            const j = JSON.parse(stdout) as {
              streams?: Array<{ codec_name?: string; pix_fmt?: string }>;
              format?: { duration?: string };
            };
            resolve({
              videoCodec: j.streams?.[0]?.codec_name ?? '',
              pixFmt: j.streams?.[0]?.pix_fmt ?? '',
              duration: parseFloat(j.format?.duration ?? '0') || 0,
            });
          } catch {
            resolve({ videoCodec: '', pixFmt: '', duration: 0 });
          }
        },
      );
    });
  }

  /** Start transcoding `mediaUrl`; resolves to the local HLS playlist URL + source duration. */
  async start(
    mediaUrl: string,
    onProgress?: (p: { phase: string; encoded?: number; speed?: string; percent?: number }) => void,
    forceReencode = false,
    seekTime = 0,
  ): Promise<{ url: string; duration: number }> {
    const tools = await this.ensureTools(onProgress);
    const port = await this.ensureHttp();
    const id = `s${Date.now().toString(36)}`;
    const dir = path.join(this.baseDir, id);
    fs.mkdirSync(dir, { recursive: true });

    onProgress?.({ phase: 'probe' });
    const { videoCodec, pixFmt, duration } = await this.probe(tools.ffprobe, mediaUrl);
    // Copy only standard 8-bit H.264 (what the webview's MSE can play); re-encode
    // HEVC, 10-bit (Hi10P yuv420p10le), 4:2:2/4:4:4, etc.
    const canCopy = !forceReencode && videoCodec === 'h264' && ['yuv420p', 'yuvj420p'].includes(pixFmt);
    const videoArgs = canCopy
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p'];

    // Keep the read alive if the torrent-backed HTTP source stalls while buffering.
    const inputArgs = /^https?:/i.test(mediaUrl)
      ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5']
      : [];

    const args = [
      '-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats',
      ...inputArgs,
      ...(seekTime > 0 ? ['-ss', String(Math.floor(seekTime))] : []), // transcode-seek: start at this movie time
      '-i', mediaUrl,
      ...videoArgs,
      '-c:a', 'libmp3lame', '-b:a', '192k', '-ac', '2',
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
      '-hls_playlist_type', 'event', '-hls_segment_type', 'mpegts',
      '-hls_segment_filename', path.join(dir, 'seg%05d.ts'),
      path.join(dir, 'out.m3u8'),
    ];

    this.out.appendLine(`[xcode ${id}] ${videoCodec || '?'}/${pixFmt || '?'} video:${canCopy ? 'copy' : 're-encode'} audio:mp3  ${mediaUrl.slice(0, 80)}`);
    onProgress?.({ phase: 'transcode' });
    const proc = spawn(tools.ffmpeg, args);
    let errTail = '';
    let encoded = 0;
    let speed = '';
    proc.stdout?.on('data', (d) => {
      for (const line of String(d).split('\n')) {
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const k = line.slice(0, eq);
        const v = line.slice(eq + 1).trim();
        if (k === 'out_time') {
          const s = parseTs(v);
          if (!isNaN(s)) encoded = s;
        } else if (k === 'speed') {
          speed = v;
        } else if (k === 'progress') {
          onProgress?.({
            phase: 'transcode',
            encoded: Math.floor(encoded),
            speed,
            percent: Math.min(100, Math.round((encoded / PREP_TARGET) * 100)),
          });
        }
      }
    });
    proc.stderr?.on('data', (d) => {
      const s = String(d);
      errTail = (errTail + s).slice(-1000);
      this.out.append(`[xcode ${id}] ${s}`);
    });
    proc.on('exit', (code) => this.out.appendLine(`[xcode ${id}] ffmpeg exit ${code}`));
    this.sessions.set(id, { proc, dir });

    await this.waitForReady(path.join(dir, 'out.m3u8'), 90_000, proc, () => errTail, () => encoded);
    return { url: `http://127.0.0.1:${port}/${id}/out.m3u8`, duration };
  }

  /** Resolve once a startup buffer (PREP_TARGET seconds, with a playlist segment)
   *  is ready — or sooner if ffmpeg ends/times out but at least one segment exists. */
  private waitForReady(
    file: string,
    timeoutMs: number,
    proc: ChildProcess,
    getErr: () => string,
    getEncoded: () => number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      let exited = false;
      proc.on('exit', () => (exited = true));
      const hasSegment = (): boolean => {
        try {
          return fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('.ts');
        } catch {
          return false;
        }
      };
      const tick = (): void => {
        if (hasSegment() && (getEncoded() >= PREP_TARGET || exited)) return resolve();
        if (exited) {
          if (hasSegment()) return resolve();
          const detail = getErr().trim().split('\n').filter(Boolean).slice(-2).join(' | ');
          return reject(new Error(`ffmpeg gagal: ${detail || 'tidak ada pesan error'}`));
        }
        if (Date.now() > deadline) {
          if (hasSegment()) return resolve();
          return reject(new Error('Timeout menyiapkan transcode.'));
        }
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  stopAll(): void {
    for (const [id, s] of this.sessions) {
      try {
        s.proc.kill();
      } catch {
        /* ignore */
      }
      fs.rm(s.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }, () => undefined);
      this.sessions.delete(id);
    }
  }

  dispose(): void {
    if (this.touchTimer) clearInterval(this.touchTimer);
    this.stopAll();
    this.server?.close();
    this.out.dispose();
  }
}

function parseTs(s: string): number {
  const m = s.match(/(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/);
  if (!m) return NaN;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number('0.' + (m[4] ?? '0'));
}
