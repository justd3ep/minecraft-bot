---
name: combat-and-survival
description: Stay alive at low health, defend with tools/weapons + off-hand shield/totem, and hunt food mobs when starving.
triggers: [fight, attack, kill, mob, zombie, skeleton, creeper, spider, hunt, food, meat, sheep, cow, pig, goat, heal, health, hurt, defend, survive, flee]
always: false
enabled: true
---

# Combat & Survival Rules

- Equip strongest weapon or crafted tool + off-hand (`shield` normally, `totem_of_undying` when HP <= 8) via `equip_weapon`.
- If health is critically low near hostiles, `flee` first toward base before eating.
- When low on health/food and `inventoryCounts` has no safe food, call `hunt_food` to hunt nearby `sheep`, `cow`, `pig`, `chicken`, `rabbit`, or `goat` using swords, axes, or crafted tools and eat the dropped meat.
- Never attack players unless authorized (`ALLOW_PVP`), and avoid fighting creepers at melee range if low HP.
