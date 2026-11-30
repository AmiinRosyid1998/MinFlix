// Canvas that paints mirrored Chrome frames (JPEG) and forwards mouse/keyboard
// input back to the host (→ CDP → the real browser). Pairs with host/ytMirror.ts.

type InputFn = (evt: Record<string, unknown>) => void;
const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const BTN = ['left', 'middle', 'right'];
const NAV_KEYS = new Set([' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', 'Escape', 'Backspace', 'Tab']);

export class YtStream {
  readonly root: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null = null;
  private hasFrame = false;
  private drawing = false;
  private pending: { data: string; w: number; h: number } | null = null;
  private buttons = 0;
  private moveRaf = 0;
  private lastSeq = 0;
  private interactive = true; // false when docked in the mini-player (clicks expand instead)
  private resizeObs?: ResizeObserver;
  private resizeTimer = 0;
  private lastReportedW = 0;

  /** Host asks the mirror to stream at the panel's size; fired (debounced) on resize. */
  onResize?: (w: number, h: number) => void;

  setInteractive(on: boolean): void { this.interactive = on; }

  constructor(container: HTMLElement, private readonly onInput: InputFn) {
    this.root = document.createElement('div');
    this.root.className = 'ytmirror';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'ytmirror__canvas';
    this.canvas.width = 2;
    this.canvas.height = 2;
    this.canvas.tabIndex = 0;
    this.root.append(this.canvas);
    container.append(this.root);
    this.bind();
    // Report the display size (in device pixels) to the host so it streams at panel
    // resolution — a small side panel then costs a fraction of a 720p frame.
    this.resizeObs = new ResizeObserver(() => this.reportSize());
    this.resizeObs.observe(this.root);
  }

  private reportSize(): void {
    if (this.resizeTimer) return;
    this.resizeTimer = window.setTimeout(() => {
      this.resizeTimer = 0;
      const r = this.root.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2); // cap HiDPI blow-up
      const w = Math.round(r.width * dpr);
      if (Math.abs(w - this.lastReportedW) < 16) return; // ignore sub-pixel jitter
      this.lastReportedW = w;
      this.onResize?.(w, Math.round(r.height * dpr));
    }, 180);
  }

  /** Paint a base64 JPEG frame. Coalesces to one decode at a time. */
  frame(data: string, w: number, h: number, seq: number): void {
    if (seq < this.lastSeq) return;
    this.lastSeq = seq;
    this.pending = { data, w, h };
    if (!this.drawing) void this.pump();
  }

  private async pump(): Promise<void> {
    this.drawing = true;
    try {
      while (this.pending) {
        const f = this.pending;
        this.pending = null;
        const bin = atob(f.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (this.canvas.width !== bmp.width || this.canvas.height !== bmp.height) {
          this.canvas.width = bmp.width;
          this.canvas.height = bmp.height;
          this.ctx = null;
        }
        if (!this.ctx) this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
        this.ctx?.drawImage(bmp, 0, 0);
        bmp.close();
        this.hasFrame = true;
        this.root.dataset.live = '1';
      }
    } catch { /* drop a bad frame */ } finally {
      this.drawing = false;
    }
  }

  /** Current display box, for telling the host what resolution to screencast. */
  size(): { width: number; height: number } {
    const r = this.root.getBoundingClientRect();
    return { width: Math.max(2, Math.round(r.width)), height: Math.max(2, Math.round(r.height)) };
  }

  destroy(): void {
    this.resizeObs?.disconnect();
    if (this.resizeTimer) { clearTimeout(this.resizeTimer); this.resizeTimer = 0; }
    this.root.remove();
  }

  // ---- input ----
  private toPage(clientX: number, clientY: number): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    const w = this.canvas.width;
    const h = this.canvas.height;
    const x = r.width ? (clientX - r.left) / r.width * w : 0;
    const y = r.height ? (clientY - r.top) / r.height * h : 0;
    return { x: Math.max(0, Math.min(w - 1, x)), y: Math.max(0, Math.min(h - 1, y)) };
  }
  private mods(e: MouseEvent | KeyboardEvent | WheelEvent): number {
    return (e.altKey ? MOD.alt : 0) | (e.ctrlKey ? MOD.ctrl : 0) | (e.metaKey ? MOD.meta : 0) | (e.shiftKey ? MOD.shift : 0);
  }

  private bind(): void {
    const c = this.canvas;
    const live = (): boolean => this.hasFrame && this.interactive;

    c.addEventListener('mousedown', (e) => {
      if (e.button === 2 || !live()) return;
      e.preventDefault();
      c.focus({ preventScroll: true });
      this.buttons = e.buttons;
      const p = this.toPage(e.clientX, e.clientY);
      this.onInput({ t: 'm', type: 'mouseMoved', x: p.x, y: p.y, buttons: this.buttons, mod: this.mods(e) });
      this.onInput({ t: 'm', type: 'mousePressed', x: p.x, y: p.y, button: BTN[e.button] || 'left', buttons: this.buttons, clickCount: e.detail || 1, mod: this.mods(e) });
    });
    window.addEventListener('mouseup', (e) => {
      if (!this.buttons || !live()) return;
      this.buttons = e.buttons;
      const p = this.toPage(e.clientX, e.clientY);
      this.onInput({ t: 'm', type: 'mouseReleased', x: p.x, y: p.y, button: BTN[e.button] || 'left', buttons: this.buttons, clickCount: e.detail || 1, mod: this.mods(e) });
    }, true);
    c.addEventListener('mousemove', (e) => {
      if (!live()) return;
      const buttons = e.buttons;
      if (this.moveRaf) return;
      this.moveRaf = requestAnimationFrame(() => {
        this.moveRaf = 0;
        const p = this.toPage(e.clientX, e.clientY);
        this.onInput({ t: 'm', type: 'mouseMoved', x: p.x, y: p.y, buttons, mod: this.mods(e) });
      });
    });
    c.addEventListener('wheel', (e) => {
      if (!live()) return;
      e.preventDefault();
      const p = this.toPage(e.clientX, e.clientY);
      const scale = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
      this.onInput({ t: 'w', x: p.x, y: p.y, dx: e.deltaX * scale, dy: e.deltaY * scale, mod: this.mods(e) });
    }, { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());

    c.addEventListener('keydown', (e) => {
      if (!live()) return;
      if (NAV_KEYS.has(e.key)) e.preventDefault();
      const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
      this.onInput({ t: 'k', type: 'keyDown', key: e.key, code: e.code, keyCode: e.keyCode, text: printable ? e.key : (e.key === 'Enter' ? '\r' : undefined), mod: this.mods(e), repeat: e.repeat });
    });
    c.addEventListener('keyup', (e) => {
      if (!live()) return;
      this.onInput({ t: 'k', type: 'keyUp', key: e.key, code: e.code, keyCode: e.keyCode, mod: this.mods(e) });
    });
  }
}
