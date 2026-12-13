---
name: builder-generators
description: Use the 23 procedural wzhaoMS/minecraft-builder-skill generators cleanly in survival mode.
triggers: [build, house, castle, tower, windmill, lighthouse, bridge, arch, dome, fountain, skyscraper, city, pyramid, wall, road, sphere, cylinder, cone, obelisk, bench, lamppost, tree, structure, schematic]
always: false
enabled: true
---

# Builder Generators Guide

- Always check `inspect_build_area` at your target coordinates first so you verify flat ground and required survival materials.
- Prefer `build_blueprint` over placing individual blocks with `place_block`.
- Available `minecraft-builder-skill` generators: `house`, `castle`, `tower`, `skyscraper`, `city`, `bridge`, `arch`, `dome`, `fountain`, `tree`, `lamppost`, `bench`, `obelisk`, `pyramid`, `wall`, `road`, `sphere`, `cylinder`, `cone`, `box`, `text`, `windmill`, `lighthouse` (plus `wooden_house`, `shelter`, `platform`).
- For custom dimensions or styles, call `list_build_generators` only if unsure of generator arguments.
- Check inventoryCounts + nearby chest storage for missing logs/planks/stone/glass before calling `build_blueprint`.
