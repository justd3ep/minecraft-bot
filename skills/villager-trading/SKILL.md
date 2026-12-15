---
name: villager-trading
description: Inspect villager offers, buy or sell exact quantities, and verify received items.
triggers: [villager, villagers, trade, trading, merchant, emerald, emeralds, offer, offers, buy, sell]
always: false
enabled: true
priority: 4
---

# Villager Trading

1. Call `get_villager_trades` for the nearby adult villager. Use the returned `villagerId`, 1-based `index`, input items, output item, `remainingUses`, and `disabled` flag. Do not guess an index or reuse a stale offer after the villager changes.
2. Compare the requested output count with the offer's output stack and available input items. Check `get_inventory` before spending resources. If the trade is disabled or inputs are short, report the blocker.
3. Call `trade_with_villager(tradeIndex, count, entityId)` for only the needed number of executions. Its `executedCount` may be smaller than requested when uses run out.
4. Call `get_inventory` afterward and verify the received output and spent inputs. If the quantity is short, inspect current offers before another trade. Do not claim success from `ok=true` alone.
