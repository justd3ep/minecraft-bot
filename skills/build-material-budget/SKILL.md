---
name: build-material-budget
description: Resolve exact missing block materials for a planned build before resuming construction.
triggers: [materials, material, supplies, shortage, shortfall, stockpile, missing blocks, gather blocks, building resources]
always: false
enabled: true
priority: 4
---

# Build Material Budget

1. Use the saved build's latest `missingMaterials` or `materials.missing` report. For a new plan, use `inspect_schematic` or `inspect_build_area` once at the chosen origin. Count only remaining placements; do not budget a second copy of an unfinished build at a new site.
2. Check `get_inventory`. For stored supplies, inspect the relevant chest with `open_chest` and use `retrieve_items` for the exact shortfall. For craftable blocks, ask `plan_crafting_dependencies` for inputs. Use `collect_blocks` only for the raw blocks the plan still needs.
3. Recheck the inventory after gathering or retrieval. Resume `build_schematic(planId)` or `build_blueprint` with the same template, dimensions, style, seed, and saved origin. If the tool reports another shortage, use its updated counts; do not repeat the same build call with unchanged inventory.
4. When a material is unavailable or a placement remains blocked, report the item, count, and cause. `allowPartial` can make progress but does not make the structure complete.
