# LightFrame

LightFrame is a fast, Windows-first desktop image viewer and photo review app built with
[Tauri v2](https://v2.tauri.app/), [React](https://react.dev/), and Rust. It focuses on quick
startup, responsive keyboard navigation, large-folder review, and practical curation tools without
turning the viewer into a full photo manager.

The app version is maintained in `package.json`. The frontend gate's `quality:version` check
validates agreement with `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`. Follow the
[release policy](docs/LIFECYCLE.md) when updating versions.

## Current State

LightFrame is an actively developed Tauri desktop app with a React frontend, Rust filesystem and
image-processing commands, local settings/curation persistence, updater support, and GitHub Actions
quality gates. The release workflow currently builds Windows packages only, although the codebase
uses cross-platform Tauri where possible.

## Features

- Fast file and folder opening with drag-and-drop, CLI/file-association startup, recent folders, and
  cached folder indexes.
- Keyboard-first navigation with natural filename sorting, date/size/random sort options, fullscreen
  viewing, slideshow mode, and configurable mouse wheel behavior.
- Preview-first image loading with adjacent-image preloading, bounded in-memory caches, and
  performance modes for Fast, Balanced, and Low Memory use.
- Large-image safety paths that avoid unsafe full-resolution decodes for huge non-JPEG images.
- Deep zoom for large JPEG images through cached viewport tiles, with Windows-native tiled detail for
  HEIC/HEIF when the OS codec is available.
- Thumbnail strip and virtualized contact sheet grid for large folders.
- Favorites, 0-5 star ratings, curation filters, saved review presets, and side-by-side compare mode.
- Bulk selection in the contact sheet with batch favorite/rating updates and quick copy/move actions.
- Crop preview, crop copy, crop overwrite, rotation preview/save, high-quality scaled export, and a
  retryable background edit queue for crop/scale jobs.
- Configurable quick destination folders, external-editor launch, reveal in file manager, copy to
  clipboard, and move to trash.
- Projector mode that opens a synced fullscreen secondary window for second-display review.
- EXIF/file info panel with XMP sidecar support for RAW workflows, separate same-name captions,
  and embedded ComfyUI PNG prompts and recorded render settings.
- Settings for theme, default fit mode, slideshow behavior, folder auto-refresh, window bounds,
  projector behavior, performance mode, update channel, recent folders, quick destinations, and
  external editor.
- Format-support diagnostics, generated-cache controls, performance telemetry overlay, and support
  snapshot export.
- Built-in update checks through the Tauri updater plugin.

## Format Support

LightFrame scans and works with common image formats:

- Standard formats: JPEG, PNG, WebP, GIF, BMP, TIFF/TIF, AVIF, and SVG.
- JPEG thumbnails and bounded previews use decoder-side 1/2/4/8 reduction for supported
  sequential 8-bit RGB/YCbCr and grayscale files, then preserve EXIF orientation and the requested output
  bound. Progressive, lossless, embedded-ICC, CMYK/YCCK, malformed, truncated, or otherwise
  unsupported JPEGs use the bounded full-decode fallback; reduced decoding does not promise
  universal progressive-JPEG or latency improvements.
- HEIC/HEIF: metadata, previews, thumbnails, and deep-zoom detail use Windows Imaging Component when
  the matching Windows codecs are installed. Without native support, LightFrame falls back to browser
  rendering or clear placeholders where appropriate.
- RAF: thumbnails, previews, and dimensions use the embedded JPEG without a Windows RAW codec.
  LightFrame reads a 92-byte header and only its authoritative JPEG offset/length range (up to
  32 MiB), with the existing source-file limits (512 MiB for thumbnails/previews, 1 GiB for
  metadata) and an 8 MiB JPEG header/metadata budget. Other embedded JPEG candidates are not
  scanned. EXIF orientation is applied and embedded ICC bytes are retained in generated JPEGs,
  without colour conversion. Profiled CMYK/YCCK previews are unsupported. JPEG decoder failures
  may use labeled placeholders; container validation, resource admission, I/O, cancellation,
  source-change, and unsupported-profile errors return recoverable failures. Rejected RAF files
  never fall back to a whole-file Windows decoder. Resolution refers to the embedded preview, not sensor
  dimensions; RAF sensor decoding, demosaic, editing, and full-detail tiles are unsupported.
- NEF: classic TIFF embedded JPEG thumbnails, previews, and dimensions work without a Windows RAW
  codec. Evidence is the pinned Nikon D70s fixture; other cameras/layouts are not established.
  Directory traversal is capped at 32 IFDs, depth 8, 4096 total entries, 128 metadata reads/seeks
  and 8 MiB metadata; one JPEG range of at most 32 MiB is read. Candidates use actual JPEG pixel
  dimensions, then encoded size. IFD0 orientation overrides embedded EXIF once; when absent,
  JPEG EXIF applies. Embedded JPEG APP2 ICC bytes are preserved without colour conversion, as
  for RAF; outer TIFF ICC and camera colour metadata are not consumed. Missing,
  malformed, changed, cancelled, or over-budget containers fail recoverably without Windows
  container fallback. Dimensions describe the JPEG, not sensor pixels. BigTIFF, sensor strips,
  demosaic, RAW editing/export, and full-resolution RAW tiles are unsupported.
- Other RAW review files: DNG, CR2, CR3, NRW, ARW, SRF, SR2, ORF, RW2, PEF, and SRW appear in
  scanned folders and direct-open surfaces, including Windows file associations. On Windows,
  previews and thumbnails are attempted through native codecs; XMP sidecar metadata is shown in the
  info panel when available. `supported-image-extensions.json` is the canonical direct-open list.

The bounded TIFF-family route has this fixture-limited support matrix:

| RAW family                        | Bounded embedded JPEG support                                  | Evidence                                                                 |
| --------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------ |
| NEF                               | Classic TIFF JPEGInterchangeFormat/Length IFDs (compression 6) | Required `tiff-nikon-d70s-v1`, 3008 × 2000 embedded JPEG                 |
| DNG, CR2, ARW                     | Unsupported by this bounded route                              | No pinned native family fixtures; existing Windows codec attempts remain |
| NRW, SRF, SR2, ORF, RW2, PEF, SRW | Unsupported by this bounded route                              | No pinned native family fixtures; existing Windows codec attempts remain |
| CR3                               | Outside TIFF route                                             | Separate container family; existing Windows codec attempts remain        |

Full-detail rendering is intentionally conservative for formats that are expensive or unsafe to
decode at original size. In those cases the app prefers generated previews, placeholders, or tiled
paths when supported.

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
