---
name: farming-and-food-production
description: Acquire food, cook it, and perform small confirmed crop planting and harvesting tasks.
triggers: [farm, farming, food, hungry, hunger, starve, starving, cook, cooked, meat, steak, beef, mutton, porkchop, chicken, bread, wheat, seeds, crop, crops, bake, potato]
always: false
enabled: true
priority: 2
---

# Food and Crop Tasks

1. **Cooked > raw food:** Raw meat restores little hunger, and raw `chicken` can inflict Hunger; `rotten_flesh`, `spider_eye`, and `poisonous_potato` harm survival. Always prefer `cooked_beef`, `cooked_porkchop`, `cooked_mutton`, `cooked_chicken`, `bread`, or `baked_potato`.
2. **Fast food acquisition:** When low on edible food, call `hunt_food(count=3, eatAfter=true)` targeting `cow`, `pig`, `sheep`, or `chicken`, then `collect_items` to ensure all meat drops are picked up.
3. **Batch cooking:** Place/find a `furnace` and run `smelt_item(outputItem="cooked_beef", count=...)` (or `cooked_mutton`, `cooked_porkchop`, `cooked_chicken`) using `coal`, `charcoal`, or planks.
4. **Crops:** Use `inspect_block` to check the target crop and ground. Use `use_item_on` with a hoe and `followUpItemName="wheat_seeds"` to till and plant a confirmed farmland cell. Harvest only mature crops, then check the actual drops and replant. There is no automatic whole-farm maturity or replanting skill yet.
5. **Wheat/bread backup:** Gather `wheat` or `hay_block` from villages and craft `bread` with `craft_item`. Verify the inventory count.
6. **Maintain reserves:** Keep at least 8 cooked food items before long trips when available.
