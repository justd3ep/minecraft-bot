---
name: exploration-and-navigation
description: Navigate safely, explore 100-120 blocks without circles/backtracking, pick base sites, and return home reliably.
triggers: [explore, exploring, find, search, locate, go, move, walk, travel, follow, come, village, biome, cave, water, lava, pickup, loot, drop, drops, scout, lost, spruce, jungle, bamboo, desert, mangrove, base, return]
always: false
enabled: true
priority: 2
---

# Exploration & Safe Navigation

1. **Choose/save your base site:** Run `find_flat_build_site` to find a flat spot fit for a base (saved automatically as `fit_base` / `base`), or `save_location("base")` at your camp.
2. **Explore outward without circles (`BLOCK_NOT_FOUND`):** Call `explore_area(direction="north"|"east"|"south"|"west", distance=110, targetBlock="<blockType>")`. It hikes ~110 blocks in 35-block legs, scans along the way, and automatically avoids backtracking over already-searched ground (`suggestedNextDirections` shows fresh outward headings).
3. **Return to chosen base site:** After gathering what you need, call `return_to_base()` to walk straight back to your saved base/build location in multi-leg hops even if 100-300+ blocks away.
4. **Drops & safety:** Call `collect_items` after mining/combat; bring food and weapons before long treks.
5. **Arrival:** Check the reported position after travel or following. If the destination was not reached, use the reported blocker and a new waypoint before retrying.
