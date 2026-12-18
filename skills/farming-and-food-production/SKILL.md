---
name: farming-and-food-production
description: Acquire food, cook it, and perform small confirmed crop planting and harvesting tasks.
triggers: [farm, farming, food, hungry, hunger, starve, starving, cook, cooked, meat, steak, beef, mutton, porkchop, chicken, bread, wheat, seeds, crop, crops, bake, potato]
always: false
enabled: true
priority: 2
---

# Food and Crop Tasks

1. **Prefer cooked food:** Raw meat restores less hunger/saturation; raw chicken can inflict Hunger. Prefer cooked meat, bread, or baked potato. Avoid rotten flesh, spider eye, poisonous potato and pufferfish.
2. **Gather:** Before food runs out, hunt_food(count=3, eatAfter=false) targeting cow/pig/sheep/chicken, then collect_items and cook. Raw meat is an emergency fallback if waiting to cook risks starvation.
3. **Batch cooking:** Place/find a `furnace` and run `smelt_item(outputItem="cooked_beef", count=...)` (or `cooked_mutton`, `cooked_porkchop`, `cooked_chicken`) using `coal`, `charcoal`, or planks.
4. **Crops:** inspect_block checks crop/ground. use_item_on with a hoe and followUpItemName="wheat_seeds" tills/plants a confirmed cell. Harvest mature crops, verify drops and replant; whole-farm automation is unavailable.
5. **Wheat/bread backup:** Gather `wheat` or `hay_block` from villages and craft `bread` with `craft_item`. Verify the inventory count.
6. **Continuous upkeep:** Keep a target of 20 cooked food items; cook stored meat before hunting more. Refill before a diamond expedition: departure requires >=20 cooked items in inventory, independently of full iron armour/tools. Raw meat and bread do not satisfy this quota. Eat cooked food when saturation is depleted and `food < 20`, or by `food <= 8` (four icons); eat earlier when injured for regeneration. Never postpone a hunger emergency.
