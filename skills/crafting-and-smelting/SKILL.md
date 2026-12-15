---
name: crafting-and-smelting
description: Plan multi-step crafting dependencies, match exact ingredient ratios, place stations, and smelt batches cleanly.
triggers: [craft, crafting, make, recipe, recipes, smelt, smelting, cook, furnace, table, stick, sticks, planks, ingot, ingots, iron, gold, copper, charcoal, bucket, shield, bed, torch, torches, pickaxe, sword, axe]
always: false
enabled: true
priority: 2
---

# Crafting & Smelting Workflow

1. **Multi-step gear:** Call `plan_crafting_dependencies` for armor sets, iron tools, shields, or buckets to get exact missing raw inputs, smelting steps, and station needs before crafting.
2. **Match real inventory counts:** Each log makes `4` planks; `2` planks make `4` sticks. Never call `craft_item` for more planks/sticks than your logs/planks can yield—check `inventoryCounts` first.
3. **Exact Minecraft IDs:** Use exact names (`birch_log` / `oak_log` not `log`, `cobblestone` for stone tools, `raw_iron` -> `iron_ingot`, `beef` -> `cooked_beef`).
4. **3x3 stations:** Ensure `crafting_table` is in `inventoryCounts` or within 24 blocks before crafting tools, armor, chests, or furnaces.
5. **Batch smelting:** Ensure `furnace`, raw input, and fuel (`coal`, `charcoal`, any `*_planks` or `*_log`, `stick`) exist, then call `smelt_item(outputItem, count)`. Out of coal? Smelt any log with planks to make `charcoal`.
6. **Completion:** Check the resulting inventory count and the tool's partial or error fields. A requested batch is unfinished when fewer outputs are present than requested.
