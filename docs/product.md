# Product and review workflow

LightFrame is a local, Windows-first viewer for opening image folders, reviewing photos, and
making explicit curation/edit decisions. It does not ingest a managed photo library or develop
RAW sensor data. The [format support reference](format-support.md) owns the detailed support matrix.

## Typical review

Open a file or folder through the native picker, OS drop, or file association/CLI startup.
The app selects a single opened file while it discovers neighbouring images in the background.
Recent folders can require a native
confirmation. Access requires fresh backend authority. Navigate with keyboard actions,
the thumbnail strip, or the contact sheet. Search and sort the current folder and use favorites,
ratings, marks, and filters to narrow review. Compare presents two images. Projector mode
synchronizes the current image to a fullscreen secondary window.

Use the command palette and contextual controls to discover actions. Settings controls fit mode,
slideshow, mouse-wheel behavior, display/window preferences, performance mode, destinations,
editor, and update channel. Native approval is required for remembered write destinations and
external editors. Those grants expire when their session closes or is replaced.

## Edits and file operations

Crop and rotation previews are temporary until saved. Crop copy and scaled export can enter the
retryable background edit queue. Overwrite, rotation save, trash, copy/move, reveal, clipboard,
and external-editor actions require authorized source images. Writes need an approved output or
destination where applicable. Inspect the action and destination before confirming destructive
operations. Failed jobs can be retried and queued jobs can be canceled. The queue does not offer
cancellation of an already running edit. Current queued intents and unqueued
drafts do not survive process restart. Cancellation cannot interrupt a codec already inside a
native call. Replacement that has begun completes atomically.

Favorites, ratings and other curation data are local app records keyed by image paths. XMP
sidecars can supply metadata, but a general XMP write/export workflow and transactional
curation undo/redo are future roadmap work. Do not infer file-operation undo or RAW editing
from the available review controls.

## Media and support limits

Preview-first rendering favors responsiveness with bounded generated assets and conservative
large-image fallbacks. Fast/Balanced/Low Memory modes adjust cache/scheduling behavior. They preserve the same format
support and provide no guaranteed memory or latency ceiling. JPEG, HEIF/WIC, RAF, and TIFF/NEF paths
have different requirements. Camera support is fixture-limited where stated in the format support reference.
Embedded-profile retention does not establish end-to-end colour conversion or Windows display
parity. Unsupported detail may show a preview or placeholder.

Codec diagnostics, generated-cache controls, and telemetry help investigate failures. Support
snapshots may contain file/folder paths and diagnostic details. Review the export before sharing.
Stable updates use the published stable manifest. Preview checks both stable and preview feeds,
selecting the newest version above the installed one. Releases and update-artifact signatures
are described in [the lifecycle policy](LIFECYCLE.md).
