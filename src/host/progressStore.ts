import * as vscode from 'vscode';
import type { StreamOption } from '../common/types';

export interface Progress {
  id: string;
  metaType: string;
  name: string;
  poster?: string;
  position: number;
  duration: number;
  updatedAt: number;
  stream?: StreamOption;
}

const KEY = 'minflix.progress';
const MAX = 50;

/** Continue-watching store: last playback position per item id. */
export class ProgressStore {
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  private all(): Record<string, Progress> {
    return this.ctx.globalState.get<Record<string, Progress>>(KEY, {});
  }

  get(id: string): Progress | undefined {
    return this.all()[id];
  }

  async set(p: Progress): Promise<void> {
    const all = this.all();
    all[p.id] = p;
    // prune oldest beyond MAX
    const entries = Object.values(all).sort((a, b) => b.updatedAt - a.updatedAt);
    const kept: Record<string, Progress> = {};
    for (const e of entries.slice(0, MAX)) kept[e.id] = e;
    await this.ctx.globalState.update(KEY, kept);
  }

  recent(n = 12): Progress[] {
    return Object.values(this.all())
      .filter((p) => p.position > 5 && (p.duration === 0 || p.position < p.duration - 15))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, n);
  }
}
