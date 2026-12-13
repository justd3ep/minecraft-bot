---
name: build-design-and-architecture
description: Architectural palettes, roof styles, depth, mob-proof lighting, and site prep from minecraft-builder-skill & build-brief.
triggers: [design, architecture, palette, medieval, modern, rustic, japanese, castle, roof, window, door, decorate, lighting, interior, exterior, village, city, base, house, tower, bridge, cottage]
always: false
enabled: true
priority: 2
---

# Build Design & Survival Architecture

Adapted from `wzhaoMS/minecraft-builder-skill` & `clawic/skills`:

1. **Footprint & site safety:** Run `inspect_build_area` first so `airBelowCount` is low, `hazardCount === 0` (no water/lava/fire), and `protectedConflict === null`. Build a `platform` or shift `originX/Y/Z` if terrain drops off.
2. **Cohesive 2-4 block palettes (pass `style` or material args to `build_blueprint`):**
   - **Medieval:** `cobblestone` base, `oak_log` frame, `oak_planks`/white infill, `dark_oak_stairs` roof (`house style="medieval"`).
   - **Rustic cabin:** `spruce_log`, `spruce_planks`, `cobblestone` base (`house style="rustic"`).
   - **Modern:** `white_concrete` / `light_gray_concrete`, `gray_stained_glass_pane`, flat roof (`house style="modern"`).
   - **Castle / Fort:** `stone_bricks`, `mossy_stone_bricks`, `cobblestone_wall`.
3. **Proportion & spawn-proofing:** Set `facing` (`north`, `south`, `east`, `west`) toward paths/entrances; place torches/lanterns every ~6 blocks inside and outside entrances so hostiles never spawn inside your base.
