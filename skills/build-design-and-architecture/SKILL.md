---
name: build-design-and-architecture
description: Architectural palettes, roof styles, depth, mob-proof lighting, and site prep across schematics and procedural generators.
triggers: [design, architecture, palette, medieval, modern, rustic, japanese, castle, roof, window, door, decorate, lighting, interior, exterior, village, city, base, house, tower, bridge, cottage]
always: false
enabled: true
priority: 2
---

# Build Design & Survival Architecture

1. **Choose a flat safe site:** Run `find_flat_build_site` (optionally passing `.schem` `filename`) or `inspect_build_area` first so `airBelowCount === 0`, `hazardCount === 0`, and `protectedConflict === null`. Never overlap existing buildings or break protected structures.
2. **Exact schematics vs procedural designs:**
   - For schematic builds (`starter-cabin.schem`, `tropica-3.schem`), run `list_schematics -> inspect_schematic -> build_schematic(planId)`. Keep the same `planId` to resume.
   - For procedural builds (`build_blueprint`), pick cohesive 2-4 block palettes (`medieval`, `rustic`, `modern`, `castle`), set `facing`, and spawn-proof interiors/entrances with torches or lanterns every ~6 blocks.
3. **Preserve existing architecture:** Never mistake `scan_structure` bounds for a flat roof or wall box; preserve pitched roofs, overhangs, windows, doors, and crafting/storage stations.
4. **Finishing touches:** Add doors, lighting, beds, and storage separately after building a basic cabin shell.
5. **Final check:** Verify the entrance is reachable and the roof, windows, doors, lights, and interior match the chosen design. Count unfinished or wrongly oriented blocks before claiming completion.
