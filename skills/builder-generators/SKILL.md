---
name: builder-generators
description: Use the 23 procedural wzhaoMS/minecraft-builder-skill generators cleanly in survival mode with site and material checks.
triggers: [build, building, house, castle, tower, windmill, lighthouse, bridge, arch, dome, fountain, skyscraper, city, pyramid, wall, road, sphere, cylinder, cone, obelisk, bench, lamppost, tree, structure, schematic, blueprint, shelter, platform]
always: false
enabled: true
priority: 2
---

# Builder Generators Guide

1. **Always inspect before building:** Call `inspect_build_area` at target `originX/Y/Z` (with `template`, `width`, `length`, `facing`) first to verify flat, hazard-free, non-protected ground AND exact `materials.missing` counts.
2. **Gather or withdraw missing blocks:** Check `inventoryCounts` and nearby chests (`open_chest` / `retrieve_items`) or gather/craft missing logs, planks, cobblestone, and glass before calling `build_blueprint`. Keep `allowPartial=false` unless explicitly asked to build partially.
3. **Never build block-by-block:** Always use `build_blueprint` instead of repeated `place_block` calls.
4. **Available generators:** `house`, `castle`, `tower`, `skyscraper`, `city`, `bridge`, `arch`, `dome`, `fountain`, `tree`, `lamppost`, `bench`, `obelisk`, `pyramid`, `wall`, `road`, `sphere`, `cylinder`, `cone`, `box`, `text`, `windmill`, `lighthouse` (plus `wooden_house`, `shelter`, `platform`, `cottage`, `custom`).
5. **Custom params:** Call `list_build_generators(generator)` only when unsure of specific generator options (`style`, `roofStyle`, `facing`).
