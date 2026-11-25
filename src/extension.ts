import * as vscode from 'vscode';
import { ServerManager } from './host/serverManager';
import { AddonStore } from './host/addonStore';
import { ProgressStore } from './host/progressStore';
import { StremioService } from './host/stremioService';
import { Transcoder } from './host/transcoder';
import { CineDockViewProvider } from './webview/provider';

export function activate(context: vscode.ExtensionContext): void {
  const server = new ServerManager(context);
  const addons = new AddonStore(context);
  const progress = new ProgressStore(context);
  const stremio = new StremioService(addons);
  const transcoder = new Transcoder(context);
  const provider = new CineDockViewProvider(context, server, stremio, addons, progress, transcoder);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(CineDockViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    { dispose: () => transcoder.dispose() },
    vscode.commands.registerCommand('cinedock.checkServer', () => server.ensureStarted()),
    vscode.commands.registerCommand('cinedock.openInEditor', () => provider.openInEditor()),
    vscode.commands.registerCommand('cinedock.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('cinedock.addAddon', () => provider.addAddon()),
    vscode.commands.registerCommand('cinedock.manageAddons', () => provider.manageAddons()),
    vscode.commands.registerCommand('cinedock.playTest', () => provider.playTest()),
    server,
  );
}

export function deactivate(): void {
  // ServerManager is disposed via context.subscriptions.
}
