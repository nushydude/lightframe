# LightFrame Agent Contract

This file is the repository-level entry point for AI coding agents. It activates the
workflow described in `.agent/orchestration/` for implementation requests.

## Authoritative role routing

- Implementation and remediation use a capable coding model with balanced (`medium`) reasoning.
- Independent review uses a separate, high-capability reasoning model (`high` reasoning) running in
  an independent session from the implementer.

## Default implementation lifecycle

When the user asks to implement, fix, refactor, or build a task:

1. Treat the request as one scoped task. Convert it into a short specification with acceptance
   criteria, affected areas, constraints, and required checks. Ask only about decisions that would
   materially change the implementation.
2. Start an isolated task worktree from a freshly fetched `origin/main` by running:

   ```powershell
   node scripts/agent-task.mjs start --slug <task-slug> --title "<task title>" --spec-file <spec-path>
   ```

   Never mix task work with uncommitted user changes in the source checkout. The bootstrap command
   must refuse a dirty source checkout rather than stashing, resetting, or overwriting it. The
   optional `--spec-file` records the specification hash for recovery and review traceability.

3. Use the state machine in `.agent/orchestration/state-machine.md`. Delegate implementation to an
   implementation agent and review to a separate reviewer agent. The implementation agent must not
   approve, commit, push, or open the PR for its own work.
4. Run the task-specific checks, then the required final gate from `.agent/ANTIGRAVITY.md` before
   review and after any remediation that changes code. Freeze the finished candidate with
   `agent-task.mjs freeze --slug <slug> --checks <focused-check>,ci:local` (choose the appropriate
   scope gate), then record every required check against its candidate ID. Review the same candidate.
5. If review returns `CHANGES_REQUESTED`, pass the exact remediation checklist back to the
   implementation agent, rerun the named checks, and rereview. Stop after three unchanged review
   cycles and ask the user for direction instead of looping indefinitely.
6. Do not declare approval merely because tests pass. The independent reviewer must return the
   exact `APPROVED` status required by the reviewer instructions.
7. Before commit, push, or PR creation, require explicit delivery authorization in the user's
   request or a follow-up message. Local implementation and review may proceed without it; external
   repository mutations may not be inferred from the word "implement" alone.
8. After authorization, the orchestrator—not a worker—creates the scoped Conventional Commit,
   pushes `codex/<task-slug>`, opens the PR against `main`, records the PR URL and head SHA, and
   waits for the actual GitHub checks for that SHA. CI failures return to implementation and review.
9. Do not merge the PR unless the user explicitly asks. A plain user confirmation that the PR was
   merged authorizes scoped post-merge cleanup without another permission request. Identify the
   exact worktree from recorded task state, run `close --slug <slug> --merged`, verify its removal,
   then fast-forward the clean primary checkout on `main` to `origin/main`. Preserve branches.
   If Git leaves a directory behind, retain `CLEANUP_PENDING`, report the exact path, and preserve
   remaining files; never recursively delete leftovers as a recovery shortcut.

## Repository context

- Read `.agent/ANTIGRAVITY.md` and the applicable files under `.agent/skills/` before editing.
- Use `.agent/orchestration/orchestrator-instructions.md` for orchestration behavior,
  `.agent/orchestration/implementer-instructions.md` for implementation behavior,
  `.agent/orchestration/state-machine.md` for transitions, and
  `.agent/orchestration/reviewer-instructions.md` for the independent review bar.
- Use `pnpm run ci:frontend` for frontend-only changes, `pnpm run ci:rust` for Rust/Tauri-only
  changes, and `pnpm run ci:local` for broad or high-risk changes.
- Preserve unrelated user changes and do not edit `CONTRIBUTING.md` or unrelated files merely to
  satisfy an implementation task.

## Disposable checkout cleanup

- Definition of done includes storage closeout under `docs/LIFECYCLE.md`: task-owned
  `.agent/scratch/`, focused and scope-gate evidence, independent review, inventory and cleanup outcome.
  Keep durable recovery evidence in `.agent/runtime/`, outside the eventual worktree close target.
- Use `node scripts/storage-inventory.mjs` for read-only registered/orphan/pending inventory.
  Preserve orphans for ownership investigation. Use only recorded exact-task close after merge.
- After publication checks, local build/bundle outputs are disposable. Use
  `node scripts/release-retention.mjs owner/repository` for read-only hosted retention review.
  Hosted candidate removal needs separate authorization and protection of both updater channels.

- After a completed test or validation task in a disposable worktree, inspect generated caches with
  `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-generated.ps1` and repeat
  with `-Apply` once no build, test, or
  development server uses that checkout. Keep cleanup scoped to that agent's completed disposable
  checkout; use `-AllWorktrees` only when the user requests repository-wide cleanup and other
  checkout jobs are stopped.
- `pnpm run clean:preview` and `pnpm run clean:apply` remain convenience aliases. Direct PowerShell
  is the dependency-free entry point when pnpm is unavailable or its wrapper fails.
- Do not delete whole worktrees, commits, `.codex` files, `.agent/runtime`, application data,
  dependencies, photos, logs, or unrelated global temporary folders as part of cache cleanup.

## External actions and failure handling

- GitHub authentication, repository permissions, branch protection, and required checks must be
  verified before attempting delivery.
- Never force-push, reset user work, delete branches, or remove a worktree unless the lifecycle state
  and explicit authorization make that action safe.
- Persist orchestration state under `.agent/runtime/` using `scripts/agent-task.mjs`; this directory
  is local runtime state and is not committed.
- If a state transition, check, reviewer decision, or GitHub operation cannot be verified, stop in
  the corresponding state and report the exact blocker.

## Project Backlog

Record deferred enhancements, performance work, bug fixes, tech debt, and cleanups in
[`BACKLOG.md`](BACKLOG.md) via `node scripts/backlog.mjs add` instead of creating standalone backlog
markdown files. When implementing a `BL-###` item, follow the **Agent Execution Contract** in
[`BACKLOG.md`](BACKLOG.md) alongside this repository's isolated worktree, check, and independent
review lifecycle, and verify `node scripts/backlog.mjs check` passes.

## Agent Message Board

Follow [`board.md`](board.md) for all Agent Message Board coordination on project `lightframe` (including proactive milestone/PR/blocker updates to `owner`).
