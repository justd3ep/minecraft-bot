---
name: structure-repair
description: Scan damaged houses in 3D, add upper floors or stairs cleanly, clear doorway/floor debris, and patch missing walls/roofs using scan_structure, edit_structure, and add_upper_floor.
triggers: [fix, repair, damage, damaged, grief, hole, broken, incomplete, finish, patch, roof, wall, remodel, clean, debris, cluster, stairs, staircase, floor, upper, balcony, extend]
always: false
enabled: true
priority: 3
---

# Structure Inspection, Additions & Repair

1. **Discovery first:** Call `scan_structure` before judging an existing building (confirm bounds cover the whole structure, inspect layer maps, roof/wall gaps, and debris). Do not guess from a few `inspect_block` samples.
2. **Additions (stairs / upper floor):** Use `add_upper_floor` when adding stairs + an upper floor onto an existing flat roof, or batch `edit_structure` (`op="stairs"` with `block,x,y,z,steps,direction`, plus split `floor` rectangles preserving 2-block headroom and a stair opening).
3. **Repairs (`edit_structure`):** Preserve intentional windows, doorways, pitched roofs, overhangs, and crafting/storage stations. Gather matching materials from `dominantPalette` and patch confirmed defects from `missingPerimeterCoordinates` / `missingRoofCoordinates`, clearing debris with `clear`. Never repeatedly re-scan unchanged blocks.
4. **Verification:** Re-scan the SAME full `rescanArgs` bounds after editing (or verify added target blocks); check `failedCount`, `occupiedSkipped`, and `missingMaterials` honestly before claiming completion.
