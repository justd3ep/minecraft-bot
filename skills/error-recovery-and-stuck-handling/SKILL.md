---
name: error-recovery-and-stuck-handling
description: Recover immediately from tool errors, unreachable blocks, missing ingredients, full inventory, and pathfinding stalls.
triggers: [error, failed, fail, stuck, unreachable, timeout, missing, full, retry, recover, recovery, cannot, blocked, path, replan]
always: false
enabled: true
priority: 2
---

# Error Recovery & Anti-Loop Playbook

Never repeat the same failing tool call with identical args. Fix the root cause first:

**Building first:** `REPAIR_DESIGN_UNVERIFIED` means the house design is unknown. Read the change preview and find an original blueprint or confirmed point defects. `SCHEMATIC_CHANGED` means inspect the file again before building. `UNSUPPORTED_BLOCK_STATES` and `stateIssues` need a state-capable design or explicit correction; repeating `build_schematic` will not fix orientation. Keep the saved origin.

1. **`NO_REACHABLE_BLOCKS` / `RESOURCE_NOT_FOUND`:** Call `explore_area(distance=32)` to move to fresh terrain before retrying `collect_blocks`, or staircase safely underground for ores.
2. **`INSUFFICIENT_TOOL_TIER`:** Run `plan_crafting_dependencies` for the needed pickaxe (`stone_pickaxe` for iron, `iron_pickaxe` for diamond/gold), gather inputs, craft & retry.
3. **`MISSING_INGREDIENTS` / `CRAFTING_TABLE_REQUIRED` / `FURNACE_REQUIRED` / `MISSING_FUEL`:** Check `dependencyPlan.missingRawMaterials`, gather shortfalls (1 log = 4 planks, 2 planks = 4 sticks), or place station first.
4. **`MISSING_BUILD_MATERIALS`:** Pull from chests (`open_chest` / `retrieve_items`) or gather `missingMaterials` before re-calling `build_blueprint`.
5. **`INVENTORY_FULL`:** `return_to_base` and `store_items(itemName="excess")`.
6. **`BOT_STUCK` / `NO_PATH` / `NAVIGATION_TIMEOUT`:** Try an intermediate waypoint or `explore_area`.
7. **`NO_PROGRESS` / `TASK_REQUEST_LIMIT`:** Stop tool calls, report completed counts and the exact blocker. Resume only when the situation changes.
