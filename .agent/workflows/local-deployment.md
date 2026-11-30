---
description: Windows desktop packaging, verification, and storage closeout
---

# Local desktop packaging

LightFrame is a Tauri desktop application. Local packaging uses the repository's Node/pnpm,
Rust, and Tauri prerequisites. There is no Vercel, staging database, Docker/act, or web promotion
workflow in this repository. This path is retained for existing references.

1. Follow [AGENTS.md](../../AGENTS.md) for task isolation, checks, review, and delivery authorization.
2. Install pinned dependencies with `pnpm install --frozen-lockfile`.
3. Run focused checks, `pnpm run test:cleanup`, and `pnpm run ci:local` for broad or release-bound
   work. Freeze the candidate and obtain independent review before authorized delivery. Keep
   durable candidate, check, reviewer and failure evidence in `.agent/runtime/` outside the
   eventual worktree close target.
4. On Windows, build and exercise the startup smoke:

   ```powershell
   pnpm tauri build --no-bundle --ci
   pnpm run smoke:windows
   ```

5. For local installer bundles, create a JSON override in checkout-owned `.agent/scratch/` that disables
   updater artifacts for this invocation. Run this PowerShell example from the selected checkout root. It writes a unique scratch
   config file and passes its quoted full path to the build command.

   ```powershell
   $localScratch = Join-Path (Get-Location).Path ".agent/scratch"
   New-Item -ItemType Directory -Path $localScratch -Force | Out-Null
   $localBundleConfig = Join-Path $localScratch ("lightframe-local-bundle-{0}.json" -f [guid]::NewGuid())
   [System.IO.File]::WriteAllText($localBundleConfig, '{"bundle":{"createUpdaterArtifacts":false}}')
   pnpm tauri build --config "$localBundleConfig"
   ```

   The pinned CLI's `build --help` documents `--config` as a JSON file merged over the default
   configuration. This override leaves the checked-in configuration intact. Installer output
   is under `src-tauri/target/release/bundle/`. These local bundles omit updater artifacts.

The checked-in [Tauri configuration](../../src-tauri/tauri.conf.json) enables
`bundle.createUpdaterArtifacts` and supplies an updater public key. A default `pnpm tauri build`
therefore requires authorized release-signing credentials through `TAURI_SIGNING_PRIVATE_KEY`
and, when the key is password-protected, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The private key
must match the configured public key. Tauri's [updater building documentation](https://v2.tauri.app/plugin/updater/#building)
explains these environment variables and notes that `.env` files do not supply them.
Use the [release procedure](../../docs/LIFECYCLE.md#maintainer-release-procedure) for authorized
release builds and publication.

The standard smoke script temporarily seeds the installed application's settings location and
restores it in `finally`. It refuses an existing LightFrame process by default. Use synthetic
images and an alternate app identifier for broader authority/security smoke tests.

Local checks do not substitute for actual GitHub checks or authorize commit, push, tags,
publication, or merge. Hosted draft releases and stable/preview updater handling are documented
in [CONTRIBUTING.md](../../CONTRIBUTING.md#releasing-a-new-version) and
[the release policy](../../docs/LIFECYCLE.md). If hosted CI is unavailable, report the missing
evidence and leave delivery in its corresponding state.

## Release evidence and storage closeout

Use checkout-owned, ignored `.agent/scratch/` for disposable results. Preserve durable recovery
and review evidence in `.agent/runtime/` outside the eventual worktree close target.

1. Commit, push, PR, tagging, publication and merge follow the authorization rules in
   [AGENTS.md](../../AGENTS.md). The GitHub Windows release workflow creates a draft and runs the
   cleanup fixture suite before building. Review the exact tagged SHA, CI, versions, updater
   evidence and draft assets before authorized publication. Full same-SHA preflight, checksums,
   SBOM, provenance and Windows trust remain open where described in the release policy.
2. After publication, verify public downloads and both live updater manifests. Run the read-only
   `node scripts/release-retention.mjs owner/repository` with authenticated `gh`. Record protected
   installer owners and uncertainties. Obsolete release candidates require separate explicit
   removal authorization.
3. Stop checkout builds, tests and servers. Record `node scripts/storage-inventory.mjs`, then run
   `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-generated.ps1` for preview.
   Repeat with `-Apply` for the selected checkout after reviewing the preview. The pnpm cleanup
   aliases remain available. Retain evidence before clearing local target/bundle and scratch
   outputs. Hosted runners expire without an extra artifact archive.
4. After confirmed merge, use the exact recorded owner's
   `node scripts/agent-task.mjs close --slug <slug> --merged`. Verify directory and registration
   removal, then fast-forward clean primary `main`. Preserve branches, pending leftovers and
   recovery evidence. Report exact blockers.

Cleanup defaults to preview. `-Apply` is explicit and local. Use `-AllWorktrees` only when
repository-wide cleanup is requested and all affected checkout jobs have stopped. Keep orphans,
unclassified leftovers and incomplete inventories on hold for investigation. See the
[lifecycle policy](../../docs/LIFECYCLE.md#definition-of-done-and-storage-closeout) for protected
data and closeout evidence. The read-only Node inventory and retention commands require no pnpm
installation and never authorize deletion.
