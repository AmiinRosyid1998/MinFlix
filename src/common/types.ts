// Shared data shapes (type-only; erased at build) used by host and webview.
// Field names mirror the Stremio addon / Cinemeta responses.

export interface MetaPreview {
  id: string;
  type: string;
  name: string;
  poster?: string;
  posterShape?: string;
  imdbRating?: string;
  releaseInfo?: string;
  year?: string | number;
  genres?: string[];
  description?: string;
}

export interface Video {
  id: string;
  name?: string;
  title?: string;
  season?: number;
  episode?: number;
  number?: number;
  overview?: string;
  description?: string;
  thumbnail?: string;
  released?: string;
  firstAired?: string;
}

export interface MetaDetail extends MetaPreview {
  background?: string;
  logo?: string;
  cast?: string[];
  director?: string[];
  writer?: string[];
  runtime?: string;
  country?: string;
  genre?: string[];
  videos?: Video[];
}

export interface CatalogSection {
  title: string;
  catalogType: string;
  catalogId: string;
  items: MetaPreview[];
}

export interface ContinueItem {
  id: string;
  metaType: string;
  name: string;
  poster?: string;
  position: number;
  duration: number;
}

export interface SubtitleOption {
  id: string;
  lang: string;
  label: string;
  url: string;
  source?: string; // where the track came from (addon name, or "Local file")
}

export interface AddonInfo {
  url: string;
  name: string;
  resources: string[];
  types: string[];
}

/** A YouTube video surfaced by the keyless scraper (search / trending / related). */
export interface YtVideo {
  id: string;
  title: string;
  channel: string;
  duration: string;
}

/** A playable stream option returned to the picker and sent back to resolve. */
export interface StreamOption {
  key: string;
  title: string;
  source: string;
  quality?: string;
  size?: string;
  seeders?: number;
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  isHls?: boolean;
  subtitles?: SubtitleOption[];
}

export interface Playback {
  id: string;
  metaType: string;
  title: string;
  poster?: string;
  directUrl?: string;
  transcodeUrl?: string;
  isHls: boolean;
  subtitles: SubtitleOption[];
  resumePosition?: number;
  duration?: number;
  /** Movie time (seconds) this HLS stream begins at (for transcode-seek). */
  startOffset?: number;
  // Restore the viewer's choices after a view-move reload (set only on resume).
  resumeSubtitle?: string | null;
  resumeVolume?: number;
  resumeSoundOn?: boolean;
}

/** Messages host -> webview */
export type HostMessage =
  | { type: 'serverStatus'; state: string; detail?: string }
  | { type: 'home'; sections: CatalogSection[] }
  | { type: 'catalog'; catalogType: string; catalogId: string; items: MetaPreview[] }
  | { type: 'searchResults'; query: string; items: MetaPreview[] }
  | { type: 'detail'; meta: MetaDetail }
  | { type: 'streams'; metaType: string; id: string; title: string; poster?: string; items: StreamOption[] }
  | { type: 'playback'; playback: Playback }
  | { type: 'subtitleText'; trackId: string; vtt: string }
  | { type: 'prepProgress'; phase: string; encoded?: number; speed?: string; percent?: number }
  | { type: 'streamError'; message: string }
  | { type: 'addons'; items: AddonInfo[] }
  | { type: 'addonResult'; ok: boolean; message: string }
  | { type: 'continue'; items: ContinueItem[] }
  | { type: 'toast'; message: string }
  | { type: 'ytResults'; query: string; items: YtVideo[] }
  | { type: 'ytTrending'; items: YtVideo[] }
  | { type: 'ytRelated'; id: string; items: YtVideo[] }
  | { type: 'ytHistory'; items: YtVideo[] }
  | { type: 'ytFrame'; data: string; w: number; h: number; seq: number }
  | { type: 'ytMirror'; state: 'starting' | 'live' | 'nobrowser' | 'error' | 'blocked'; message?: string }
  | { type: 'ytAccount'; name: string | null }
  | { type: 'ytPlayerState'; t: number; d: number; paused: boolean; vol: number; muted: boolean; vid: string; title: string; q?: string }
  | { type: 'ytQueue'; items: YtVideo[]; current: number }
  | { type: 'ytResume'; id: string; title: string; start: number }
  | { type: 'handoff'; state: 'otherPlaying' | 'handedOff' | 'none'; kind: 'film' | 'youtube'; id: string; title: string; position: number; q?: string[]; qi?: number }
  | { type: 'error'; scope: string; message: string }
  | { type: 'reload' };

/** Messages webview -> host */
export type ClientMessage =
  | { type: 'ready' }
  | { type: 'getHome' }
  | { type: 'getCatalog'; catalogType: string; catalogId: string }
  | { type: 'search'; query: string; catalogType: string }
  | { type: 'getDetail'; metaType: string; id: string }
  | { type: 'getStreams'; metaType: string; id: string; title: string; poster?: string }
  | { type: 'resolveStream'; stream: StreamOption; metaType: string; id: string; title: string; poster?: string; runtime?: number }
  | { type: 'getSubtitleText'; url: string; trackId: string }
  | { type: 'saveProgress'; id: string; metaType: string; name: string; poster?: string; position: number; duration: number }
  | { type: 'addAddon' }
  | { type: 'manageAddons' }
  | { type: 'getAddons' }
  | { type: 'addAddonUrl'; url: string }
  | { type: 'removeAddon'; url: string }
  | { type: 'serverAction'; action: 'stop' | 'clearCache' }
  | { type: 'getContinue' }
  | { type: 'resume'; id: string; position?: number }
  | { type: 'takeoverFilm' }
  | { type: 'setLang'; lang: 'id' | 'en' }
  | { type: 'retryReencode' }
  | { type: 'seek'; time: number }
  | { type: 'setSubtitle'; trackId: string | null }
  | { type: 'setAudio'; soundOn: boolean; volume: number }
  | { type: 'checkServer' }
  | { type: 'stopPlayback' }
  | { type: 'ytSearch'; query: string }
  | { type: 'ytGetTrending' }
  | { type: 'ytGetRelated'; id: string }
  | { type: 'ytPlay'; id: string; title?: string; start?: number; q?: string[]; qi?: number }
  | { type: 'ytInput'; input: Record<string, unknown> }
  | { type: 'ytControl'; cmd: string; arg?: number }
  | { type: 'ytResize'; width: number; height: number }
  | { type: 'ytVisible'; visible: boolean }
  | { type: 'ytStop' }
  | { type: 'ytSignIn' }
  | { type: 'getYtAccount' }
  | { type: 'openUrl'; url: string }
  | { type: 'ytAddHistory'; video: YtVideo }
  | { type: 'ytGetHistory' }
  | { type: 'ytClearHistory' }
  | { type: 'openInEditor' }
  | { type: 'openLocalFile' };
