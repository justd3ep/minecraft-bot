---
name: mining-and-ores
description: Gather ores, stone, and logs efficiently using Veinminer BFS traversal, structured staircases/tunnels, and right pickaxe tiers.
triggers: [mine, mining, dig, ore, ores, iron, diamond, diamonds, coal, copper, gold, redstone, lapis, emerald, cobblestone, stone, pickaxe, axe, wood, log, logs, birch, oak, spruce, deepslate, tunnel, staircase, vein]
always: false
enabled: true
priority: 2
---

# Mining, Veins & Excavation Strategy

1. **Vein-aware batch collection:** Use `collect_blocks(blockType, count)` for reachable connected trees or ore. It searches neighboring blocks but may stop for hazards, reach, inventory, or tool limits. Check the inventory gain against the requested count.
2. **Staircases & tunnels (`excavate_pattern`):**
   - Search known deposits and nearby exposed ore first. For deeper mining, use `excavate_pattern(pattern="stairs_down", direction="north", depth=12)` in safe segments. Check terrain and hazards before continuing deeper; never dig straight down.
   - Use `pattern="tunnel"` for branch mining, `pattern="flat"` to level terrain, or `pattern="vein"` for a single connected cluster.
3. **Verify harvest tier first:** `stone`/`coal`/`copper` -> `wooden_pickaxe`+; `iron`/`lapis` -> `stone_pickaxe`+; `diamond`/`gold`/`redstone` -> `iron_pickaxe`+; `obsidian` -> `diamond_pickaxe`+.
4. **Recovery:** On `NO_REACHABLE_BLOCKS`, call `explore_area` to move to fresh terrain, and run `collect_items` for stray drops.
