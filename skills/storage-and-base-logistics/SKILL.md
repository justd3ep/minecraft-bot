---
name: storage-and-base-logistics
description: Save base coordinates, manage chests, free full inventories safely, and recall persistent world memory.
triggers: [base, home, chest, chests, store, storing, deposit, retrieve, withdraw, inventory, full, organize, save, location, coords, coordinates, waypoint, return, memory, recall]
always: false
enabled: true
priority: 2
---

# Storage & Base Logistics

1. **Base & landmark waypoints:** Save your main hub with `save_location(name="base", category="base")` and return anytime via `return_to_base`. Save mines, portals, and villages under clear names.
2. **Check memory before re-gathering:** Call `recall_memory(query)` to inspect known chest contents, ore deposits, and base coordinates before mining extra materials.
3. **Chest workflow:** Use `open_chest` to inspect/cache contents into SQLite, `store_items` to deposit ores/loot, and `retrieve_items` to withdraw building/crafting supplies.
4. **Full inventory cleanup:** When `inventorySlotsFree <= 4`, `return_to_base` and call `store_items(itemName="excess")` to deposit non-protected surplus while keeping `PROTECTED_ITEMS` (tools, armor, food, torches, crafting table, furnace).
5. **Armor/off-hand:** `store_items(itemName="armor")` or `store_items(itemName="shield")` automatically unequips before depositing.
6. **World notes:** Save recurring base/farm tips with `remember_fact`.
