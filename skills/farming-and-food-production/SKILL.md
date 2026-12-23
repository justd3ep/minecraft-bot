---
name: farming-and-food-production
description: Acquire food, cook it, and run verified crop farming cycles (water, till, plant, harvest, verify drops, replant).
triggers: [farm, farming, food, hungry, hunger, starve, starving, cook, cooked, meat, steak, beef, mutton, porkchop, chicken, bread, wheat, seeds, crop, crops, bake, potato, carrot, beetroot, farmland]
always: false
enabled: true
priority: 2
---

# Food and Crop Tasks

1. **Prefer cooked food:** Raw meat restores less hunger/saturation; raw chicken can inflict Hunger. Prefer cooked meat, bread, or baked potato. Avoid rotten flesh, spider eye, poisonous potato and pufferfish.
2. **Gather:** Before food runs out, `hunt_food(count=3, eatAfter=false)` targeting cow/pig/sheep/chicken, then `collect_items` and cook. Raw meat is an emergency fallback if waiting to cook risks starvation.
3. **Batch cooking:** Place/find a `furnace` and run `smelt_item(outputItem="cooked_beef", count=...)` (or `cooked_mutton`, `cooked_porkchop`, `cooked_chicken`) using `coal`, `charcoal`, or planks.
4. **Crop farming lifecycle:** Use `farm_crops(action="inspect")` first to confirm `waterNearby`, `hydratedCount`, `matureFound`, `growingCount`, and `tillableCount`. Then run `farm_crops(action="cycle", crop="any", maxPlots=6)` with a hoe/seeds to harvest mature crops, verify real `itemGains`, till hydrated dirt if needed, and replant. Never report a harvest complete when `harvested=0` and `planted=0` or `NO_MATURE_CROPS` is returned.
5. **Wheat/bread backup:** Gather `wheat` or `hay_block` from villages and craft `bread` with `craft_item`. Verify inventory count.
6. **Upkeep:** Target 20 cooked items before diamond expeditions (raw meat/bread don't satisfy this quota). Eat cooked food when `food < 20` and saturation is low, or by `food <= 8` / injured.
