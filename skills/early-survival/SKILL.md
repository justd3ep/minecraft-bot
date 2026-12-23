---
name: early-survival
description: Survival progression from any-wood starter tools through smelted iron tools, a shovel, full iron armour and 20 cooked meals before diamond mining.
triggers: [survive, survival, spawn, early, beginner, starter, starter pack, wood, birch, wooden, stone tools, progression, basic equipment, get started]
always: false
enabled: true
priority: 2
milestones: [wood, bed, stone, furnace, meals, ore, smelt, equip, provisions, diamond]
---

# Survival Starter Pack

Resume from live inventory. Keep better gear. Verify pickups.

1. Gather 6-8 logs (birch_log -> birch_planks) before scouting. Any wood works, including stripped logs. Underground, go_to_surface. Craft crafting_table, sticks and wooden_pickaxe.
2. Make a bed from 3 matching sheep wool and 3 planks. Sleep at dusk in a safe Overworld bed. Shelter at night if no sheep. Sun burns exposed zombies and skeletons. Avoid creepers anytime and spiders in darkness.
3. Mine 20-30 cobblestone. Craft stone_pickaxe, stone_axe and stone_shovel. Reserve 8 cobblestone for a furnace.
4. Before smelting, locate a reachable or carried furnace. On FURNACE_REQUIRED, get a crafting_table and 8 cobblestone, craft furnace, verify it, then retry once.
5. Hunt wild pigs, sheep, cows, chickens, rabbits or mooshrooms (eatAfter=false); on NO_FOOD_MOBS_FOUND use find_nearest_entity category="passive" maxDistance=64+ (not explore_area targetBlock). Cook meat; eat raw only in emergencies.
6. Stock food before iron. Axe=trees/mobs, pickaxe=ores/stone, shovel=dirt/sand. Mine coal and iron_ore/deepslate_iron_ore -> raw_iron with stone pickaxe, safe stairs; never dig straight down.
7. Smelt raw_iron in inventory with coal, charcoal or wood. Verify iron_ingot gain (30 for tools+armour, 31 with iron_shovel).
8. Craft iron_pickaxe/iron_axe; wear iron helmet, chestplate, leggings, boots. Equip a shield if available.
9. Before diamonds, verify iron+ pickaxe/axe, stone+ shovel, full iron+ armour and 20 cooked foods.
10. Mine diamonds with the iron-or-better pickaxe, finish the vein and verify the diamond gain.
