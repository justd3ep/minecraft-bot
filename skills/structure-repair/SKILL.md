---
name: structure-repair
description: Inspect damaged structures, protect their original design, preview exact edits, and verify repairs.
triggers: [fix, repair, restore, damage, damaged, grief, hole, broken, incomplete, finish, patch, roof, wall, remodel, clean, debris, cluster, stairs, staircase, floor, upper, balcony, extend]
always: false
enabled: true
priority: 5
---

# Structure Repair

1. Run `scan_structure` once with bounds that cover the entire building. Its rectangular damage report is a clue, not the original design. An air gap may be a window, door, stair opening, pitched roof, or overhang.
2. Prefer the original schematic or saved blueprint. Keep its exact origin and `planId`. If the design is unknown, do not use broad `walls`, `roof`, `floor`, or `fill_air` edits to guess its shape.
3. For confirmed individual defects, call `edit_structure(operations, previewOnly=true)` first. Inspect every `before` and `after` block. Preserve doors, windows, stations, storage, and existing structural blocks. Gather replacement materials before clearing anything.
4. Apply only the confirmed point `place` or `clear` operations. If the tool returns `REPAIR_DESIGN_UNVERIFIED`, stop and report what design information is missing. Do not retry the same broad fill.
5. Re-scan the same `rescanArgs` bounds and check actual edits, `occupiedSkipped`, `missingMaterials`, and remaining defects. An intact-looking scan alone does not prove a repair happened.
6. For requested new stairs and an upper floor, use `add_upper_floor` with confirmed house bounds and verify both additions separately.
