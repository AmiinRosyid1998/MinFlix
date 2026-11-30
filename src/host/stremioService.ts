import { getJson } from './http';
import type { AddonStore } from './addonStore';
import type { MetaPreview, MetaDetail, CatalogSection, StreamOption, SubtitleOption } from '../common/types';

/** Default metadata addon. */
const CINEMETA = 'https://v3-cinemeta.strem.io';

interface CatalogResponse {
  metas?: MetaPreview[];
}
interface MetaResponse {
  meta?: MetaDetail;
}
interface RawStream {
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  name?: string;
  title?: string;
  description?: string;
  behaviorHints?: Record<string, unknown>;
  subtitles?: Array<{ id?: string; url: string; lang: string }>;
}
interface StreamResponse {
  streams?: RawStream[];
}
interface SubResponse {
  subtitles?: Array<{ id?: string; url: string; lang: string }>;
}

/**
 * Talks to Stremio addons over HTTP from the extension host (no CORS).
 * Cinemeta for catalog/meta; user-added addons for streams/subtitles.
 */
export class StremioService {
  private readonly base = CINEMETA;

  constructor(private readonly addons: AddonStore) {}

  async getCatalog(catalogType: string, catalogId: string, extra?: string): Promise<MetaPreview[]> {
    let url = `${this.base}/catalog/${catalogType}/${catalogId}`;
    if (extra) url += `/${extra}`;
    url += '.json';
    const data = await getJson<CatalogResponse>(url);
    return data.metas ?? [];
  }

  async search(query: string, catalogType: string): Promise<MetaPreview[]> {
    return this.getCatalog(catalogType, 'top', `search=${encodeURIComponent(query)}`);
  }

  async getMeta(metaType: string, id: string): Promise<MetaDetail> {
    const data = await getJson<MetaResponse>(`${this.base}/meta/${metaType}/${id}.json`);
    if (!data.meta) throw new Error(`no metadata for ${metaType}/${id}`);
    return data.meta;
  }

  async getHome(): Promise<CatalogSection[]> {
    const wanted = [
      { title: 'Film Populer', catalogType: 'movie', catalogId: 'top' },
      { title: 'Serial Populer', catalogType: 'series', catalogId: 'top' },
    ];
    const sections = await Promise.all(
      wanted.map(async (w) => {
        try {
          return { ...w, items: (await this.getCatalog(w.catalogType, w.catalogId)).slice(0, 20) } satisfies CatalogSection;
        } catch {
          return { ...w, items: [] } satisfies CatalogSection;
        }
      }),
    );
    return sections.filter((s) => s.items.length > 0);
  }

  /** Aggregate streams for an id across all installed stream addons. */
  async getStreams(metaType: string, id: string): Promise<StreamOption[]> {
    const addons = this.addons.byResource('stream', metaType);
    const lists = await Promise.all(
      addons.map(async (a) => {
        try {
          const data = await getJson<StreamResponse>(`${a.url}/stream/${metaType}/${id}.json`);
          return (data.streams ?? []).map((s, i) => normalizeStream(s, a.name, i));
        } catch {
          return [] as StreamOption[];
        }
      }),
    );
    return lists.flat();
  }

  /** Aggregate subtitle tracks across all installed subtitle addons. */
  async getSubtitles(metaType: string, id: string): Promise<SubtitleOption[]> {
    const addons = this.addons.byResource('subtitles', metaType);
    const lists = await Promise.all(
      addons.map(async (a) => {
        try {
          const data = await getJson<SubResponse>(`${a.url}/subtitles/${metaType}/${id}.json`);
          return (data.subtitles ?? []).map((s, i) => ({
            id: s.id ?? `${a.name}-${i}`,
            lang: s.lang,
            label: langLabel(s.lang),
            url: s.url,
            source: a.name,
          }));
        } catch {
          return [] as SubtitleOption[];
        }
      }),
    );
    return dedupeSubs(lists.flat());
  }

  hasStreamAddons(): boolean {
    return this.addons.byResource('stream').length > 0;
  }
}

function normalizeStream(s: RawStream, source: string, i: number): StreamOption {
  const full = `${s.name ?? ''}\n${s.title ?? s.description ?? ''}`;
  const titleLine = (s.title || s.name || s.description || 'Stream').split('\n').find((l) => l.trim()) ?? 'Stream';
  const subs: SubtitleOption[] = (s.subtitles ?? []).map((x, j) => ({
    id: x.id ?? `${source}-${i}-${j}`,
    lang: x.lang,
    label: langLabel(x.lang),
    url: x.url,
    source,
  }));
  return {
    key: `${source}-${i}`,
    title: titleLine.slice(0, 160),
    source,
    quality: parseQuality(full),
    size: parseSize(full),
    seeders: parseSeeders(full),
    url: s.url,
    infoHash: s.infoHash,
    fileIdx: s.fileIdx ?? 0,
    isHls: !!s.url && /\.m3u8(\?|$)/i.test(s.url),
    subtitles: subs,
  };
}

function parseQuality(t: string): string | undefined {
  const m = t.match(/\b(2160p|1440p|1080p|720p|576p|480p|360p|240p)\b/i);
  if (m) return m[1].toLowerCase();
  if (/\b(4k|uhd|2160)\b/i.test(t)) return '4K';
  if (/\bcam\b/i.test(t)) return 'CAM';
  return undefined;
}

function parseSize(t: string): string | undefined {
  const m = t.match(/💾\s*([\d.]+)\s*(GB|MB|GiB|MiB)/i) ?? t.match(/\b([\d.]+)\s*(GB|MB)\b/i);
  if (!m) return undefined;
  return `${m[1]} ${m[2].toUpperCase().replace('IB', 'B')}`;
}

function parseSeeders(t: string): number | undefined {
  const m = t.match(/👤\s*(\d+)/) ?? t.match(/\b(\d+)\s*(?:seeders?|seeds)\b/i);
  return m ? Number(m[1]) : undefined;
}

function dedupeSubs(subs: SubtitleOption[]): SubtitleOption[] {
  const seen = new Set<string>();
  const out: SubtitleOption[] = [];
  for (const s of subs) {
    const k = `${s.lang}|${s.url}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

const LANGS: Record<string, string> = {
  en: 'English', eng: 'English', id: 'Indonesia', ind: 'Indonesia', es: 'Español', spa: 'Español',
  fr: 'Français', fre: 'Français', de: 'Deutsch', ger: 'Deutsch', it: 'Italiano', ita: 'Italiano',
  pt: 'Português', por: 'Português', ru: 'Русский', rus: 'Русский', ja: '日本語', jpn: '日本語',
  ko: '한국어', kor: '한국어', zh: '中文', chi: '中文', ar: 'العربية', ara: 'العربية',
  hi: 'हिन्दी', hin: 'हिन्दी', nl: 'Nederlands', tr: 'Türkçe', pl: 'Polski',
};
function langLabel(lang?: string): string {
  if (!lang) return 'Subtitle';
  return LANGS[lang.toLowerCase()] ?? lang.toUpperCase();
}
