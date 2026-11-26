<p align="center">
  <img src="https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/logo.png" width="130" alt="MinFlix" />
</p>

<h1 align="center">MinFlix</h1>

<p align="center">Watch movies &amp; series â€” with subtitles â€” in a dockable VS Code panel while you work.</p>

---

**MinFlix** turns a corner of VS Code into a mini movie player. Browse a catalog, open a title,
pick a stream, and watch it in a panel you can dock anywhere, pop out to an editor tab, or float
as Picture-in-Picture while you keep coding.

It's a standalone client for the open **Stremio addon protocol** â€” it does **not** require the
Stremio app to be installed. You bring your own addons; MinFlix plays what they provide.

## Features

- ðŸŽ¬ **Browse &amp; search** movies and series (posters, ratings, synopsis, cast, episodes) via Cinemeta.
- â–¶ï¸ **Play in a dockable panel** â€” drag it to any sidebar/panel, pop out to an editor tab, or use **Picture-in-Picture** to float the video over everything.
- ðŸ”¤ **Subtitles** â€” pick from addon-provided tracks, **search** languages, **load a local `.srt`/`.vtt`**, and **fine-tune sync** (delay offset) when they drift.
- ðŸŽšï¸ **Full player controls** â€” seek, Â±10s skip, volume, buffering %, keyboard shortcuts, fullscreen.
- ðŸ§© **Addon manager** â€” add any Stremio-compatible stream/subtitle addon by manifest URL.
- â¯ï¸ **Continue watching** â€” resume a title right where you left off.
- ðŸŒ **Multi-language UI** â€” Indonesia &amp; English (switch in Settings).
- ðŸŽ¨ Blends into your VS Code theme, with a MinFlix purple-blue accent.

## Quick start

1. Open the **MinFlix** icon in the Activity Bar.
2. Open **Settings** (âš™) â†’ **Addon** and add the addons you want (see below).
3. Go back, pick a movie or series, hit **Play**, choose a stream, and enjoy. ðŸ¿

## Setting up addons

MinFlix itself ships with only **Cinemeta** (public movie/series metadata). To actually play
something and get subtitles, add addons in **âš™ â†’ Addon** by pasting their manifest URL:

| Need | Addon | Manifest URL |
|---|---|---|
| Subtitles | **OpenSubtitles v3** | `https://opensubtitles-v3.strem.io/manifest.json` |
| Streams | **Torrentio** | `https://torrentio.strem.fun/manifest.json` |

> **Streams are your choice.** MinFlix is a neutral player for an open protocol â€” which stream
> addons you install and what content you access is entirely your decision and responsibility.
> Prefer sources you're allowed to watch (your own media servers, public-domain / freely-licensed
> content, or services you subscribe to).

Once an addon is added, open any title â†’ **Play** â†’ the stream picker lists sources with quality,
size and seeder badges. Subtitles appear under the **CC** menu.

## How it works

VS Code's built-in media stack can decode **H.264 video** but **not AAC audio** (the format most
videos use). So MinFlix transcodes every stream with **ffmpeg** to an HLS stream it *can* play
(`-c:v copy` when the video is already H.264, otherwise `libx264`; audio â†’ **MP3**), serves it
locally, and plays it with hls.js.

- A **standalone Stremio streaming server** (downloaded on first use) turns torrents into HTTP streams â€” no Stremio app needed.
- **ffmpeg** is reused from a Stremio install if present, otherwise a static build is downloaded automatically on first use.
- All addon/subtitle HTTP happens in the extension host (the server's CORS policy blocks the webview), while the webview just renders the player.

## Build from source

```bash
npm install
npm run build        # or: npm run watch
```

Press **F5** to launch an Extension Development Host, or build an installable package:

```bash
npm run package      # typecheck + bump version + build + create minflix-<version>.vsix
npm run install:vsix # install it into VS Code
```

## Screenshots

| Browse | Detail | Player |
|:---:|:---:|:---:|
| ![Browse](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/browse.png) | ![Detail](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/detail.png) | ![Player](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/player.png) |

## License

[MIT](LICENSE) Â© Amiin Rosyid

> MinFlix is an independent project and is not affiliated with Stremio. "Stremio" is a trademark of its respective owner; MinFlix is only *compatible with* the open Stremio addon protocol.

