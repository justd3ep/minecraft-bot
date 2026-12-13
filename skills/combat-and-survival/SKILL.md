---
name: combat-and-survival
description: Stay alive at low health, defend with tools/weapons + off-hand shield/totem, and hunt food mobs when starving.
triggers: [fight, attack, kill, mob, zombie, skeleton, creeper, spider, hunt, food, meat, cook, sheep, cow, pig, goat, heal, health, hurt, defend, survive, flee, water, drown, swim]
always: false
enabled: true
---

# Combat & Survival Rules

- Use the strongest **sword** (for combat/mobs via `equip_weapon`) + off-hand (`shield` normally, `totem_of_undying` when HP <= 8) — do not cut wood or mine stone with a sword.
- If health is critically low near hostiles, `flee` first toward base before eating.
- **Water safety / avoid drowning:** never stay idle or submerged in water too long; swim up and return to dry shore immediately before oxygen runs low.
- **Eat safe cooked food when HP or hunger is low (`food <= 14` or low HP):**
  - Never eat `rotten_flesh`, `spider_eye`, or `poisonous_potato`.
  - Avoid eating raw meat directly when cooking is possible — gather/hunt meat with `hunt_food`, craft/place a `furnace`, collect `coal` or wood fuel, `smelt_item` into cooked meat (`cooked_beef`, `cooked_porkchop`, `cooked_mutton`, etc.), and eat cooked food for maximum saturation & health regeneration.
- Never attack players unless authorized (`ALLOW_PVP`), and avoid fighting creepers at melee range if low HP.
