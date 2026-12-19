# Stored learned-skill audit

Cleanup applied after this audit: all 22 entries and their JSON exports were retired from active use. Exact database records remain in `retired_skill_records`; the backup is `data/skill-cleanup-backup-1797624718805.db`. The list below is the historical snapshot, not the current active skill library.

Snapshot: 2026-12-18T19:59:36.170Z. Source: data/memory.db / voyager_skills. Read-only review; no database or gameplay changes.

All 22 have one recorded success; none has repeated recorded success. Total failures: 3. All critic scores are 1; this is heuristic acceptance, not measured accuracy. Eleven records contain destination-less move_to or target-less mine_block calls. Seven have exactly eight saved steps, the learner limit; these may be fragments. Fourteen lack a game-mode precondition. All lack the new evidence/portability marker.

These are stored task procedures, not trained neural-network abilities. Whole-task deltas do not prove each saved step caused them. Keep episodes as history; preferences as preferences; quarantine invalid, mislabeled and project-specific recipes before admitting generalized, repeatedly verified procedures.

## 1. gather_vailable_wood

Explores, hunts, crafts; no wood collection in saved steps. Repeated plank craft. Incomplete.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "stone",
  "dimension": "overworld",
  "gameMode": "survival",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "go_to_surface",
    "args": {
      "searchRadius": 4
    }
  },
  {
    "tool": "explore_area",
    "args": {
      "distance": 110,
      "direction": "west",
      "targetBlock": "none",
      "searchRadius": 64,
      "avoidBacktrack": true
    }
  },
  {
    "tool": "explore_area",
    "args": {
      "distance": 80,
      "direction": "south",
      "targetBlock": "none",
      "searchRadius": 64,
      "avoidBacktrack": true
    }
  },
  {
    "tool": "hunt_food",
    "args": {
      "mobType": "sheep",
      "count": 2,
      "eatAfter": false,
      "maxDistance": 36
    }
  },
  {
    "tool": "craft_item",
    "args": {
      "itemName": "oak_planks",
      "count": 4
    }
  },
  {
    "tool": "craft_item",
    "args": {
      "itemName": "oak_planks",
      "count": 4
    }
  },
  {
    "tool": "craft_item",
    "args": {
      "itemName": "crafting_table",
      "count": 1
    }
  },
  {
    "tool": "craft_item",
    "args": {
      "itemName": "furnace",
      "count": 1
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "mutton": -1,
  "stick": -2,
  "oak_log": -2,
  "leaf_litter": 2,
  "oak_planks": 4,
  "dirt": 4,
  "coal": -2,
  "cobblestone": 31,
  "andesite": 15,
  "raw_iron": 1,
  "cooked_mutton": 3,
  "white_wool": 1,
  "cooked_porkchop": 3,
  "stone_axe": 1
}
```

## 2. dont_place_blocks_block

Fixed-player escape chat; move_to has no coordinates.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": true,
  "hadFurnace": true
}
```

Exact saved steps:

```json
[
  {
    "tool": "follow_player",
    "args": {
      "username": "Cigaro",
      "distance": 2.5,
      "comeOnce": true
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "Cigaro, I stopped placing blocks — I won't place more so I don't get trapped. I'm coming out to you now!"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "Cigaro, I'm out clear of the tower at 160, 82, 270 and I stopped placing blocks — tell me when it's safe to continue!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 3. general_blocked

Old blocked schematic incident; says zero blocks placed. Missing destination and clearing origin.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": true,
  "hadFurnace": true
}
```

Exact saved steps:

```json
[
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "creative_get_item",
    "args": {
      "itemName": "cauldron"
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "xyaa I'm at JP-House1 61 68 329 xyaa — testing cauldron workaround for the water_cauldron blocker xyaa, same plan kept xyaa!"
    }
  },
  {
    "tool": "clear_build_area",
    "args": {
      "width": 37,
      "length": 34,
      "height": 8,
      "mode": "nuke"
    }
  },
  {
    "tool": "save_location",
    "args": {
      "name": "JP-House1",
      "category": "structure",
      "notes": "JP-House1-from-abfielder.litematic 37x21x34 4179 blocks. Blocked BLUEPRINT_TOO_LARGE >2500 and water_cauldron no creative item (use cauldron+water). Needs split <2500 at same origin. Site cleared 57 blocks."
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "xyaa JP-House1 xyaa: cauldron fix works xyaa, but 4179 > 2500 limit xyaa so 0 placed xyaa. Cleared 61 68 329 xyaa — split it <2500 at same origin xyaa!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "cauldron": 64
}
```

## 4. suzuu_leave_project_help

Follow a fixed player and greet. Simple primitive, not a new gameplay ability.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": true,
  "hadFurnace": true
}
```

Exact saved steps:

```json
[
  {
    "tool": "follow_player",
    "args": {
      "username": "Xyaa",
      "distance": 2.5,
      "comeOnce": true
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "xyaa I'm here xyaa! I left the other project, tell me what you need help with xyaa, I'm ready xyaa!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "lantern": 1
}
```

## 5. when_message_xyaa_include

Useful communication preference; belongs in preference memory.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": true,
  "hadFurnace": true
}
```

Exact saved steps:

```json
[
  {
    "tool": "remember_fact",
    "args": {
      "key": "xyaa_keyword_rule",
      "content": "When messaging Xyaa (xyaa), always include the keyword \"xyaa\" in every message to her, otherwise she will not listen/respond. Include \"xyaa\" every time.",
      "topic": "preference",
      "importance": 10
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 6. build_build

Eight repeats for one old project UUID. Current retrieval excludes this chain.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": true,
  "hadFurnace": true
}
```

Exact saved steps:

```json
[
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  },
  {
    "tool": "continue_project",
    "args": {
      "projectId": "2d4e8f9f-7482-426e-814c-f28977ef25f2"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 7. come_here

Destination-less move_to and fixed chat. Broken as stored.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": true,
  "hadFurnace": true
}
```

Exact saved steps:

```json
[
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "Cigaro, I'm here with you now!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 8. leave_place_come_here

Two destination-less moves. Repetitive variant of come_here.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "gameMode": "creative",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "Cigaro, I left that place and I'm here with you now!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 9. gather_diamonds

Wrong objective: retrieves iron_ingot, not diamonds. Two failures.

Successes: 1; failures: 2; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "creative_get_item",
    "args": {
      "itemName": "iron_ingot"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "iron_ingot": 64
}
```

## 10. craft_diamonds

Creative diamond retrieval/equip, not crafting or Survival mining. One failure.

Successes: 1; failures: 1; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "creative_get_item",
    "args": {
      "itemName": "diamond"
    }
  },
  {
    "tool": "equip_item",
    "args": {
      "itemName": "diamond",
      "destination": "hand"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "diamond": 64
}
```

## 11. kaisi_ho_yawr

Canned greeting with old mansion context. Chat example.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "send_chat",
    "args": {
      "message": "Main badhiya hoon yawr, tum kaise ho? 😄 Mansion wala kaam chal raha hai, kuch help chahiye to batao!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 12. im_at_94_70

Old base-setting transcript; stripped coordinates cause save_location to use current position.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "save_location",
    "args": {
      "name": "base",
      "category": "base",
      "notes": "Home set by player at 94 70 113"
    }
  },
  {
    "tool": "save_location",
    "args": {
      "name": "home",
      "category": "base",
      "notes": "Home here per player request"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "I'm here at 94 70 113 — saved this as home/base!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 13. hmmm_continue

Fixed-player follow/equip/creeper attack. Incident, not tested defense policy.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "Continuing! I'm right behind you guarding you. Keep practicing: walk forward, turn left/right, and try jumping. I'll follow you wherever you go."
    }
  },
  {
    "tool": "equip_item",
    "args": {
      "itemName": "diamond_sword",
      "destination": "hand"
    }
  },
  {
    "tool": "attack_entity",
    "args": {
      "entityName": "creeper"
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 14. take_her

Escort transcript; missing destinations, old base, rotten flesh. Overlaps take_her_to_safe.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu, follow me! I'm taking you to the safe place - our base at -156, 67, -38. Stay close behind me, I'll guard you on the way. Let's go!"
    }
  },
  {
    "tool": "return_to_base",
    "args": {
      "locationName": "base"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu I'm right next to you now. Follow me - I'm moving slowly west toward the safe base at -156,67,-38. Walk right behind me, step by step. First leg to -20,64,0 - come with me!"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "eat_food",
    "args": {
      "foodName": "rotten_flesh"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "wheat_seeds": 1,
  "dirt": -1,
  "cobblestone": 1,
  "rotten_flesh": -2
}
```

## 15. train_zuzu_neuron_basic

Chat/walking demonstration, not evidence of neural training. Movement destinations removed.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu training time! Basic movements: watch me walk, then copy me. W=forward A=left S=back D=right. I'll walk a small square first."
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu your turn! Copy that square: walk east, then south, then west, then north. Use WASD / joystick. I'll follow you closely and guard you from mobs."
    }
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "dirt": 1,
  "cobblestone": 1
}
```

## 16. to_zuzu

Equip/follow/greet fixed player. Overlaps defend_zuzu_as_shes.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5,
      "comeOnce": true
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu I'm here! Got to you."
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 17. zuzu_was_slain_protect

One follow/eat/zombie-attack incident. Missing destination, old chat, rotten flesh.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu! I heard you were slain — I'm right here now guarding you. Are you walking/moving? Stay close to me, I'll fight off mobs. Tell me if you can move!"
    }
  },
  {
    "tool": "eat_food",
    "args": {
      "foodName": "rotten_flesh"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu I see you at 2.5, 64, -0.5 — I'm coming right to you and following close. Are you able to walk? Try moving a little so I can see. I'll protect you!"
    }
  },
  {
    "tool": "attack_entity",
    "args": {
      "entityName": "zombie"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "dirt": -1,
  "rotten_flesh": -3
}
```

## 18. take_her_to_safe

Near-duplicate escort; four missing destinations and old base. No verified escort outcome.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu, follow me! I'm taking you to the safe place - our base at -156, 67, -38. Stay close behind me, I'll guard you on the way. Let's go!"
    }
  },
  {
    "tool": "return_to_base",
    "args": {
      "locationName": "base"
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu we're at the safe place now - base at -156, 67, -38. You're safe here, stay around the base."
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 3
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 3
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu I'm right next to you now. Follow me - I'm moving slowly west toward the safe base at -156,67,-38. Walk right behind me, step by step. First leg to -20,67,0 - come with me!"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "coal": 1,
  "dirt": 4,
  "cobblestone": 18
}
```

## 19. defend_zuzu_as_shes

Equip/follow/chat; no attack step or verified protection outcome.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu I'm right here guarding you! Stay close to me while you learn — I'll fight off any mobs that come near. Take your time, I've got your back."
    }
  }
]
```

Whole-task inventory deltas:

```json
{}
```

## 20. to_zuzu_man_shes

Variant of to_zuzu with two broken moves and old coordinates in chat.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "equip_weapon",
    "args": {}
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 2
    }
  },
  {
    "tool": "follow_player",
    "args": {
      "username": "zuzu",
      "distance": 2.5,
      "comeOnce": true
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu I'm here! Got to you at -5.5 65 -2.5"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "rotten_flesh": 4,
  "iron_ingot": 1
}
```

## 21. ask_zuzu_where_is

Single fixed-player chat question, not a navigation ability.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu, where are you? What are your coordinates?"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "dirt": -6
}
```

## 22. want_to_teach_zuzu

Historical +2 coal demonstrates teacher mining only. Empty mine_block calls and missing move destination prevent replay.

Successes: 1; failures: 0; critic score: 1.

Preconditions:

```json
{
  "minPickaxeTier": "diamond",
  "dimension": "overworld",
  "hadCraftingTable": false,
  "hadFurnace": false
}
```

Exact saved steps:

```json
[
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu! Lesson 1: HOW TO MINE. 1) Pick the RIGHT tool: pickaxe for stone/ores, axe for wood, sword only for mobs. 2) Get close to the block. 3) Hold attack until it breaks. Watch me mine coal now!"
    }
  },
  {
    "tool": "equip_item",
    "args": {
      "destination": "hand",
      "itemName": "diamond_pickaxe"
    }
  },
  {
    "tool": "move_to",
    "args": {
      "range": 1.5
    }
  },
  {
    "tool": "mine_block",
    "args": {}
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "zuzu MINING LESSON 1: Equip a pickaxe! Wood+ for coal/stone, stone+ for iron, iron+ for diamond. I use diamond_pickaxe. Find ore, get within 4 blocks at same Y."
    }
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "LESSON 2: I just mined coal_ore at -145,64,-69 with my pickaxe. Correct tool + in reach = block breaks, drop pops out, walk over it to collect."
    }
  },
  {
    "tool": "mine_block",
    "args": {}
  },
  {
    "tool": "send_chat",
    "args": {
      "message": "LESSON 3: Ores/logs are veins - mine the whole connected cluster. Never dig straight down (lava/falls). Use stairs_down to go deeper safely. Now you try, zuzu!"
    }
  }
]
```

Whole-task inventory deltas:

```json
{
  "coal": 2,
  "dirt": 5
}
```

