---
name: exploration-and-navigation
description: Navigate safely, climb on supported footholds, explore new ground, and return to a saved base.
triggers: [explore, exploring, find, search, locate, go, move, walk, travel, follow, come, village, biome, cave, water, lava, pickup, loot, drop, drops, scout, lost, spruce, jungle, bamboo, desert, mangrove, base, return, climb, climbing, foothold, scaffold, pillar, stuck, stairs]
always: false
enabled: true
priority: 2
---

# Exploration & Safe Navigation

## Survival footholds

- Inspect the foot and head spaces and the support below with `inspect_blocks`. Prefer an existing slope or ledge. Use `go_to_surface` for a cave exit and pick a different tree if wood is the goal.
- To climb a short obstacle, stand beside the next step. `mine_block` only the natural block obstructing feet or headroom. Keep the block underfoot and the descent route intact. Avoid liquids, loose ceilings, and protected blocks.
- If a step is missing, `place_block` a carried dirt or cobblestone block against a solid face in reach. A block placed beside your feet at Y makes the next walking position Y+1. Verify the block and two clear spaces above it. Use `move_to` with `walkOnly=true` and `range=0.5` for that footing. Check `arrivedAt` before planning another step.
- If a step fails or elevation stalls, take another route. Keep a way down and leave the support in place while using it.

## Travel and supplies

- Choose a base with `find_flat_build_site` or save camp with `save_location("base")`. Use `return_to_base()` after gathering.
- On `BLOCK_NOT_FOUND`, use `explore_area` with a compass direction, `distance=110` and the exact `targetBlock`. Use `suggestedNextDirections` to avoid repeating searched ground.
- Bring food and weapons on long trips. Use `collect_items` after mining or combat. Verify arrival and pick a new waypoint if blocked.
