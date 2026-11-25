import Hls from 'hls.js';
import type { Playback } from '../common/types';

interface Cue {
  start: number;
  end: number;
  text: string;
}

export interface PlayerHost {
  onBack(): void;
  send(msg: unknown): void;
  onFatal(details: string): void;
  onSeekStart(): void;
}

/** Full video player: direct-play with automatic HLS-transcode fallback,
 *  custom controls, subtitle overlay, PiP and fullscreen. */
export class Player {
  private video!: HTMLVideoElement;
  private hls?: Hls;
  private pb?: Playback;
  private cues: Cue[] = [];
  private activeSub: string | null = null;
  private localCues: Cue[] = [];
  private localSubName = '';
  private subOffset = 0; // seconds; positive = subtitles appear later (more delay)
  private usingTranscode = false;
  private lastSaved = 0;
  private hlsRecover = 0;
  private offset = 0; // movie time this HLS stream starts at (transcode-seek)
  private started = false;
  private idleTimer: number | undefined;
  private bufTimer: number | undefined;

  constructor(
    private readonly root: HTMLElement,
    private readonly host: PlayerHost,
  ) {}

  load(pb: Playback): void {
    this.pb = pb;
    this.usingTranscode = false;
    this.cues = [];
    this.activeSub = null;
    this.localCues = [];
    this.localSubName = '';
    this.subOffset = 0;
    this.lastSaved = 0;
    this.hlsRecover = 0;
    this.offset = pb.startOffset ?? 0;
    this.started = false;
    this.renderDom();
    this.bind();
    this.applyDuration();
    if (pb.isHls && pb.directUrl) this.loadHls(pb.directUrl);
    else if (pb.directUrl) this.loadDirect(pb.directUrl);
    else this.showError('Stream tidak punya sumber yang bisa diputar.');
  }

  setSubtitleText(trackId: string, vtt: string): void {
    if (trackId !== this.activeSub) return;
    this.cues = parseVtt(vtt);
    this.renderCue();
    const label = this.pb?.subtitles.find((s) => s.id === trackId)?.label ?? 'Subtitle';
    this.toast(this.cues.length > 0 ? `Subtitle "${label}" aktif` : `Subtitle "${label}" kosong / gagal dibaca`);
  }

  streamError(message: string): void {
    this.showError(message);
  }

  destroy(): void {
    this.saveProgress(true);
    window.clearTimeout(this.idleTimer);
    window.clearInterval(this.bufTimer);
    this.hls?.destroy();
    this.hls = undefined;
    if (this.video) {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    }
    this.root.innerHTML = '';
  }

  // ---------- sources ----------
  private loadDirect(url: string): void {
    this.video.src = url;
    this.video.load();
    this.ready();
  }

  private loadHls(url: string): void {
    this.hls?.destroy();
    if (Hls.isSupported()) {
      this.hls = new Hls({ maxBufferLength: 30, enableWorker: true, startPosition: 0 });
      this.hls.loadSource(url);
      this.hls.attachMedia(this.video);
      this.hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          this.toast('Jaringan transcode terputus, menyambung ulang…');
          this.hls?.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && this.hlsRecover < 2) {
          this.hlsRecover++;
          this.toast('Memulihkan pemutaran…');
          this.hls?.recoverMediaError();
        } else {
          this.hls?.destroy();
          this.host.onFatal(data.details ?? 'error tidak diketahui');
        }
      });
      this.ready();
    } else if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
      this.video.src = url;
      this.ready();
    } else {
      this.showError('Browser tidak mendukung HLS.');
    }
  }

  /** Do NOT autoplay: in the VS Code webview, autoplaying without a user
   *  gesture plays video but the browser gates audio (audioBytes stays 0).
   *  We wait for the click on the play button — that gesture unlocks sound. */
  private ready(): void {
    this.video.volume = 1;
    this.q('[data-el="big"]').classList.remove('is-hidden');
  }

  /** Muted autoplay (always allowed) so the film starts moving, then a one-click
   *  "enable sound" affordance — the click is the gesture that unlocks audio. */
  private autostart(): void {
    if (this.started) return;
    this.started = true;
    this.video.volume = 1;
    this.video.muted = true;
    void this.video
      .play()
      .then(() => { this.setUnmuteHint(true); this.updateMute(); })
      .catch(() => {
        this.started = false;
        this.video.muted = false;
        this.q('[data-el="big"]').classList.remove('is-hidden');
      });
  }

  private enableSound(): void {
    this.video.muted = false;
    this.setUnmuteHint(false);
    this.updateMute();
  }

  private setUnmuteHint(show: boolean): void {
    const btn = this.q('[data-el="unmute"]');
    if (show) btn.removeAttribute('hidden');
    else btn.setAttribute('hidden', '');
  }

  private fallbackTranscode(): void {
    if (this.usingTranscode || !this.pb?.transcodeUrl) {
      this.showError('Stream tidak bisa diputar langsung dan tidak ada opsi transcode.');
      return;
    }
    this.usingTranscode = true;
    this.toast('Codec tidak didukung — mengonversi (transcode)…');
    this.loadHls(this.pb.transcodeUrl);
  }

  // ---------- dom ----------
  private renderDom(): void {
    this.root.innerHTML = `
      <div class="player" tabindex="0">
        <video class="player__video" playsinline></video>
        <div class="player__subs" data-el="subs"></div>
        <div class="player__spinner" data-el="spinner"><span class="player__bufpct" data-el="bufpct"></span></div>
        <button class="player__big" data-el="big" title="Putar/Jeda">&#x25B6;</button>
        <button class="player__unmute" data-el="unmute" hidden>&#x1F50A; Klik untuk suara</button>
        <div class="player__toast" data-el="toast"></div>
        <div class="player__top">
          <button class="backbtn" data-el="back">&#x2190; Kembali</button>
          <div class="player__title">${escapeHtml(this.pb?.title ?? '')}</div>
        </div>
        <div class="player__menu" data-el="ccmenu" hidden>
          <input class="player__menu-search" data-el="ccsearch" placeholder="Cari bahasa…" />
          <div class="player__menu-list" data-el="ccitems"></div>
          <div class="player__sync">
            <span class="player__sync-label">Sinkron (delay)</span>
            <div class="player__sync-ctrl">
              <button class="player__sync-btn" data-el="sync-down" title="Subtitle lebih cepat (-0,5s)">&#8722;</button>
              <span class="player__sync-val" data-el="sync-val">0,0s</span>
              <button class="player__sync-btn" data-el="sync-up" title="Subtitle lebih lambat (+0,5s)">+</button>
            </div>
          </div>
          <button class="player__menu-file" data-el="ccfile">&#x1F4C1; Muat dari file (.srt/.vtt)…</button>
        </div>

        <div class="player__controls" data-el="controls">
          <div class="player__seekrow">
            <span class="player__time" data-el="cur">0:00</span>
            <input class="player__seek" data-el="seek" type="range" min="0" max="100" value="0" step="0.1" />
            <span class="player__time" data-el="dur">0:00</span>
          </div>
          <div class="player__btnrow">
            <div class="player__group">
              <button class="pbtn pbtn--skip" data-el="back10" title="Mundur 10 detik"><span>&#x21BA;</span><i>10</i></button>
              <button class="pbtn pbtn--play" data-el="play" title="Putar/Jeda">&#x25B6;</button>
              <button class="pbtn pbtn--skip" data-el="fwd10" title="Maju 10 detik"><span>&#x21BB;</span><i>10</i></button>
              <button class="pbtn" data-el="mute" title="Bisukan">&#x1F50A;</button>
              <input class="player__vol" data-el="vol" type="range" min="0" max="1" value="1" step="0.05" />
            </div>
            <div class="player__group">
              <button class="pbtn" data-el="cc" title="Subtitle">CC</button>
              <button class="pbtn" data-el="pip" title="Picture-in-Picture">&#x29C9;</button>
              <button class="pbtn" data-el="full" title="Layar penuh">&#x26F6;</button>
            </div>
          </div>
        </div>
        <input type="file" data-el="subfile" accept=".srt,.vtt,.ass,.ssa,.sub,.txt" hidden />
      </div>`;
    this.video = this.q('video') as HTMLVideoElement;
    this.buildCcMenu();
  }

  private bind(): void {
    const v = this.video;
    this.q('[data-el="big"]').addEventListener('click', () => this.toggle());
    this.q('[data-el="play"]').addEventListener('click', () => this.toggle());
    this.q('[data-el="back"]').addEventListener('click', () => { this.destroy(); this.host.onBack(); });

    v.addEventListener('click', () => this.toggle());
    v.addEventListener('play', () => this.setPlaying(true));
    v.addEventListener('pause', () => { this.setPlaying(false); this.saveProgress(true); });
    v.addEventListener('waiting', () => this.spinner(true));
    v.addEventListener('playing', () => this.spinner(false));
    v.addEventListener('canplay', () => this.spinner(false));
    v.addEventListener('loadeddata', () => this.autostart());
    v.addEventListener('loadedmetadata', () => this.onMeta());
    v.addEventListener('timeupdate', () => this.onTime());
    v.addEventListener('error', () => this.fallbackTranscode());

    const seek = this.q('[data-el="seek"]') as HTMLInputElement;
    seek.addEventListener('input', () => {
      const target = Number(seek.value);
      this.video.currentTime = Math.max(0, target - this.offset); // seek within the loaded stream
      this.q('[data-el="cur"]').textContent = fmt(target);
      this.wake();
    });
    const vol = this.q('[data-el="vol"]') as HTMLInputElement;
    vol.addEventListener('input', () => { v.volume = Number(vol.value); v.muted = Number(vol.value) === 0; });
    this.q('[data-el="mute"]').addEventListener('click', () => { v.muted = !v.muted; if (!v.muted) this.setUnmuteHint(false); this.updateMute(); });
    this.q('[data-el="unmute"]').addEventListener('click', () => this.enableSound());
    this.q('[data-el="cc"]').addEventListener('click', () => this.toggleMenu());
    this.q('[data-el="pip"]').addEventListener('click', () => this.togglePip());
    this.q('[data-el="full"]').addEventListener('click', () => this.toggleFull());
    this.q('[data-el="back10"]').addEventListener('click', () => { v.currentTime = Math.max(0, v.currentTime - 10); this.wake(); });
    this.q('[data-el="fwd10"]').addEventListener('click', () => { v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10); this.wake(); });

    const ccsearch = this.q('[data-el="ccsearch"]') as HTMLInputElement;
    ccsearch.addEventListener('input', () => this.filterCc(ccsearch.value));
    ccsearch.addEventListener('keydown', (e) => e.stopPropagation()); // don't trigger player shortcuts
    this.q('[data-el="ccfile"]').addEventListener('click', () => (this.q('[data-el="subfile"]') as HTMLInputElement).click());
    (this.q('[data-el="subfile"]') as HTMLInputElement).addEventListener('change', (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (f) this.loadLocalSub(f);
    });
    this.q('[data-el="sync-down"]').addEventListener('click', () => this.adjustSync(-0.5));
    this.q('[data-el="sync-up"]').addEventListener('click', () => this.adjustSync(0.5));

    const player = this.q('.player');
    player.addEventListener('mousemove', () => this.wake());
    player.addEventListener('keydown', (e) => this.onKey(e as KeyboardEvent));
    (player as HTMLElement).focus();
    this.wake();
  }

  // ---------- events ----------
  /** For live HLS (progressive transcode), video.duration is unreliable, so we
   *  prefer the real source duration probed by ffprobe (pb.duration). */
  private knownDuration(): number {
    const d = this.pb?.duration;
    if (d && isFinite(d) && d > 0) return d;
    return isFinite(this.video.duration) ? this.video.duration : 0;
  }

  private applyDuration(): void {
    const dur = this.knownDuration();
    (this.q('[data-el="seek"]') as HTMLInputElement).max = String(dur || 0);
    this.q('[data-el="dur"]').textContent = fmt(dur);
  }

  private onMeta(): void {
    this.applyDuration();
  }

  /** Movie time = transcode offset + local player time. */
  private movieTime(): number {
    return this.offset + this.video.currentTime;
  }

  private onTime(): void {
    const t = this.movieTime();
    (this.q('[data-el="seek"]') as HTMLInputElement).value = String(t);
    this.q('[data-el="cur"]').textContent = fmt(t);
    this.renderCue();
    if (t - this.lastSaved >= 5) this.saveProgress(false);
  }

  private renderCue(): void {
    const t = this.movieTime() - this.subOffset; // apply subtitle sync offset
    const cue = this.cues.find((c) => t >= c.start && t <= c.end);
    const el = this.q('[data-el="subs"]');
    el.innerHTML = cue ? cue.text.replace(/\n/g, '<br>') : '';
  }

  private adjustSync(delta: number): void {
    this.subOffset = Math.round((this.subOffset + delta) * 10) / 10;
    this.q('[data-el="sync-val"]').textContent = fmtOffset(this.subOffset);
    this.renderCue();
    this.toast(`Sinkron subtitle: ${fmtOffset(this.subOffset)}`);
  }

  subtitleFailed(): void {
    this.toast('Gagal memuat subtitle.');
  }

  private saveProgress(force: boolean): void {
    const dur = this.knownDuration();
    if (!this.pb || dur <= 0) return;
    const pos = this.movieTime();
    if (!force && pos - this.lastSaved < 5) return;
    this.lastSaved = pos;
    this.host.send({
      type: 'saveProgress', id: this.pb.id, metaType: this.pb.metaType, name: this.pb.title,
      poster: this.pb.poster, position: pos, duration: dur,
    });
  }

  private onKey(e: KeyboardEvent): void {
    const v = this.video;
    switch (e.key) {
      case ' ': case 'k': e.preventDefault(); this.toggle(); break;
      case 'ArrowRight': v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10); this.wake(); break;
      case 'ArrowLeft': v.currentTime = Math.max(0, v.currentTime - 10); this.wake(); break;
      case 'ArrowUp': v.volume = Math.min(1, v.volume + 0.1); break;
      case 'ArrowDown': v.volume = Math.max(0, v.volume - 0.1); break;
      case 'f': this.toggleFull(); break;
      case 'm': v.muted = !v.muted; this.updateMute(); break;
      case 'Escape': if (!document.fullscreenElement) { this.destroy(); this.host.onBack(); } break;
    }
  }

  // ---------- controls helpers ----------
  private toggle(): void {
    if (this.video.paused) {
      this.video.muted = false; // the click is the user gesture that unlocks audio
      void this.video.play().catch(() => undefined);
    } else {
      this.video.pause();
    }
  }
  private setPlaying(playing: boolean): void {
    const glyph = playing ? '❙❙' : '▶';
    this.q('[data-el="play"]').innerHTML = glyph;
    this.q('[data-el="big"]').classList.toggle('is-hidden', playing);
    this.wake();
  }
  private spinner(on: boolean): void {
    this.q('[data-el="spinner"]').classList.toggle('is-on', on);
    window.clearInterval(this.bufTimer);
    if (on) {
      this.updateBuffer();
      this.bufTimer = window.setInterval(() => this.updateBuffer(), 400);
    } else {
      this.q('[data-el="bufpct"]').textContent = '';
    }
  }

  /** While stalled, show how full the forward buffer is (toward a ~4s goal). */
  private updateBuffer(): void {
    const v = this.video;
    let ahead = 0;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) {
        ahead = v.buffered.end(i) - v.currentTime;
        break;
      }
    }
    const pct = Math.min(100, Math.round((ahead / 4) * 100));
    this.q('[data-el="bufpct"]').textContent = `Memuat… ${pct}%`;
  }
  private updateMute(): void {
    this.q('[data-el="mute"]').innerHTML = this.video.muted || this.video.volume === 0 ? '\u{1F507}' : '\u{1F50A}';
    (this.q('[data-el="vol"]') as HTMLInputElement).value = String(this.video.muted ? 0 : this.video.volume);
  }
  private wake(): void {
    const player = this.q('.player');
    player.classList.remove('is-idle');
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (!this.video.paused) player.classList.add('is-idle');
    }, 2600);
  }
  private toast(msg: string): void {
    const t = this.q('[data-el="toast"]');
    t.textContent = msg;
    t.classList.add('is-on');
    window.setTimeout(() => t.classList.remove('is-on'), 3200);
  }
  private showError(msg: string): void {
    this.spinner(false);
    this.q('[data-el="subs"]').innerHTML = '';
    this.toast(msg);
  }

  private async togglePip(): Promise<void> {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await this.video.requestPictureInPicture();
    } catch {
      this.toast('Picture-in-Picture tidak tersedia di sini.');
    }
  }
  private toggleFull(): void {
    const player = this.q('.player') as HTMLElement;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void player.requestFullscreen().catch(() => this.toast('Layar penuh tidak tersedia.'));
  }

  // ---------- subtitle menu ----------
  private buildCcMenu(): void {
    const list = this.q('[data-el="ccitems"]');
    const subs = this.pb?.subtitles ?? [];
    const item = (id: string, label: string): string =>
      `<button class="player__menu-item${this.activeSub === id || (id === '' && this.activeSub === null) ? ' is-active' : ''}" data-sub="${escapeHtml(id)}">${label}</button>`;
    const rows = [item('', 'Mati')];
    if (this.localSubName) rows.push(item('local', `&#x1F4C1; ${escapeHtml(this.localSubName)}`));
    for (const s of subs) rows.push(item(s.id, escapeHtml(s.label)));
    if (subs.length === 0 && !this.localSubName) {
      rows.push(`<div class="player__menu-empty">Tidak ada subtitle online. Muat dari file di bawah.</div>`);
    }
    list.innerHTML = rows.join('');
    list.querySelectorAll('.player__menu-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.q('[data-el="ccmenu"]').setAttribute('hidden', '');
        this.selectSub((btn as HTMLElement).dataset.sub as string);
      });
    });
  }

  private filterCc(q: string): void {
    const query = q.trim().toLowerCase();
    this.q('[data-el="ccitems"]').querySelectorAll('.player__menu-item').forEach((el) => {
      (el as HTMLElement).style.display = (el.textContent ?? '').toLowerCase().includes(query) ? '' : 'none';
    });
  }

  private toggleMenu(): void {
    const menu = this.q('[data-el="ccmenu"]');
    if (menu.hasAttribute('hidden')) {
      menu.removeAttribute('hidden');
      const s = this.q('[data-el="ccsearch"]') as HTMLInputElement;
      s.value = '';
      this.filterCc('');
      s.focus();
    } else {
      menu.setAttribute('hidden', '');
    }
  }

  private selectSub(id: string): void {
    if (!id) {
      this.activeSub = null;
      this.cues = [];
    } else if (id === 'local') {
      this.activeSub = 'local';
      this.cues = this.localCues;
    } else {
      const sub = this.pb?.subtitles.find((s) => s.id === id);
      if (!sub) return;
      this.activeSub = id;
      this.cues = [];
      this.toast(`Memuat subtitle "${sub.label}"…`);
      this.host.send({ type: 'getSubtitleText', url: sub.url, trackId: id });
    }
    this.renderCue();
    this.buildCcMenu();
  }

  private loadLocalSub(file: File): void {
    const reader = new FileReader();
    reader.onload = () => {
      const cues = parseVtt(String(reader.result ?? ''));
      if (cues.length === 0) {
        this.toast('Subtitle tidak terbaca — coba format .srt atau .vtt.');
        return;
      }
      this.localCues = cues;
      this.localSubName = file.name;
      this.activeSub = 'local';
      this.cues = cues;
      this.renderCue();
      this.buildCcMenu();
      this.q('[data-el="ccmenu"]').setAttribute('hidden', '');
      this.toast(`Subtitle "${file.name}" dimuat.`);
    };
    reader.onerror = () => this.toast('Gagal membaca file subtitle.');
    reader.readAsText(file);
  }

  private q(sel: string): HTMLElement {
    return this.root.querySelector(sel) as HTMLElement;
  }
}

// ---------- helpers ----------
function fmt(s: number): string {
  if (!isFinite(s) || s < 0) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

function fmtOffset(s: number): string {
  const sign = s > 0 ? '+' : s < 0 ? '−' : '';
  return `${sign}${Math.abs(s).toFixed(1).replace('.', ',')}s`;
}

function parseVtt(text: string): Cue[] {
  const cues: Cue[] = [];
  const body = text.replace(/\r/g, '').replace(/^WEBVTT.*?\n/, '');
  for (const block of body.split('\n\n')) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const tl = lines.find((l) => l.includes('-->'));
    if (!tl) continue;
    const [a, b] = tl.split('-->');
    const start = parseTs(a);
    const end = parseTs(b);
    if (isNaN(start) || isNaN(end)) continue;
    const text2 = lines.slice(lines.indexOf(tl) + 1).join('\n').replace(/<[^>]+>/g, '');
    if (text2) cues.push({ start, end, text: text2 });
  }
  return cues;
}

function parseTs(s: string): number {
  const m = s.trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/);
  if (!m) return NaN;
  const h = Number(m[1] ?? 0), mn = Number(m[2]), sec = Number(m[3]), ms = Number(m[4].padEnd(3, '0'));
  return h * 3600 + mn * 60 + sec + ms / 1000;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
