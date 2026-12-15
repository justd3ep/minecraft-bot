---
name: builder-generators
description: Build houses and structures via local .schem schematics (list/inspect/build_schematic) or 23 procedural wzhaoMS generators cleanly in survival.
triggers: [build, building, house, castle, tower, windmill, lighthouse, bridge, arch, dome, fountain, skyscraper, city, pyramid, wall, road, sphere, cylinder, cone, obelisk, bench, lamppost, tree, structure, schematic, schematics, blueprint, shelter, platform]
always: false
enabled: true
priority: 3
---

# Building and Resume

1. For a new house, choose a site with `find_flat_build_site`, inspect hazards and support with `inspect_build_area`, then use `build_blueprint` or an inspected schematic. Do not overlap an existing structure.
2. For a schematic, call `list_schematics` -> `inspect_schematic(filename, originX, originY, originZ, mode)` -> gather `materials.missing` -> `build_schematic(planId)`. Keep the same origin and plan ID through pauses or restarts.
3. Use `strict` mode for simple survival schematics. `survival_best_effort` may leave incorrect orientations or other state issues. Report `stateIssues`, conflicts, missing materials, and unsupported placements instead of declaring success.
4. If `NO_REFERENCE_BLOCK`, `BUILD_UNREACHABLE`, or `SCHEMATIC_CHANGED` occurs, inspect the reported blocker. Do not clear or move the build to make a retry appear successful. The builder does not guarantee scaffolding or state correction.
5. Finish only when `complete=true`, `remainingBlocks=0`, `failedCount=0`, and the world verification agrees.
