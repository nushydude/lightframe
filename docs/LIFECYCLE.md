# Lifecycle and release policy

## Status

LightFrame is an active public product. The repository is Windows-first, uses Tauri/React/Rust, and has an established CI and release workflow.

## Development lifecycle

- Use the repository's isolated task/worktree workflow from `AGENTS.md`.
- Preserve unrelated changes and never reset a dirty source checkout.
- Keep frontend, Rust, packaged-startup, dependency-audit, and release checks separate and visible.
- Treat generated development and cache artifacts, runtime state, and user curation data as
  local-only. Local build/bundle outputs are disposable after verification or publication checks.
  Hosted assets follow the retention policy below.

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

## Release gates

Use the commands documented in `README.md` and `AGENTS.md`, with `pnpm run ci:local` as the broad
local gate. Adjacent CI and manual release checks cover version consistency, packaged startup,
dependency advisories, and updater metadata. The current `release.yml` builds a draft; it does not
enforce the complete exact-SHA preflight or all adjacent checks before publishing assets.
Checksums, SBOM, provenance, and the appropriate
signing requirements are target release-integrity requirements tracked by roadmap tasks
`.agent/roadmap/tasks/56-version-lock-and-release-gate-correctness.md` and
`.agent/roadmap/tasks/57-release-supply-chain-and-windows-trust.md`; they are not all currently
implemented mandatory gates.

A release is not complete merely because a build succeeds: the exact tagged SHA and generated artifacts must be verified by CI and the release evidence reviewed before publication.

## Data and archival

Do not commit user image collections, generated caches, telemetry snapshots, `.agent/runtime` state,
or credentials. Use worktrees for temporary implementation rather than sibling source copies.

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
