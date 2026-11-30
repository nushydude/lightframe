# LightFrame access matrix

Current configuration and backend policy, checked at `a2c59ad` (8.7.24), 2026-11-30.
Task 51's application IPC boundary is implemented. Task 52's capability and asset isolation
remains planned. This document describes the effective permissions.

## Tauri plugin and core capabilities

[`default.json`](../src-tauri/capabilities/default.json) applies the **same** capability to
both `main` and `secondary`, despite its description naming the main window.

| Permission family   | Effective scope for both windows                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| Core                | `core:default`. Explicit close, show, focus, position, size, fullscreen query/control and title permissions |
| Webviews            | `core:webview:allow-create-webview-window`                                                                  |
| Events              | Core default event access, used for projector synchronization                                               |
| Dialogs and CLI     | `dialog:default`, `cli:default`                                                                             |
| Updates and restart | `updater:default`, `process:allow-restart`                                                                  |
| URL opener          | Only `ms-settings:*`, `ms-windows-store:*`, `https://www.microsoft.com/store/*`                             |
| Direct reveal       | No `opener:allow-reveal-item-in-dir`. Application reveal uses backend session checks                        |

The projector UI does not normally expose dialogs or updates, and shared plugin capability permits access from both windows. Backend application commands separately enforce window/session
rules. Plugin capabilities alone do not describe those rules.

## Application IPC authority

| Operation family                                                                     | Main window                                 | Secondary window                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------- | -------------------------------------------- |
| Create/refresh/close session. Destination/output/editor grants                       | Native-approved selection/confirmation      | Denied                                       |
| Metadata, captions, EXIF, generated preview/thumbnail/tile, scoped curation reads    | Active session and issued image IDs         | Shared active-session reads                  |
| Edit, trash, transfer, clipboard, reveal, external editor                            | Session/image IDs and grants where required | Denied                                       |
| Watcher setup, curation writes, settings writes, diagnostics save, cache clear/retry | Main-only backend policy                    | Denied                                       |
| Settings reads, codec/executor diagnostics                                           | Fixed backend storage or aggregate state    | Available without a renderer filesystem path |

The full registered-command policy and lifetime/containment rules are authoritative in
[folder session authority](architecture/folder-session-authority.md), implemented by
[`authority/`](../src-tauri/src/authority) and the invoke handler in
[`lib.rs`](../src-tauri/src/lib.rs). Scheduler cancellation/configuration and display inhibition
are bounded controls without a renderer filesystem path and confer no session grants.

## Asset protocol gap

[`tauri.conf.json`](../src-tauri/tauri.conf.json) enables the asset protocol with
`scope: ["**"]`. Its CSP permits asset image URLs. Asset serving is therefore broadly configured.
Generated cache roots are **not** the only permitted filesystem scope. Session checks on application
commands do not narrow this separate protocol.

[Task 52](roadmap/tasks/52-tauri-capability-and-asset-isolation.md) owns splitting projector
capabilities and narrowing asset access while retaining supported original-image rendering.
Do not claim these protections are delivered until configuration and native tests establish them.
