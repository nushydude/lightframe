# Contributing to LightFrame

LightFrame is a Windows-first Tauri desktop application. Start with the
[documentation index](docs/README.md) for product, architecture, security, and release references.

## Development Setup

1. Install Node.js 24, pnpm 10.33.2 (pinned in `package.json`), Rust stable, and your platform's Tauri prerequisites.
2. Fork and clone the repository.
3. Run `pnpm install --frozen-lockfile` to install pinned frontend dependencies and Git hooks.
4. Run `pnpm tauri dev` to launch the development environment.

`pnpm dev` serves frontend assets on port 1420. It does not provide a browser implementation of
the native runtime. `pnpm run build` typechecks and builds `dist/`, while `pnpm tauri build`
also builds the Rust application and installer bundles. See [architecture](docs/architecture.md).

## Code Standards

- **TypeScript / React**: We use Prettier, ESLint, strict TypeScript, React Hooks linting, and
  Vitest. A pre-commit hook now runs `pnpm run commit:gate`, which fetches `origin/main` if needed
  and then runs the full frontend gate locally before the commit is created. You can also run
  `pnpm run ci:frontend` manually before pushing frontend changes.
- **Commit messages**: A `commit-msg` hook enforces Conventional Commits. Use messages like
  `feat(viewer): add direction-aware preload scheduling` or `fix(cache)!: invalidate stale previews`.
  Merge commits, reverts, and `fixup!` / `squash!` commits are allowed through unchanged.
- **Rust**: We use standard Rust formatting, Clippy with warnings denied, and Rust tests. Run
  `pnpm run ci:rust` before pushing Tauri/Rust changes.
- **Changed-code audit**: `pnpm run quality:audit` runs Fallow against the current branch, while
  `pnpm run quality:audit:ci` matches the GitHub Actions base of `origin/main`.
- **Full local gate**: Run `pnpm run ci:local` before pushing broad or release-bound changes. This
  is the closest local equivalent of GitHub Actions.
- **Quality backlog**: `pnpm run quality:dead-code`, `pnpm run quality:dupes`, and
  `pnpm run quality:health` intentionally report existing debt. Use them when planning cleanup work;
  they are not part of the merge-blocking local gate yet.

## Pinned media test corpus

`test-corpus/manifest.json` owns the shared codec, RAW, metadata and colour fixture IDs.
Run `pnpm run quality:corpus` to validate hashes, provenance, licences and required files, then
exercise the validator's failure cases. This offline check is included in `ci:frontend`,
`ci:local` and GitHub CI; tests never fetch missing fixtures or skip them. Use
`node scripts/validate-test-corpus.mjs --task 68` for deterministic fixture provenance output.

Read [`test-corpus/README.md`](test-corpus/README.md) before adding fixtures or recording codec
evidence. Native camera samples and authored rejection cases prove different things. Pin new
bytes under new IDs and paths, review the individual asset licence, and retain attribution,
source evidence and SHA-256. Do not infer image or ICC permissions from a repository's code licence.

## Generated cache cleanup

Preview regenerable build caches in the current checkout:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-generated.ps1
```

Add `-AllWorktrees` to include every registered Git worktree of this repository. The cleanup
allowlist is limited to `src-tauri/target`, `dist`, `dist-ssr`, `node_modules/.vite`, and
checkout-owned `.agent/scratch`. It checks
containment, Git ignore rules, tracked files, and junctions or symlinks before any removal.

After reviewing the preview, stop development servers, builds, and tests in the selected checkouts,
then repeat with `-Apply` and the same options. `pnpm run clean:preview` and `pnpm run clean:apply`
remain convenience aliases. Use `-WhatIf` with `-Apply` for an
additional preview. The next build regenerates these files and may take longer. The script leaves
project sources, Git commits, installed dependencies, `.agent/runtime`, `.codex` files, logs,
application databases, photos, and global temporary folders intact.

Run `pnpm run test:cleanup` to check cleanup behavior in disposable Git fixtures.

Use `.agent/scratch/` for disposable test data, diagnostics, and local release results. Keep durable
recovery evidence in `.agent/runtime/`. Storage closeout is part of done: record inventory and
cleanup outcome after verification and stop checkout jobs before removal. Run
`node scripts/storage-inventory.mjs` for read-only worktree/recovery inventory and
`node scripts/release-retention.mjs owner/repository` for updater-aware hosted retention review.
No pnpm installation is needed for those Node commands. Orphans and incomplete inventories are held
for investigation. See [lifecycle policy](docs/LIFECYCLE.md) and the
[Windows local workflow](.agent/workflows/local-deployment.md) for evidence, release closeout, and
exact-task post-merge removal. Retrospective hosted asset removal requires explicit authorization.

## Submitting a Pull Request

1. Create a scoped feature branch in your clone/fork and preserve unrelated changes.
   Agent-assisted implementation follows [AGENTS.md](AGENTS.md), including a clean source
   checkout, an isolated `codex/<task-slug>` worktree and `scripts/agent-task.mjs start`.
2. Run focused checks and the scope gate before review: `ci:frontend`, `ci:rust`, or `ci:local`
   for broad/high-risk work. Agent tasks freeze and review the same candidate and require an
   independent reviewer. Passing checks alone are not approval.
3. Commit with Conventional Commits and submit a PR against `main` after review. Agent workers
   never deliver their own changes. The orchestrator needs explicit user delivery authorization.
4. Verify actual GitHub checks for the PR's current head SHA. `ci:local` does not run hosted
   advisory scans or the separate Windows packaged-startup smoke job. Merge requires its own
   explicit instruction for agents. Follow recorded post-merge cleanup in `AGENTS.md`.

## Releasing a New Version

Follow [the lifecycle and release policy](docs/LIFECYCLE.md#maintainer-release-procedure) for
the version PR, exact-commit CI verification, trigger tag, generated draft tag, artifact review,
and deliberate publication. The current release workflow builds draft Windows installers.
Task 56's same-SHA/tag/lockfile gates and task 57's supply-chain/Windows trust requirements remain
open. Do not infer those guarantees from a successful build.

For local installers and the separate packaged-startup smoke, see
[local desktop packaging](.agent/workflows/local-deployment.md).
