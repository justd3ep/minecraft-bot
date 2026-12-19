---
name: mining-and-ores
description: Gather ores, stone, and logs efficiently using Veinminer BFS traversal, structured staircases/tunnels, and right pickaxe tiers.
triggers: [mine, mining, dig, ore, ores, iron, diamond, diamonds, coal, copper, gold, redstone, lapis, emerald, cobblestone, stone, pickaxe, axe, wood, log, logs, birch, oak, spruce, deepslate, tunnel, staircase, vein]
always: false
enabled: true
priority: 2
---

# Mining, Veins & Excavation

Wood: gather low trunk blocks from supported ground. On `NO_REACHABLE_BLOCKS`, call `go_to_surface` if underground, then try another low trunk of any species. Aim `move_to` at verified footing, never canopy coordinates; skip tall remnants.

1. **Veins:** `collect_blocks` mines the active vein within safety/time limits. Verify inventory gain and remaining ore.
2. **Staircases & tunnels (`excavate_pattern`):** Search exposed ore first. Descend in safe segments with `pattern="stairs_down"`, `direction="north"`, `depth=12`; never dig straight down. Use `pattern="tunnel"` for branches, `"flat"` to level, or `"vein"` for one cluster.
3. **Harvest tiers:** `stone`/`coal`/`copper` -> `wooden_pickaxe`+; `iron`/`lapis` -> `stone_pickaxe`+; `diamond`/`gold`/`redstone` -> `iron_pickaxe`+; `obsidian` -> `diamond_pickaxe`+.
4. **Iron prep:** Smelt `raw_iron` into `iron_ingot`, craft `iron_pickaxe`, `iron_axe`, stone/iron shovel, and full iron armour (keep better gear; 30 ingots, 31 with iron shovel). Use axe for trees/mobs, pickaxe for stone/ores, shovel for dirt/sand/gravel.
5. **Diamond check:** Require iron+ pickaxe/axe, stone+ shovel, 4 worn iron+ armour pieces, and 20+ cooked food items (raw meat/bread don't count). Finish missing prep and top up food first.
6. **Recovery:** Use reported access blockers/position to continue safe stairs or pick another entrance. Collect stray drops; check `remainingVein` before claiming blocked ores are done.
