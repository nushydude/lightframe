# LightFrame access matrix

Current configuration and backend policy after Wave 6B (`BL-031` and `BL-032`).
Both the application IPC boundary and the Tauri capability / media-protocol isolation
boundaries are enforced.

## Tauri plugin and core capabilities

Capabilities are split per window under `src-tauri/capabilities/`:

- [`main.json`](../src-tauri/capabilities/main.json) applies exclusively to `windows: ["main"]`.
- [`secondary.json`](../src-tauri/capabilities/secondary.json) applies exclusively to `windows: ["secondary"]`.

| Permission family   | Main window (`main.json`)                                                                                   | Secondary projector window (`secondary.json`)                                                               |
| ------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Core & events       | `core:default`. Explicit close, show, focus, position, size, fullscreen query/control and title permissions | `core:default`. Explicit close, show, focus, position, size, fullscreen query/control and title permissions |
| Webviews            | `core:webview:allow-create-webview-window`                                                                  | Denied                                                                                                      |
| Dialogs             | `dialog:allow-confirm` only (native open/save dialogs are invoked from Rust)                                | Denied                                                                                                      |
| Updates and restart | `updater:default`, `process:allow-restart`                                                                  | Denied                                                                                                      |
| URL opener          | Only `ms-settings:*`, `ms-windows-store:*`, `https://www.microsoft.com/store/*`                             | Denied                                                                                                      |
| Direct reveal       | No `opener:allow-reveal-item-in-dir`. Application reveal uses backend session checks                        | Denied                                                                                                      |

## Application IPC authority

| Operation family                                                                                               | Main window                                 | Secondary window                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create/refresh/close session. Destination/output/editor grants                                                 | Native-approved selection/confirmation      | Denied (`AUTHORITY_WINDOW_DENIED`)                                                                                                                 |
| Metadata, captions, EXIF, generated preview/thumbnail/tile, scoped curation reads                              | Active session and issued image IDs         | Shared active-session reads                                                                                                                        |
| Edit, trash, transfer, clipboard, reveal, external editor, AI commands                                         | Session/image IDs and grants where required | Denied (`AUTHORITY_WINDOW_DENIED`)                                                                                                                 |
| Watcher, curation/settings writes, diagnostics, codec health, cache clear/trim/retry, executor config, updater | Main-only backend policy (`main_only`)      | Denied (`AUTHORITY_WINDOW_DENIED`)                                                                                                                 |
| Display inhibition (`acquire_slideshow_display_inhibition`, `release_slideshow_display_inhibition`)            | Main-only backend policy (`main_only`)      | Denied (`AUTHORITY_WINDOW_DENIED`)                                                                                                                 |
| Settings reads (`read_settings`)                                                                               | Full persisted `AppSettings`                | Redacted (cache-only): `recent_folders`, `quick_destinations`, `persisted_marked_folders`, `external_editor_path`, `external_editor_label` cleared |
| Per-window WebView memory target, request cancellation, client error logging, executor stats                   | Allowed                                     | Allowed (scoped to own window / bounded aggregate stats)                                                                                           |

The full registered-command policy and lifetime/containment rules are authoritative in
[folder session authority](architecture/folder-session-authority.md), implemented by
[`authority/`](../src-tauri/src/authority) and the invoke handler in
[`lib.rs`](../src-tauri/src/lib.rs).

## Media protocol isolation (`lightframe-media`)

[`tauri.conf.json`](../src-tauri/tauri.conf.json) disables Tauri's built-in `assetProtocol`
(`"enable": false`, no wildcard scope) and removes the `protocol-asset` Cargo feature. Its CSP
`img-src` permits only `'self'`, `data:`, `lightframe-media:` (`http://lightframe-media.localhost`,
`https://lightframe-media.localhost`), and `tauri.localhost`.

All image rendering goes through the custom asynchronous `lightframe-media` URI scheme protocol
implemented in [`media_protocol.rs`](../src-tauri/src/media_protocol.rs), which rejects arbitrary
filesystem paths and exposes only two strict routes to `main` and `secondary`:

1. `/session/<sessionId>/image/<imageId>` — resolves `(webview_label, sessionId, imageId)` through
   `Authority::with_authorized_image` under the `operation` read lease with canonical containment
   and symlink/reparse checks.
2. `/generated/<bucket>/<filename>` — allows only an explicit bucket allowlist
   (`thumbnails`, `previews`, `tiles`, `animation-frames`, `temp-fallback`), single-segment image
   filenames, canonical containment inside the app's generated cache directory (or isolated
   `AppDirectoriesOverride::Root` / temp fallback), and ordinary non-symlink/non-reparse files.
