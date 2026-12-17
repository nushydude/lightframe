# Agent Workflow For LightFrame

The LightFrame repository keeps agent guidance in `AGENTS.md` and `.agent/` so human and AI
contributors run the same scoped implementation, review, and quality gates before pushing.

## The Architecture

Antigravity operates securely through a system of strict context boundaries based around:

1. **Repository scripts**: `package.json` is the source of truth for local and CI quality gates.
2. **Workflows (`.agent/workflows/*`)**: Repeatable instructions for running the right validation
   command for the changed scope.
3. **Skills (`.agent/skills/*`)**: Focused review and test-selection guidance for AI-assisted work.
4. **Orchestration (`.agent/orchestration/*`)**: The state machine and role contracts for one task
   from specification through PR and CI.
5. **Runtime state (`.agent/runtime/*`)**: Local, ignored recovery state managed by
   `scripts/agent-task.mjs`.
6. **Canonical backlog (`BACKLOG.md`, `scripts/backlog.mjs`)**: Git-tracked deferred work list
   validated by `pnpm run quality:backlog` and `pnpm run test:backlog` inside `pnpm run ci:frontend`.

## Skill Registry

Agents can use the specialized skills in the `.agent/skills` folder:

- `"Use lightframe-antigravity-bootstrap"` (Bootstraps agent sessions with minimal mandatory context and safety checks)
- `"Use lightframe-test-matrix-runner"` (Runs optimal test commands across the suite)
- `"Use lightframe-code-reviewer"` (Reviews changes for bugs, maintainability, and regression risk)
- `"Use lightframe-task-execution"` (Orchestrates implementation tasks and minimal coding)
- `"Use lightframe-doc-sync"` (Updates documentation and specs after code changes)

## Required Gates

- Frontend-only: `pnpm run ci:frontend`
- Rust/Tauri-only: `pnpm run ci:rust`
- Broad/high-risk/push-readiness: `pnpm run ci:local`

## Task bootstrap

Use `node scripts/agent-task.mjs start --slug <task-slug> --title "<task title>" --spec-file <path>`
to fetch `origin/main`, verify the source checkout is clean, and create an isolated
`codex/<task-slug>` worktree. The command refuses to stash, reset, or overwrite existing changes
and records the specification hash when `--spec-file` is provided.

Use the same command's `transition`, `freeze`, `record-evidence`, `record-review`, `record-pr`, `show`, and `close` subcommands
to persist the state-machine position and make interruption recovery explicit. The orchestrator remains
responsible for spawning agents, running checks, and verifying GitHub status; the script provides
the safe branch/worktree and state primitives.

Freeze in `LOCAL_CHECKS` after writers finish, naming focused checks and the required scope gate
with `--checks`, then record their results using the returned `--candidate-id`. Review and delivery
must match that content, including untracked files, deletions, and Git mode changes. Refreeze after
any remediation; previous approval and check evidence cannot authorize the new candidate.
`pnpm run test:agent-task` exercises lifecycle and recovery behavior and runs in local and remote CI.
The commit gate clears repository-local Git variables inherited from hooks before running checks,
so real Git fixture tests operate on their disposable repositories and preserve the enclosing checkout.

Version 1 state is migrated on read. Legacy delivery approvals are archived as stale and returned to
`LOCAL_CHECKS`; PR metadata and history are retained. `close --merged` records `CLEANUP_PENDING`
before removal and `CLOSED` only after the directory and Git registration are gone. If a Windows
removal unregisters a checkout but leaves files behind, report its exact path and preserve the files.
After manual preservation/resolution, retry `close`; recovery never recursively deletes leftovers.

When authoring new constraints, prefer updating a focused workflow or skill and keeping the command
it references available in `package.json`.

Definition of done also includes storage closeout from `docs/LIFECYCLE.md`: task-owned scratch,
focused and scope-gate evidence, independent review, generated inventory and cleanup outcome.
Preserve recovery evidence outside a worktree before closing it. Preserve evidence on failure.
Use `node scripts/storage-inventory.mjs` without migrating state. Stop checkout jobs before cleanup.
After confirmed merge close the recorded exact task and preserve any `CLEANUP_PENDING` leftovers.
Hosted release inventory is read-only. Retrospective removal needs separate explicit authorization.
