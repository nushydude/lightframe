---
name: lightframe-doc-sync
description: Keep developer docs and agent guidance aligned with behavior or workflow changes.
---

# LightFrame Doc Sync

Use this skill when a change affects user-visible behavior, developer workflow, CI, quality gates, or
agent instructions.

## Scope Gate

- If the change is purely internal and does not affect behavior, workflow, commands, or contributor
  expectations, no doc update is required.
- If quality scripts, CI, or local checks change, update relevant `.agent/**` workflows or skills;
  do not edit `CONTRIBUTING.md` merely to satisfy an implementation task unless explicitly requested.
- If user-facing behavior changes, update `README.md` or another existing user-facing document when
  one clearly applies.

## Current Documentation Surfaces

- Contributor workflow: `CONTRIBUTING.md` (only when explicitly requested; do not edit merely to
  satisfy an implementation task)
- Agent workflow: `.agent/ANTIGRAVITY.md`
- Compliance gate: `.agent/workflows/check-compliance.md`
- Skill-specific guidance: `.agent/skills/*/SKILL.md`
- Product overview: `README.md`
- Current reference navigation: `docs/README.md`
- Runtime and product behavior: `docs/architecture.md`, `docs/product.md`
- Architectural decisions: `docs/adr/`. Preserve rationale and link superseding records
- Release policy and procedure: `docs/LIFECYCLE.md`
- Effective permissions: `.agent/access-matrix.md`. Distinguish configuration from planned task 52
- Filesystem trust boundary: `.agent/architecture/folder-session-authority.md`
- Roadmap status: `.agent/roadmap/README.md`. Retain historical audit/specification context

## Output Contract

- Files to update:
- Verification command:
- Reason no docs are needed, if skipped:
