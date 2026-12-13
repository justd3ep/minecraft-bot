---
name: exploration-and-navigation
description: Navigate safely, follow authorized players, collect dropped loot, escape stuck clusters, and map biomes/villages.
triggers: [explore, exploring, find, search, locate, go, move, walk, travel, follow, come, village, biome, cave, water, lava, pickup, loot, drop, drops, scout, lost]
always: false
enabled: true
priority: 2
---

# Exploration & Safe Navigation

1. **Scan before moving:** Call `find_nearest_block` or `find_nearest_entity` before wandering. Use `get_nearby_players` before `follow_player(username, comeOnce=true|false)` or `stop_following`.
2. **Pick up drops:** After mining or fighting, call `collect_items` so dropped logs, ores, meat, and gear aren't left behind.
3. **Break out of stuck zones:** If `collect_blocks` hits `NO_REACHABLE_BLOCKS` or `NAVIGATION_TIMEOUT`, call `explore_area(distance=32, direction="random")` (or choose `north`/`south`/`east`/`west`) to move past cliffs/water/canopy trees.
4. **Travel safety:** Bring food, weapon, shield, and torches before leaving `base`. Avoid swimming across wide oceans, jumping into ravines, or roaming unarmed at night.
5. **Map landmarks:** Call `save_location` whenever you discover a village, surface cave, portal, or biome resource hub.
