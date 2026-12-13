---
name: mining-and-ores
description: Gather ores, stone, logs, and smelt ingots safely without wasted tool calls.
triggers: [mine, dig, ore, iron, diamond, coal, copper, gold, cobblestone, stone, pickaxe, axe, wood, log, logs, smelt, furnace, ingot, pillar, cook]
always: false
enabled: true
---

# Mining & Resource Strategy

- Use `collect_blocks(blockType, count)` in batches rather than calling `mine_block` repeatedly.
- Match the tool to the block: use an **axe** for wood/logs/planks (never a sword), and a **pickaxe** for stone, deepslate, and ores (never a sword or axe).
- Searching or collecting `<ore>` (e.g. `iron_ore`, `diamond_ore`, `coal_ore`) automatically matches `deepslate_<ore>`.
- Check pickaxe tier in `inventoryCounts` before underground ores (`stone_pickaxe` for iron, `iron_pickaxe` for diamond/gold/redstone). If missing, call `plan_crafting_dependencies` or craft the tool first.
- **When `mine_block` fails, diagnose the real cause — never run `eat_food` as a fix:**
  - Block above your Y level / out of reach: `place_block` under your feet (`x, y-1, z`) to pillar up or `move_to` closer, then mine.
  - Wrong tool or tier: craft/equip the right axe or pickaxe first.
  - Lava or protected block: skip or approach from another side.
- Keep torches, safe cooked food, and a spare pickaxe when tunneling deep; avoid digging straight down or into lava.
- To make ingots or cooked food: ensure `furnace` + fuel (`coal`, `charcoal`, planks/logs) + input ore or raw meat before calling `smelt_item`.
