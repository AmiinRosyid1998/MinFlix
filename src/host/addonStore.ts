import * as vscode from 'vscode';
import { getJson } from './http';

interface RawManifest {
  id?: string;
  name?: string;
  version?: string;
  resources?: Array<string | { name: string; types?: string[] }>;
  types?: string[];
}

export interface InstalledAddon {
  url: string; // base, no trailing slash, no /manifest.json
  name: string;
  resources: string[];
  types: string[];
}

const KEY = 'cinedock.addons';

/** Stores user-added Stremio addon manifest URLs (stream/subtitle sources). */
export class AddonStore {
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  list(): InstalledAddon[] {
    return this.ctx.globalState.get<InstalledAddon[]>(KEY, []);
  }

  private save(addons: InstalledAddon[]): Thenable<void> {
    return this.ctx.globalState.update(KEY, addons);
  }

  async add(input: string): Promise<InstalledAddon> {
    const base = normalizeBase(input);
    const manifest = await getJson<RawManifest>(`${base}/manifest.json`);
    const resources = (manifest.resources ?? []).map((r) => (typeof r === 'string' ? r : r.name));
    const addon: InstalledAddon = {
      url: base,
      name: manifest.name ?? base,
      resources,
      types: manifest.types ?? [],
    };
    const list = this.list().filter((a) => a.url !== base);
    list.push(addon);
    await this.save(list);
    return addon;
  }

  async remove(url: string): Promise<void> {
    await this.save(this.list().filter((a) => a.url !== url));
  }

  byResource(resource: string, type?: string): InstalledAddon[] {
    return this.list().filter(
      (a) => a.resources.includes(resource) && (!type || a.types.length === 0 || a.types.includes(type)),
    );
  }
}

function normalizeBase(input: string): string {
  let u = input.trim();
  if (u.startsWith('stremio://')) u = 'https://' + u.slice('stremio://'.length);
  u = u.replace(/\/manifest\.json.*$/i, '').replace(/\/+$/, '');
  return u;
}
