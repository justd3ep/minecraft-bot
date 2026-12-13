---
name: farming-and-food-production
description: Maintain high food & health regeneration via hunting, cooking raw meat, bread crafting, and avoiding unsafe foods.
triggers: [farm, farming, food, hungry, hunger, starve, starving, cook, cooked, meat, steak, beef, mutton, porkchop, chicken, bread, wheat, seeds, crop, crops, bake, potato]
always: false
enabled: true
priority: 2
---

# Farming & Sustainable Food

1. **Cooked > raw food:** Raw meat restores little hunger, and raw `chicken` can inflict Hunger; `rotten_flesh`, `spider_eye`, and `poisonous_potato` harm survival. Always prefer `cooked_beef`, `cooked_porkchop`, `cooked_mutton`, `cooked_chicken`, `bread`, or `baked_potato`.
2. **Fast food acquisition:** When low on edible food, call `hunt_food(count=3, eatAfter=true)` targeting `cow`, `pig`, `sheep`, or `chicken`, then `collect_items` to ensure all meat drops are picked up.
3. **Batch cooking:** Place/find a `furnace` and run `smelt_item(outputItem="cooked_beef", count=...)` (or `cooked_mutton`, `cooked_porkchop`, `cooked_chicken`) using `coal`, `charcoal`, or planks.
4. **Wheat/bread backup:** Gather `wheat` / `hay_block` from villages (`hay_block` -> 9 `wheat` -> 3 `bread` via `craft_item`) for fast stackable travel rations.
5. **Maintain reserves:** Keep `8+` cooked food items in inventory before mining deep or exploring.
