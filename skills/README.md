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

| Skill Playbook (`.md`) | Backing JS Module(s) |
| --- | --- |
| [builder-generators/SKILL.md](builder-generators/SKILL.md) | `src/builder/skill-adapter.js`, `src/builder/vendor/generators/*.js`, `src/tools/building.js` |
| [mining-and-ores/SKILL.md](mining-and-ores/SKILL.md) | `src/tools/mining.js`, `src/tools/crafting.js`, `src/planning/crafting-planner.js` |
| [armor-and-offhand/SKILL.md](armor-and-offhand/SKILL.md) | `src/tools/inventory.js`, `src/tools/storage.js`, `src/tools/combat.js` |
| [combat-and-survival/SKILL.md](combat-and-survival/SKILL.md) | `src/survival/survival-manager.js`, `src/bot/events.js`, `src/tools/combat.js` |

Tip: Copy `custom-template.md.example` to `my-skill.md` to create your own skill in seconds.
