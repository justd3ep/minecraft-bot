---
name: build-undo-and-recovery
description: Preview and safely undo the latest recorded build or repair batch after a mistaken edit.
triggers: [undo, rollback, revert, roll back, reverse build, undo build, undo construction, bad build, bad edit]
always: false
enabled: true
priority: 20
---

# Build Undo and Recovery

1. Use this workflow only when the player requests an undo. Call `rollback_structure_edits(previewOnly=true)` once. It previews the latest recorded edit batch in the current dimension, not a chosen house or arbitrary earlier batch. Match its description, coordinates, and before/after blocks to the requested undo.
2. Check `conflictCount`, `unloadedCount`, and `omittedCount`. Do not execute if a target changed or is unloaded, or if the latest batch is not the one the player meant. When `omittedCount>0`, the preview lists only the first 30 targets; say that full target detail is not shown.
3. If the whole batch is the intended undo and there are no conflicts, call `rollback_structure_edits` once. Require `ok=true`, `failedCount=0`, and `restoredCount=totalChanges`. A failed rollback keeps its history for retry; inspect the reported blocker before trying again.
4. Verify changed targets with `inspect_blocks(positions)` in batches of at most 32. Compare the returned names and properties to the preview's `before` states. Report any unresolved block or orientation; do not say the structure was restored from the rollback result alone.
