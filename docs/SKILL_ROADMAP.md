# Skillbook roadmap

The bot currently loads 19 playbooks from `skills/`. A playbook should be added only when its actions and checks are supported by real tools. The fast planner can load two skills per cycle, so narrow triggers and accurate selection matter as much as the number of files.

| Priority | Skill or capability | Why it matters | Next acceptance check |
| --- | --- | --- | --- |
| P0 · done | Build undo and recovery | A bad edit needs a preview, conflict check, preserved retry history, and verified restoration. | Preview does not edit; conflicts stop rollback; failed attempts retain history; completed undo has exact counts. |
| P1 · new skill | Upper floor and stair access | `add_upper_floor` already has a local planner, but the skillbook only gives it one line inside repair guidance. | Select this skill for additions, preserve stairs and headroom, and verify the new floor and route separately. |
| P1 · improve existing | Build design and final verification | `build-design-and-architecture` and `build-verification-and-finishing` already cover creative and survival builds. A duplicate skill could displace one of them in the two-skill planner. | Check `architecture`, exact block states, entrance access, lighting, and requested details before declaring completion. |
| P2 · new skill | Crop planting and harvest | The food skill covers hunting and bread, but not the crop lifecycle. `use_item_on`, `inspect_blocks`, and `collect_blocks` provide a starting workflow. | Confirm suitable farmland and planted crops, check maturity before harvest, and verify item gains. |
| P2 · tool first | Nether portal travel and return | The prep skill does not confirm portal entry, dimension arrival, and a safe route back. | Add dimension-aware travel evidence before writing a travel playbook. |
| P2 · new skill | Utility block interactions | Doors, gates, levers, buckets, shears, and hoes share `activate_block` and `use_item_on`, but the correct target and resulting state vary. | Check the target and item before use, then inspect the actual changed block or inventory. |
| P3 · tool first | Enchanting, anvils, and redstone | Generic interaction and placement tools do not expose reliable full workflows for these systems. | Implement and test state-aware tools before adding instructions that claim the bot can complete them. |

For every new skill, check the registered tool names and argument schemas, keep the body within the planner's 1700-character limit, test representative prompts against the two-skill selector, and require observed tool evidence before a task is marked complete.

Do not duplicate the existing builder, schematic selection, material budgeting, repair, verification, or undo playbooks. Improve their tests and tool evidence when those workflows fall short.
