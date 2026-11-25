import * as vscode from 'vscode';
import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';

const SERVER_URL = 'http://127.0.0.1:11470';
// Official Stremio streaming server bundle (verified byte-identical to the
// desktop install). Runs on plain Node, so CineDock does not need the app.
const SERVER_JS_CDN = 'https://dl.strem.io/server/v4.22.3/desktop/server.js';
const MIN_SERVER_BYTES = 1_000_000;

export type ServerState = 'idle' | 'downloading' | 'starting' | 'up' | 'error';

export interface ServerStatus {
  state: ServerState;
  detail?: string;
}

/**
 * Owns the standalone Stremio streaming server lifecycle: download the bundle
 * once, launch it with VS Code's own Node (ELECTRON_RUN_AS_NODE), and report
 * health. All playback/subtitle HTTP goes through this server on 127.0.0.1:11470.
 */
export class ServerManager {
  static readonly base = SERVER_URL;

  private proc?: ChildProcess;
  private _state: ServerState = 'idle';
  private readonly out: vscode.OutputChannel;
  private readonly _onDidChange = new vscode.EventEmitter<ServerStatus>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.out = vscode.window.createOutputChannel('MinFlix');
  }

  get state(): ServerState {
    return this._state;
  }

  get base(): string {
    return SERVER_URL;
  }

  // ---- URL builders (enginefs routes) ----
  /** Direct byte-range stream of a file inside a torrent. */
  streamUrl(infoHash: string, fileIdx: number): string {
    return `${SERVER_URL}/${infoHash}/${fileIdx}`;
  }
  /** On-the-fly HLS transcode of a torrent file. */
  transcodeUrlTorrent(infoHash: string, fileIdx: number): string {
    return `${SERVER_URL}/${infoHash}/${fileIdx}/hls.m3u8`;
  }
  /** On-the-fly HLS transcode of a remote media URL. */
  transcodeUrlForUrl(mediaUrl: string): string {
    return `${SERVER_URL}/url/${encodeURIComponent(mediaUrl)}/hls.m3u8`;
  }
  /** Convert any subtitle (SRT/sub/…) to WebVTT, with optional timing offset (ms). */
  subtitlesVttUrl(from: string, offsetMs?: number): string {
    let u = `${SERVER_URL}/subtitles.vtt?from=${encodeURIComponent(from)}`;
    if (offsetMs) u += `&offset=${offsetMs}`;
    return u;
  }

  private setState(state: ServerState, detail?: string): void {
    this._state = state;
    this.out.appendLine(`[server] ${state}${detail ? ` — ${detail}` : ''}`);
    this._onDidChange.fire({ state, detail });
  }

  /** Ensure the server is reachable; download + launch if needed. Idempotent. */
  async ensureStarted(): Promise<boolean> {
    try {
      if (await this.probe(1500)) {
        this.setState('up', 'already running');
        return true;
      }
      const jsPath = await this.ensureServerJs();
      await this.spawnServer(jsPath);
      const ok = await this.waitUntilUp(20_000);
      this.setState(ok ? 'up' : 'error', ok ? undefined : 'timed out waiting for server');
      return ok;
    } catch (err: unknown) {
      this.setState('error', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private serverJsUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.ctx.globalStorageUri, 'server.js');
  }

  private async ensureServerJs(): Promise<string> {
    await vscode.workspace.fs.createDirectory(this.ctx.globalStorageUri);
    const uri = this.serverJsUri();
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MIN_SERVER_BYTES) {
        return uri.fsPath;
      }
    } catch {
      // not downloaded yet
    }
    this.setState('downloading', SERVER_JS_CDN);
    const buf = await download(SERVER_JS_CDN);
    await vscode.workspace.fs.writeFile(uri, buf);
    this.out.appendLine(`[server] downloaded server.js (${buf.length} bytes)`);
    return uri.fsPath;
  }

  private async spawnServer(jsPath: string): Promise<void> {
    this.setState('starting');
    const appData = path.join(this.ctx.globalStorageUri.fsPath, 'stremio-server');
    fs.mkdirSync(appData, { recursive: true });

    // Run the bundled JS as Node via VS Code's Electron binary.
    this.proc = spawn(process.execPath, [jsPath], {
      cwd: path.dirname(jsPath),
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        NO_CORS: '1',
      },
    });
    this.proc.stdout?.on('data', (d) => this.out.append(`[srv] ${d}`));
    this.proc.stderr?.on('data', (d) => this.out.append(`[srv!] ${d}`));
    this.proc.on('exit', (code) => {
      this.out.appendLine(`[server] process exited (code=${code})`);
      this.proc = undefined;
      if (this._state !== 'idle') {
        this.setState('idle', 'server stopped');
      }
    });
  }

  private waitUntilUp(timeoutMs: number): Promise<boolean> {
    return (async () => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await this.probe(1500)) {
          return true;
        }
        await delay(500);
      }
      return false;
    })();
  }

  private probe(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(`${SERVER_URL}/settings`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        resolve(false);
      });
      req.on('error', () => resolve(false));
    });
  }

  stop(): void {
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this.proc = undefined;
    if (this._state !== 'idle') this.setState('idle', 'dihentikan pengguna');
  }

  dispose(): void {
    try {
      this.proc?.kill();
    } catch {
      /* ignore */
    }
    this._onDidChange.dispose();
    this.out.dispose();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function download(url: string, redirectsLeft = 5): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    lib
      .get(url, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('too many redirects'));
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          resolve(download(next, redirectsLeft - 1));
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} for ${url}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      })
      .on('error', reject);
  });
}
