<p align="center">
  <img src="https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/logo.png" width="130" alt="MinFlix" />
</p>

<h1 align="center">MinFlix</h1>

<p align="center">Watch movies, series, and YouTube in a dockable VS Code panel while you code.</p>

---

**MinFlix** turns a corner of VS Code into a mini player. Browse a catalog, open a title, pick a
stream, and watch it in a panel you can dock anywhere, pop out to an editor tab, or float as
Picture-in-Picture. It also has a separate **YouTube** section for searching and watching videos in
the same panel.

It's a standalone client for the open **Stremio addon protocol**, so it does **not** require the
Stremio app. You bring your own addons; MinFlix plays what they provide.

## Features

- 🎬 **Browse and search** movies and series (posters, ratings, synopsis, cast, episodes) via Cinemeta.
- ▶️ **Play in a dockable panel**: drag it to any sidebar/panel, pop out to an editor tab, or use **Picture-in-Picture** to float the video over everything.
- 🔤 **Subtitles**: pick from addon-provided tracks, **search** languages, **load a local `.srt`/`.vtt`**, and **fine-tune sync** when they drift.
- 🎚️ **Full player controls**: seek, ±10s skip, volume, buffering %, keyboard shortcuts, fullscreen.
- 🧩 **Addon manager**: add any Stremio-compatible stream/subtitle addon by manifest URL.
- ⏯️ **Continue watching**: resume a title right where you left off.
- ◀▶ **YouTube section**: search, a real **Mix / autoplay queue** with a now-playing marker, a **corner mini-player** that keeps playing while you browse, and local history.
- 🌐 **Multi-language UI**: Indonesia and English (switch in Settings).
- 🎨 Blends into your VS Code theme, with a MinFlix purple-blue accent.

## Requirements

- **VS Code 1.85+** on **Windows, Linux, or macOS**.
- **For movies/series:** [ffmpeg](https://ffmpeg.org) (used to transcode audio VS Code can't decode).
  MinFlix downloads a static build automatically on first use on **Windows and Linux**, or reuses one
  already on your `PATH`. On **macOS**, install it once with `brew install ffmpeg`.
- **For in-panel YouTube playback:** a Chromium browser installed (**Google Chrome, Edge, Brave, or
  Chromium**). MinFlix drives a hidden background window of it to play the video inside the panel.
  Without one, YouTube **search and history still work** and videos open in your default browser instead.

No account or extra app is needed; the Stremio streaming server is downloaded on first use and run
with VS Code's own Node.

## Quick start

1. Open the **MinFlix** icon in the Activity Bar.
2. Open **Settings** (⚙) → **Addon** and add the addons you want (see below).
3. Go back, pick a movie or series, hit **Play**, choose a stream, and enjoy. 🍿
4. Or switch to the **YouTube** tab, search, and play.

## Setting up addons

MinFlix ships with only **Cinemeta** (public movie/series metadata). To actually play something and
get subtitles, add addons in **⚙ → Addon** by pasting their manifest URL:

| Need | Addon | Manifest URL |
|---|---|---|
| Subtitles | **OpenSubtitles v3** | `https://opensubtitles-v3.strem.io/manifest.json` |
| Streams | **Torrentio** | `https://torrentio.strem.fun/manifest.json` |

> **Streams are your choice.** MinFlix is a neutral player for an open protocol; which stream addons
> you install and what content you access is entirely your decision and responsibility. Prefer
> sources you're allowed to watch (your own media servers, public-domain or freely-licensed content,
> or services you subscribe to).

Once an addon is added, open any title → **Play** → the stream picker lists sources with quality,
size and seeder badges. Subtitles appear under the **CC** menu.

## How it works

VS Code's built-in media stack can decode **H.264 video** but **not AAC audio** (the format most
videos use). So for movies and series, MinFlix transcodes every stream with **ffmpeg** to an HLS
stream it *can* play (`-c:v copy` when the video is already H.264, otherwise `libx264`; audio to
**MP3**), serves it locally, and plays it with hls.js.

- A **standalone Stremio streaming server** (downloaded on first use) turns torrents into HTTP streams, so no Stremio app is needed.
- All addon/subtitle HTTP happens in the extension host (the server's CORS policy blocks the webview), while the webview just renders the player.
- **YouTube** can't be embedded inside a VS Code webview (its origin is rejected), so MinFlix plays it by mirroring a hidden local Chromium window into the panel and forwarding your clicks back to it.

## Screenshots

**Movies &amp; series**

| Browse | Detail | Player |
|:---:|:---:|:---:|
| ![Browse](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/browse.png) | ![Detail](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/detail.png) | ![Player](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/player.png) |

**YouTube**

| Home | Watch | History |
|:---:|:---:|:---:|
| ![YouTube home](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/yt-home.png) | ![YouTube watch](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/yt-watch.png) | ![YouTube history](https://raw.githubusercontent.com/AmiinRosyid1998/minflix-assets/main/screenshots/yt-history.png) |

## License

[MIT](LICENSE) © Amiin Rosyid

> MinFlix is an independent project and is not affiliated with Stremio or YouTube. "Stremio" and
> "YouTube" are trademarks of their respective owners; MinFlix is only *compatible with* the open
> Stremio addon protocol.
