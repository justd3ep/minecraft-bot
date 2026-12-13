---
name: combat-and-survival
description: Stay alive at low health, defend with best weapon + shield/totem, kite creepers, and hunt food mobs when starving.
triggers: [fight, fighting, attack, kill, mob, mobs, zombie, skeleton, creeper, spider, hunt, hunting, food, meat, sheep, cow, pig, chicken, rabbit, goat, heal, health, hurt, defend, survive, flee, danger]
always: false
enabled: true
priority: 2
---

# Combat & Survival Rules

1. **Gear up before fighting:** Call `equip_weapon` to equip your strongest sword/axe (or tool fallback) in main hand and `shield` in off-hand (`totem_of_undying` automatically prioritized when `HP <= 8`).
2. **Critical health reflex:** If `health <= 5` near hostiles, call `flee` first toward `base`, then `eat_food` so natural regeneration starts safely.
3. **Mob tactics:**
   - **Creeper:** Back up / kite carefully; never melee a creeper at low HP or next to base chests/builds.
   - **Skeleton:** Close distance behind cover or keep shield raised in off-hand.
   - **Players:** Never attack players unless `ALLOW_PVP=true` and explicitly authorized.
4. **Empty food inventory:** When `food <= 14` or injured with no food in `inventoryCounts`, call `hunt_food` (targets `sheep`, `cow`, `pig`, `chicken`, `rabbit`, `goat`) and smelt raw meat into cooked meat when near a furnace.
