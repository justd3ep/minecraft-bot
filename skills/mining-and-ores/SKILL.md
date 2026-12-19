---
name: mining-and-ores
description: Gather ores, stone, and logs efficiently using Veinminer BFS traversal, structured staircases/tunnels, and right pickaxe tiers.
triggers: [mine, mining, dig, ore, ores, iron, diamond, diamonds, coal, copper, gold, redstone, lapis, emerald, cobblestone, stone, pickaxe, axe, wood, log, logs, birch, oak, spruce, deepslate, tunnel, staircase, vein]
always: false
enabled: true
priority: 2
---

# Mining, Veins & Excavation Strategy

For wood, gather low trunk blocks from supported ground. On NO_REACHABLE_BLOCKS, go_to_surface if underground, then try a fresh low trunk of any available species. Aim move_to at verified footing, never at canopy coordinates. Use a short supported step only for an otherwise reachable trunk. Skip tall remnants.

1. **Veins:** collect_blocks mines the active vein within safety/time limits. Verify inventory gain and remaining ore.
2. **Staircases & tunnels (`excavate_pattern`):**
   - Search known deposits and nearby exposed ore first. For deeper mining, use `excavate_pattern(pattern="stairs_down", direction="north", depth=12)` in safe segments. Check terrain and hazards before continuing deeper; never dig straight down.
   - Use `pattern="tunnel"` for branch mining, `pattern="flat"` to level terrain, or `pattern="vein"` for a single connected cluster.
3. **Verify harvest tier first:** `stone`/`coal`/`copper` -> `wooden_pickaxe`+; `iron`/`lapis` -> `stone_pickaxe`+; `diamond`/`gold`/`redstone` -> `iron_pickaxe`+; `obsidian` -> `diamond_pickaxe`+.
4. **Iron preparation:** Mine iron, smelt raw_iron into iron_ingot, then craft iron_pickaxe and iron_axe. Use the axe for trees/mobs, pickaxe for ores/stone, stone_shovel or iron_shovel for dirt/sand/gravel. Craft/equip full iron armour; keep better gear. Tools + armour cost 30 ingots, 31 with iron shovel.
5. **Diamond departure check:** Verify iron-or-better pickaxe/axe, stone-or-better shovel, all four worn iron-or-better armour pieces, and at least 20 cooked food items in inventory. Raw meat and bread do not count. Complete missing preparation and top up food before descending for diamonds; eat when needed.
6. **Recovery:** Use reported access blockers/current position to continue safe stairs or find another entrance. Collect stray drops. Finish the active vein within safety/time limits; check remainingVein rather than claiming blocked ores are finished.
