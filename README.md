# Minecraft via LLMS/APIs


## Requirements

- Node.js 20+ (built and tested on v22.23.1)
- An OpenRouter API key from [openrouter.ai](https://openrouter.ai/)
- A Minecraft Java Edition server (Aternos with **Cracked** mode enabled, or any offline-mode local/private server)

## Setup

1. Install dependencies:
   ```powershell
   npm install
   ```

2. Create `.env` (copy `.env.example` if needed) and fill in your server, bot username, and OpenRouter model:
   ```ini
   OPENROUTER_API_KEY=sk-or-v1-...
   OPENROUTER_MODEL=openai/gpt-4o-mini

   MC_HOST=your-server.aternos.me
   MC_PORT=25565
   MC_VERSION=26.1
   MC_AUTH=offline

   MC_USERNAME=AI_Bot
   BOT_CHAT_PREFIX=@AI_Bot
   AUTHORIZED_PLAYERS=YourMinecraftUsername
   ```
   - `OPENROUTER_MODEL` is locked to the exact model string you enter (no auto/random model fallback).
   - If you paste `host:port` into `MC_HOST`, the loader splits it automatically.

3. Test the server connection first:
   ```powershell
   npm run test:connection
   ```

4. Start the bot in terminal mode:
   ```powershell
   npm start
   ```
   (Or run `npm run cli` to force terminal-only mode with the web dashboard disabled.)

## Saved projects and command memory

World memories are separated by server address, port, and bot username. Automatic recovery only resumes the latest interrupted command when its server, dimension, and game mode still match. Changing worlds or game mode stops old work, including late API responses; send the current objective again. Explicitly resuming a saved build keeps its geometry and replans for the live mode.

Existing records without a reliable world identity remain in SQLite but are excluded from live world recall. Creative prompts omit survival task history, old coordinate lessons, and survival curriculum suggestions. After changing `.env` connection settings, restart the bot so the new connection settings take effect.

Directional placements wait for the facing update before placing. Neighbor-dependent states (stair corners and fence/pane/wall connections) are checked after surrounding blocks are placed; final verification still requires the requested states. Repeated failures at one construction target stop after three attempts without new verified build progress, even if movement or mining succeeds between retries.

Resume selects saved geometry matching the requested structure and observed progress, rather than trusting a project title. Overlapping unfinished generator revisions are retained as superseded history; completed clearing phases are preserved. The selected project can use protection zones created by its own earlier components, while unrelated zones still block it. Saved batches begin locally before asking the model to plan again.

Completion messages and final construction reports recheck live saved targets, including interior air space, fixtures, openings and block states. Cropped scans cannot certify the full project, and skipped occupied cells remain unfinished. Later window/door edits override older wall targets during resume. Creative item selection reuses its scratch slot across inventory updates; interior placements check floor support and sneak against interactive furniture. Full area clearing includes ores by default; a material filter explicitly reports blocks left behind. A failed site survey never uses the bot's flight height as a fallback foundation.

Construction now saves exact blueprint/schematic geometry, coordinates, component progress and world/player scope in SQLite before execution. Schematic plans, clearing bounds and edit targets survive process restarts. Resuming verifies existing blocks and requests materials only for missing blocks; already placed blocks are skipped. A partially built project's own protection zone is allowed, while unrelated protected zones remain protected.

`resume building`, `continue the house`, `build again`, `/rerun` for an unfinished build, and `/resume` recover the unfinished project instead of choosing a nearby site. Named resume requests can recover an older matching project. An explicit new/another/different house request starts separately. Resume requests lock the original footprint and reject new-site searches or a replacement design. If older records lack recoverable geometry, the bot must inspect the original structure or obtain its location; it cannot silently invent another site. Legacy absolute block targets can be recovered when their recorded server/player scope matches.

Use `/history` for the last 20 meaningful task commands and `/projects` for saved project IDs and footprints. Prompt context receives compact command outcomes and project summaries, without replaying full historical conversations or block arrays. Recognizable pasted application logs are ignored as commands and excluded from recent-command retrieval; existing database records are retained.

Known unfinished batches use `continue_project` locally rather than asking the LLM to redesign or rediscover the site after each batch. The model is still used for new decisions, blockers and final responses. `PROJECT_BATCH_PLACEMENTS` defaults to 512; `AI_MAX_LOCAL_PROJECT_BATCHES` defaults to 64 per execution and pauses with saved progress when exhausted. Explicit resume renews that budget. Automatic reconnect does not reset model request limits. These changes reduce requests for deterministic continuation without removing task/API limits or claiming incomplete components are finished.

## Creative building

New build sites are compared across nearby elevations, using the full requested footprint. `find_flat_build_site` surveys loaded surface columns instead of a small band around the bot's current height, checks candidate origins at one-block resolution, and ranks level land before plots needing terrain removal or filling. Its default radius is 48 blocks (up to 96); results include preparation estimates and survey coverage. Trees are separated from ground elevation. Water, existing structures, protected positions and any unknown footprint columns exclude a candidate.

By default, an uneven plot is not accepted as a flat site. If no level footprint fits, the tool reports that rather than saving the current hill as the base. `allowTerraforming=true` permits estimated uneven alternatives only when terrain reshaping is wanted. Site selection itself never clears blocks.

The bot reads its actual server game mode on each task. In creative mode, blueprints, schematic builds, repairs and single-block placements select required items from the creative catalog automatically, even with an empty inventory. `equip_item` can also select missing equipment; `creative_get_item` explicitly selects another item. Keep one empty inventory slot for building material selection. Existing inventory is preserved.

Creative clearing (`mine_block`, `excavate_pattern`, `edit_structure`) needs no mining tools or harvest tiers and uses flight for access. The bot switches away from held weapons/debug sticks that prevent creative breaking. Destruction is verified from world blocks; it is not resource collection. `collect_blocks` directs creative tasks to item selection or intentional clearing instead of destroying resources while waiting for nonexistent drops. Block protection and configured break permissions still apply.

For large creative clearing, `clear_area` takes fixed inclusive bounds (`minX`, `maxX`, `minY`, `maxY`, `minZ`, `maxZ`). A 50x50 footprint uses `maxX=minX+49`, `maxZ=minZ+49`; choose the vertical range explicitly to preserve the ground. It clears all visible blocks within reach around each hover position, then flies to the nearest remaining work. Each invocation removes up to 512 blocks or uses its time budget; `status=in_progress` returns a `planId` to resume the same region without selecting new coordinates. Completion requires `complete=true` and zero remaining targets. Filters, protected stations, unloaded chunks, server rejections and cancellation remain visible in the result. Creative `edit_structure` clearing also uses the local sweep.

`MAX_CLEAR_VOLUME` defaults to 32768 cells per region. `CREATIVE_CLEAR_BATCH_DURATION_MS` defaults to 120000 ms per batch. These limit each operation, not the total amount of resumable work; the model does not need one API request per block. Plans live for the current bot session and cannot be retargeted during continuation.

`move_to` uses flight in creative, and builders automatically fly within reach of elevated targets. Flight checks loaded chunks and player collision space, detours around obstacles, and stops advancing when cancelled. The bot hovers after flight; switching to survival restores normal gravity and survival material requirements. Creative tasks skip resource gathering and hunger/health emergency routines.

Schematic inspection defaults to `mode="auto"`, selecting creative or strict survival behavior from the current game mode. Creative construction still uses player placement: adjacent support, protection rules, size limits, and server block confirmation apply. Exact directional states are verified; unsupported NBT/entity data cannot be reproduced. Failed placements remain incomplete. This is not WorldEdit or a server-command bypass.

These controls use the [Mineflayer creative inventory and flight APIs](https://github.com/PrismarineJS/mineflayer/blob/master/docs/api.md#botcreative), with bounded movement and cancellation checks. Restart the bot after updating the code; no extra creative `.env` toggle is required.

## Aternos Notes

- In Aternos **Options**, turn on **Cracked** so offline authentication works without a Microsoft account.
- If your server has a whitelist, add your `MC_USERNAME` to it.
- **Version compatibility:** Mineflayer (`4.39.1`) currently supports Minecraft Java versions `1.8.8` through `26.1`. If your Aternos server runs `26.4`, use **Paper 26.4** with the **ViaVersion** and **ViaBackwards** plugins installed on Aternos and set `MC_VERSION=26.1` in `.env`.

## Using the Terminal Prompt

By default, `DASHBOARD_ENABLED=false` and `TERMINAL_PROMPT=true` so everything runs cleanly in your terminal without browser overhead. Your terminal prompts stay private and are not printed to Minecraft chat.

Type any instruction directly at the prompt:
- `collect 16 oak logs and return to base`
- `mine 32 iron`
- `prepare enough iron for a full set of iron armor`
- `build a 9x9 house with hip roof facing east`
- `write hello everyone in chat`

Any new prompt you type immediately cancels and replaces whatever task is currently running (no waiting in a queue).

### Terminal Commands

| Command | What it does |
| --- | --- |
| `/status` | Show connection state, health, hunger, coordinates, and active step |
| `/inv` | Show inventory counts and equipped gear |
| `/stop` | Immediately cancel the current task and stop movement/mining/combat |
| `/rerun` (or `rerun`) | Rerun the last command |
| `/thoughts` | View the bot's recent LLM thoughts and planned tool decisions |
| `/skills` | List loaded Markdown skills from `skills/` (or `/skills reload`, `/skills <name>`) |
| `/learnings` | View survival lessons and shortcuts recorded in `data/learnings.md` |
| `/brain` | Show persistent experience counts, rewards, earned diamonds, health loss, and deaths |
| `/brain curve` | Show the measured learning curve in 50-experience batches |
| `/brain skills` | List generated experience skill files and learned values |
| `/learn <rule>` | Save a permanent survival tip or shortcut into `data/learnings.md` |
| `/pause` / `/resume` | Pause the current task or resume paused tasks |
| `/model [id]` | Show or change the active OpenRouter model |
| `/usage` | Show OpenRouter request and token counts |
| `/say <message>` | Send an exact message to Minecraft chat (also works via `say: <message>`) |
| `/reconnect` | Reconnect to the server |
| `/help` / `/quit` | List commands or disconnect and exit |

## In-Game Chat Commands

Players listed in `AUTHORIZED_PLAYERS` (or anyone if `ALLOW_ALL_PLAYERS=true`) can command the bot in-game using its prefix or `/msg`:

Authorization controls **who** can give tasks. Public commands still need to address the bot: `@<MC_USERNAME> build a tower` or `<MC_USERNAME>, build a tower`. For example, with `MC_USERNAME=suzuu`, use `@suzuu build a tower` or `/msg suzuu build a tower`. The current bot name works even if `BOT_CHAT_PREFIX` is a custom or old alias. Plain public text such as `build a tower` is ignored outside explicitly addressed commands. Conversational follow-ups do not authorize new gameplay tasks.

Restart after editing `.env`; the terminal prints the loaded authorized players and command syntax on connection. It also logs accepted in-game tasks, unauthorized requests and ignored unaddressed directives. `CHAT_ANNOUNCE_TASKS=false` suppresses public task announcements; terminal acceptance logs still appear. Modern player chat uses sender UUID metadata when available, with legacy chat/whisper support and duplicate-event suppression.

- `@AI_Bot follow me` / `@AI_Bot come to me` / `@AI_Bot stop following`
- `@AI_Bot collect 64 oak logs`
- `@AI_Bot prepare enough iron for a full set of iron armor`
- `@AI_Bot build a wooden bridge`
- `@AI_Bot return to base`
- `@AI_Bot status` / `@AI_Bot inventory` / `@AI_Bot stop` / `@AI_Bot rerun`

## Autonomous Capabilities

- **Navigation & Survival (`mineflayer-pathfinder`, `mineflayer-pvp`):** Avoids lava and hazards, prefers dry land over water, protects player-built zones/chests from accidental digging, auto-eats when hungry, and retreats when health drops critically low.
- **Mining & Tunneling:** Searches for exposed cave/surface blocks first, checks tool harvest tier (`wood` -> `stone` -> `iron`), digs directly via `bot.dig` with block-break verification, and falls back to straight-line tunneling if pathfinding stalls on buried ores.
- **Crafting & Smelting:** `CraftingPlanner` (`src/planning/crafting-planner.js`) resolves recursive recipes, smelting batches, furnace/fuel needs, and crafting tables using `minecraft-data`.
- **Building & Structure Generators:** Includes survival building (`wooden_house`, `shelter`, `platform`, `custom`) plus 23 procedural generators adapted from [wzhaoMS/minecraft-builder-skill](https://github.com/wzhaoMS/minecraft-builder-skill) (`house`, `castle`, `tower`, `skyscraper`, `city`, `bridge`, `arch`, `dome`, `sphere`, `cylinder`, `cone`, `box`, `pyramid`, `wall`, `tree`, `road`, `text`, `fountain`, `lamppost`, `bench`, `obelisk`, `lighthouse`, `windmill`), with blueprint linting, facing rotation, and survival material checks.
- **SQLite Memory & Markdown Auto-Learn (`data/memory.db`, `data/learnings.md`):** Stores coordinates, chests, ore deposits, players, protected build zones, and usage in SQLite, while `AutoLearner` records survival events, failure fixes, and winning tool chains into `data/learnings.md` and feeds only the top matching lessons back into prompts to reduce trial-and-error.
- **Error Recovery & Auto-Rerun:** Handles transient OpenRouter errors, rate limits, stuck paths, missing tools, and server disconnects. Non-fatal task failures automatically rerun up to `TASK_MAX_AUTO_RERUNS` times.

API usage is bounded across planning cycles. `AI_MAX_REQUESTS_PER_TASK` defaults to 40 AI decisions (provider retries still follow their configured retry limit). For action objectives, `AI_MAX_OBSERVATION_CALLS` defaults to 6 inspections without a successful action, including checklist substeps. The bot asks its planner to act after 3 inspections and stops if it keeps inspecting or repeats an identical failed call 3 times. These stops, exhausted planning cycles, and invalid requests do not automatically rerun. `/usage` counts failed HTTP attempts as requests too. Repair completion still requires a successful scan after the latest edit.

Construction follows a general autonomous loop: inspect missing context, choose a procedural generator or custom design, gather/craft prerequisites, execute small blueprint/edit batches, and verify actual target blocks. The model chooses tools and layouts for the requested object; there is no automatic routing to a particular house/floor/stair routine. Successful retries resolve earlier failures within the same task, and the original objective stays in context during long builds.

`OPENROUTER_REASONING_EFFORT=low` is the normal setting. Reasoning context is preserved between API calls. When a response is cut off (`finish_reason=length`), the agent retries with minimal reasoning and a larger output allowance, up to `AI_MAX_DECISION_TOKENS` (default 4096). There are at most `AI_MAX_OUTPUT_RECOVERIES=2` such retries per task, still inside the task request cap. Set recoveries to 0 to disable them. Truncated tool calls are never executed. The normal provider output allowance remains the starting point, bounded by the decision ceiling.

Structure scans preserve every supplied bound, infer only missing bounds within that region, and return `rescanArgs` plus structured defect coordinates so the planner can act without reconstructing the ASCII map.

Structure additions such as "add stairs and make an upper floor" require verified new target blocks; an intact existing house cannot complete that objective. `edit_structure` supports `op="stairs"` with `block`, `x/y/z`, `steps` (2–16), and `direction` (`north/south/east/west`) to build supported solid-block stairs in one batch. Upper-floor verification checks elevation, the stair connection, and two blocks of headroom. Floor rectangles must leave the stair opening clear.

`add_upper_floor` remains an optional helper the model may explicitly select when a flat-roof layout matches the request. Custom structures use the other generators, custom blueprints, or batch edits. Locally verified construction learns from the tool trace without a second AI reflection request.

The experience brain records every registered tool attempt (including failures, reads, and checklist wrappers), measured before/after state, health/death events, and task workflows in the existing SQLite database. Indexed, world/player-scoped experience is retrieved as advisory context on future tasks. Safe repeated results strengthen tabular Q-values; harmful outcomes mark a behavior and location as cautionary. This is observational learning from gameplay, not retraining the remote LLM's weights or a guarantee of steadily improving performance.

Verified diamond inventory gains during mining earn 10 points each (diamond bonus capped at 25 per action); storage transfers, dropping, and recollecting diamonds earn no diamond bonus. Health loss costs 100 points per HP, first entering critical health costs another 1,000, and death costs 10,000. Any damage suppresses the action's positive reward. Critical health blocks mining/construction until survival recovery; rewards never replace the player's objective. Neutral reads are stored without reward. Real safe progress earns a small bonus; verified safe task completion earns 5 points. Harm is counted once even when both tool results and health events observe it.

Rewarded/harmful behaviors produce deduplicated `data/brain-skills/<id>/SKILL.md` files, with evidence counts, conditions, examples, and caution notes. SQLite remains authoritative, including full action traces; only a small matching subset of lessons/workflows/hazards enters prompts. `EXPERIENCE_BRAIN_ENABLED`, `BRAIN_WRITE_SKILLS`, and `BRAIN_SKILLS_DIR` configure this layer. With `BRAIN_LOCAL_ONLY=true` (default), learning adds no AI reflection calls. These small SQLite/tabular updates run on CPU; GPU training is not used. Existing Markdown learnings and skills continue to work, while measured reward learning begins with new gameplay after restart.

## Optional Web Dashboard

If you want a browser UI for live inventory, logs, model switching, and chat:

1. Build the React frontend once:
   ```powershell
   npm run dashboard:install
   npm run dashboard:build
   ```
2. Set `DASHBOARD_ENABLED=true` in `.env`.
3. Run `npm start` and open `http://127.0.0.1:3001`.

## Project Layout

```text
src/
├── index.js                 # Main entry & lifecycle wiring
├── ai/                      # OpenRouter client, prompts, planner, tool-caller
├── bot/                     # Connection manager, plugins, telemetry & survival ticks
├── builder/                 # Adapter + vendored wzhaoMS/minecraft-builder-skill core/generators
├── chat/                    # In-game & instant command router
├── cli/                     # Interactive terminal prompt REPL
├── memory/                  # SQLite schema & selective context retrieval
├── planning/                # Task manager, FSM executor, recovery, crafting & blueprints
├── server/                  # Express + Socket.IO dashboard server
├── survival/                # Critical health, auto-eat, self-defense & food hunting
├── tools/                   # AJV-validated tool registry & Minecraft gameplay tools
└── utils/                   # Config, Winston logger (redacted), validation, safety rules
skills/                      # Drop-in Markdown skill playbooks (`*.md` or `*/SKILL.md`)
dashboard/                   # Optional React + Vite + Tailwind CSS UI
scripts/                     # test-connection.js and run-goal.js
tests/                       # node:test unit & integration tests
```

## Testing

Run the automated test suite:
```powershell
npm test
```

Run a standalone objective against the configured server:
```powershell
npm run test:objective
```

## Troubleshooting

| Issue | Fix |
| --- | --- |
| `unsupported protocol version: 26.4` | Mineflayer supports up to `26.1`. Run Paper `26.4` with ViaVersion + ViaBackwards on Aternos and set `MC_VERSION=26.1`. |
| `Invalid credentials` / verify username failed | Enable **Cracked** in Aternos **Options** and restart the server. |
| `ECONNREFUSED` / `ETIMEDOUT` | Make sure the Aternos server is **Online** and `MC_HOST` / `MC_PORT` match the **Connect** address. |
| Bot ignores your in-game chat | Add your login username to `AUTHORIZED_PLAYERS`, restart, then use `@<MC_USERNAME> <goal>` or `/msg <MC_USERNAME> <goal>`. Check terminal logs for loaded authorization and ignored/accepted messages. |
| OpenRouter `400 Provider returned error` | Some free/third-party providers fail occasionally or reject certain models; `/rerun` retries cleanly, or switch `OPENROUTER_MODEL` with `/model <id>`. |
| `INSUFFICIENT_CREDITS` (402) | Add OpenRouter credits or switch to a `:free` tool-capable model in `.env` or via `/model`. |
| `better-sqlite3` native error on another OS | Use Node 20/22 LTS and run `npm rebuild better-sqlite3`. |
