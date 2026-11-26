import * as https from 'https';
import type { YtVideo } from '../common/types';

// Keyless YouTube access: fetch a page, pull out the embedded `ytInitialData`
// JSON, and walk it for video entries. No API key, runs in the extension host
// (no CORS). Works for search and watch-page "up next".

// Optional diagnostic sink (wired to a MinFlix output channel by the provider).
let ytLog: (s: string) => void = () => {};
export function setYtLog(fn: (s: string) => void): void { ytLog = fn; }

/** Search results for a query. */
export async function searchYouTube(query: string): Promise<YtVideo[]> {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&gl=US`;
  const vids = await videosFrom(url, 30);
  ytLog(`search "${query}" -> ${vids.length} videos`);
  return vids;
}

// YouTube no longer embeds videos in the logged-out trending/home feeds (they
// lazy-load via the internal API), so a keyless "home" seeds a search with a
// rotating evergreen term — real, current videos without an API key.
const DISCOVER_SEEDS = [
  'official music video', 'movie trailer', 'highlights', 'podcast',
  'documentary', 'live performance', 'top 10', 'review',
];

/** A discovery feed for the YouTube "home" (seeded search; keyless-reliable). */
export function trendingYouTube(): Promise<YtVideo[]> {
  const seed = DISCOVER_SEEDS[Math.floor(Math.random() * DISCOVER_SEEDS.length)];
  return searchYouTube(seed);
}

/** "Up next" / related videos for a watch page (powers the continuous play list). */
export async function relatedYouTube(id: string): Promise<YtVideo[]> {
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}&hl=en&gl=US`;
  const vids = (await videosFrom(url, 26)).filter((v) => v.id !== id);
  ytLog(`related ${id} -> ${vids.length} videos`);
  return vids;
}

/** Public oEmbed lookup for a video's title + channel (used to label queue IDs). */
export function oembedMeta(id: string): Promise<{ title: string; channel: string }> {
  return new Promise((resolve) => {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`;
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve({ title: '', channel: '' }); return; }
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ title: String(j.title || ''), channel: String(j.author_name || '') });
        } catch { resolve({ title: '', channel: '' }); }
      });
    });
    req.setTimeout(8_000, () => req.destroy());
    req.on('error', () => resolve({ title: '', channel: '' }));
  });
}

// ---- fetch + extract ----

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Fetch a page and collect videos, retrying once if the first try finds none. */
async function videosFrom(url: string, limit: number): Promise<YtVideo[]> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const html = await fetchHtml(url);
      const vidCount = (html.match(/"videoId"/g) || []).length;
      const hasData = html.includes('ytInitialData = ');
      ytLog(`GET ${url}\n  attempt ${attempt + 1}: html=${html.length}B, "videoId"x${vidCount}, ytInitialData=${hasData}`);
      const data = extractJson(html, 'ytInitialData');
      if (data) {
        const vids = collectVideos(data, limit);
        if (vids.length > 0) return vids;
      }
    } catch (e) {
      lastErr = e;
      ytLog(`  attempt ${attempt + 1} error: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (attempt === 0) await delay(500);
  }
  if (lastErr) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  return [];
}

function fetchHtml(url: string, redirectsLeft = 4): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          // Force plaintext — some runtimes default to gzip/br, which would make
          // the embedded JSON unreadable.
          'Accept-Encoding': 'identity',
          // Skip the EU consent interstitial so ytInitialData is present.
          Cookie: 'SOCS=CAI; CONSENT=YES+1',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('too many redirects'));
          return resolve(fetchHtml(new URL(res.headers.location, url).toString(), redirectsLeft - 1));
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.setTimeout(12_000, () => req.destroy(new Error('timeout fetching YouTube')));
    req.on('error', reject);
  });
}

/** Pull `<var> = {…};` JSON embedded in the HTML by matching balanced braces. */
function extractJson(html: string, varName: string): unknown {
  const marker = `${varName} = `;
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  if (start < 0) return null;
  // Brace-balance scan that respects strings/escapes (robust to `;</script>`
  // appearing inside the JSON, and to minified vs. pretty output).
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// ---- walk ----

/**
 * Recursively walk the parsed data and collect anything that looks like a video
 * entry (search `videoRenderer`, grid/trending `gridVideoRenderer`, watch-next
 * `compactVideoRenderer`, etc.). Deduped by id, original order preserved.
 */
function collectVideos(data: unknown, limit: number): YtVideo[] {
  const out: YtVideo[] = [];
  const seen = new Set<string>();
  const stack: unknown[] = [data];
  let guard = 0;

  while (stack.length && out.length < limit && guard < 200_000) {
    guard++;
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }

    const obj = node as Record<string, unknown>;
    const v = asVideo(obj);
    if (v && !seen.has(v.id)) {
      seen.add(v.id);
      out.push(v);
    }
    // Keep descending even into a matched node — children may hold more videos.
    for (const key of Object.keys(obj)) stack.push(obj[key]);
  }
  return out;
}

/** Interpret a renderer-shaped object as a video card, or return null. */
function asVideo(o: Record<string, unknown>): YtVideo | null {
  const id = o.videoId;
  if (typeof id !== 'string' || !id) return null;
  // Real video cards carry a thumbnail block; this drops endpoints and the
  // "Up next" autoplay wrapper, which have a videoId but no card thumbnail.
  if (!hasThumbnail(o.thumbnail)) return null;
  const title = text(o.title) || text(o.headline);
  if (!title) return null;
  return {
    id,
    title,
    channel: text(o.ownerText) || text(o.longBylineText) || text(o.shortBylineText),
    duration: text(o.lengthText) || '',
  };
}

/** True when a node has a `{ thumbnails: [...] }` block (marks a real video card). */
function hasThumbnail(node: unknown): boolean {
  return (
    !!node &&
    typeof node === 'object' &&
    Array.isArray((node as Record<string, unknown>).thumbnails) &&
    ((node as { thumbnails: unknown[] }).thumbnails.length > 0)
  );
}

/** Read YouTube's `{ simpleText }` / `{ runs: [{ text }] }` text shapes. */
function text(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const o = node as Record<string, unknown>;
  if (typeof o.simpleText === 'string') return o.simpleText;
  if (Array.isArray(o.runs)) {
    return o.runs
      .map((r) => (r && typeof r === 'object' ? String((r as Record<string, unknown>).text ?? '') : ''))
      .join('');
  }
  return '';
}
