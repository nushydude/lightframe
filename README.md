<div align="center">

# LightFrame

### Cull a thousand photos before your coffee gets cold.

A blazing-fast, keyboard-first image viewer and photo-review app for Windows. Built with Rust and Tauri, so it opens instantly and stays out of your way.

[**Download**](https://github.com/nushydude/lightframe/releases) ·
[Features](#features) ·
[Screenshots](#see-it-in-action) ·
[Format support](docs/format-support.md) ·
[Contribute](CONTRIBUTING.md)

![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078D4)
![Built with Tauri v2](https://img.shields.io/badge/built%20with-Tauri%20v2-24C8DB)
![Rust + React](https://img.shields.io/badge/Rust%20%2B%20React-%E2%9D%A4-orange)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

<img src="docs/images/viewer.jpg" alt="LightFrame viewing a photo with the thumbnail strip along the bottom" width="860">

</div>

---

## Why LightFrame?

Most photo apps want to import your photos, build a catalog and take over your library. LightFrame
doesn't. Point it at a folder, press an arrow key, and start deciding which shots are keepers.

- **Instant.** Previews appear while the full image loads. Neighbouring images are preloaded, so
  paging through a 5,000-photo shoot stays smooth.
- **Keyboard first.** Rate, favorite, mark, compare and crop with a keystroke.
  Prefer to click? The core tools are on screen too.
- **Review, don't import.** No catalog and no lock-in. Your files stay where they are, and
  your ratings are stored locally.
- **Private by default.** Your photos never leave your machine. The only network traffic is update checks and optional AI model downloads. AI tools run locally on CPU and
  download their models only when you ask for them.

## See it in action

### Fly through a whole folder

Full-bleed viewing, a thumbnail strip, 0–5 star ratings, favorites, deep zoom, slideshows and
fullscreen. All of it is one keypress away.

### Spot the keeper on the contact sheet

A virtualized grid keeps huge folders responsive. Search by filename, caption or rating, or switch to **AI** search. Bulk-select to favorite, rate, copy or move. Jump into **Duplicates**, **Tags**, **Best**
and **Faces** views to cut through a shoot.

<img src="docs/images/contact-sheet.jpg" alt="Contact sheet grid of 12 photos with search and AI tools" width="860">

### Compare side by side

2-Up, 4-Up, Split Wipe and Flicker/Diff modes make "which of these two is sharper?" a five-second
question.

<img src="docs/images/compare.jpg" alt="Two-up compare view of two photographs" width="860">

### Every action in one palette

Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to search every command, with its shortcut shown beside it.

<img src="docs/images/command-palette.png" alt="Command palette listing file and navigation commands with shortcuts" width="720">

### Make it yours

Theme, default fit, slideshow behaviour, mouse-wheel behaviour, folder auto-refresh, projector behaviour, performance mode (Fast, Balanced or Low Memory), quick
destination folders, external editor, update channel and more.

<img src="docs/images/settings.png" alt="Settings panel" width="560">

> The sample photos in these screenshots are AI-generated and are not included in the repository.

## Features

### ⚡ Speed

- Open files and folders by drag and drop, file association, CLI, recent folders and cached folder
  indexes.
- Preview-first loading with adjacent-image preloading and bounded in-memory caches.
- Fast, Balanced and Low Memory performance modes.
- Deep zoom for large JPEGs through cached viewport tiles, plus Windows-native tiled detail for
  HEIC/HEIF when the OS codec is installed.
- Large-image safety paths that avoid unsafe full-resolution decodes of huge non-JPEG files.

### ⌨️ Review and curation

- Natural filename sorting, plus date, size and random sort.
- Favorites, 0–5 star ratings, marks, curation filters and saved review presets.
- Bulk selection with batch favorite/rating updates and quick copy/move actions.
- Side-by-side compare in 2-Up, 4-Up, Split Wipe and Flicker/Diff modes.
- Projector mode: a synced fullscreen window for a second display.
- Slideshow with shuffle, repeat, direction and interval controls.

### 🔍 Inspect like a pro

- Burst grouping and sharpness analysis, with jump-to-sharpest and mark-the-rest actions.
- Live histogram, focus peaking, highlight/shadow clipping, 1:1 precision loupe and smart focus
  zoom.
- EXIF and file info with XMP sidecar support for RAW workflows, separate same-name captions, and
  embedded ComfyUI PNG prompts and recorded render settings.
- Animated GIF and WebP playback controls.

### 🤖 Optional local AI (CPU, on demand)

No model ships in the installer. Models and the runtime download only when you ask, and everything then runs on your machine. Text extraction and smart crop need no download.

- Semantic ("AI") search, and find similar images
- Duplicate detection
- Auto-tagging
- Best-shot ranking
- Face detection
- Text extraction (OCR)
- Smart crop suggestions
- Background removal

### ✂️ Light editing and file operations

- Crop preview, crop copy and overwrite, rotation preview/save, and high-quality scaled export.
- Retryable background edit queue for crop and scale jobs.
- Configurable quick destination folders, external-editor launch, reveal in file manager, copy to
  clipboard, and move to trash with undo.
- Native approval for remembered write destinations and external editors.

### 🛠 Polish

- Command palette with 45+ commands.
- Light, dark and system themes, window bounds memory, and Windows jump list integration.
- Format diagnostics, generated-cache controls, a performance telemetry overlay and support
  snapshot export.
- Built-in updates through the Tauri updater, with Stable and Preview channels.

## Supported formats

JPEG, PNG, WebP, GIF, BMP, TIFF, AVIF and SVG open out of the box. HEIC/HEIF use Windows codecs
when they are installed. RAW review works through embedded JPEG previews (RAF and NEF) and native
Windows codecs for other camera formats. See the full
[format support matrix](docs/format-support.md) for details and limits.

## Keyboard cheat sheet

| Key                                        | Action                      |
| ------------------------------------------ | --------------------------- |
| <kbd>←</kbd> / <kbd>→</kbd>                | Previous / next image       |
| <kbd>Home</kbd> / <kbd>End</kbd>           | First / last image          |
| <kbd>Alt</kbd>+<kbd>0</kbd> – <kbd>5</kbd> | Set star rating             |
| <kbd>G</kbd>                               | Toggle contact sheet        |
| <kbd>M</kbd>                               | Mark image                  |
| <kbd>0</kbd> / <kbd>1</kbd>                | Fit to screen / actual size |
| <kbd>+</kbd> / <kbd>-</kbd>                | Zoom in / out               |
| <kbd>L</kbd> / <kbd>R</kbd>                | Rotate left / right         |
| <kbd>F5</kbd>                              | Start slideshow             |
| <kbd>F11</kbd>                             | Fullscreen                  |
| <kbd>Ctrl</kbd>+<kbd>K</kbd>               | Command palette             |
| <kbd>Ctrl</kbd>+<kbd>,</kbd>               | Settings                    |
| <kbd>Delete</kbd>                          | Move to trash               |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd>               | Undo last delete            |

The command palette lists every available action and its shortcut.

## Current state

LightFrame is an actively developed Tauri desktop app with a React frontend, Rust filesystem and
image-processing commands, local settings and curation persistence, updater support and GitHub
Actions quality gates. The release workflow currently builds Windows packages only, although the
codebase uses cross-platform Tauri where possible.

The app version is maintained in `package.json`. The frontend gate's `quality:version` check
validates agreement with `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`. Follow the
[release policy](docs/LIFECYCLE.md) when updating versions.

## Installation

Windows builds are published from tagged releases as draft GitHub releases. Download the latest
Windows installer from the [Releases page](https://github.com/nushydude/lightframe/releases) when a release has been published.

Review the published release and its installer source before running it. Windows may display
SmartScreen warnings. Updater artifact signatures are separate from Windows application trust.

## Development

Prerequisites:

- Node.js 24
- pnpm 10.33.2
- Rust stable
- Tauri desktop prerequisites for your operating system

Install and run the app locally:

```bash
pnpm install
pnpm tauri dev
```

Run the frontend-only dev server:

```bash
pnpm dev
```

This serves the frontend at `http://localhost:1420`. File access, dialogs, window controls,
updates, and other desktop operations require `pnpm tauri dev`. A complete product preview requires the Tauri desktop shell. See [runtime and architecture](docs/architecture.md).

Build the frontend:

```bash
pnpm run build
```

Follow the [local desktop packaging guide](.agent/workflows/local-deployment.md) to build
installer bundles with a local-only override or the authorized release-signing configuration.

Run the Windows packaged-startup smoke test after building an unpackaged release executable:

```powershell
pnpm tauri build --no-bundle --ci
pnpm run smoke:windows
```

## Quality Gates

Frontend checks:

```bash
pnpm run format:check
pnpm run lint
pnpm run test:run
pnpm run build
pnpm run quality:audit:ci
```

Rust checks:

```bash
pnpm run ci:rust
```

Full local CI:

```bash
pnpm run ci:local
```

CI also runs a Windows packaged-startup smoke job for pull requests, `main`, and release-work
branches. It builds the release executable, launches it with seeded window-position settings, and
fails if the app exits, never shows a main window, or records a fresh Windows crash event.
The Windows smoke job and tag release build also run the Windows generated-cleanup fixture suite
before building. See the [storage and release policy](docs/LIFECYCLE.md) for cleanup and retention.

CI also runs OSV-Scanner against `pnpm-lock.yaml` and RustSec against `src-tauri/Cargo.lock`.
The current [workflow](.github/workflows/ci.yml) has no advisory ignores. The old vulnerable
`quick-xml` dependency and its exceptions were removed. Any future exception
must likewise include a linked tracking issue, an applicability rationale, and a review-by date next
to the ignore entry. Dependabot owns weekly updates for GitHub Actions, npm, and Cargo pins.
The pnpm `esbuild` override keeps Vite 7 on the first patched `0.28.x` release; remove it only when
Vite's declared range includes a non-vulnerable release and the OSV gate remains green.

The repository installs local git hooks with `pnpm install`. The pre-commit hook runs
`pnpm run commit:gate`, and the commit-msg hook enforces Conventional Commit messages.

## Release Channels

Pushing a `v*` tag triggers the release build. The workflow creates an `app-v<manifest-version>`
draft release (a separate tag from the triggering `v*` tag), and
the app's Stable update channel reads GitHub's latest published stable updater manifest.

Preview builds conventionally use semver prerelease versions/tags such as `v8.8.0-beta.1`.
The workflow marks a draft as prerelease when the triggering tag contains `-`. It does not validate
tag/manifest agreement or wait for the exact commit's CI checks. Before publication, maintainers
must verify these manually as described in [the release policy](docs/LIFECYCLE.md).
When a maintainer publishes an `app-v*` prerelease, `.github/workflows/preview-channel.yml` copies its
`latest.json` into the fixed `app-preview-channel` prerelease. Users who opt into Preview in
Settings check both that manifest and the stable `/latest` release and receive the newest version
above the installed version. If one feed fails, the other can still supply an update.

## Project Structure

- `src/` contains the React app, Zustand stores, hooks, UI components, image loading, curation,
  editing queue, telemetry, and tests.
- `src-tauri/` contains the Tauri shell, Rust commands, folder watching, native Windows codec
  integration, generated asset caches, image editing operations, and Rust tests. Curation metadata
  uses 256 incrementally updated shards with a write-ahead journal; legacy `curation.json` data is
  migrated automatically and retained as a backup.
- `.github/workflows/ci.yml` runs frontend, Rust, and Windows packaged-startup quality gates.
- `.github/workflows/release.yml` builds draft Windows stable and prerelease packages from version
  tags.
- `.github/workflows/preview-channel.yml` maintains the opt-in preview updater manifest when a
  prerelease is published.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and contribution guidance.
The [documentation index](docs/README.md) links current product, architecture, security,
release, and decision references, and identifies historical roadmap material.

## License

LightFrame is licensed under the MIT License. See [LICENSE](LICENSE) for details.
