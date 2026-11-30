import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

// Cross-window single-playback coordination. Every VS Code window runs its own
// MinFlix, but they share globalStorage, so a tiny lock file there is the single
// source of truth for "which window is playing right now". Owning the lock means
// you're playing; claiming it takes playback over (the previous owner notices it
// lost the lock on its next poll and stops). A heartbeat lets a crashed owner's
// lock go stale so it never wedges playback shut.

export interface LockState {
  owner: string;
  kind: 'film' | 'youtube';
  id: string;
  title: string;
  position: number;
  // Everything the taking-over window needs to resume this exact item.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resume: any;
  heartbeat: number;
}

const STALE_MS = 7000;   // a heartbeat older than this means the owner is gone
const POLL_MS = 1500;

export class PlaybackLock {
  readonly windowId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  private readonly file: string;
  private playing = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private current?: { kind: 'film' | 'youtube'; id: string; title: string; resume: any };
  private getPos?: () => number;
  private readonly poll: ReturnType<typeof setInterval>;
  private lastOtherKey = '';

  /** Another window claimed the slot while we were playing — stop and show "handed off". */
  onTakenOver?: (was: LockState) => void;
  /** The "someone else is playing" state changed (started / stopped / switched). */
  onOtherChanged?: (other: LockState | null) => void;

  constructor(ctx: vscode.ExtensionContext) {
    this.file = path.join(ctx.globalStorageUri.fsPath, 'playback.lock.json');
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); } catch { /* ignore */ }
    this.poll = setInterval(() => this.tick(), POLL_MS);
  }

  read(): LockState | null {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) as LockState; } catch { return null; }
  }
  private write(s: LockState | null): void {
    try { if (s) fs.writeFileSync(this.file, JSON.stringify(s)); else fs.rmSync(this.file, { force: true }); } catch { /* ignore */ }
  }

  /** The other window's current playback, if one holds a fresh lock. */
  activeOther(): LockState | null {
    const f = this.read();
    return f && f.owner !== this.windowId && Date.now() - f.heartbeat < STALE_MS ? f : null;
  }

  /** Start (or switch to) playing here — takes the slot from any other window. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  claim(c: { kind: 'film' | 'youtube'; id: string; title: string; resume: any }, getPos: () => number): void {
    this.playing = true;
    this.current = c;
    this.getPos = getPos;
    this.lastOtherKey = '';
    this.write({ ...c, owner: this.windowId, position: getPos() || 0, heartbeat: Date.now() });
  }

  /**
   * The in-progress item changed without a re-claim (e.g. a YouTube Mix
   * auto-advanced inside the mirror) — refresh the lock's metadata in place so
   * other windows show the new title. No-op unless the id/title actually moved.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateCurrent(meta: { id?: string; title?: string; resume?: any }): void {
    if (!this.playing || !this.current) return;
    const nextId = meta.id ?? this.current.id;
    const nextTitle = meta.title ?? this.current.title;
    if (nextId === this.current.id && nextTitle === this.current.title) return;
    this.current = { ...this.current, id: nextId, title: nextTitle, resume: meta.resume ?? this.current.resume };
    const f = this.read();
    if (!f || f.owner !== this.windowId) return;
    this.write({ ...f, id: this.current.id, title: this.current.title, resume: this.current.resume, heartbeat: Date.now() });
  }

  /** Update just the resume payload (e.g. the current queue) without changing id/title. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  updateResume(resume: any): void {
    if (!this.playing || !this.current) return;
    this.current = { ...this.current, resume };
    const f = this.read();
    if (!f || f.owner !== this.windowId) return;
    this.write({ ...f, resume, heartbeat: Date.now() });
  }

  release(): void {
    this.playing = false;
    this.current = undefined;
    this.getPos = undefined;
    const f = this.read();
    if (f && f.owner === this.windowId) this.write(null);
  }

  /**
   * Release the slot only if we still hold it for this exact kind. Guards against a
   * stale stop arriving after the other medium already took the slot — e.g. starting
   * a film makes the webview stop YouTube, and that late `ytStop` must not drop the
   * film lock the film just claimed. Returns whether it actually released.
   */
  releaseIfKind(kind: 'film' | 'youtube'): boolean {
    const f = this.read();
    if (!f || f.owner !== this.windowId || f.kind !== kind) return false;
    this.release();
    return true;
  }

  private tick(): void {
    const f = this.read();
    if (this.playing) {
      if (!f || f.owner !== this.windowId) {
        // Lost the lock (another window claimed it, or it was cleared) → handed off.
        const was = this.current;
        this.playing = false;
        this.current = undefined;
        if (was) this.onTakenOver?.({ ...was, owner: this.windowId, position: 0, heartbeat: 0 });
        return;
      }
      this.write({ ...f, position: this.getPos?.() ?? f.position, heartbeat: Date.now() });
      return;
    }
    const other = this.activeOther();
    const key = other ? `${other.owner}:${other.kind}:${other.id}` : '';
    if (key !== this.lastOtherKey) { this.lastOtherKey = key; this.onOtherChanged?.(other); }
    else if (other) this.onOtherChanged?.(other); // same item, newer position → keep hand-off time current
  }

  dispose(): void {
    clearInterval(this.poll);
    this.release();
  }
}
