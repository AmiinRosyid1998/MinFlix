# CineDock — Style Lock

Surface class: **App shell** (a panel the user works inside), embedded in VS Code.
Because it lives inside the editor, the palette is **inherited from the user's active
VS Code theme** via `--vscode-*` variables rather than a generated brand palette — this
is the deliberate "blend in, don't fight the theme" decision. A thin token layer sits
on top for radius/spacing/accents.

## Color contract (theme-derived)
- `--fg` = `--vscode-foreground`; `--muted` = `--vscode-descriptionForeground`
- `--bg` = `--vscode-sideBar-background`; `--surface` = `--vscode-editorWidget-background`
- `--border` = `--vscode-widget-border`
- `--accent` = `--vscode-textLink-foreground`; buttons use `--vscode-button-*`
- Fixed accents: `--gold #e8b64c` (IMDb rating only). Rating gold is decorative, always
  on a dark poster/scrim, never a text/background pairing that needs WCAG AA.
- Poster/thumbnail art is the primary visual (show-don't-tell). Every card/hero has a
  deterministic gradient fallback (`fallbackBg(name)`) so a failed image never leaves a hole.

## Type & spacing
- Font: `--vscode-font-family` (inherit). Sizes 10.5–22px; titles 600–700.
- Spacing scale: `--s1..--s6` = 4/8/12/16/24/32. Internal padding ≤ external gap.
- Radius: 10 (cards/containers), 7 (controls/buttons).

## Responsive (container queries on #app)
- Corner (<460px): poster grid `minmax(96px)`, compact hero (84px poster).
- Mid (≥460px): grid `minmax(124px)`.
- Wide editor tab (≥760px): grid `minmax(150px)`, larger hero (120px poster), roomier padding.

## Components locked (Fase 1)
nav/topbar (brand = home + server dot), searchbar, segment (Film/Serial), catalog select,
poster card (hover lift + play + rating badge), detail hero (blurred bg + poster + meta +
genre chips), play button (disabled → "Fase 2"), credits rows, episode list (season select,
16:9 thumb, S·E, 2-line overview), designed states: loading skeleton, empty, error+retry.

## Motion
Subtle only: 120–140ms hover lifts/fades, shimmer on skeletons, pulse on server dot.
Full `prefers-reduced-motion` kill-switch. No scroll-storytelling (app shell, not marketing).

## Honesty note
No image-gen used. Posters/backdrops/thumbnails are real Cinemeta/metahub art fetched at
runtime. Palette is theme-inherited by design, not generated.
