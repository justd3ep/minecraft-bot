---
name: armor-and-offhand
description: Manage armor slots (head, torso, legs, feet) and off-hand items (shield, totem, torch).
triggers: [armor, armour, helmet, chestplate, leggings, boots, equip, unequip, offhand, off-hand, shield, totem, drop, chest, store, empty]
always: false
enabled: true
---

# Armor & Off-Hand Management

- Worn armor (`head`, `torso`, `legs`, `feet`) and `offHand` items appear under `equipped` in LIVE PLAYER STATE, NOT inside `inventoryCounts`.
- To put an item in off-hand: `equip_item(itemName="shield" | "totem_of_undying" | "torch", destination="off-hand")`.
- To take armor or off-hand items off into main inventory: `unequip_item(destination="armor" | "off-hand" | "all")` or `unequip_item(itemName="...")`.
- To put armor directly into a chest: `store_items(itemName="armor")` or `store_items(itemName="iron_chestplate")` (automatically unequips before opening the chest).
- To drop worn armor or off-hand gear: `drop_items(itemName="armor")` or specific item name.
