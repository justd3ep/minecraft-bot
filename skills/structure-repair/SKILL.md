---
name: structure-repair
description: Scan damaged, incomplete, or griefed houses in 3D, clear doorway/floor debris, and patch missing walls and roofs using scan_structure and edit_structure.
triggers: [fix, repair, damage, damaged, grief, hole, broken, incomplete, finish, patch, roof, wall, remodel, clean, debris, cluster, house, shelter, base]
always: false
enabled: true
priority: 3
---

# Structure Inspection, Cleanup & Repair

1. Call `scan_structure` before judging a house. Confirm bounds cover the WHOLE requested building, not a nearby fragment. Inspect layer maps, roof gaps, wall gaps, and debris.
2. This is a rectangular heuristic, not visual proof. `isIntact` cannot prove design quality. Unloaded cells or ANY missing roof cells prevent an intact claim. Preserve intentional windows, doorways, roof slopes and overhangs; never flatten a pitched roof just to satisfy the heuristic.
3. Gather matching materials from `dominantPalette` and inventory. Use targeted `edit_structure` batches for confirmed gaps and debris; preserve stations and design. Do not build a replacement house.
4. Check failedCount, occupiedSkipped, warnings and missingMaterials. Partial edits are unfinished. Recover failed placements before claiming success.
5. Re-scan the SAME full bounds after editing. Report remaining defects or uncertainty explicitly. Never say "no fixing needed" from a few sampled blocks or a successful tool call alone.
