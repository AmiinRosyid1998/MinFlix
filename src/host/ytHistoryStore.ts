import * as vscode from 'vscode';
import type { YtVideo } from '../common/types';

const KEY = 'minflix.ytHistory';
const MAX = 60;

/** Local, most-recent-first watch history for the YouTube section. */
export class YtHistoryStore {
  constructor(private readonly ctx: vscode.ExtensionContext) {}

  list(): YtVideo[] {
    return this.ctx.globalState.get<YtVideo[]>(KEY, []);
  }

  add(v: YtVideo): void {
    if (!v?.id) return;
    const next = [v, ...this.list().filter((x) => x.id !== v.id)].slice(0, MAX);
    void this.ctx.globalState.update(KEY, next);
  }

  clear(): void {
    void this.ctx.globalState.update(KEY, []);
  }
}
