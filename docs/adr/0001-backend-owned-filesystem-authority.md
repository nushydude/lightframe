# 0001 — Backend-owned filesystem authority

Status: Accepted. Recorded 2026-11-30 from merged task 51 (PR #237) and follow-up PR #241.

## Context

Renderer JavaScript, event payloads, persisted settings and display paths are untrusted inputs.
Path-based IPC could otherwise let a compromised WebView read, mutate or launch unrelated files.
The frontend still needs paths for navigation and existing on-disk curation compatibility.

## Decision

Rust owns canonical folder sessions and unpredictable ephemeral image/output/destination/editor
IDs. Trusted native selection or confirmation creates authority. Privileged commands resolve
IDs. Display paths confer no grants. Main owns mutations. The fixed
projector shares active-session reads. Worker operation leases revalidate identity and prevent
revocation during IO. Watcher events only request authoritative reconciliation.

## Consequences and limits

Legacy settings and curation formats remain path-keyed. Session replacement/restart revokes
grants, so remembered paths need fresh approval. Native enumeration and curation indexing stay
off the UI thread. Single-file open returns before sibling refresh. This application IPC
boundary leaves OS filesystem sandboxing outside its scope. Shared plugin capabilities and the broad asset-protocol
glob remain separate task 52 work. No complete least-privilege claim follows from task 51.

Detailed policy and source are in [folder session authority](../../.agent/architecture/folder-session-authority.md),
[`authority/`](../../src-tauri/src/authority), [`lib.rs`](../../src-tauri/src/lib.rs),
and the [effective access matrix](../../.agent/access-matrix.md).
