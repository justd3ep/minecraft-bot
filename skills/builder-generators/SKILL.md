---
name: builder-generators
description: Build houses and structures via local .schem schematics (list/inspect/build_schematic) or 23 procedural wzhaoMS generators cleanly in survival.
triggers: [build, building, house, castle, tower, windmill, lighthouse, bridge, arch, dome, fountain, skyscraper, city, pyramid, wall, road, sphere, cylinder, cone, obelisk, bench, lamppost, tree, structure, schematic, schematics, blueprint, shelter, platform]
always: false
enabled: true
priority: 3
---

# Schematic & Procedural Building Guide

1. **Simple houses (default):** Unless schematics are requested, prefer `find_flat_build_site` -> `inspect_build_area` -> `build_blueprint` (`wooden_house`, `shelter`, `cottage`, or `house`, matching wood/stone you already have or can gather nearby).
2. **Schematics:** Run `find_flat_build_site` + `list_schematics` -> `inspect_schematic(filename, originX, originY, originZ, mode)` -> gather `materials.missing` -> `build_schematic(planId)`. Use `mode="strict"` for `starter-cabin.schem` and `mode="survival_best_effort"` for `tropica-3.schem`; keep the same `planId` to resume.
3. **Terrain & verify:** Clear minor blocking ground with `edit_structure(op="clear")` only if reported; check `remainingBlocks`, `verifiedCount`, and `failedCount`.
