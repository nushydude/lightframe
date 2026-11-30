# Runtime and architecture

LightFrame is one Tauri desktop application with a React/Zustand frontend and one Rust library
crate. It is Windows-first. Native codec behavior and packaged startup require Windows evidence.
This map describes `a2c59ad` (8.7.24). Roadmap plans describe future work.

## Build and runtime boundary

[`index.html`](../index.html) loads [`src/main.tsx`](../src/main.tsx) and `App`.
[`vite.config.ts`](../vite.config.ts) fixes the dev port at 1420 and emits a build manifest.
`pnpm dev` runs Vite. `pnpm run build` typechecks and writes `dist/`. The Tauri commands build the
desktop shell. [`tauri.conf.json`](../src-tauri/tauri.conf.json) uses `pnpm dev` before native dev,
and `pnpm build` before packaging `dist/`. The Rust entrypoint is
[`lib.rs`](../src-tauri/src/lib.rs), which installs plugins, managed authority/executor state,
native window events, and the registered invoke handler.

Some components call Tauri window APIs directly. Vitest supplies mocks. There is no complete
browser runtime adapter or committed browser E2E suite. Dialogs, opening, projector controls, updates, and filesystem operations need native-runtime
verification. Task 55 owns that
remaining runtime/E2E boundary. Native and browser tests answer different questions.

## Opening, viewing, and mutation

1. A backend native picker/confirmation, process argument, or OS drop authorizes a selection.
   Rust creates an ephemeral folder session and opaque image IDs. Recent paths/settings are
   display or persistence data and cannot mint authority.
2. [`folderSession.ts`](../src/services/folderSession.ts) and
   [`tauriCommands.ts`](../src/services/tauriCommands.ts) carry typed session/image references.
   [`viewerStore.ts`](../src/state/viewerStore.ts) owns view/navigation state. UI actions share
   [`commandRegistry.ts`](../src/services/commandRegistry.ts) and
   [`viewerActions.ts`](../src/services/viewerActions.ts).
3. Frontend image scheduling/caches request preview, thumbnail, or tile assets through
   [`nativeMedia.ts`](../src/services/nativeMedia.ts). The Rust executor accounts for physical
   media jobs. Resource policy bounds individual decode/edit operations. Generated files are
   returned as local assets for WebView rendering. Ordinary supported images may also render
   from original asset URLs.
4. Watcher events invalidate state. An authoritative backend refresh reconciles the session.
   File open returns the selected image before sibling refresh. Folder open prefers a live scan,
   falling back to validated index entries only when enumeration fails. Refresh preserves IDs
   for unchanged canonical paths. Renamed images receive new IDs.
5. Mutations resolve issued IDs and explicit output/destination/editor grants in Rust. Sessions
   are revalidated in workers under operation leases before IO. Main-window close revokes its
   authority and closes the projector. See the full
   [folder-session contract](../.agent/architecture/folder-session-authority.md).

The fixed `secondary` projector window shares active-session reads and synchronized image
references. Application mutation commands deny it. Tauri plugin capabilities are still shared
and asset scope is still broad. See the [access matrix](../.agent/access-matrix.md) and pending
task 52 before making a sandbox or least-privilege claim.

## Source ownership

| Area                                            | Owners                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App lifecycle, main surfaces, deferred overlays | `src/App.tsx`, `src/hooks/useAppRuntimeLifecycle.ts`, `src/components/AppViewerSurface.tsx`, `src/components/AppOverlays.tsx`                                                                                                                                                                              |
| UI state and actions                            | `src/state/`, `src/services/commandRegistry.ts`, `src/services/viewerActions.ts`                                                                                                                                                                                                                           |
| Frontend scheduling and retained assets         | [imageWorkScheduler.ts](../src/services/imageWorkScheduler.ts), [imageAssetCache.ts](../src/services/imageAssetCache.ts), [thumbnailCache.ts](../src/services/thumbnailCache.ts). [ImageCanvas.tsx](../src/components/ImageCanvas.tsx), [TiledImageRenderer.tsx](../src/components/TiledImageRenderer.tsx) |
| Session/grant trust boundary                    | `src-tauri/src/authority/`, `src/services/folderSession.ts`                                                                                                                                                                                                                                                |
| Native media scheduling                         | `src-tauri/src/media_executor.rs`. [scheduler contract](native-media-executor.md)                                                                                                                                                                                                                          |
| Decode policy, formats, generated assets        | `image_resource_policy.rs`, `raw_preview.rs`, `native_codecs.rs`, `thumbnails.rs` under `src-tauri/src/`                                                                                                                                                                                                   |
| Settings, edits and metadata operations         | `src-tauri/src/commands/`, `src-tauri/src/image_metadata.rs`                                                                                                                                                                                                                                               |
| Folder index and invalidation                   | [folder_index.rs](../src-tauri/src/folder_index.rs), [folder_watcher.rs](../src-tauri/src/folder_watcher.rs), [useFolderWatcherLifecycle.ts](../src/hooks/useFolderWatcherLifecycle.ts), [useImageNavigation.ts](../src/hooks/useImageNavigation.ts)                                                       |
| Updates                                         | `src-tauri/src/update_channels.rs`, `src/services/updateService.ts`, release workflows                                                                                                                                                                                                                     |

## Persistence and lifetime

Settings live in the fixed app config directory. Frontend settings writes serialize and expose
save failures/retry. Path-keyed curation is persisted in 256 shards with a write-ahead journal.
Legacy `curation.json` migrates with a retained backup. Windows alias matching is exact-first
and scoped to authorized records. Native-approved recent-root history is separately bounded.
Persisted recent paths, marks, and editor/destination settings are never grants.

Folder indexes and generated thumbnails/previews/tiles are caches. Cache clears retire
namespaces/epochs so stale workers cannot republish into a replacement root. In-memory image
cache budgets and native per-operation limits do not constitute a single process-wide RSS cap.
The frontend crop/scale edit queue is in memory. Crash/restart recovery of queued jobs and
unqueued drafts remains planned (tasks 66/82). Session/grant IDs are never restored on restart.

Executor telemetry is aggregate and contains no paths. A support snapshot is a different
artifact. [`diagnosticsSnapshot.ts`](../src/services/diagnosticsSnapshot.ts) includes current
image/folder paths and diagnostics. Review it before sharing. Its paths require separate privacy review from aggregate worker metrics.

## Verification boundaries

Vitest covers frontend logic and components with native mocks. Rust tests cover authority,
media policy, parsing, persistence and executor behavior. The committed corpus is offline and
pinned, but fixture presence does not establish format support. The Windows startup script
checks process/window survival and crash events. It does not exercise every review/edit flow.
It temporarily seeds and restores the installed app's settings. Broader manual authority smoke
uses a distinct identifier and synthetic files. Commands and final gates are maintained in
[CONTRIBUTING.md](../CONTRIBUTING.md).
