---
name: early-survival
description: Day-one and early-game Minecraft survival loop: safety first, wood-to-stone tools, furnace, food, and night shelter.
triggers: [start, survive, survival, first, night, early, beginner, starter, shelter, bed, wood, stone, tools, camp, progression, basic, wooden]
always: false
enabled: true
priority: 2
---

# Early-Game Survival Loop

Follow strict priority: stay alive -> eat/defend -> tools -> shelter.

1. **Immediate vitals:** Check `health` and `food` in LIVE PLAYER STATE. If `food <= 14`, call `eat_food`; if starving with no food, call `hunt_food`; if `health <= 5` near hostiles, `flee` first.
2. **Wood milestone:** Inspect `nearbyBlocks` for available wood (`oak_log`, `birch_log`, `spruce_log`). Run `collect_blocks("<type>_log", 8)` (if `NO_REACHABLE_BLOCKS`, call `explore_area` first). Craft planks (1 log -> 4 planks), `stick`, and `crafting_table` via `craft_item`.
3. **Stone upgrade:** Craft `wooden_pickaxe` + `wooden_axe` if chopping lots of wood, mine `cobblestone` (`16+`), then craft `stone_pickaxe`, `stone_sword`, `stone_axe`, and `furnace`.
4. **Base & first night:** Save coords via `save_location(name="base", category="base")`. Before nightfall, craft a `bed` (3 wool + 3 planks) or build a shelter (`inspect_build_area` + `build_blueprint(template="shelter")`) with torches.
