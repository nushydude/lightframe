# 0003 — Local path-keyed curation persistence

Status: Accepted. Recorded 2026-11-30 from current persistence and task 51 compatibility policy.

## Context

Ratings and favorites must survive large-folder review without rewriting a single growing JSON
file for every change. Existing users already have path-keyed records, while ephemeral session
IDs must never become persistent filesystem authority.

## Decision

Retain path-keyed on-disk curation in a fixed application config location, split across 256
incrementally updated shards with a write-ahead journal. Migrate legacy `curation.json` while
retaining its backup. Backend authorized image IDs resolve to canonical paths before store IO.
Windows historical aliases match exact-first and only against authorized records. Derived
membership indexes accelerate lookup without deciding identity.

## Consequences and limits

No user collection import or grant migration is required. Persisted paths do not authorize reads
or edits after restart. XMP export, a cross-device catalog, and
transactional undo history remain outside this store's scope. Rename/transfer continuity and broader recovery remain separately
scoped roadmap work. Generated media/index caches can be rebuilt. Curation/settings are user
data and must never be treated as disposable build caches.

The implementation is in [`curation.rs`](../../src-tauri/src/curation.rs),
[`curationStore.ts`](../../src/state/curationStore.ts), and
[folder session authority](../../.agent/architecture/folder-session-authority.md).
