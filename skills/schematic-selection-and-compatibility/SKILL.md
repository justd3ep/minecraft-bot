---
name: schematic-selection-and-compatibility
description: Choose and inspect a local schematic for a requested design without mistaking an unrelated file for the original structure.
triggers: [schematic, schematics, litematic, find a schematic, choose a schematic, original plan, original design, blueprint file, building plan]
always: false
enabled: true
priority: 4
---

# Schematic Selection and Compatibility

1. Decide whether the request concerns a new build or an existing structure. For repair or continuation, use the saved blueprint or `planId` at its original coordinates. A similarly sized file from `list_schematics` is not evidence of the structure's original design. Do not create a new plan for a damaged house just because a file is available.
2. For a new build, use `list_schematics` to compare local filenames, dimensions, format, `compatibility`, and `recommendedMode` with the requested style and size. The tool lists local files only; report when no suitable schematic is present.
3. For a candidate file, use `find_flat_build_site(filename)` and then `inspect_schematic(filename, originX, originY, originZ, mode)` at that site. Check `architecture`, `unsupported`, `stateIssues`, `conflictCount`, `area`, and `materials.missing` before placing blocks. Do not clear an occupied structure to make a candidate fit.
4. Use the returned `planId` with `build_schematic`. Keep the same file, mode, origin, and plan ID while resuming. In survival, `survival_best_effort` can leave wrong directional states; report them instead of claiming an exact build.
