---
name: mining-and-ores
description: Gather ores, stone, and logs efficiently using Veinminer BFS traversal, structured staircases/tunnels, and right pickaxe tiers.
triggers: [mine, mining, dig, ore, ores, iron, diamond, diamonds, coal, copper, gold, redstone, lapis, emerald, cobblestone, stone, pickaxe, axe, wood, log, logs, birch, oak, spruce, deepslate, tunnel, staircase, vein]
always: false
enabled: true
priority: 2
---

# Mining, Veins & Excavation Strategy

1. **Vein-aware batch collection:** Use `collect_blocks(blockType, count)`—it automatically runs Veinminer 3D BFS flood-fill to finish an entire connected tree or ore vein before moving elsewhere. Searching `<ore>` includes `deepslate_<ore>`.
2. **Staircases & tunnels (`excavate_pattern`):**
   - To reach `iron_ore` (`Y=16`) or `diamond_ore` (`Y=-58`), call `excavate_pattern(pattern="stairs_down", direction="north", depth=12)` instead of digging straight down.
   - Use `pattern="tunnel"` for branch mining, `pattern="flat"` to level terrain, or `pattern="vein"` for a single connected cluster.
3. **Verify harvest tier first:** `stone`/`coal`/`copper` -> `wooden_pickaxe`+; `iron`/`lapis` -> `stone_pickaxe`+; `diamond`/`gold`/`redstone` -> `iron_pickaxe`+; `obsidian` -> `diamond_pickaxe`+.
4. **Recovery:** On `NO_REACHABLE_BLOCKS`, call `explore_area` to move to fresh terrain, and run `collect_items` for stray drops.
