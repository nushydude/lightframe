# Folder session authority

Assume arbitrary JavaScript can invoke every application command from an authorized WebView.
Display paths, event payloads, persisted settings, and folder-index contents do not authorize
filesystem access. The global asset-protocol scope is deliberately deferred to task 52; this
boundary protects application IPC and removes the direct opener reveal bypass.

## Trust and lifetime

Only the main window can request authority. Backend native file/folder pickers, native OS drop
events, and process startup arguments (CLI/file association) create sessions. Startup discovery and
folder enumeration run in a blocking worker. A renderer-supplied
recent path requires a backend native confirmation showing the backend canonical path. Native
approvals/pickers have one non-queued busy slot, released on success, cancellation, or error.
An emitted frontend drop/open event cannot create a grant: consuming drops only takes a selection
previously queued by `WindowEvent::DragDrop`. Other explicit path reopen requests require native
confirmation. The OS callback stores only one bounded trusted path and an open generation;
consumption performs canonicalization/index access/scanning in a blocking worker, so dropping a
large folder does not enumerate on the native UI thread. Output saves use a backend native save dialog; remembered destinations and editors
must be natively approved again. Settings confer no grants, including after restart.

Jump List entries are filtered through a separately persisted native-approved root history
(`native-approved-folders.json`, at most 64 roots / 64 KiB, atomically written only after trusted
session commit). Their labels derive from canonical roots, never renderer text. Missing legacy
approval history leaves the existing OS Jump List untouched; in-app legacy recent folders remain
usable and gain history on native-confirmed reopen. IDs/grants themselves remain ephemeral.

UUIDv4 session, image, destination, and editor IDs contain no paths. One main-owned session is
retained; replacement/close/window close revokes its image IDs and all grants. At most 64 grants
and one pending drop are retained, with a 24-hour absolute session/grant lifetime. Creation and
last-use instants are tracked. A backend open generation prevents delayed picker/scan completions
from replacing a newer session or reopening after close. The fixed `secondary` window shares
active-session reads only; it cannot create sessions/grants, watch, edit, transfer, launch, reveal,
copy to clipboard, or write settings.

Canonical roots and image records live in Rust. Before photo/sidecar IO, workers recheck the root,
canonical image, file kind/extension, and sidecar containment, including uppercase and appended XMP
conventions. Admission resolves issued opaque IDs without probing photo paths. Read-only curation
validates the session, window, issued image IDs, and root under the operation lease in a blocking
worker; it reads only fixed config storage and does not probe photos or sidecars.
Windows canonical comparisons ignore case and normalize separators. `dunce::canonicalize` retains
ordinary drive/UNC display and persistence spelling rather than introducing verbatim prefixes.
Canonical paths are never accepted back as authorization. Existing path-keyed settings, favorites,
ratings and marks retain their on-disk formats.

Historical Windows curation/mark aliases resolve exact-first to a uniquely matched authorized
canonical record; privileged lookups remain exact. Curation uses a derived fixed-size shard index
(2 MiB per store, two cached stores) built off the UI thread. After initial indexing, only changed
shards are reindexed. Membership collisions may add reads but never determine identity. Edits and
clear operations remove historical alias keys under the existing store lock, preventing old data
from reappearing. Discarded-session cleanup closes its exact ID and tears down only its own watcher.
Discard-only cleanup preserves a newer pending native open/drop generation; explicit Home/close
continues to invalidate pending opens.

Not-yet-created outputs resolve a canonical approved parent plus one validated filename. Separators,
parent traversal, drive/alternate stream syntax, trailing Windows dots/spaces, reserved device names,
and unsupported image extensions are rejected. An exact native save grant permits only its approved
filename. Existing output aliases and destination-content deduplication aliases fail closed. Editor
grants pin the canonical approved executable and its size/modification fingerprint; Windows accepts
executables, not scripts masquerading as an editor path.

Media admission captures an internal task-local operation (the renderer cannot deserialize it).
The executor revalidates that operation immediately before IO, including destination/editor grants;
its coalescing keys include the session ID. Thumbnail admission obtains mutation-sensitive source
identity in a blocking worker under a read lease, checking the root and canonical image before its
stat; the media worker still validates sidecars and obtains a fresh cache identity stat. A shared
read lease allows parallel decodes. Replacement, close and refresh publication take an exclusive
lease. Discovery and snapshot ordering operate on detached data before publication. This makes
queued work fail after revocation and prevents revocation mid-operation. Trash, transfer, editor,
reveal and curation IO apply
the same guard. Thumbnail cache identity uses a fresh worker-side stat. External processes with
independent filesystem permissions remain outside this renderer threat model; path checks are not
a filesystem sandbox against concurrent hostile OS-level rename races.

## Refresh and opening

The native file-open response issues only the selected image immediately with `needsRefresh=true`,
without reading the sibling index. Folder open prefers a live scan using enumerated metadata for
ordinary entries under the canonical root; reparse points and symlinks use canonical validation.
Only a failed live enumeration may fall back to existing cached index entries, canonicalizing and
validating every candidate under the selected root before issuing IDs. Superseded opens do not
fall back. Out-of-root/deleted/unsupported cached entries are ignored. A background refresh takes a
session ticket and records the open generation before enumerating. At commit it checks the active
session, ticket, generation and root again. It preserves IDs for unchanged canonical paths, including
content modification, and removes deleted IDs. Snapshot rows carry `image_id`. The enclosing
snapshot carries the shared `sessionId`.

The authoritative refresh queues verified entries for the advisory index writer. The writer
coalesces pending snapshots by revision, skips unchanged shards, and retains up to 64 shards and
128 MiB of recognized index files, with a 64 MiB per-shard limit. Watcher ingress is bounded and
overflow requests a full refresh. Watcher events trigger refresh without writing a second index.
A rename intentionally receives a new image ID. Selection falls back to the nearest surviving
image. File-open and trusted
startup/drop background refreshes load curation for newly discovered siblings. Canonical validation
requires a stat per cached candidate; it does not decode images or scan all siblings before returning
a single-file selection. Watcher payloads are invalidation hints, followed by authoritative refresh;
they never mint image IDs. Projector synchronization carries session/image references.

Stable `AUTHORITY_*` error codes distinguish expired sessions, unknown images/grants, wrong windows,
changed roots/aliases and superseded opens. Expired/root-changed sessions clear recoverably in the UI.

## Registered command coverage

| Commands                                                                                      | Authority and owner                                                                  | Effect                                                                         |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `open_folder_session`, `open_file_session`                                                    | Main; native picker or confirmation                                                  | Replace session                                                                |
| `take_startup_session`                                                                        | Main; backend process argv, consumed once                                            | Create session                                                                 |
| `consume_drop_session`                                                                        | Main; pending backend OS-drop path/generation only                                   | Consume trusted selection in worker                                            |
| `get_folder_session`                                                                          | Active session ID; main/secondary                                                    | Display snapshot                                                               |
| `refresh_folder_session`, `close_folder_session`                                              | Active session ID; main                                                              | Reconcile/revoke                                                               |
| `grant_destination`, `grant_output`, `grant_external_editor`                                  | Main; native picker/save/confirmation                                                | Bounded opaque grant                                                           |
| `get_image_metadata`, `get_image_caption`, `get_embedded_comfy_metadata`, `get_exif_metadata` | Session/image IDs; main/secondary                                                    | Read image/contained sidecars                                                  |
| `get_preview_image`, `get_image_tile`, `get_thumbnail`                                        | Session/image IDs; main/secondary                                                    | Read source; write only managed cache                                          |
| `read_curation_metadata_for_paths`                                                            | Session/image IDs; main/secondary                                                    | Scoped path-keyed store read                                                   |
| `write_image_curation`, `write_image_curation_batch`, `clear_image_curation`                  | Session/image IDs; main                                                              | Path-keyed curation write                                                      |
| `move_to_trash`, `save_rotated_image`, `overwrite_with_crop`                                  | Session/image IDs; main                                                              | Exact authorized source mutation                                               |
| `transfer_images_to_folder`                                                                   | Session/image IDs plus directory grant; main                                         | Copy/move only authorized images                                               |
| `save_cropped_copy`, `save_scaled_copy`                                                       | Session/image ID plus output/directory grant and filename; main                      | Validated output write                                                         |
| `copy_image_to_clipboard`, `reveal_image`                                                     | Session/image IDs; main                                                              | Clipboard/native reveal                                                        |
| `open_in_external_application`                                                                | Session/image ID plus editor grant; main                                             | Launch approved executable with authorized image                               |
| `watch_folder`, `unwatch_folder`                                                              | Active session ID for setup; main                                                    | Watch authorized root / stop active watcher                                    |
| `save_diagnostics_snapshot`                                                                   | Main; backend native save dialog                                                     | Bounded content, exact approved file; boolean distinguishes quiet cancellation |
| `read_settings`, `write_settings`                                                             | Fixed app config location; write main-only                                           | Settings only; path values confer no authority                                 |
| `get_codec_health`, `get_media_executor_stats`                                                | No renderer filesystem path                                                          | Managed diagnostics                                                            |
| `clear_generated_image_cache`, `retry_native_codecs`                                          | Fixed managed cache; main                                                            | Generated cache maintenance only                                               |
| `configure_media_executor`, `cancel_media_request`                                            | Bounded scheduler controls, no filesystem path                                       | Configure/cancel work                                                          |
| `acquire_slideshow_display_inhibition`, `release_slideshow_display_inhibition`                | No filesystem/process path                                                           | Display power control                                                          |
| `check_update_channel`                                                                        | Fixed backend HTTPS update endpoints                                                 | Updater metadata. Artifact signatures checked during installation              |
| `update_recent_folders_jump_list`                                                             | Main; native-approved root history, backend-derived labels, fixed current executable | Escaped folder argument only, never renderer executable                        |

Legacy raw scan/index/is-directory/full-curation/transfer/editor/edit commands are not registered.
The direct `opener:allow-reveal-item-in-dir` capability is removed; URLs remain restricted to the
existing settings/store allowlist. No filesystem plugin or arbitrary process launcher is enabled.
The process plugin permits restart only. Dialog-plugin results alone confer no backend authority.
Task 52 owns broader asset scope and capability separation. Non-production app identifiers skip
installed shortcut repair and Jump List writes so native smoke can use isolated application data.

Focused verification: `cargo test --manifest-path src-tauri/Cargo.toml authority::` plus frontend
session/navigation/watcher/projector/action tests. Final gate: `pnpm run ci:local`. Manual authority
smoke should use synthetic images and a distinct app identifier, separate from installed settings.
The standard `scripts/smoke/windows-launch-smoke.ps1` is a startup-only check that temporarily
seeds the installed app's settings and restores them in `finally`. Isolated authority smoke requires
the separate identifier and synthetic images described above.
On Windows, file-symlink fixtures explicitly report unavailability when Developer Mode/symlink
privilege is absent; junction escape cases still execute. Unix file-symlink cases must pass where
that platform is available. Do not describe a privilege-skipped fixture as locally exercised.
