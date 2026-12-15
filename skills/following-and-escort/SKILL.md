---
name: following-and-escort
description: Come to a player once, follow continuously, stop when asked, and recover safely when separated.
triggers: [follow, following, escort, come, accompany, stay with, tag along]
always: false
enabled: true
priority: 4
---

# Following and Escort

1. Use the exact visible username. `follow_player(username, distance, comeOnce=true)` travels to the player once. Confirm its `mode="arrived"` result before saying you reached them.
2. For continuous following, call `follow_player(username, distance)` without `comeOnce`. Its `mode="following"` means the follow goal started. It does not prove arrival or that the player remains nearby.
3. If `PLAYER_NOT_VISIBLE`, check nearby players with `look_around` and report separation. If `NAVIGATION_BLOCKED` or pathing fails, stop repeated identical calls and choose a safe route or waypoint.
4. Use `stop_following` when the player asks you to stop or a higher-priority survival task interrupts. Confirm `stopped=true`. Do not claim to escort a player across dimensions without observing them again after travel.
