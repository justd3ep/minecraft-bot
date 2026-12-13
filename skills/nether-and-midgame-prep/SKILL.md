---
name: nether-and-midgame-prep
description: Iron-to-diamond progression, piglin-safe Nether gear, cooked food stacks, and portal readiness checklist.
triggers: [nether, portal, obsidian, flint, diamond, diamonds, netherite, blaze, fortress, expedition, boss, dragon, prepare, prep, midgame, piglin, lava, bucket]
always: false
enabled: true
priority: 2
---

# Midgame & Nether Prep Checklist

Adapted from `clawic/skills/survival-routes.md`:

1. **Overworld cave/diamond threshold:** Wear full `iron_*` armor (`head`, `torso`, `legs`, `feet`) + `shield` (`equip_item`), carry `iron_pickaxe`, `iron_sword`, spare pickaxe, `water_bucket` (to turn lava into obsidian/safe paths), and `torch` stack.
2. **Food & blocks:** Carry `16+` cooked meat (`cooked_beef`, `cooked_mutton`, `cooked_porkchop`) and `64` `cobblestone` for safe bridging/barricading.
3. **Portal construction:** Gather `10+` `obsidian` (with `diamond_pickaxe`) and craft `flint_and_steel` (`1 iron_ingot + 1 flint`). Check flat 4x5 space with `inspect_build_area` first.
4. **Nether safety:** Wear at least 1 gold armor piece (`gold_helmet` or `gold_boots`) so Piglins stay neutral; `water_bucket` does not work in the Nether—use `cobblestone` walls around the portal.
5. **Backup first:** Run `save_location(name="portal")` and deposit surplus diamonds/ores at `base` via `store_items` before entering.
