# Project Backlog

Canonical, git-tracked backlog for deferred enhancements, performance work, bug fixes, tech debt, and cleanups. Record new backlog items here (or via `node scripts/backlog.mjs add`) instead of creating standalone backlog markdown files. Multi-PR roadmap plans and historical audits remain indexed in [`.agent/roadmap/README.md`](.agent/roadmap/README.md).

## Conventions

- **Priority:** `P0` (critical), `P1` (high), `P2` (medium), `P3` (low / structural)
- **Category:** `perf`, `ux`, `cleanup`, `bug`, `feature`, `arch`
- **Area:** matches LightFrame source ownership (`ai`, `docs`, `media-frontend`, `release`, `rust-authority`, `rust-commands`, `rust-media`, `scripts`, `state-actions`, `viewer-ui`)
- **Effort:** `S` (< half day), `M` (1-2 days), `L` (multi-day; split before implementing)
- **Status:** `open`, `in-progress`, `blocked`, `done`, `wontfix`

```powershell
node scripts/backlog.mjs list --priority P1
node scripts/backlog.mjs add --title "..." --priority P2 --category perf --area viewer-ui --effort S --ref "src/..."
node scripts/backlog.mjs status BL-001 done --note "Shipped in PR #..."
node scripts/backlog.mjs check
```

## Agent Execution Contract

Follow this lifecycle whenever asked to work one or more `BL-###` items:

1. **Select & scope:** Pick the requested `BL-###` ID (or the highest-priority `open` item via `node scripts/backlog.mjs list --priority P1`). Read the item's `Ref / Notes`, any linked roadmap or architecture doc ([`docs/architecture.md`](docs/architecture.md)), and [`AGENTS.md`](AGENTS.md). Split `L`-effort items into smaller `S`/`M` items via `node scripts/backlog.mjs add` before coding.
2. **Isolate & claim:** Start an isolated task worktree from a freshly fetched `origin/main` via `node scripts/agent-task.mjs start --slug <task-slug> --title "<task title>"` (never mix task work with dirty changes in the primary checkout). Mark the item in progress (`node scripts/backlog.mjs status BL-NNN in-progress`). Keep one item (or one tightly coupled small batch) per task/PR.
3. **Hard guardrails:**
   - Follow [`AGENTS.md`](AGENTS.md) and [`.agent/orchestration/state-machine.md`](.agent/orchestration/state-machine.md) (isolated `codex/<slug>` worktree, independent review, and explicit delivery authorization before commit, push, or PR).
   - Preserve unrelated user changes and never edit `CONTRIBUTING.md` unless explicitly requested.
   - Preserve backend-owned filesystem authority ([`.agent/architecture/folder-session-authority.md`](.agent/architecture/folder-session-authority.md)) and bounded native media execution ([`docs/native-media-executor.md`](docs/native-media-executor.md)).
   - Never merge PRs unless explicitly asked; run `node scripts/agent-task.mjs close --slug <slug> --merged` after confirmed merge.
4. **Implement & verify:** Add or update focused unit/regression tests alongside the change. Run the focused tests plus the required scope gate from [`.agent/ANTIGRAVITY.md`](.agent/ANTIGRAVITY.md) (`pnpm run ci:frontend`, `pnpm run ci:rust`, or `pnpm run ci:local`). Freeze the candidate (`node scripts/agent-task.mjs freeze`), record every required check against `--candidate-id`, and obtain independent reviewer `APPROVED`.
5. **Close & deliver:**
   - Mark the item closed in `BACKLOG.md` with `node scripts/backlog.mjs status BL-NNN done --note "<short outcome>"` (or `blocked --note "<reason>"` if blocked) before freezing the final candidate.
   - Verify `node scripts/backlog.mjs check` passes (also enforced by `pnpm run ci:frontend`).
   - After explicit delivery authorization, create a scoped Conventional Commit explaining **why** the change was made, push `codex/<task-slug>`, open a PR against `main`, record the PR URL and head SHA, and wait for GitHub Actions checks on that exact SHA.
6. **Log discoveries:** Record any newly discovered out-of-scope bugs, cleanups, or follow-ups via `node scripts/backlog.mjs add ...` instead of expanding the current PR or creating standalone backlog docs.

## Active Backlog

| ID | Priority | Category | Area | Effort | Status | Title | Ref / Notes |
|---|---|---|---|---|---|---|---|
| BL-003 | P0 | perf | state-actions | M | open | Extract persisted_marked_folders out of settings.json with O(N) dedup, relative filenames, coalesced writes, and Rust settings cache | [Audit C-6] src/services/markedSelectionPersistence.ts, src/types/settings.ts, src/state/settingsStore.ts, src-tauri/src/authority/commands.rs |
| BL-031 | P0 | arch | rust-authority | M | open | Replace wildcard assetProtocol scope ["**"] with session-scoped custom URI protocol or strict $APPCACHE/lightframe/** scope | [Audit C-7] src-tauri/tauri.conf.json:28-31 |
| BL-004 | P1 | bug | rust-authority | M | open | Normalize Windows Verbatim \\?\ and UNC prefixes in path_normalization.rs and authority::path_key for 260+ char paths and offline folder-index hits | [Audit H-1, H-2] src-tauri/src/path_normalization.rs, src-tauri/src/authority/mod.rs, src-tauri/src/commands/mod.rs |
| BL-005 | P1 | bug | rust-authority | M | open | Cancel MediaExecutor, AI jobs, and folder watcher before revoking authority on CloseRequested to prevent Win32 UI-thread freezes | [Audit H-3] src-tauri/src/lib.rs, src-tauri/src/authority/mod.rs, src-tauri/src/folder_watcher.rs |
| BL-006 | P1 | cleanup | rust-media | M | open | Prune legacy v2/v4 folder-index shards, include folder-index in cache clear, fix reparse ancestor check, and stop %TEMP% asset leaks | [Audit H-10, H-11] src-tauri/src/folder_index.rs, src-tauri/src/thumbnails.rs |
| BL-007 | P1 | bug | rust-media | S | open | Handle grayscale and CMYK/YCCK JPEG pixel formats in deep-zoom tile generation instead of assuming 3-BPP RGB | [Audit H-5] src-tauri/src/thumbnails.rs:1773-1813 |
| BL-008 | P1 | bug | rust-media | M | open | Read WIC orientation metadata and apply IWICBitmapFlipRotator in native_codecs.rs for HEIC/HEIF/JXL/RAW | [Audit H-6] src-tauri/src/native_codecs.rs:349-478, 785-797 |
| BL-009 | P1 | bug | rust-media | M | open | Fix bounded RAW preview TIFF type-13 SubIFDs, trailing JPEG EOI bytes, 0xFF fill bytes, sibling IFD depth, and CR3 CMT1 orientation | [Audit H-7] src-tauri/src/raw_preview.rs:308-311, 370-375, 419-453, 681-722 |
| BL-010 | P1 | bug | rust-media | M | open | Fix EXIF DateTimeOriginal precedence, type-13 IFDs, RAF/CR3/ORF/RW2 EXIF, PNG text chunk bounds, and JPEG APP0/APP1 ordering | [Audit H-8] src-tauri/src/image_metadata.rs:303-305, 378, 1084-1107, 1274-1278, 1540-1584 |
| BL-011 | P1 | bug | rust-commands | M | open | Add symlink/containment guard to XMP sidecar reader and fix XML attribute/namespace corruption and filename precedence in XMP writer | [Audit H-9] src-tauri/src/image_metadata.rs:1625-1701, src-tauri/src/xmp_sidecar.rs:53-73, 176-204 |
| BL-016 | P1 | bug | state-actions | M | open | Fix unchecked images[index] access, editQueueStore reset/reactivity race, curationStore load/Proxy races, and commitPendingEdits per-path lock | [Audit H-28, H-29, H-30, H-31] src/components/ImageCanvas.tsx, src/components/imageCanvasPreload.ts, src/components/ContactSheet.tsx, src/state/editQueueStore.ts, src/state/curationStore.ts, src/state/viewerStore.ts |
| BL-017 | P1 | bug | state-actions | M | open | Preserve edits on transient refreshFolderFromDisk errors, fix projector sync startup/clear/echo races, and fix useBurstAnalysisRunner wedge | [Audit H-32, H-33, H-34] src/hooks/useImageNavigation.ts, src/hooks/useProjectorSyncLifecycle.ts, src/hooks/useProjectorState.ts, src/hooks/useBurstAnalysis.ts |
| BL-018 | P1 | bug | viewer-ui | M | open | Fix LookPreviewCard/ViewerAnalysisHud zoom/rotation/tiling bugs, CompareView focus/wipe bugs, and ContactSheet touch scroll/Quick Preview stepping | [Audit H-35, H-36, H-37] src/components/ImageCanvas.tsx, src/components/ViewerAnalysisHud.tsx, src/hooks/useZoomPan.ts, src/components/CompareView.tsx, src/components/ContactSheet.tsx |
| BL-019 | P1 | ux | viewer-ui | M | open | Fix light theme readability/undefined CSS tokens, ThumbnailStrip focus stealing and rAF race, and modal focus traps/Escape/aria-modal | [Audit H-38, H-39, H-41] src/index.css, src/components/ThumbnailStrip.tsx, src/components/SettingsPanel.tsx, src/components/CommandPalette.tsx, src/components/ContactSheetQuickPreview.tsx, src/components/ViewerChrome.tsx |
| BL-020 | P1 | perf | viewer-ui | M | open | Eliminate ImageCanvas 60fps getBoundingClientRect calls, root render keydown/sort churn, monolithic ContactSheet/ViewerChrome re-renders, and excessive backdrop-filter | [Audit H-40] src/components/ImageCanvas.tsx, src/hooks/useSlideshow.ts, src/hooks/useAppKeyboardShortcuts.ts, src/hooks/useAppRuntimeLifecycle.ts, src/hooks/useImageNavigation.ts, src/components/ContactSheet.tsx, src/components/ViewerChrome.tsx, src/index.css |
| BL-021 | P1 | perf | rust-media | M | open | Route animation frame decoding and thumbnail metrics batch through MediaExecutor, fix O(N^2) stepping and 0ms GIF delay, and avoid disk double-decode | [Audit H-12, H-13] src-tauri/src/animation.rs, src-tauri/src/image_analysis.rs, src-tauri/src/authority/commands.rs |
| BL-025 | P1 | arch | ai | M | open | Verify SHA-256 of onnxruntime.dll before LoadLibrary and handle locked-DLL deletion gracefully in delete_ai_models/aiStore | [Audit H-14, H-15] src-tauri/src/ai/similarity.rs, src-tauri/src/ai/model_manager.rs, src/state/aiStore.ts |
| BL-026 | P1 | bug | ai | M | open | Apply image_resource_policy and EXIF orientation in ocr.rs, surface fatal ClipVisionEncoder load errors, and preserve Authority::Operation leases in AI workers | [Audit H-17, H-18, H-19] src-tauri/src/ai/ocr.rs, src-tauri/src/ai/similarity.rs, src-tauri/src/ai/semantic_search.rs, src-tauri/src/ai/auto_tags.rs, src-tauri/src/ai/commands.rs, src-tauri/src/ai/cutout.rs |
| BL-027 | P1 | bug | ai | M | open | Scope AI job snapshots by sessionId and fix discarded jobId, folder-switch cancellation, stale resume, and hydration races in aiStore/AiJobBar | [Audit H-20] src/state/aiStore.ts, src/components/AiJobBar.tsx |
| BL-028 | P1 | bug | ai | M | open | Run YuNet face detection and smart crop at bounded preview resolution instead of 160px thumbnails and add recv-body timeout to model downloads | [Audit H-21, H-22] src-tauri/src/ai/faces.rs, src-tauri/src/ai/smart_crop.rs, src-tauri/src/ai/model_manager.rs |
| BL-029 | P1 | perf | ai | M | open | Bound ai-embeddings disk cache without full stat scans and parallelize/progress-report duplicate clustering | [Audit H-23, H-24] src-tauri/src/ai/embedding_cache.rs, src/state/aiStore.ts, src-tauri/src/ai/duplicates.rs |
| BL-032 | P1 | arch | rust-authority | M | open | Split Tauri capabilities into main.json and minimal secondary.json and add authority::main_only guards to privileged commands | [Audit H-4] src-tauri/capabilities/default.json, src-tauri/src/update_channels.rs, src-tauri/src/lib.rs, src-tauri/src/media_executor.rs |
| BL-002 | P2 | cleanup | release | S | open | Remove temporary RUSTSEC-2026-0724 Cargo audit ignore once tauri-plugin-opener upgrades zbus >= 6.9.0 | .github/workflows/ci.yml, docs/LIFECYCLE.md, src-tauri/Cargo.toml — RUSTSEC-2026-0724 affects Linux/BSD-only zbus 5.19.1 via tauri-plugin-opener 2.7.3 (unused on Windows); remove ignore after upstream tauri-plugin-opener 2.x upgrades zbus >= 6.9.0 or replace tauri-plugin-opener with native Windows Shell APIs |
| BL-012 | P2 | bug | rust-commands | M | open | Fix partial read_exact loop in files_match_by_content, atomic_file ReplaceFileW edge cases, and temp file leaks in crop/rotate | [Audit M-1, M-2, M-3] src-tauri/src/commands/mod.rs, src-tauri/src/atomic_file.rs |
| BL-013 | P2 | bug | rust-commands | M | open | Support OneDrive Files On-Demand reparse points in captions/XMP, check shortcut repair readonly before write, and fix Windows Jump List COM/clear bugs | [Audit M-4, M-5, M-6] src-tauri/src/authority/mod.rs, src-tauri/src/xmp_sidecar.rs, src-tauri/src/windows_shortcuts.rs, src-tauri/src/windows_jump_list.rs, src-tauri/src/lib.rs |
| BL-014 | P2 | arch | rust-authority | M | open | Fix XMP/Recycle Bin lock ordering, move blocking I/O off Tokio/UI threads, cache Uninstall registry scan, and fix grant/history bounds | [Audit M-7, M-8, M-9, M-10, M-11] src-tauri/src/authority/commands.rs, src-tauri/src/authority/mod.rs, src-tauri/src/authority/history.rs, src-tauri/src/file_manager.rs, src-tauri/src/startup_window.rs |
| BL-015 | P2 | bug | rust-media | M | open | Fix cache maintenance panic lock/LRU eviction, folder watcher overflow/debounce/non-image refresh, and curation 256-stat Bloom error caching | [Audit M-12, M-13, M-14] src-tauri/src/generated_cache_maintenance.rs, src-tauri/src/thumbnails.rs, src-tauri/src/folder_watcher.rs, src-tauri/src/curation.rs |
| BL-023 | P2 | perf | rust-media | M | open | Eliminate redundant disk opens/header parses in thumbnails/raw_preview/image_metadata, wire lowMemory policy, and optimize WIC COM/BGRA path | [Audit M-15, M-16, M-17] src-tauri/src/thumbnails.rs, src-tauri/src/raw_preview.rs, src-tauri/src/image_metadata.rs, src-tauri/src/image_resource_policy.rs, src-tauri/src/native_codecs.rs |
| BL-024 | P2 | bug | media-frontend | M | open | Fix slideshow/animation/keyboard-modal guards, thumbnail/asset cache invalidation and scheduler O(Q^2) sort, and canvas/palette/settings UI bugs | [Audit M-25, M-26, M-27, M-28, M-29] src/hooks/useSlideshow.ts, src/hooks/useAnimationPlayback.ts, src/hooks/useKeyboardShortcuts.ts, src/services/thumbnailCache.ts, src/services/imageAssetCache.ts, src/services/viewerActions.ts, src/hooks/useZoomPan.ts, src/services/imageWorkScheduler.ts, src/components/LazySurface.tsx |
| BL-030 | P2 | bug | ai | M | open | Fix AI delete/job TOCTOU, NaN cosine similarity, CLIP tokenizer truncation, cutout/OCR/unletterbox edge cases, HTTPS model pinning, ONNX idle unload, and AI UI bar sync | [Audit M-18..M-24] src-tauri/src/ai/commands.rs, similarity.rs, embedding_cache.rs, clip_tokenizer.rs, cutout.rs, faces.rs, ocr.rs, model_manager.rs, src/components/AiSettingsSection.tsx, DuplicateModeBar.tsx, AutoTagModeBar.tsx |

## Completed

| ID | Priority | Category | Area | Effort | Status | Title | Closed / Notes |
|---|---|---|---|---|---|---|---|
| BL-035 | P2 | cleanup | scripts | S | done | Remove unused tauri-plugin-cli, tighten Tauri CSP directives, pin GitHub Action SHAs, and fix check-ipc-contract/check-secondary-chunks/fallow gaps | 2027-01-01: Removed unused tauri-plugin-cli/@tauri-apps/plugin-cli, tightened CSP, pinned GitHub Actions to verified 40-char SHAs, improved check-ipc-contract.mjs with unit tests, added ViewerAnalysisHud to secondary chunks, aligned .agent/scratch ignores, and removed public/vite.svg. |
| BL-034 | P1 | arch | scripts | M | done | Run Windows cargo clippy and cargo test in ci.yml and make windows-launch-smoke.ps1 verify WebView2/IPC mount in isolated APPDATA | 2027-01-01: Added Windows cargo fmt/clippy/test to ci.yml and hardened windows-launch-smoke.ps1 with isolated temp APPDATA/LOCALAPPDATA/WebView2 user data and fixture-loaded window title verification. |
| BL-033 | P0 | arch | release | M | done | Isolate signing secrets from pnpm build, gate release.yml publish behind CI/smoke checks and protected Environment, and publish checksums/attestations | 2027-01-01: Isolated signing secrets from frontend build via .release-build-override.json, gated publish-tauri behind verify-frontend/verify-rust and release environment, added pre-publish smoke test, SHA256SUMS.txt, and build provenance attestations. |
| BL-022 | P1 | perf | release | S | done | Configure release LTO, codegen-units=1, crate-type cleanup, and package authors in src-tauri/Cargo.toml | 2027-01-01: Configured [profile.release] with thin LTO and codegen-units=1, narrowed [lib] crate-type to rlib, and updated Cargo.toml authors. |
| BL-001 | P2 | feature | rust-authority | M | done | Default to LightCommander instead of Explorer for file/folder reveal and Explorer-like operations when installed | 2026-12-26: Default to installed LightCommander for reveal_image and reveal_folder with OS file manager fallback |
