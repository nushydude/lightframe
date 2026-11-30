# Lifecycle and release policy

Current automation was reconciled against `a2c59ad` (8.7.24) on 2026-11-30.
LightFrame is a Windows-first Tauri desktop product. This page owns release mechanics and
the distinction between implemented checks and planned release guarantees.

## Development and CI

Agent-assisted implementation uses the isolated task lifecycle in [AGENTS.md](../AGENTS.md).
Human contribution/setup and local gates are in [CONTRIBUTING.md](../CONTRIBUTING.md).
Preserve unrelated changes, use focused checks during development, and run `pnpm run ci:local`
for broad or release-bound work.

[`package.json`](../package.json) is the local command authority.
[`ci.yml`](../.github/workflows/ci.yml) separately runs frontend quality, Rust quality,
JavaScript advisory scanning of the pnpm lockfile, RustSec auditing of the Cargo lockfile, and
Windows packaged-startup smoke. The Windows smoke job and tag release build both run the
Windows generated-cleanup fixture suite before building. Current advisory jobs have no ignores. The local gate includes
additional discovery/version/chunk/directive checks. It does not run the hosted advisory jobs
or Windows startup smoke. Do not treat either local or branch-level green status as proof of a
tagged release commit's complete checks.

`pnpm run test:agent-task` includes the storage inventory and release retention fixture tests.
They exercise held orphans, metadata preservation, incomplete measurements, and installer-owner
protection without live hosted deletion. The separate Windows cleanup suite checks preview/apply
boundaries in disposable repositories.

## Definition of done and storage closeout

Use checkout-owned, ignored `.agent/scratch/` for disposable test/generated data, transient
diagnostics, and local release results. Committed `test-corpus` fixtures stay outside scratch.
Store durable failure/review evidence in `.agent/runtime/`. Retain at least the
candidate identity, focused checks and required gate results, independent reviewer decision, and
generated inventory/cleanup outcome (or an exact blocker). Preserve recovery outside the worktree
before closing it. Preserve evidence when a task fails.

Run `node scripts/storage-inventory.mjs` (or `pnpm run storage:inventory`) to reconcile registered
checkouts, immediate `.worktrees` directories, and task states without migration. Generated sizes
are bounded measurements. Incomplete measurements say so. Recovery metadata is held and only known
state-file bytes are measured. Archived repositories and unregistered leftovers remain untraversed.
Keep active worktrees and unclassified leftovers on hold. Investigate unknown ownership.

After stopping all builds, tests and servers in the selected checkout, run the dependency-free
`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-generated.ps1` for preview,
then repeat with `-Apply`. `pnpm run clean:preview` and `pnpm run clean:apply` are convenience aliases.
The allowlist is `src-tauri/target`, `dist`, `dist-ssr`,
`node_modules/.vite`, and `.agent/scratch`. Guards reject tracked, unignored or linked content.
Only use `-AllWorktrees` when explicitly requested and every affected checkout is quiescent.
Preserve source, dependencies, runtime, `.codex`, user settings/curation/photos, arbitrary leftovers,
and shared global caches. Record the result even if nothing was found.

After confirmed merge, run `node scripts/agent-task.mjs close --slug <exact-slug> --merged` from
the recorded owner checkout. Verify directory and registration removal, then fast-forward the clean
primary `main` checkout to `origin/main`. Preserve branches. On `CLEANUP_PENDING`, preserve the exact
remaining path and recovery evidence and resolve ownership manually. Avoid pruning or recursively
deleting leftovers as a fallback. Retry the same close only after safe resolution.

## Current release automation

[`release.yml`](../.github/workflows/release.yml) runs on any pushed `v*` tag. It installs pinned
frontend dependencies and Rust stable, then uses Tauri Action on Windows to build installers and
updater artifacts. Tauri's build hook builds the frontend. Before building, the workflow runs
the Windows generated-cleanup fixture suite. It then creates a draft with
tag `app-v__VERSION__` and title `LightFrame v__VERSION__`, substituting the configured app version.
The triggering tag and generated release tag are distinct. A hyphen in the triggering tag sets
the prerelease flag.

The release workflow does **not** run the full frontend/Rust/advisory/startup gates, wait for
same-SHA CI success, or validate trigger-tag/manifest equality. The version script checks
`package.json`, `Cargo.toml`, and `tauri.conf.json`, but not the Cargo.lock root package, release
tags, or generated updater metadata. These are remaining [task 56](../.agent/roadmap/tasks/56-version-lock-and-release-gate-correctness.md)
requirements. Task 56 remains open despite version alignment at this baseline.

## Maintainer release procedure

Publishing, tagging, or pushing requires explicit delivery authorization when an agent acts.

1. On a scoped version branch, synchronize `package.json`, `src-tauri/Cargo.toml`,
   `src-tauri/tauri.conf.json`, and the root `lightframe` entry in `src-tauri/Cargo.lock`.
   Use Cargo to refresh the lockfile (for example `cargo check --manifest-path src-tauri/Cargo.toml`)
   and review the diff. Run `pnpm run quality:version` and inspect the lockfile root manually.
   There is currently no `version:set` script.
2. Review the version PR and complete required checks before merge. Check the intended exact
   release commit's frontend, Rust, advisory and Windows startup results, including any new merge
   commit. The release workflow will not enforce this prerequisite.
3. With that checked commit and all four version entries at the intended version, push the
   conventional trigger tag. The following example uses version 8.8.0.

   ```bash
   git tag v8.8.0
   git push origin v8.8.0
   ```

   For preview, use matching semver prerelease manifests and trigger tag, such as
   `8.8.0-beta.1` / `v8.8.0-beta.1`. The current `v*` trigger does not reject malformed or
   mismatched tags.

4. Review the resulting `app-v8.8.0` draft or prerelease equivalent. Check its target SHA, build logs,
   installer assets, updater `latest.json`, version and release notes. Confirm it represents the
   intended checked commit before publication.
5. Publish deliberately through GitHub Releases. For example,
   `gh release edit app-v8.8.0 --draft=false` publishes that stable draft. Draft creation alone
   does not make an installer publicly available or complete release review.

Local installer generation is described in [local desktop packaging](../.agent/workflows/local-deployment.md).

## Update channels and trust

Stable checks the latest published stable `latest.json`. Publishing an `app-v*` prerelease
triggers [`preview-channel.yml`](../.github/workflows/preview-channel.yml), which copies its
manifest to the fixed `app-preview-channel` prerelease. Preview users check both stable and
preview feeds, choosing the highest semver newer than the installed version. One available feed
can still supply an update if the other errors. Both failures return an error. The channel selection code is in
[`update_channels.rs`](../src-tauri/src/update_channels.rs).

The workflow uses Tauri signing secrets and the app config carries the updater public key.
Update manifests are fetched from fixed HTTPS endpoints and include artifact signatures.
Installation verifies downloaded artifacts. This is separate from Windows Authenticode signing.
Mandatory checksums, SBOM, provenance and Windows trust/signing work remain
[task 57](../.agent/roadmap/tasks/57-release-supply-chain-and-windows-trust.md). A successful
draft build provides no guarantee that these requirements are met.

## Data and archival

Keep generated caches, telemetry snapshots, `.agent/runtime`, credentials and personal image
collections out of Git. The reviewed pinned test corpus is an explicit fixture exception with its
own [provenance policy](../test-corpus/README.md). Settings and curation are local user data and must be retained during cache cleanup. Support snapshots may include paths and should be reviewed before sharing.

Retain source history through Git tags and review hosted release assets under the retention policy below. Use task worktrees for
temporary implementation. Generated-cache cleanup and
post-merge worktree cleanup follow their separate documented lifecycles. Neither authorizes
deleting user data or unregistered worktree leftovers.

After publication, verify the exact public tag/SHA, download assets and live stable/preview updater
manifests, record evidence, then clear local build/bundle outputs when quiescent. Hosted workflow
runners expire. Avoid creating another production artifact archive for cleanup purposes.

Run `node scripts/release-retention.mjs owner/repository` with authenticated `gh` (no pnpm install).
Omitting the repository selects the current remote through `gh repo view`. The command reads all
release pages, latest stable and both current `latest.json` manifests. It protects current stable,
`app-preview-channel`, and every release owning an installer referenced by either manifest, by
exact asset ID or download path, even when old or unexpectedly labelled. Missing manifests/latest
or unknown mappings hold all potential candidates. Dates, ages and asset bytes aid review. A
candidate is never automatic permission to delete. Explicitly authorized retrospective review may
remove obsolete hosted binaries only after checking live downloads and retaining source-history
links/tags. This tool never deletes releases/assets, changes tags, or publishes anything.
