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
| BL-002 | P2 | cleanup | release | S | open | Remove temporary RUSTSEC-2026-0724 Cargo audit ignore once tauri-plugin-opener upgrades zbus >= 6.9.0 | .github/workflows/ci.yml, docs/LIFECYCLE.md, src-tauri/Cargo.toml — RUSTSEC-2026-0724 affects Linux/BSD-only zbus 5.19.1 via tauri-plugin-opener 2.7.3 (unused on Windows); remove ignore after upstream tauri-plugin-opener 2.x upgrades zbus >= 6.9.0 or replace tauri-plugin-opener with native Windows Shell APIs |

## Completed

| ID | Priority | Category | Area | Effort | Status | Title | Closed / Notes |
|---|---|---|---|---|---|---|---|
| BL-001 | P2 | feature | rust-authority | M | done | Default to LightCommander instead of Explorer for file/folder reveal and Explorer-like operations when installed | 2026-12-26: Default to installed LightCommander for reveal_image and reveal_folder with OS file manager fallback |
