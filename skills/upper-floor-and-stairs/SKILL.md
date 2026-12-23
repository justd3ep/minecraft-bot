---
name: upper-floor-and-stairs
description: Plan, preview, build, and separately verify an upper floor and interior stair access on an existing flat-roof structure.
triggers: [stairs, staircase, upper, upstairs, balcony, storey, story, extend, floor, second floor, first floor, landing, headroom, addition]
always: false
enabled: true
priority: 6
---

# Upper Floor & Stair Access

1. Run `scan_structure` once with bounds covering the full building (`minX..maxZ`, `minY..maxY`). Confirm it is a flat-roof structure before modifying anything.
2. Call `add_upper_floor` with `previewOnly=true` first using those confirmed bounds. Review `floorY`, `direction`, `steps`, `clearCount`, `newCount`, and `missingMaterials` before editing any block.
3. Gather any `missingMaterials` first. Never remove doors, chests, furnaces, crafting tables, or existing structural walls. On `UPPER_FLOOR_LAYOUT_UNSUPPORTED` (e.g. pitched roof) or `UPPER_FLOOR_ALREADY_ACCESSIBLE`, stop and report the blocker instead of forcing a stair cut.
4. Execute `add_upper_floor` with `previewOnly=false` using the exact same bounds.
5. Verify both additions separately from `verification`:
   - **Floor:** check `floorVerified=true` and `floorLevels` at the expected upper Y level (2D solid surface).
   - **Stair route & headroom:** check `stairsVerified=true`, `stairLength >= 3`, and `stairHeadroomClear=true` (two clear air blocks above each tread reaching the floor).
6. Never report the addition finished while either `floorVerified` or `stairsVerified` is `false`.
