import * as vscode from 'vscode';
import { ServerManager } from './host/serverManager';
import { AddonStore } from './host/addonStore';
import { ProgressStore } from './host/progressStore';
import { StremioService } from './host/stremioService';
import { Transcoder } from './host/transcoder';
import { YtHistoryStore } from './host/ytHistoryStore';
import { CineDockViewProvider } from './webview/provider';

export function activate(context: vscode.ExtensionContext): void {
  const server = new ServerManager(context);
  const addons = new AddonStore(context);
  const progress = new ProgressStore(context);
  const stremio = new StremioService(addons);
  const transcoder = new Transcoder(context);
  const ytHistory = new YtHistoryStore(context);
  const provider = new CineDockViewProvider(context, server, stremio, addons, progress, transcoder, ytHistory);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(CineDockViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    { dispose: () => transcoder.dispose() },
    { dispose: () => provider.dispose() },
    vscode.commands.registerCommand('minflix.checkServer', () => server.ensureStarted()),
    vscode.commands.registerCommand('minflix.openInEditor', () => provider.openInEditor()),
    vscode.commands.registerCommand('minflix.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('minflix.addAddon', () => provider.addAddon()),
    vscode.commands.registerCommand('minflix.manageAddons', () => provider.manageAddons()),
    vscode.commands.registerCommand('minflix.playTest', () => provider.playTest()),
    server,
  );
}

export function deactivate(): void {
  // ServerManager is disposed via context.subscriptions.
}
