---
name: early-survival
description: Survival progression from any-wood starter tools through smelted iron tools, a shovel, full iron armour and 20 cooked meals before diamond mining.
triggers: [survive, survival, spawn, early, beginner, starter, starter pack, wood, birch, wooden, stone tools, progression, basic equipment, get started]
always: false
enabled: true
priority: 2
---

# Survival Starter Pack

SURVIVAL only. Apply unmet steps to live inventory; keep better gear. Verify gains/gear.

1. Gather 6-8 logs, ANY wood: birch_log -> birch_planks; stripped logs -> normal planks. Craft crafting_table, sticks, wooden_pickaxe. Mixed planks work; never require oak.
2. Mine 24 stone -> cobblestone (20-30). Craft stone_pickaxe, stone_axe, stone_shovel; reserve 8 cobblestone for furnace.
3. Axe: trees and mobs. Pickaxe: stone/ores. Shovel: dirt/sand/gravel. Hunt cows/pigs/sheep/chickens with eatAfter=false; collect meat.
4. Gather coal or use charcoal/wood fuel. Craft furnace; smelt raw meat into cooked food and collect output. Eat before starvation, sooner if injured; raw meat is emergency food.
5. With stone_pickaxe, collect iron_ore/deepslate_iron_ore -> raw_iron. Use exposed veins or safe stairs; never dig straight down.
6. smelt_item(outputItem="iron_ingot", count=...); collect ingots. Tools + full armour cost 30 iron total, or 31 with iron_shovel. Gather only missing amounts.
7. craft_item iron_pickaxe and iron_axe (3 ingots + 2 sticks each). Keep stone_shovel or upgrade to iron_shovel (1 ingot + 2 sticks).
8. Craft/equip iron_helmet, iron_chestplate, iron_leggings, iron_boots (24 ingots). Keep better gear; equip shield if available.
9. Before diamonds verify iron-or-better pickaxe/axe, stone-or-better shovel, all four worn iron-or-better armour pieces and >=20 COOKED food items in inventory. Raw/bread do not count. Top up before departure; keep eating when needed.
10. Only then descend/branch-mine diamonds with iron-or-better pickaxe. Finish active veins; verify diamond drops. Starter ends after verified diamond collection.
