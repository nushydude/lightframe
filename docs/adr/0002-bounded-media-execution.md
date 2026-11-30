# 0002 — Bounded physical media execution

Status: Accepted. Recorded 2026-11-30 from merged task 54 (PR #221) and current integrations.

## Context

Frontend cancellation cannot reclaim a native decoder already running. Separate per-request
workers or UI-only concurrency accounting could overload the process during fast navigation,
thumbnail bursts and edits. Cache clears must not let stale producers recreate retired assets.

## Decision

Use one fixed native media pool with bounded queue/consumer admission, priority classes,
interactive capacity reservation, FIFO/fairness dispatch, and cooperative stage checkpoints.
Read-only generated assets may coalesce while retaining independent consumers. Explicit edits
never coalesce. Running native calls keep their physical slot until return. Captured session
authority and cache generations are rechecked before IO/publication. Cache clears retire roots.

## Consequences and limits

Cancellation rejects stale results without promising immediate codec interruption. Shutdown
signals work without waiting indefinitely for an uninterruptible library. Per-operation
resource policy is complementary to scheduling and does not guarantee a whole-process RSS cap.
New media paths must join the existing authority and scheduling/policy boundaries and worker pool. Deterministic tests assert ordering and lifetime. The synthetic ignored
benchmark provides diagnostic evidence without a CI latency SLA.

The implementation and limits are documented in [native media scheduling](../native-media-executor.md),
[`media_executor.rs`](../../src-tauri/src/media_executor.rs),
[`image_resource_policy.rs`](../../src-tauri/src/image_resource_policy.rs), and
[`thumbnails.rs`](../../src-tauri/src/thumbnails.rs).
