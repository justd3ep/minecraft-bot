---
name: armor-and-offhand
description: Equip, unequip, upgrade, drop, or store armor slots (head, torso, legs, feet) and off-hand gear (shield, totem, torch).
triggers: [armor, armour, helmet, chestplate, leggings, boots, equip, unequip, offhand, off-hand, shield, totem, torch, drop, chest, store, empty, gear]
always: false
enabled: true
priority: 2
---

# Armor & Off-Hand Management

1. **Where worn gear appears:** Worn armor (`head`, `torso`, `legs`, `feet`) and `offHand` items appear under `equipped` in LIVE PLAYER STATE, NOT inside `inventoryCounts`. Do not claim an item is missing before checking `equipped`.
2. **Equipping:**
   - Match the item to its slot. `iron_helmet` uses `head`, `iron_chestplate` uses `torso`, `iron_leggings` uses `legs`, and `iron_boots` uses `feet`.
   - Off-hand: `equip_item(itemName="shield"|"totem_of_undying"|"torch", destination="off-hand")`.
   - Prefer higher tiers: `netherite > diamond > iron > copper > chainmail > gold > leather` (`totem_of_undying` over `shield` at critical HP).
3. **Unequipping & chest storage:**
   - Move gear to main inventory: `unequip_item(destination="armor"|"off-hand"|"all")` or `unequip_item(itemName="...")`.
   - Store directly into chest: `store_items(itemName="armor")` or `store_items(itemName="iron_chestplate")` (automatically unequips before opening chest).
   - Drop worn gear: `drop_items(itemName="armor")` (when `ALLOW_DROP_ITEMS=true`).
