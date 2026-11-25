# CineDock

Watch movies & series (with subtitles) in a dockable VS Code panel while you work.
A standalone client for the open **Stremio addon protocol** — it does **not** require
the Stremio app to be installed.

> CineDock is an independent player for an open addon protocol. Which addons you
> install and what content you access is your choice and responsibility. The default
> setup only uses Cinemeta (public movie/series metadata).

## Status

Phased build. **Current: Fase 0 — scaffold.**

- [x] Fase 0 — Project scaffold, dockable view, standalone streaming-server bootstrap
- [x] Fase 1 — Real catalog browse (Cinemeta) + design pass
- [x] Fase 2 — Playback (transcode to H.264/MP3 HLS) + subtitles + sync + PiP / pop-out
- [x] Fase 3 — Addon manager UI, subtitle offset, settings
- [x] Fase 4 — Motion polish + standalone ffmpeg auto-download

## Why transcoding

VS Code's Electron build can't decode AAC audio (only H.264 video + MP3 audio). So every
stream is transcoded with ffmpeg to an HLS stream (`-c:v copy` when already H.264, else
`libx264`; `-c:a libmp3lame`) served locally and played via hls.js. ffmpeg is taken from a
Stremio install if present, otherwise a static build is downloaded automatically on first use.

## How it works

- **Extension host (Node):** manages a standalone Stremio streaming server — downloads
  the official `server.js` bundle on first use and runs it with VS Code's own Node
  (`ELECTRON_RUN_AS_NODE`) on `127.0.0.1:11470`. All addon/subtitle HTTP happens here
  (the server's CORS policy blocks the webview origin).
- **Webview:** the UI. Plays streams in a `<video>` element pointed at the local server.

## Develop

```bash
npm install
npm run build      # or: npm run watch
```

Then press **F5** (Run CineDock) to launch an Extension Development Host. Open the
**CineDock** icon in the Activity Bar.
