# Bot Skills Folder (`skills/`)

Drop Markdown skill files here to teach the bot specialized Minecraft workflows, building guides, server rules, or farming strategies. Changes load automatically on the next prompt (or via `/skills reload` in terminal) with zero restart needed.

## How to Add a Skill

Use either format:

1. **Single file:** `skills/my-skill.md`
2. **Skill directory (Agent Skill style):** `skills/my-skill/SKILL.md`

Every `.md` file supports optional YAML frontmatter:

```markdown
---
name: nether-portal
description: Build and light an obsidian Nether portal safely
triggers: [nether, portal, obsidian, flint]
always: false
enabled: true
---

# Nether Portal Workflow
1. Ensure at least 10 obsidian and 1 flint_and_steel are in inventory.
2. Inspect open 4x5 build area via `inspect_build_area`.
3. Place frame and ignite cleanly.
```

- `triggers`: keywords matched against your prompt so unrelated skills do not waste LLM tokens.
- `always: true`: include this skill on every task (use sparingly for universal rules).
- `enabled: false`: temporarily disable a skill without deleting it.

## Built-in Skills vs. Underlying JavaScript Modules

| Skill Playbook (`.md`) | Focus & Source / Backing JS Module(s) |
| --- | --- |
| [early-survival/SKILL.md](early-survival/SKILL.md) | Day-one wood/stone/shelter survival loop (adapted from `ClawCraft-bot` & `clawic/skills`) |
| [crafting-and-smelting/SKILL.md](crafting-and-smelting/SKILL.md) | `CraftingPlanner`, 3x3 stations, and batch smelting (`src/tools/crafting.js`, `src/planning/crafting-planner.js`) |
| [mining-and-ores/SKILL.md](mining-and-ores/SKILL.md) | `src/tools/mining.js`, `src/tools/crafting.js`, `src/planning/crafting-planner.js` |
| [combat-and-survival/SKILL.md](combat-and-survival/SKILL.md) | `src/survival/survival-manager.js`, `src/bot/events.js`, `src/tools/combat.js` |
| [armor-and-offhand/SKILL.md](armor-and-offhand/SKILL.md) | `src/tools/inventory.js`, `src/tools/storage.js`, `src/tools/combat.js` |
| [builder-generators/SKILL.md](builder-generators/SKILL.md) | `src/builder/skill-adapter.js`, `src/builder/vendor/generators/*.js`, `src/tools/building.js` |
| [schematic-selection-and-compatibility/SKILL.md](schematic-selection-and-compatibility/SKILL.md) | Match local plans to new builds and check compatibility without treating an unrelated file as the original (`src/tools/schematics.js`) |
| [build-material-budget/SKILL.md](build-material-budget/SKILL.md) | Budget remaining build blocks, retrieve stored supplies, and resume the saved plan (`src/tools/building.js`, `src/tools/schematics.js`, `src/tools/storage.js`) |
| [build-verification-and-finishing/SKILL.md](build-verification-and-finishing/SKILL.md) | Build result checks, exact blueprint comparison, and conservative finishing (`src/tools/building.js`, `src/tools/schematics.js`, `src/tools/perception.js`) |
| [build-undo-and-recovery/SKILL.md](build-undo-and-recovery/SKILL.md) | Preview and verify an undo of the latest recorded build edit batch (`src/tools/building.js`, `src/memory/memory-manager.js`) |
| [structure-repair/SKILL.md](structure-repair/SKILL.md) | Conservative inspection, preview, and repair (`src/planning/structure-inspector.js`, `src/tools/building.js`) |
| [build-design-and-architecture/SKILL.md](build-design-and-architecture/SKILL.md) | Palettes, depth, roofs & lighting (adapted from `wzhaoMS/minecraft-builder-skill` & `clawic/skills`) |
| [storage-and-base-logistics/SKILL.md](storage-and-base-logistics/SKILL.md) | Chests, base waypoints & memory (`src/tools/storage.js`, `src/tools/system.js`, `src/memory/memory-manager.js`) |
| [exploration-and-navigation/SKILL.md](exploration-and-navigation/SKILL.md) | Safe pathing, following & loot collection (`src/tools/movement.js`, `src/tools/perception.js`) |
| [following-and-escort/SKILL.md](following-and-escort/SKILL.md) | One-time arrival, continuous follow, and safe stop (`src/tools/movement.js`) |
| [villager-trading/SKILL.md](villager-trading/SKILL.md) | Offer inspection, exact trade counts, and inventory verification (`src/tools/interaction.js`) |
| [nether-and-midgame-prep/SKILL.md](nether-and-midgame-prep/SKILL.md) | Midgame gear & Nether prep checklist (adapted from `clawic/skills/survival-routes.md`) |
| [farming-and-food-production/SKILL.md](farming-and-food-production/SKILL.md) | Sustainable hunting, cooking meat, and bread production (`src/tools/combat.js`, `src/tools/crafting.js`) |
| [error-recovery-and-stuck-handling/SKILL.md](error-recovery-and-stuck-handling/SKILL.md) | Anti-loop error recovery across mining, crafting, building & navigation (`src/planning/recovery.js`) |

Tip: Copy `custom-template.md.example` to `my-skill.md` to create your own skill in seconds.

The fast planner selects two relevant skills. Keep the most important safety and verification steps near the top of each file. A skill describes how to use existing tools and cannot add an unimplemented building or farming capability.

See [the skillbook roadmap](../docs/SKILL_ROADMAP.md) for the next tool-backed workflows and acceptance checks.
