---
description: Windows local verification, release evidence, and storage closeout
---

# Windows local release workflow

Use a clean isolated task worktree and the lifecycle in `AGENTS.md`. Install pinned pnpm 10.33.2,
Node and Rust, then `pnpm install --frozen-lockfile`. Use `.agent/scratch/` for disposable results.
Keep candidate/check/reviewer/failure evidence in `.agent/runtime/` outside the eventual close target.

1. Run focused checks, `pnpm run test:cleanup`, and `pnpm run ci:local`. Obtain independent review
   of the frozen candidate. Record exact failures and obtain release approval after verification.
2. For Windows executable verification, run `pnpm tauri build --no-bundle --ci`, then
   `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/smoke/windows-launch-smoke.ps1 -ExePath src-tauri/target/release/lightframe.exe`.
   For local installer inspection use `pnpm tauri build --ci`. Signing needs the established release
   credentials. Do not copy credentials into scratch or logs.
3. Commit/push/PR, tag creation, publication, and merge require the authorization specified in
   `AGENTS.md`. Use the existing GitHub Windows release workflow, which creates a draft. Review
   exact tagged SHA, CI, version/updater evidence and draft assets before authorized publication.
   Checksums, SBOM, provenance and Windows trust remain roadmap requirements where not implemented.
4. After publication verify public downloads and both live updater manifests. Run the read-only
   `node scripts/release-retention.mjs owner/repository`. Record protected installer owners and
   uncertainties. Obsolete release candidates require separate explicit removal authorization.
5. Stop checkout jobs. Record `node scripts/storage-inventory.mjs`, then run
   `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-generated.ps1` for preview
   and repeat with `-Apply` for the selected checkout (pnpm cleanup aliases remain available).
   Local target/bundle and scratch outputs are
   disposable after evidence is retained. Hosted runners expire without an extra artifact archive.
6. After confirmed merge use the exact recorded owner's `agent-task.mjs close --slug <slug> --merged`,
   verify removal, and fast-forward clean primary `main`. Preserve branches and any pending leftovers.
   Retain recovery evidence and report blockers.

The default cleanup is preview. `-Apply` is explicit and local. Do not use `-AllWorktrees` unless
repository-wide cleanup was requested and all checkout jobs have stopped. See `docs/LIFECYCLE.md`
for protected data and the definition of done.
