---
name: mining-and-ores
description: Gather ores, stone, logs, and smelt ingots safely without wasted tool calls.
triggers: [mine, dig, ore, iron, diamond, coal, copper, gold, cobblestone, stone, pickaxe, smelt, furnace, ingot, wood, log, logs]
always: false
enabled: true
---

# Mining & Resource Strategy

- Use `collect_blocks(blockType, count)` in batches rather than calling `mine_block` repeatedly.
- Searching or collecting `<ore>` (e.g. `iron_ore`, `diamond_ore`, `coal_ore`) automatically matches `deepslate_<ore>`.
- Check pickaxe tier in `inventoryCounts` before underground ores (`stone_pickaxe` for iron, `iron_pickaxe` for diamond/gold/redstone). If missing, call `plan_crafting_dependencies` or craft the tool first.
- Keep torches, food, and a spare pickaxe when tunneling deep; avoid digging straight down or into lava.
- To make ingots: ensure `furnace` + raw ore + fuel (`coal`, `charcoal`, planks/logs) before calling `smelt_item`.
