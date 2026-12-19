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
2. **Critical health:** Retreat toward safe ground or around a cave corner. Use base only if it leads away from hostiles. If `flee` reports no movement, look for cover or let the emergency defence use a shield or repel a hostile already in reach. Keep work paused and eat once safe.
3. **Mob tactics:**
   - **Creeper:** Back up / kite carefully; never melee a creeper at low HP or next to base chests/builds.
   - **Skeleton:** Close distance behind cover or keep shield raised in off-hand.
   - **Players:** Never attack players unless `ALLOW_PVP=true` and explicitly authorized.
4. **Empty food inventory:** When `food <= 14` or injured with no food, use `hunt_food` on free-roaming sheep, cows, pigs, chickens, rabbits or mooshrooms. Leave penned or named animals alone. Cook the drops at a furnace.
